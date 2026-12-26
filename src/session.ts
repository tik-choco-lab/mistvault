import { EscrowClient, EscrowRequestError } from './core/client.js'
import type { EscrowTransport } from './core/client.js'
import { deriveAutoRoom, deriveEscrowKeys, utf8 } from './core/crypto.js'
import type { EscrowKeys } from './core/crypto.js'
import { headHash, stableStringify } from './core/head.js'
import type { EscrowHead } from './core/head.js'
import { defaultAppState } from './settings.js'
import type { VaultSettings, VaultAppState } from './settings.js'
import type { VaultAdapter, VaultOptions, VaultView } from './controller.js'
import { collectParts, copyParts, fetchParts, listedParts, observePartReferences, uploadParts } from './parts.js'
import type { PartContext } from './parts.js'
import { trustedHeads } from './previous.js'
import type { CheckHeads, PreviousVault, PreviousVaults } from './previous.js'

type Timer = ReturnType<typeof setTimeout>
/** Isolates a session's lease from late join completion in an older session. */
function sessionTransport(source: EscrowTransport, signal: AbortSignal): EscrowTransport {
  const rooms = new Set<string>()
  return {
    join(room) { signal.throwIfAborted(); rooms.add(room); return source.join(room) },
    leave(room) { if (rooms.delete(room)) source.leave(room) },
    send: (room, to, bytes) => source.send(room, to, bytes),
    onMessage: (room, cb) => source.onMessage(room, cb), onPeer: (room, cb) => source.onPeer(room, cb),
    storageAdd: (name, bytes) => source.storageAdd(name, bytes), storageGet: cid => source.storageGet(cid),
  }
}
interface Session {
  code: string; client?: EscrowClient; keys?: EscrowKeys; initialized: boolean; applying: boolean
  writer: boolean; lockAbort: AbortController; release?: () => void
  saving: boolean; collecting: Set<string>; mutations: Set<Promise<void>>
  off?: () => void; releaseTransport?: () => void; poll?: ReturnType<typeof setInterval>
  trailing?: Timer; maximum?: Timer; retry?: Timer; gc?: Promise<void>
  collect?: () => void; collectOnIdle?: boolean; yieldGc?: () => void
  reconnect?: Timer; reconnectDelay: number
  /** Latest announced head hash (null: deleted) that has not been checked yet; undefined if none. */
  hint?: string | null; hintTimer?: Timer; hintedAt: number
}
/** Minimum time between checks caused by unsigned change hints. */
const HINT_INTERVAL_MS = 1000
const gcLocks = new Map<string, { yield(): void; done: Promise<void> }>()
type Destination = Pick<VaultSettings, 'mode' | 'room' | 'code'>
export interface TransportLease { transport: EscrowTransport; release?(): void; providerFound?(): void }
export type AcquireTransport = (room: string, hasProvider: () => boolean) => TransportLease
interface SessionOptions<S> {
  app: string; adapter: VaultAdapter<S>; autoRoomApp: string; lockName: string
  acquire: AcquireTransport
  workQueues?: Map<string, Promise<void>>
  loadState(): VaultAppState
  saveState(state: VaultAppState): void
  isWriter?(): boolean
  waitForProvider?(): boolean
  providerFound?(): void
  now?: () => number; partGcGraceMs?: number
  poll?: VaultOptions<S>['poll']
  /** Vaults of earlier codes. Nothing is written to the current vault until all of them are merged or confirmed empty. */
  previous?: Pick<PreviousVaults, 'pending' | 'finish' | 'acknowledge' | 'moved'>
  checkHeads?: CheckHeads
}
export function createVaultSession<S>(o: SessionOptions<S>) {
  const { adapter } = o, now = o.now ?? Date.now
  const intervalMs = o.poll?.intervalMs
  const pollInterval = intervalMs !== undefined && Number.isFinite(intervalMs) && intervalMs > 0 ? Math.max(1000, intervalMs) : 60000
  if (!adapter.app || !adapter.schema) throw new Error('Vault app and schema are required')
  if (o.partGcGraceMs !== undefined && (!Number.isFinite(o.partGcGraceMs) || o.partGcGraceMs < 0)) throw new Error('Invalid part GC grace')
  let settings: Destination = { mode: 'off', room: '', code: '' }, state = o.loadState()
  let disposed = false, closed = false, writing = false, session: Session | undefined, revision = 0, autoRoom = ''
  const queues = o.workQueues ?? new Map<string, Promise<void>>()
  let status: VaultView['status'] = 'off', error: string | undefined, pendingParts = 0
  const listeners = new Set<(view: VaultView) => void>()
  const unmerged = (code: string) => o.previous?.pending(code) ?? []
  const getView = (): VaultView => {
    const previousPending = unmerged(settings.code).length
    const moved = settings.mode === 'off' ? undefined : o.previous?.moved(settings)
    return { mode: settings.mode, appEnabled: state.enabled,
      room: settings.mode === 'auto' ? autoRoom : settings.mode === 'custom' ? settings.room : '', autoRoom,
      hasCode: !!settings.code, status, ...(error ? { error } : {}), savedAt: state.savedAt,
      restoredAt: state.restoredAt, lastSeq: state.lastSeq,
      hasParts: !!adapter.parts, parts: { stored: Object.keys(state.parts).length, pending: pendingParts, omitted: state.omitted.length },
      ...(adapter.parts && state.omitted.length ? { omittedParts: [...state.omitted] } : {}),
      ...(previousPending ? { previousPending } : {}), ...(moved?.length ? { moved } : {}) }
  }
  const emit = () => { if (!disposed) for (const cb of listeners) { try { cb(getView()) } catch { /* Subscribers are isolated. */ } } }
  const update = (next: VaultView['status'], message?: string) => { status = next; error = message; emit() }
  const active = (s: Session) => session === s
  const canWrite = (s: Session) => s.writer && (o.isWriter?.() ?? true)
  const sharedState = () => {
    const shared = o.loadState()
    return shared.scope === state.scope ? shared : undefined
  }
  const refreshDirty = () => {
    const shared = sharedState()
    if (!shared) return
    if ((shared.editVersion ?? 0) >= (state.editVersion ?? 0)) {
      if (shared.editToken === state.editToken || (shared.editVersion ?? 0) > (state.editVersion ?? 0)) state.dirty = shared.dirty
      else state.dirty ||= shared.dirty
      state.editVersion = shared.editVersion; state.editToken = shared.editToken
    }
  }
  type EditStamp = { version: number; token?: string }
  type Captured = { snapshot: Promise<S>; edits: EditStamp }
  const stamp = (): EditStamp => ({ version: state.editVersion ?? 0, token: state.editToken })
  const persist = (clear?: EditStamp) => {
    const shared = sharedState()
    let stored = state
    if (shared) {
      const unchanged = clear !== undefined && (shared.editVersion ?? 0) === clear.version && shared.editToken === clear.token
      if (!clear || !unchanged) state.dirty ||= shared.dirty
      if ((shared.editVersion ?? 0) > (state.editVersion ?? 0) ||
        (shared.editVersion ?? 0) === (state.editVersion ?? 0) && shared.editToken !== clear?.token) {
        state.editVersion = shared.editVersion; state.editToken = shared.editToken
      }
      // Publish follower edits alongside the writer's inventory. The local
      // watermark advances only when this adapter has applied or saved a head.
      if (session && !canWrite(session) && shared.lastSeq >= state.lastSeq) {
        stored = { ...shared, enabled: state.enabled, dirty: state.dirty,
          editVersion: state.editVersion, editToken: state.editToken }
      }
    }
    writing = true
    try { o.saveState(stored) } finally { writing = false }
    emit()
  }
  const markDirty = () => {
    refreshDirty()
    state.editVersion = Math.min(Number.MAX_SAFE_INTEGER, (state.editVersion ?? 0) + 1)
    state.editToken = crypto.randomUUID(); state.dirty = true; persist()
  }
  const clearWrites = (s: Session) => {
    clearTimeout(s.trailing); clearTimeout(s.maximum); s.trailing = s.maximum = undefined
  }
  const stop = () => {
    const old = session; session = undefined; pendingParts = 0
    if (!old) return
    clearWrites(old); clearTimeout(old.retry); clearTimeout(old.reconnect); clearTimeout(old.hintTimer); clearInterval(old.poll)
    old.off?.(); old.lockAbort.abort(); old.release?.(); old.yieldGc?.(); old.client?.dispose(); old.releaseTransport?.()
  }
  const fail = (s: Session, e: unknown) => {
    if (!active(s) || disposed) return
    clearWrites(s)
    update('error', e instanceof Error ? e.message : String(e))
    if (!s.client?.providers.size) reconnect(s)
    clearTimeout(s.retry)
    s.retry = setTimeout(() => { s.retry = undefined; void enqueue(s, async () => { await restore(s); if (state.dirty) await save(s) }) }, 60000)
  }
  async function settle(s: Session, running: Promise<void>) {
    if (!o.workQueues) { await running; return }
    const signal = s.lockAbort.signal
    let abort!: () => void
    const retired = new Promise<void>(resolve => { abort = resolve; if (signal.aborted) resolve(); else signal.addEventListener('abort', abort, { once: true }) })
    try { await Promise.race([running, retired]) }
    finally {
      signal.removeEventListener('abort', abort)
      // Uncancellable adapter writes must finish before a replacement can use the store.
      if (signal.aborted) await Promise.allSettled(s.mutations)
    }
  }
  function enqueue(s: Session, work: () => Promise<void>): Promise<void> {
    const previous = queues.get(o.lockName) ?? Promise.resolve()
    const background = gcLocks.get(o.lockName)
    background?.yield()
    const next = previous.then(async () => {
      await background?.done.catch(() => {})
      if (!active(s)) return
      const locks = globalThis.navigator?.locks
      if (!locks || !o.isWriter || !o.isWriter()) { await settle(s, work()); return }
      let running: Promise<void> | undefined
      await locks.request(o.lockName, { ifAvailable: true }, async lock => {
        if (!active(s)) return
        s.writer = !!lock
        const release = new Promise<void>(resolve => { s.release = resolve })
        try {
          running = work()
          await Promise.race([running, release])
        } finally { s.writer = false; s.release = undefined }
      })
      if (running) await settle(s, running)
    }).catch(e => fail(s, e)).finally(() => {
      if (queues.get(o.lockName) === next) {
        queues.delete(o.lockName)
        if (s.collectOnIdle) { s.collectOnIdle = false; s.collect?.() }
      }
    })
    queues.set(o.lockName, next)
    return next
  }
  function schedule(s: Session) {
    if (disposed || !active(s) || !s.writer && !o.isWriter) return
    clearTimeout(s.trailing)
    s.trailing = setTimeout(() => { void enqueue(s, () => save(s)) }, 8000)
    s.maximum ??= setTimeout(() => { void enqueue(s, () => save(s)) }, 60000)
  }
  function changed() {
    if (disposed || session?.applying) return
    revision++; markDirty()
    if (session) schedule(session)
  }
  function partContext(s: Session): PartContext<S> {
    return { adapter: adapter.parts!, app: o.app, code: s.code, client: s.client!, state,
      active: () => active(s), persist: () => { if (active(s)) persist() }, collecting: s.collecting,
      canUpload: o.isWriter && (() => canWrite(s) && s.initialized), canCollect: () => !disposed && !s.saving && canWrite(s), now, partGcGraceMs: o.partGcGraceMs }
  }
  async function mutate(s: Session, work: () => void | Promise<void>) {
    if (!active(s) || disposed) return
    const pending = Promise.resolve(work())
    s.mutations.add(pending)
    try { await pending } finally { s.mutations.delete(pending) }
  }
  async function apply(s: Session, value: S) {
    await mutate(s, () => {
      s.applying = true
      try { return adapter.apply(value) } finally { s.applying = false }
    })
  }
  /** Merges remote state into the local store, starting over if a local edit lands in between. */
  async function mergeLocal(s: Session, remote: S): Promise<S | undefined> {
    for (let attempt = 0; attempt < 4; attempt++) {
      refreshDirty()
      const generation = revision, edits = stamp(), local = await adapter.snapshot()
      if (!active(s) || disposed) return
      const snapshot = adapter.merge(local, remote)
      refreshDirty()
      if (generation !== revision || edits.version !== (state.editVersion ?? 0) || edits.token !== state.editToken) continue
      await apply(s, snapshot)
      return snapshot
    }
    markDirty(); throw new Error('Local edits changed during restore; retrying later')
  }
  function parseRemote(plaintext: Uint8Array, schema: string): S {
    if (schema !== adapter.schema && !adapter.legacySchemas?.includes(schema)) throw new Error('Unsupported vault schema')
    return adapter.parse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(plaintext)), schema)
  }
  /**
   * Merges each previous vault once without writing to it. A vault counts as empty only when a provider
   * of its room says so; anything else (no provider, no answer, unreadable data) throws and is retried.
   * For a sealed vault, whose code a removed device still knows, only the trusted record decides either.
   */
  async function importPrevious(s: Session, entries: PreviousVault[]): Promise<void> {
    const current = () => active(s) && !disposed, signal = s.lockAbort.signal
    const clients = new Map<string, EscrowClient>(), cleanup: (() => void)[] = []
    const open = (room: string): EscrowClient => {
      const shared = room === s.client!.room ? s.client! : clients.get(room)
      if (shared) return shared
      const lease = o.acquire(room, () => !!clients.get(room)?.providers.size)
      cleanup.push(() => lease.release?.())
      const client = new EscrowClient(sessionTransport(lease.transport, signal), room, { canPut: () => false })
      clients.set(room, client)
      const close = () => client.dispose()
      signal.addEventListener('abort', close, { once: true })
      cleanup.unshift(() => { signal.removeEventListener('abort', close); close() })
      return client
    }
    try {
      const results = await Promise.allSettled(entries.map(async entry => {
        const [keys, auto] = await Promise.all([deriveEscrowKeys(o.app, entry.code), deriveAutoRoom(o.autoRoomApp, entry.code)])
        signal.throwIfAborted()
        const room = entry.room ?? auto
        const trusted = entry.sealed ? (slots: string[]) => trustedHeads(o.checkHeads, room, slots, signal) : undefined
        const expected = (await trusted?.([keys.slot]))?.get(keys.slot)
        if (expected === null) return { entry }
        signal.throwIfAborted()
        const client = open(room)
        if (!await client.waitForProvider(20000)) throw new Error('no provider found')
        return { entry, found: { client, trusted, latest: await client.fetchLatestWithKeys(keys, undefined, expected) } }
      }))
      const failures: unknown[] = []
      for (const result of results) {
        if (!current()) return
        if (result.status === 'rejected') { failures.push(result.reason); continue }
        const { entry, found } = result.value
        try {
          if (found?.latest) {
            const { client, trusted, latest } = found
            const remote = parseRemote(latest.plaintext, latest.head.schema)
            const merged = await mergeLocal(s, remote)
            if (!current() || !merged) return
            markDirty()
            const parts = adapter.parts
            const confirmed = parts ? await copyParts({ app: o.app, code: entry.code, client, trusted, active: current,
              adapter: { list: value => parts.list(value), read: id => parts.read(id), has: id => parts.has(id),
                write: (id, bytes) => mutate(s, () => parts.write(id, bytes)) } }, remote, merged) : []
            if (!current()) return
            o.previous!.finish(s.code, entry, { room: client.room, slot: latest.head.slot, parts: confirmed })
          } else o.previous!.finish(s.code, entry)
        } catch (e) { failures.push(e) }
      }
      if (failures.length && current()) {
        const reason = failures[0]
        throw new Error('A previous vault is not confirmed yet, so saving is paused: ' + (reason instanceof Error ? reason.message : String(reason)))
      }
    } finally { for (const run of cleanup) run() }
  }
  async function restore(s: Session, force = false, captured?: Captured, hinted = false): Promise<void> {
    const current = () => active(s) && (!disposed || !!captured)
    if (!current() || !s.client || !s.keys) return
    refreshDirty()
    const wasDirty = state.dirty, startRevision = revision
    if (!s.client.providers.size) { update('noProvider'); reconnect(s); return }
    update('restoring')
    const head = await s.client.getHead(s.keys.slot)
    if (!current()) return
    let snapshot: S | undefined, result: 'restored' | 'upToDate' = 'upToDate', imported = false
    // A stored watermark may come from an earlier version of this adapter.
    if (head && (head.seq > state.lastSeq || force || !s.initialized &&
      (o.isWriter || head.seq === state.lastSeq && head.schema !== adapter.schema))) {
      const latest = await s.client.fetchLatestWithKeys(s.keys)
      if (!current()) return
      if (!latest) throw new Error('Vault head disappeared during restore')
      const { schema } = latest.head
      const legacy = schema !== adapter.schema
      const remote = parseRemote(latest.plaintext, schema)
      const hash = await headHash(latest.head)
      if (!current()) return
      let dirty = false
      if (captured) {
        // Merge a remote conflict without reading or applying to the detached store.
        const local = await captured.snapshot
        if (!current()) return
        snapshot = adapter.merge(local, remote)
        captured.snapshot = Promise.resolve(snapshot)
      } else {
        snapshot = await mergeLocal(s, remote)
        if (!current()) return
        const after = await adapter.snapshot()
        if (!current()) return
        dirty = legacy || stableStringify(after) !== stableStringify(snapshot) || stableStringify(after) !== stableStringify(remote)
        snapshot = after
      }
      // Reuse the writer's part inventory once its checkpoint has been merged.
      const shared = adapter.parts && sharedState()
      if (shared?.lastHash === hash && state.lastHash !== hash) {
        state.parts = shared.parts; state.pendingDeletes = shared.pendingDeletes
        state.partsObservedSeq = shared.partsObservedSeq; state.omitted = shared.omitted
      }
      state.lastSeq = latest.head.seq; state.lastHash = hash
      if (!captured) state.restoredAt = now()
      if (adapter.parts) observePartReferences(partContext(s), remote, latest.head)
      s.collect = () => gc(s, remote, latest.head)
      if (dirty) markDirty()
      persist(); result = 'restored'
    } else {
      if (!head) { state.lastSeq = 0; state.lastHash = null; if (!captured) markDirty() }
    }
    const previous = captured ? [] : unmerged(s.code)
    if (previous.length) {
      // Only the writing tab merges them; the others stay in "restoring" and follow its save.
      if (!canWrite(s)) return
      await importPrevious(s, previous)
      if (!current()) return
      snapshot = undefined; imported = true
    }
    update(result)
    if (!current()) return
    s.initialized = true
    if (adapter.parts && !captured) {
      snapshot ??= await adapter.snapshot()
      if (!current()) return
      const ctx = partContext(s)
      const parts = ctx.adapter
      ctx.adapter = { list: value => parts.list(value), read: id => parts.read(id), has: id => parts.has(id),
        write: (id, bytes) => mutate(s, () => parts.write(id, bytes)), maxBytes: parts.maxBytes, immutable: parts.immutable }
      pendingParts = listedParts(adapter.parts, snapshot).length; emit()
      if (o.previous && canWrite(s)) ctx.confirmed = new Set()
      const remaining = await fetchParts(ctx, snapshot)
      // Restore can repair a previously omitted part without another main PUT.
      if (current() && ctx.confirmed?.size) o.previous?.acknowledge(settings, state, ctx.confirmed, false)
      if (current()) { pendingParts = remaining; emit() }
    }
    if (!current()) return
    persist()
    // A result that only differs from the announced head through merging waits for the periodic check.
    // Two devices whose merges disagree would otherwise keep triggering full uploads on each other.
    if (state.dirty && !s.saving && (!hinted || imported || wasDirty || revision !== startRevision)) schedule(s)
  }
  const mayCheck = () => !!o.poll?.whenHidden || globalThis.document?.visibilityState !== 'hidden'
  /** Checks the remote head now instead of at the next poll. The hint only decides when to look. */
  function checkHint(s: Session) {
    // A hidden page keeps the hint and checks once it is visible again.
    if (disposed || !active(s) || s.hintTimer || s.hint === undefined || !mayCheck()) return
    s.hintTimer = setTimeout(() => {
      void enqueue(s, async () => {
        const hint = s.hint
        s.hintTimer = undefined; s.hint = undefined; s.hintedAt = Date.now()
        // This device's own save, or a check that ran meanwhile, may already cover the hint.
        if (hint === undefined || hint === state.lastHash || !s.client?.providers.size) return
        await restore(s, false, undefined, true)
      })
    }, Math.min(HINT_INTERVAL_MS, Math.max(0, s.hintedAt + HINT_INTERVAL_MS - Date.now())))
  }
  function gc(s: Session, snapshot: S, head: EscrowHead) {
    s.collect = () => gc(s, snapshot, head)
    if (disposed || !adapter.parts || s.gc || !active(s) || unmerged(s.code).length) return
    const locks = globalThis.navigator?.locks
    if (locks && o.isWriter) {
      if (queues.has(o.lockName)) { if (canWrite(s)) s.collectOnIdle = true; return }
      if (!o.isWriter()) return
    } else if (!canWrite(s)) return
    const collect = async () => {
      if (!locks || !o.isWriter) { await collectParts(partContext(s), snapshot, head); return }
      let yielded = false, running: Promise<void> | undefined
      let release!: () => void
      const yieldSignal = new Promise<void>(resolve => { release = () => { yielded = true; resolve() } })
      const done = locks.request(o.lockName, { ifAvailable: true }, async lock => {
        if (!lock || yielded || disposed || !active(s) || !o.isWriter!()) return
        s.writer = true
        const ctx = partContext(s)
        try {
          running = collectParts({ ...ctx, canCollect: () => !yielded && !disposed && ctx.canCollect!() }, snapshot, head)
          await Promise.race([running, yieldSignal])
        } finally { s.writer = false }
      })
      const lease = { yield: release, done }
      gcLocks.set(o.lockName, lease); s.yieldGc = release
      try { await done } finally {
        if (gcLocks.get(o.lockName) === lease) gcLocks.delete(o.lockName)
        s.yieldGc = undefined
      }
      await running
    }
    s.gc = collect().catch(() => {}).finally(() => { s.gc = undefined })
  }
  async function save(s: Session, captured?: Captured): Promise<void> {
    const current = () => active(s) && (!disposed || !!captured)
    clearWrites(s)
    refreshDirty()
    if (!current() || !canWrite(s) || !s.client || !s.keys) return
    if (!s.initialized || unmerged(s.code).length) await restore(s, false, captured)
    if (!current() || !s.initialized || unmerged(s.code).length || !canWrite(s)) return
    if (!s.client.providers.size) { update('noProvider'); reconnect(s); return }
    clearWrites(s)
    s.saving = true
    const previousStatus = status
    const confirmed = o.previous && adapter.parts ? new Set<string>() : undefined
    try {
    if (!state.dirty) {
      if (adapter.parts) {
        const snapshot = await (captured ? captured.snapshot : adapter.snapshot())
        if (current()) await uploadParts({ ...partContext(s), confirmed }, snapshot)
        if (current() && confirmed?.size) { o.previous?.acknowledge(settings, state, confirmed, false); emit() }
      }
      return
    }
    for (let attempt = 0; attempt < 3 && current(); attempt++) {
      update('saving')
      if (!current()) return
      refreshDirty()
      const atRevision = revision, edits = captured?.edits ?? stamp(), snapshot = await (captured ? captured.snapshot : adapter.snapshot())
      if (!current()) return
      if (adapter.parts) {
        pendingParts = listedParts(adapter.parts, snapshot).length; emit()
        try { await uploadParts(partContext(s), snapshot) } finally { if (active(s)) { pendingParts = 0; emit() } }
      }
      if (!current()) return
      if (!canWrite(s)) { update(previousStatus); return }
      const bytes = utf8(stableStringify(snapshot))
      const result = await s.client.saveWithKeys(s.keys, bytes, { schema: adapter.schema, parent: state.lastHash, seq: state.lastSeq + 1 })
      if (!current()) return
      if (result.type === 'ack') {
        if (adapter.parts) observePartReferences(partContext(s), snapshot, result.head)
        // A delayed deletion may land while the main PUT is in flight.
        // The pre-PUT upload already advanced any generation being collected.
        if (adapter.parts) await uploadParts({ ...partContext(s), collecting: undefined, confirmed }, snapshot)
        if (!current()) return
        const after = captured ? snapshot : await adapter.snapshot()
        if (!current()) return
        refreshDirty()
        state.lastSeq = result.seq; state.lastHash = result.hash; state.savedAt = now()
        state.dirty = revision !== atRevision || edits.version !== (state.editVersion ?? 0) || edits.token !== state.editToken ||
          stableStringify(after) !== stableStringify(snapshot)
        o.previous?.acknowledge(settings, state, confirmed, true)
        persist(edits); update('saved'); s.saving = false; gc(s, snapshot, result.head)
        if (state.dirty) schedule(s)
        return
      }
      if (result.type === 'error') throw new EscrowRequestError(result.code, result.code + ': ' + result.message)
      if (attempt === 2) throw new Error('Vault conflict retry limit reached')
      await restore(s, true, captured)
    }
    } catch (e) {
      if (!(e instanceof EscrowRequestError && e.code === 'not_writer')) throw e
      if (active(s)) update(previousStatus)
    } finally { s.saving = false }
  }
  function reconnect(s: Session, immediate = false) {
    if (disposed || !active(s) || !s.client || s.client.providers.size || s.reconnect && !immediate) return
    clearTimeout(s.reconnect)
    s.reconnect = setTimeout(() => {
      s.reconnect = undefined
      if (!active(s)) return
      if (!o.poll?.whenHidden && globalThis.document?.visibilityState === 'hidden') { reconnect(s); return }
      void enqueue(s, async () => {
        try {
          await s.client!.join(true)
          if (!active(s)) return
          if (s.client!.providers.size) {
            s.reconnectDelay = 5000
            await restore(s); refreshDirty(); if (state.dirty) await save(s)
          } else { update('noProvider'); reconnect(s) }
        } catch (e) { fail(s, e) }
      })
      s.reconnectDelay = Math.min(60000, s.reconnectDelay * 2)
    }, immediate ? 0 : s.reconnectDelay)
  }
  function start(destination: Destination) {
    settings = destination
    stop(); autoRoom = ''
    if (closed || settings.mode === 'off' || !state.enabled || !settings.code) { update('off'); return }
    const s: Session = { code: settings.code, initialized: false, applying: false, writer: false,
      saving: false, collecting: new Set(), mutations: new Set(), reconnectDelay: 5000, hintedAt: 0, lockAbort: new AbortController() }
    session = s; update('searching')
    void enqueue(s, async () => {
      const [keys, room] = await Promise.all([deriveEscrowKeys(o.app, s.code), deriveAutoRoom(o.autoRoomApp, s.code)])
      if (!active(s)) return
      s.keys = keys; autoRoom = room
      const effectiveRoom = settings.mode === 'custom' ? settings.room : room
      const scope = keys.slot + '\n' + effectiveRoom
      if (state.scope !== scope) {
        const shared = o.loadState()
        state = shared.scope === scope ? shared : { ...defaultAppState(), enabled: state.enabled,
          dirty: true, scope, editVersion: shared.editVersion, editToken: shared.editToken }
        revision++; persist()
        if (!active(s)) return
      }
      const lease = o.acquire(effectiveRoom, () => !!s.client?.providers.size)
      s.releaseTransport = lease.release
      s.client = new EscrowClient(sessionTransport(lease.transport, s.lockAbort.signal), effectiveRoom,
        o.isWriter ? { canPut: () => active(s) && canWrite(s) } : {})
      const offChanged = s.client.onChanged(keys.slot, head => {
        if (head === state.lastHash) return
        s.hint = head; checkHint(s)
      })
      const offProvider = s.client.onProvider(() => {
        if (!active(s) || disposed) return
        if (!s.client!.providers.size) { update('noProvider'); reconnect(s); return }
        lease.providerFound?.(); o.providerFound?.()
        clearTimeout(s.reconnect); s.reconnect = undefined; s.reconnectDelay = 5000
        if (active(s) && (status === 'noProvider' || status === 'error' && !s.initialized)) void enqueue(s, async () => {
          await restore(s); if (state.dirty) schedule(s)
        })
      })
      s.off = () => { offChanged(); offProvider() }
      const locks = globalThis.navigator?.locks
      if (!locks) s.writer = true
      else if (!o.isWriter) {
        void locks.request(o.lockName, { signal: s.lockAbort.signal }, async () => {
          if (!active(s)) return
          const held = new Promise<void>(resolve => { s.release = resolve })
          if (!s.initialized) {
            s.writer = true
            if (unmerged(s.code).length) void enqueue(s, () => restore(s))
          }
          else void enqueue(s, async () => {
            await restore(s, true)
            if (active(s)) { s.writer = true; if (state.dirty) schedule(s) }
          })
          await held
          s.writer = false
        }).catch(e => { if (active(s) && !s.lockAbort.signal.aborted) fail(s, e) })
      }
      emit()
      if (!active(s)) return
      s.poll = setInterval(() => {
        if (!o.poll?.whenHidden && globalThis.document?.visibilityState === 'hidden') return
        void enqueue(s, async () => {
          refreshDirty()
          await restore(s)
          if (state.dirty && !s.retry) await save(s)
          if (active(s)) s.collect?.()
        })
      }, pollInterval)
      let found: boolean
      if (o.waitForProvider && !o.waitForProvider()) {
        await s.client.join()
        found = s.client.providers.size > 0
      } else found = await s.client.waitForProvider(20000)
      if (!found) { if (active(s)) update('noProvider') }
      else if (active(s)) await restore(s)
      if (!active(s)) return
      if (!s.client.providers.size) reconnect(s)
    })
  }
  function sharedStateChanged(app: VaultAppState) {
    refreshDirty(); emit()
    if (session && !canWrite(session) && app.scope === state.scope && (app.lastSeq > state.lastSeq || app.lastHash !== state.lastHash)) {
      const s = session
      void enqueue(s, () => restore(s))
    }
  }
  const offChanges = adapter.subscribe(changed)
  const flush = () => { refreshDirty(); if (session && state.dirty) void enqueue(session, () => save(session!)) }
  const online = () => { if (session) { reconnect(session, true); checkHint(session) } }
  const visibility = () => { if (globalThis.document?.visibilityState === 'hidden') flush(); else online() }
  globalThis.document?.addEventListener('visibilitychange', visibility)
  globalThis.window?.addEventListener('pagehide', flush)
  globalThis.window?.addEventListener('online', online)
  return {
    start, getView, changed, persist, sharedStateChanged,
    get state() { return state },
    resetState(next: VaultAppState) { state = next; revision++ },
    get writing() { return writing },
    get closed() { return closed },
    subscribe(cb: (view: VaultView) => void) { listeners.add(cb); return () => { listeners.delete(cb) } },
    saveNow: () => !disposed && session ? enqueue(session, () => save(session!)) : Promise.resolve(),
    restoreNow: () => !disposed && session ? enqueue(session, () => restore(session!, true)) : Promise.resolve(),
    async dispose(configReady?: Promise<void>) {
      if (disposed) return
      disposed = true; offChanges(); listeners.clear()
      globalThis.document?.removeEventListener('visibilitychange', visibility)
      globalThis.window?.removeEventListener('pagehide', flush)
      globalThis.window?.removeEventListener('online', online)
      try {
        if (!configReady) return
        refreshDirty()
        if (!state.dirty || !o.isWriter?.()) return
        const edits = stamp(), snapshot = Promise.resolve(adapter.snapshot())
        void snapshot.catch(() => {})
        const captured = { snapshot, edits }
        const s = session
        if (s) { clearWrites(s); clearTimeout(s.retry); clearTimeout(s.reconnect); clearTimeout(s.hintTimer); clearInterval(s.poll) }
        let timer: Timer
        const deadline = new Promise<void>(resolve => { timer = setTimeout(resolve, 10000) })
        const finalSave = configReady.then(() => {
          const current = session
          if (current) return enqueue(current, async () => {
            refreshDirty()
            if (state.dirty) await save(current, captured)
          })
        })
        try { await Promise.race([deadline, finalSave]) } finally { clearTimeout(timer!) }
      } finally { closed = true; stop() }
    },
  }
}
