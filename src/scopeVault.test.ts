import { afterEach, expect, it, vi } from 'vitest'
import { createScopeVault, createScopeVaultManager, defaultScopeConfig, deriveAutoRoom, deriveEscrowKeys, derivePartKeys,
  parseScopeInviteParam, scopeInviteParam, sha256, utf8, saveSettings, defaultSettings } from './index.js'
import type { ScopeConfig, ScopeVaultOptions } from './index.js'
import { scopeStateKey } from './scopeKey.js'
import { app, client, code, empty, harness, memoryStorage, MemoryProvider, record, schema } from './testing/regression-helpers.js'
import type { Data } from './testing/regression-helpers.js'

const resources: { dispose(): void }[] = []
afterEach(() => { for (const item of resources.splice(0)) item.dispose() })
const custom = () => ({ mode: 'custom' as const, room: 'storage-room' })
const off = () => ({ mode: 'off' as const, room: '' })
function scope(roomId: string, h = harness(), options: Partial<ScopeVaultOptions<Data>> = {}) {
  const v = createScopeVault({ adapter: h.adapter, storage: h.storage, transport: h.provider, app, roomId,
    nodeId: 'node-a', defaultConfig: custom, ...options })
  resources.push(v)
  return v
}
async function putRemote(provider: MemoryProvider, roomId: string, data: Data) {
  const result = await client(provider, custom().room).saveCheckpoint(app, roomId, utf8(JSON.stringify(data)),
    { schema, seq: 1, parent: null })
  expect(result.type).toBe('ack')
}

it.each([false, true])('honors hidden polling for a scope vault (managed: %s)', async managed => {
  vi.stubGlobal('document', Object.assign(new EventTarget(), { visibilityState: 'hidden' })); vi.useFakeTimers()
  const h = harness(), roomId = 'hidden-poll', poll = { intervalMs: 2500, whenHidden: true }
  const manager = managed ? createScopeVaultManager<Data>({ app, nodeId: 'node-a', storage: h.storage,
    transportFor: () => h.provider, poll }) : undefined
  if (manager) { resources.push(manager); manager.sync([{ roomId, adapter: h.adapter, defaultConfig: custom }]) }
  const v = manager ? manager.get(roomId)! : scope(roomId, h, { poll })
  await v.saveNow(); h.provider.requests.length = 0
  await vi.advanceTimersByTimeAsync(2499)
  expect(h.provider.requests).toHaveLength(0)
  await vi.advanceTimersByTimeAsync(1)
  expect(h.provider.requests.map(m => m.type)).toEqual(['escrow_get'])
})

it('isolates both checkpoints and identically named parts in a shared provider room', async () => {
  const provider = new MemoryProvider(), storage = memoryStorage()
  const reader = client(provider, custom().room)
  const scopes = ['folder-A', 'folder-B'].map(roomId => {
    const h = harness(provider, storage), bytes = utf8(roomId)
    h.box.data = { ...record(roomId), files: [{ id: 'cover', size: bytes.length }] }
    h.adapter.parts = { list: s => s.files, read: async () => bytes, has: async () => true, write: vi.fn() }
    return { roomId, v: scope(roomId, h) }
  })
  await Promise.all(scopes.map(({ v }) => v.saveNow()))
  expect(provider.heads.size).toBe(4)
  for (const { roomId, v } of scopes) {
    const main = await reader.fetchLatestWithKeys(await deriveEscrowKeys(app, roomId))
    const part = await reader.fetchLatestWithKeys(await derivePartKeys(app, roomId, 'cover'))
    expect(JSON.parse(new TextDecoder().decode(main!.plaintext)).records.item.value).toBe(roomId)
    expect(new TextDecoder().decode(part!.plaintext)).toBe(roomId)
    expect(v.getView()).toMatchObject({ lastSeq: 1, providerSeen: true, parts: { stored: 1 } })
    const restored = harness(provider)
    const write = vi.fn()
    restored.adapter.parts = { list: s => s.files, read: async () => null, has: async () => false, write }
    await scope(roomId, restored).restoreNow()
    expect(restored.box.data.records.item.value).toBe(roomId)
    expect(write).toHaveBeenCalledWith('cover', utf8(roomId))
  }
})

it('restores and merges the remote checkpoint before the first manual save', async () => {
  const h = harness()
  await putRemote(h.provider, 'joined', { ...empty(), records: { remote: { at: 1, value: 'remote' } } })
  h.provider.requests.length = 0
  h.edit(record('local', 2))
  const v = scope('joined', h)
  await v.saveNow()
  const messages = h.provider.requests.map(m => m.type)
  expect(messages).toContain('escrow_get')
  expect(messages.indexOf('escrow_put')).toBeGreaterThan(messages.indexOf('escrow_get'))
  expect(Object.keys(h.box.data.records).sort()).toEqual(['item', 'remote'])
  expect(v.getView().lastSeq).toBe(2)
})

it('retains dirty edits as a follower and gates attachment repairs as well as main saves', async () => {
  const h = harness(), bytes = utf8('local file')
  h.box.data = { ...empty(), files: [{ id: 'cover', size: bytes.length }] }
  h.adapter.parts = { list: data => data.files, read: async () => bytes, has: async () => true, write: vi.fn() }
  let writer = false
  const v = scope('election', h, { isWriter: () => writer })
  await v.saveNow()
  v.changed(); await v.restoreNow(); await v.saveNow()
  expect(h.provider.heads.size).toBe(0)
  expect(JSON.parse(h.storage.getItem(scopeStateKey(app, 'election'))!).dirty).toBe(true)
  writer = true
  await v.saveNow()
  expect(h.provider.heads.size).toBe(2)
  expect(v.getView()).toMatchObject({ lastSeq: 1, parts: { stored: 1 } })
  expect(JSON.parse(h.storage.getItem(scopeStateKey(app, 'election'))!).dirty).toBe(false)
})

it('converges concurrent config edits by revision then author and ignores repeated or malformed messages', () => {
  const a = scope('cfg', harness(), { defaultConfig: off })
  const b = scope('cfg', harness(), { defaultConfig: off, nodeId: 'node-b' })
  const updates = vi.fn(), unsubscribe = a.onConfig(updates)
  a.configure('custom', 'left'); b.configure('custom', 'right')
  expect(a.getView().config.rev).toBe(b.getView().config.rev)
  const older = a.getView().config, winner = b.getView().config
  expect(a.receiveConfig(winner, 'relay')).toBe(true)
  expect(b.receiveConfig(older, 'relay')).toBe(false)
  expect(a.receiveConfig(winner, 'node-b')).toBe(false)
  expect(a.getView().config).toEqual(winner)
  expect(updates.mock.calls.map(([cfg]) => cfg)).toEqual([older, winner])
  for (const invalid of [null, {}, { ...winner, mode: 'bad' }, { ...winner, room: 'bad room' },
    { ...winner, mode: 'auto' }, { ...winner, rev: -1 }, { ...winner, rev: Number.MAX_SAFE_INTEGER }, { ...winner, by: '' }]) {
    expect(a.receiveConfig(invalid, 'relay')).toBe(false)
  }
  expect(a.configure('custom', 'cfg')).toBe(false)
  unsubscribe()
  expect(a.configure('off')).toBe(true)
  expect(a.getView().config.rev).toBeGreaterThan(winner.rev)
  expect(updates).toHaveBeenCalledTimes(2)
})

it('prefers a shared revision-zero config over a provisional default and retains it across reloads', () => {
  const h = harness(), v = scope('first-hello', h, { nodeId: 'z', defaultConfig: off })
  const cfg: ScopeConfig = { mode: 'custom', room: 'host-room', rev: 0, by: 'a' }
  expect(v.receiveConfig(cfg, 'host')).toBe(true)
  v.dispose()
  const fallback = vi.fn(custom), reloaded = scope('first-hello', h, { defaultConfig: fallback })
  expect(fallback).not.toHaveBeenCalled()
  expect(reloaded.getView().config).toEqual(cfg)
  expect(reloaded.receiveConfig(cfg, 'relay')).toBe(false)
})

it('accepts the edge of the peer revision window and advances the window after adoption', () => {
  const v = scope('revision-window', harness(), { defaultConfig: off })
  const config = { ...off(), by: 'peer', rev: 1000 }
  expect(v.receiveConfig(config, 'peer')).toBe(true)
  expect(v.receiveConfig({ ...config, rev: 2001 }, 'peer')).toBe(false)
  expect(v.receiveConfig({ ...config, rev: 2000 }, 'peer')).toBe(true)
  expect(v.configure('auto')).toBe(true)
  expect(v.getView().config.rev).toBe(2001)
})

it('accepts a high first authored config on a fresh scope but still bounds later advances', () => {
  const v = scope('fresh-revision', harness(), { defaultConfig: off })
  const config = { ...off(), by: 'peer', rev: 50000 }
  expect(v.getView().config.by).toBe('')
  expect(v.receiveConfig({ ...config, rev: Number.MAX_SAFE_INTEGER - 1000 }, 'peer')).toBe(false)
  expect(v.receiveConfig(config, 'peer')).toBe(true)
  expect(v.receiveConfig({ ...config, rev: 51001 }, 'peer')).toBe(false)
  expect(v.receiveConfig({ ...config, rev: 51000 }, 'peer')).toBe(true)
})

it('can edit and share a persisted configuration at the previous revision ceiling', () => {
  const h = harness(), roomId = 'legacy-clock', rev = Number.MAX_SAFE_INTEGER - 1001
  h.storage.setItem(scopeStateKey(app, roomId), JSON.stringify({ cfg: { ...off(), rev, by: 'peer' }, sharedConfig: true }))
  const v = scope(roomId, h)
  expect(v.getView().config).toMatchObject({ ...off(), by: 'peer' })
  expect(v.configure('auto')).toBe(true)
  const peer = scope(roomId, harness(), { defaultConfig: off, nodeId: 'b' })
  expect(peer.receiveConfig(v.getView().config, 'node-a')).toBe(true)
  expect(peer.getView().config).toEqual(v.getView().config)
})

it('preserves immediate peer config when a personal default is still resolving', async () => {
  let resolve!: (value: ReturnType<typeof custom>) => void
  const v = scope('race', harness(), { defaultConfig: () => new Promise(done => { resolve = done }) })
  const save = v.saveNow(), cfg: ScopeConfig = { mode: 'off', room: '', rev: 3, by: 'peer' }
  expect(v.receiveConfig(cfg, 'peer')).toBe(true)
  await save; resolve(custom()); await Promise.resolve()
  expect(v.getView()).toMatchObject({ config: cfg, status: 'off', lastSeq: 0 })
})

it('shares a resolved default only after someone explicitly configures it', async () => {
  const a = scope('local-default', harness(), { defaultConfig: async () => custom() })
  const b = scope('local-default', harness(), { defaultConfig: off, nodeId: 'node-b' })
  const announced = vi.fn()
  a.onConfig(announced)
  await a.saveNow()
  const local = a.getView().config
  expect(announced).not.toHaveBeenCalled()
  expect(b.receiveConfig(JSON.parse(JSON.stringify(local)), 'node-a')).toBe(false)
  expect(b.getView().config.mode).toBe('off')
  expect(a.configure(local.mode, local.room)).toBe(true)
  const explicit = a.getView().config
  expect(announced).toHaveBeenCalledExactlyOnceWith(explicit)
  expect(b.receiveConfig(explicit, 'relay')).toBe(true)
  expect(b.getView().config).toEqual(explicit)
  await b.saveNow()
})

it('waits for the default and broadcasts it once across concurrent materialization calls', async () => {
  const h = harness()
  let resolve!: (value: ReturnType<typeof off>) => void
  const v = scope('materialize-once', h, { defaultConfig: () => new Promise(done => { resolve = done }) })
  const announced = vi.fn()
  v.onConfig(announced)

  const first = v.materializeDefault(), second = v.materializeDefault()
  expect(announced).not.toHaveBeenCalled()
  resolve(off())
  expect(await Promise.all([first, second])).toEqual([true, false])
  const explicit = v.getView().config
  expect(explicit).toEqual({ ...off(), rev: 1, by: 'node-a' })
  expect(announced).toHaveBeenCalledExactlyOnceWith(explicit)

  v.dispose()
  const reopened = scope('materialize-once', h)
  expect(reopened.getView().config).toEqual(explicit)
  expect(await reopened.materializeDefault()).toBe(false)
})

it('keeps an explicit config selected while the default is resolving', async () => {
  let resolve!: (value: ReturnType<typeof custom>) => void
  const v = scope('materialize-configured', harness(), { defaultConfig: () => new Promise(done => { resolve = done }) })
  const announced = vi.fn()
  v.onConfig(announced)

  const pending = v.materializeDefault()
  expect(v.configure('off')).toBe(true)
  resolve(custom())
  expect(await pending).toBe(false)
  expect(v.getView().config).toMatchObject({ ...off(), by: 'node-a' })
  expect(announced).toHaveBeenCalledExactlyOnceWith(v.getView().config)
})

it('keeps the creator’s explicit config when a peer’s default resolves later', async () => {
  let resolve!: (value: ReturnType<typeof custom>) => void
  const creator = scope('materialize-peer', harness(), { defaultConfig: off })
  const peer = scope('materialize-peer', harness(), {
    nodeId: 'node-z', defaultConfig: () => new Promise(done => { resolve = done }),
  })
  const announced = vi.fn()
  peer.onConfig(announced)
  creator.onConfig(cfg => peer.receiveConfig(cfg, 'node-a'))

  const pending = peer.materializeDefault()
  expect(await creator.materializeDefault()).toBe(true)
  const explicit = creator.getView().config
  expect(peer.getView().config).toEqual(explicit)
  resolve(custom())
  expect(await pending).toBe(false)
  expect(await peer.materializeDefault()).toBe(false)
  expect(peer.getView().config).toEqual(explicit)
  expect(announced).toHaveBeenCalledExactlyOnceWith(explicit)
})

it('keeps attachment and main edits pending when the election changes during part upload', async () => {
  const h = harness()
  let writer = true
  h.adapter.parts = { list: data => data.files, read: async () => Uint8Array.of(1), has: async () => true, write: vi.fn() }
  const v = scope('part-election', h, { isWriter: () => writer })
  await v.restoreNow()
  h.edit({ ...record('with attachment'), files: [{ id: 'cover', size: 1 }] })
  const upload = h.provider.storageAdd.getMockImplementation()!
  h.provider.storageAdd.mockImplementationOnce((name, bytes) => { writer = false; return upload(name, bytes) })
  await v.saveNow()
  expect(h.provider.requests.filter(m => m.type === 'escrow_put')).toHaveLength(0)
  expect(JSON.parse(h.storage.getItem(scopeStateKey(app, 'part-election'))!).dirty).toBe(true)
  writer = true
  await v.saveNow()
  expect(h.provider.heads.size).toBe(2)
})

it('finishes a dirty scope whose default resolves during disposal', async () => {
  const h = harness()
  let resolve!: (cfg: ReturnType<typeof custom>) => void
  const v = scope('deferred-disposal', h, { defaultConfig: () => new Promise(done => { resolve = done }) })
  h.edit(record('before room derivation'))
  v.dispose()
  expect(h.provider.join).not.toHaveBeenCalled()
  resolve(custom())
  await vi.waitFor(() => expect(h.provider.leave).toHaveBeenCalledOnce())
  const latest = await client(h.provider, custom().room).fetchLatestWithKeys(await deriveEscrowKeys(app, 'deferred-disposal'))
  expect(JSON.parse(new TextDecoder().decode(latest!.plaintext))).toEqual(record('before room derivation'))
})

it('releases the transport and browser lock at the disposal deadline even if the adapter stalls', async () => {
  let held = false
  vi.stubGlobal('navigator', { locks: { async request(_name: string, _options: unknown, run: (lock: object) => Promise<void>) {
    held = true
    try { await run({}) } finally { held = false }
  } } })
  const h = harness(), v = scope('bounded-disposal', h)
  await v.saveNow()
  vi.useFakeTimers()
  h.edit(record('pending edit'))
  let resume!: (data: Data) => void
  const stalled = new Promise<Data>(resolve => { resume = resolve })
  h.adapter.snapshot = vi.fn(() => stalled)
  try {
    v.dispose()
    await vi.waitFor(() => expect(h.adapter.snapshot).toHaveBeenCalledOnce())
    await vi.waitFor(() => expect(held).toBe(true))
    await vi.advanceTimersByTimeAsync(10000)
    expect(held).toBe(false)
    expect(h.provider.leave).toHaveBeenCalledExactlyOnceWith(custom().room)
    expect(JSON.parse(h.storage.getItem(scopeStateKey(app, 'bounded-disposal'))!).dirty).toBe(true)
  } finally { resume(h.box.data) }
  await vi.advanceTimersByTimeAsync(0)
  expect(h.provider.requests.filter(m => m.type === 'escrow_put')).toHaveLength(1)
})

it('keeps a removed follower from flushing through a missing manager entry', async () => {
  const h = harness(), roomId = 'removed-follower'
  const manager = createScopeVaultManager<Data>({ app, nodeId: 'node-a', storage: h.storage, transportFor: () => h.provider })
  resources.push(manager)
  const item = { roomId, adapter: h.adapter, defaultConfig: custom }
  manager.sync([item])
  await manager.get(roomId)!.saveNow()
  manager.sync([{ ...item, isWriter: () => false }])
  h.edit(record('follower edit'))
  manager.sync([])
  expect(h.provider.leave).toHaveBeenCalledExactlyOnceWith(custom().room)
  expect(JSON.parse(h.storage.getItem(scopeStateKey(app, roomId))!).dirty).toBe(true)
  expect(h.provider.requests.filter(m => m.type === 'escrow_put')).toHaveLength(1)
})

it('resets the watermark, timestamps and part inventory immediately when switching destination', async () => {
  const p = new MemoryProvider(), other = new MemoryProvider(), h = harness(p)
  h.box.data.files = [{ id: 'part', size: 1 }]
  h.adapter.parts = { list: d => d.files, read: async () => Uint8Array.of(1), has: async () => true, write: vi.fn() }
  let provider = p
  const v = scope('switch', h, { transport: () => provider })
  await v.saveNow()
  expect(v.getView()).toMatchObject({ lastSeq: 1, parts: { stored: 1 } })
  await putRemote(other, 'switch', record('new room'))
  provider = other; v.configure('custom', 'second')
  expect(v.getView()).toMatchObject({ lastSeq: 0, savedAt: 0, parts: { stored: 0 } })
  await v.saveNow()
  expect(h.box.data.records.item.value).toBe('new room')
  expect(v.getView().lastSeq).toBe(2)
  v.configure('off')
  expect(v.getView()).toMatchObject({ status: 'off', lastSeq: 0 })
})

it('hashes storage and lock names with the first 128 bits of SHA-256, including multiblock UTF-8 inputs', async () => {
  const locks = { request: vi.fn(async (name: string, _options: unknown, held: (lock: object) => Promise<void>) => { await held({ name }) }) }
  vi.stubGlobal('navigator', { locks })
  for (const id of ['brief', 'x'.repeat(55 - app.length), '📚'.repeat(40)]) {
    const h = harness(), v = scope(id, h)
    await v.saveNow()
    const expected = 'tc-vault:scope:' + app + ':' + (await sha256(utf8(app + '\n' + id))).slice(0, 32) + ':v1'
    expect(h.storage.key(0)).toBe(expected)
    expect(locks.request.mock.calls.some(([name]) => name === expected)).toBe(true)
    expect(JSON.parse(h.storage.getItem(expected)!)).toMatchObject({ cfg: v.getView().config, providerSeen: true })
  }
})

it('uses the personal provider room as a default without exposing the personal code', async () => {
  const storage = memoryStorage()
  expect(await defaultScopeConfig(storage)).toEqual({ mode: 'auto', room: '' })
  saveSettings({ ...defaultSettings(), code, mode: 'auto' }, storage)
  expect(await defaultScopeConfig(storage)).toEqual({ mode: 'custom', room: await deriveAutoRoom('tc-vault', code) })
  saveSettings({ ...defaultSettings(), code, ...custom() }, storage)
  expect(await defaultScopeConfig(storage)).toEqual(custom())
  saveSettings({ ...defaultSettings(), code, mode: 'off' }, storage)
  expect(await defaultScopeConfig(storage)).toEqual({ mode: 'auto', room: '' })
})

it('saves a follower edit after promotion using the eight-second trailing timer', async () => {
  let writer = false
  const h = harness(), v = scope('trailing', h, { isWriter: () => writer })
  await v.restoreNow()
  vi.useFakeTimers()
  h.edit(record('before promotion'))
  await vi.advanceTimersByTimeAsync(6000)
  writer = true; h.box.data = record('after promotion', 2); v.changed()
  await vi.advanceTimersByTimeAsync(7999)
  expect(h.provider.heads.size).toBe(0)
  await vi.advanceTimersByTimeAsync(1)
  await vi.waitFor(() => expect(v.getView().lastSeq).toBe(1))
  expect(h.provider.requests.filter(m => m.type === 'escrow_put')).toHaveLength(1)
})

it('lets the elected tab write when the first tab to open the scope is a follower', async () => {
  const p = new MemoryProvider(), storage = memoryStorage(), box = { data: empty() }
  const a = harness(p, storage, box), b = harness(p, storage, box)
  let leader = 'b'
  const follower = scope('shared-tab', a, { nodeId: 'a', isWriter: () => leader === 'a' })
  await follower.restoreNow()
  const writer = scope('shared-tab', b, { nodeId: 'b', isWriter: () => leader === 'b' })
  a.edit(record('first')); await writer.saveNow()
  expect(writer.getView().lastSeq).toBe(1)
  leader = 'a'; b.edit(record('second', 2))
  await writer.saveNow(); await follower.saveNow()
  expect(follower.getView().lastSeq).toBe(2)
  expect(p.requests.filter(m => m.type === 'escrow_put')).toHaveLength(2)
})

it('reuses the previous writer’s part inventory after merging its checkpoint', async () => {
  const provider = new MemoryProvider(), storage = memoryStorage(), roomId = 'handoff-with-parts'
  const first = harness(provider, storage), second = harness(provider, storage)
  let leader = 'a'
  for (const h of [first, second]) {
    h.adapter.parts = { list: data => data.files, read: async () => Uint8Array.of(1), has: async () => true, write: vi.fn() }
  }
  const follower = scope(roomId, second, { nodeId: 'b', isWriter: () => leader === 'b' })
  await follower.restoreNow()
  const writer = scope(roomId, first, { nodeId: 'a', isWriter: () => leader === 'a' })
  first.edit({ ...record('with attachment'), files: [{ id: 'cover', size: 1 }] })
  await writer.saveNow()
  await follower.restoreNow()
  expect(follower.getView().parts.stored).toBe(1)
  leader = 'b'
  second.edit({ ...record('new writer', 2), files: second.box.data.files })
  await follower.saveNow()
  const part = await derivePartKeys(app, roomId, 'cover')
  expect(provider.heads.get(part.slot)?.seq).toBe(1)
})

it('encodes and validates the optional invite parameter', () => {
  expect(scopeInviteParam({ mode: 'auto', room: '' })).toBe('auto')
  expect(parseScopeInviteParam(null)).toBeNull()
  expect(parseScopeInviteParam('auto')).toEqual({ mode: 'auto', room: '' })
  for (const setting of [{ mode: 'auto' as const, room: '' }, custom(), off()]) expect(parseScopeInviteParam(scopeInviteParam(setting))).toEqual(setting)
  expect(parseScopeInviteParam('')).toEqual(off())
  expect(parseScopeInviteParam('bad room')).toBeNull()
})

it('releases an unseen automatic room immediately and waits up to 20 seconds on subsequent starts', async () => {
  const h = harness(), automatic = () => ({ mode: 'auto' as const, room: '' })
  h.provider.online = false
  const v = scope('discovery', h, { defaultConfig: automatic })
  await v.saveNow()
  expect(v.getView()).toMatchObject({ status: 'noProvider', room: await deriveAutoRoom(app, 'discovery'), providerSeen: false })
  h.provider.online = true; h.provider.advertise(); await v.saveNow()
  expect(v.getView().providerSeen).toBe(true)
  v.dispose(); h.provider.online = false; vi.useFakeTimers()
  const reload = scope('discovery', h)
  await vi.waitFor(() => expect(h.provider.join).toHaveBeenCalledTimes(2))
  await vi.advanceTimersByTimeAsync(19000)
  expect(reload.getView().status).toBe('searching')
  await vi.advanceTimersByTimeAsync(1000)
  expect(reload.getView().status).toBe('noProvider')
  h.provider.online = true
  await vi.advanceTimersByTimeAsync(5000); await reload.saveNow()
  expect(h.provider.join).toHaveBeenCalledTimes(3)
})

it('shares a single joined transport per room and releases it after the last scope leaves', async () => {
  const provider = new MemoryProvider(), other = new MemoryProvider()
  const transportFor = vi.fn((room: string) => room === 'second' ? other : provider)
  const manager = createScopeVaultManager<Data>({ app, nodeId: 'worker', storage: memoryStorage(), transportFor })
  resources.push(manager)
  const items = ['one', 'two'].map(roomId => ({ roomId, adapter: harness().adapter, defaultConfig: custom }))
  const changes = vi.fn(), offChanges = manager.subscribe(changes)
  manager.sync(items)
  const [a, b] = items.map(({ roomId }) => manager.get(roomId)!)
  await Promise.all([a.saveNow(), b.saveNow()])
  expect(transportFor.mock.calls).toEqual([['storage-room']])
  expect(provider.join).toHaveBeenCalledTimes(1)
  expect(manager.rooms()).toEqual(['storage-room'])
  manager.sync(items)
  expect(manager.get('one')).toBe(a)
  a.configure('custom', 'second'); await a.saveNow()
  expect(manager.rooms()).toEqual(['second', 'storage-room'])
  expect(provider.leave).not.toHaveBeenCalled()
  manager.sync(items.slice(1))
  expect(manager.get('one')).toBeUndefined()
  expect(other.leave).toHaveBeenCalledExactlyOnceWith('second')
  b.changed(); await b.saveNow()
  expect(b.getView().lastSeq).toBe(2)
  offChanges(); changes.mockClear()
  b.configure('off')
  expect(changes).not.toHaveBeenCalled()
  expect(provider.leave).toHaveBeenCalledExactlyOnceWith('storage-room')
  expect(manager.rooms()).toEqual([])
})
