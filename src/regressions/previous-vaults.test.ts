import { expect, it, vi } from 'vitest'
import { deriveAutoRoom, deriveEscrowKeys, derivePartKeys, utf8 } from '../core/crypto.js'
import { headHash, stableStringify } from '../core/head.js'
import { PART_SCHEMA } from '../parts.js'
import { connectVaultController, exposeVaultController } from '../remote.js'
import type { VaultChannel } from '../remote.js'
import { app, client, code, empty, harness, MemoryProvider, otherCode, ready, record, schema, settings } from '../testing/regression-helpers.js'
import type { Data } from '../testing/regression-helpers.js'

const oldRoom = await deriveAutoRoom('tc-vault', otherCode), third = 'tcv1-cccccccccccccccccccccccccq'
const oldKeys = await deriveEscrowKeys(app, otherCode), keys = await deriveEscrowKeys(app, code)
const previous = [{ code: otherCode }]
async function store(provider: MemoryProvider, vault: string, data: Data, room = 'elsewhere') {
  const result = await client(provider, room).saveWithKeys(await deriveEscrowKeys(app, vault), utf8(stableStringify(data)), { schema, seq: 1, parent: null, comp: 'none' })
  expect(result.type).toBe('ack')
}
const puts = (provider: MemoryProvider) => provider.requests.filter(m => m.type === 'escrow_put').length
/** Silences the provider in one room only, as if nobody hosted it. */
function silence(provider: MemoryProvider, room: string) {
  const send = provider.send.bind(provider), blocked = { on: true }
  const spy = vi.spyOn(provider, 'send').mockImplementation((r, to, bytes) => { if (!blocked.on || r !== room) send(r, to, bytes) })
  return { blocked, spy }
}
const failed = (v: ReturnType<ReturnType<typeof harness>['start']>) =>
  vi.waitFor(() => expect(v.getView().status).toBe('error'), { timeout: 5000 })
/** Providers are only looked for in the old room, so the wait can be cut short without slowing the test. */
function shortWait() {
  const real = setTimeout
  vi.spyOn(globalThis, 'setTimeout').mockImplementation(((cb: () => void, ms?: number) => real(cb, ms === 20000 ? 200 : ms)) as typeof setTimeout)
}

it('shows and saves the old data when an app is first opened after a code change', async () => {
  const h = harness(); await store(h.provider, otherCode, record('old'))
  const before = structuredClone([...h.provider.heads.values()][0])
  const v = h.start(), seen: string[] = []
  v.subscribe(view => { if (view.previousPending) seen.push(view.status) })
  expect(v.importCode(code, { previous })).toBe(true); v.enable()
  await ready(v); await v.saveNow()
  expect(h.box.data).toEqual(record('old'))
  expect(seen).not.toContain('upToDate'); expect(seen).not.toContain('restored')
  expect(v.getView().previousPending).toBeUndefined()
  const saved = await client(h.provider, 'elsewhere').fetchLatestWithKeys(keys)
  expect(JSON.parse(new TextDecoder().decode(saved!.plaintext))).toEqual(record('old'))
  expect(h.provider.heads.get(oldKeys.slot)).toEqual(before)
  expect(h.provider.leave).toHaveBeenCalledWith(oldRoom)
})

it('writes nothing until an unreachable previous vault is confirmed', async () => {
  shortWait()
  const h = harness(), { blocked } = silence(h.provider, oldRoom)
  await store(h.provider, otherCode, record('old')); h.provider.requests.length = 0
  h.box.data = { ...empty(), records: { mine: { at: 1, value: 'local' } } }
  const v = h.start(); v.importCode(code, { previous }); v.enable()
  await failed(v)
  expect(v.getView()).toMatchObject({ previousPending: 1, error: expect.stringContaining('previous vault') })
  await v.saveNow()
  expect(v.getView().moved).toBeUndefined()
  expect(puts(h.provider)).toBe(0); expect(h.provider.heads.has(keys.slot)).toBe(false)
  blocked.on = false
  await v.saveNow()
  expect(v.getView().previousPending).toBeUndefined()
  expect(h.provider.heads.has(keys.slot)).toBe(true)
  expect(Object.keys(h.box.data.records).sort()).toEqual(['item', 'mine'])
})

it('does not treat an unreadable previous vault as empty', async () => {
  const h = harness(); await store(h.provider, otherCode, record('old'))
  const cid = h.provider.heads.get(oldKeys.slot)!.cid, bytes = h.provider.blobs.get(cid)!
  h.provider.blobs.delete(cid)
  const v = h.start(); v.importCode(code, { previous }); v.enable(); await failed(v)
  expect(v.getView().previousPending).toBe(1); expect(h.provider.heads.has(keys.slot)).toBe(false)
  h.provider.blobs.set(cid, bytes); await v.saveNow()
  expect(h.box.data).toEqual(record('old')); expect(v.getView().previousPending).toBeUndefined()
})

it('confirms an empty previous vault and reads each one only once, also after a restart or room change', async () => {
  const h = harness(); await store(h.provider, third, record('older'), 'custom-room')
  const v = h.start(); v.importCode(code, { previous: [...previous, { code: third, room: 'custom-room' }] }); v.enable()
  await ready(v); await v.saveNow()
  expect(h.box.data).toEqual(record('older'))
  expect(v.getView().moved).toEqual([{ room: 'custom-room', slot: (await deriveEscrowKeys(app, third)).slot }])
  const old = new Set([oldKeys.slot, (await deriveEscrowKeys(app, third)).slot])
  const reads = () => h.provider.requests.filter(m => m.type === 'escrow_get' && old.has(m.slot)).length
  const count = reads(); expect(count).toBeGreaterThanOrEqual(2)
  v.configure('custom', 'vault'); await ready(v)
  expect(v.getView().moved).toBeUndefined()
  await v.saveNow()
  expect(v.getView().moved).toEqual([{ room: 'custom-room', slot: (await deriveEscrowKeys(app, third)).slot }])
  v.dispose()
  const again = h.start(); await ready(again); await again.restoreNow()
  expect(reads()).toBe(count)
})

it('lets each app on the origin merge its own data', async () => {
  const h = harness(); await store(h.provider, otherCode, record('old'))
  const other = harness(h.provider, h.storage); other.adapter.app = 'tc-other'
  const first = other.start(); first.importCode(code, { previous }); first.enable(); await ready(first)
  expect(first.getView().previousPending).toBeUndefined()
  const v = h.start(); await ready(v)
  expect(h.box.data).toEqual(record('old')); expect(other.box.data).toEqual(empty())
})

it('pauses a running vault when a list is added for the current code, and an empty list gives up', async () => {
  shortWait()
  const h = harness(); settings(h.storage); const v = h.start(); await ready(v); await v.saveNow()
  silence(h.provider, oldRoom)
  expect(v.importCode(code)).toBe(true); expect(v.getView().previousPending).toBeUndefined()
  expect(v.importCode(code, { previous })).toBe(true); expect(v.getView().previousPending).toBe(1)
  await failed(v)
  const count = puts(h.provider); h.edit(record('new')); await v.saveNow()
  expect(puts(h.provider)).toBe(count)
  expect(v.importCode(code, { previous: [] })).toBe(true); await ready(v); await v.saveNow()
  expect(puts(h.provider)).toBe(count + 1)
})

it('keeps using the current room when a previous vault was in it', async () => {
  const h = harness(); settings(h.storage); await store(h.provider, otherCode, record('old'), 'vault')
  const v = h.start(); v.importCode(code, { previous: [{ code: otherCode, room: 'vault' }] }); await ready(v)
  expect(h.box.data).toEqual(record('old'))
  h.edit(record('new', 2)); await v.saveNow(); expect(v.getView().status).toBe('saved')
})

it('copies attachments before finishing, and skips ones the previous vault never had', async () => {
  const h = harness(), files = new Map<string, Uint8Array>(), bytes = utf8('file')
  const data: Data = { ...record('old'), files: [{ id: 'kept', size: bytes.length }, { id: 'omitted', size: 1 }] }
  await store(h.provider, otherCode, data)
  const part = await derivePartKeys(app, otherCode, 'kept')
  await client(h.provider, 'elsewhere').saveWithKeys(part, bytes, { schema: PART_SCHEMA, seq: 1, parent: null, comp: 'none' })
  const cid = h.provider.heads.get(part.slot)!.cid, blob = h.provider.blobs.get(cid)!, before = await headHash(h.provider.heads.get(part.slot)!)
  h.provider.blobs.delete(cid)
  h.adapter.parts = { list: s => s.files, read: async id => files.get(id) ?? null, has: async id => files.has(id), write: async (id, b) => { files.set(id, b) } }
  const v = h.start(); v.importCode(code, { previous }); v.enable(); await failed(v)
  expect(h.provider.heads.has(keys.slot)).toBe(false)
  h.provider.quota.add(keys.slot)
  h.provider.blobs.set(cid, blob); await v.saveNow()
  expect(h.provider.heads.has((await derivePartKeys(app, code, 'kept')).slot)).toBe(true)
  expect(v.getView().moved).toBeUndefined()
  h.provider.quota.clear(); await v.saveNow()
  expect(files.get('kept')).toEqual(bytes); expect(v.getView().previousPending).toBeUndefined()
  expect(h.provider.heads.has((await derivePartKeys(app, code, 'kept')).slot)).toBe(true)
  expect(await headHash(h.provider.heads.get(part.slot)!)).toBe(before)
  expect(v.getView().moved).toEqual([{ room: oldRoom, slot: oldKeys.slot }, { room: oldRoom, slot: part.slot }])
}, 15000)

it('rejects invalid lists without switching codes, and ignores the current code and repeats', () => {
  const h = harness(), v = h.start()
  for (const bad of [[{ code: 'nope' }], [{ code: otherCode, room: 'no spaces' }], 'text', [otherCode]])
    expect(v.importCode(code, { previous: bad as never })).toBe(false)
  expect(v.getView().hasCode).toBe(false)
  expect(v.importCode(code, { previous: [...previous, ...previous, { code }] })).toBe(true)
  expect(v.getView().previousPending).toBe(1)
  // A plain switch, as an older version would do, leaves the list behind.
  expect(v.importCode(third)).toBe(true); expect(v.getView().previousPending).toBeUndefined()
})

it('passes the list, pending count and acknowledged slots through a remote controller', async () => {
  const h = harness(), v = h.start(), ends = [new Set<(m: unknown) => void>(), new Set<(m: unknown) => void>()]
  const channel = (own: number): VaultChannel => ({ send: m => { for (const cb of ends[1 - own]) cb(structuredClone(m)) },
    onMessage: cb => { ends[own].add(cb); return () => { ends[own].delete(cb) } } })
  await store(h.provider, otherCode, record('old'))
  const stop = exposeVaultController(v, channel(0)), proxy = connectVaultController(channel(1))
  expect(await proxy.importCode(code, { previous })).toBe(true)
  await vi.waitFor(() => expect(proxy.getView?.()?.previousPending).toBe(1))
  v.enable(); await ready(v)
  expect(proxy.getView?.()?.moved).toBeUndefined()
  await proxy.saveNow()
  await vi.waitFor(() => expect(proxy.getView?.()?.moved).toEqual([{ room: oldRoom, slot: oldKeys.slot }]))
  proxy.dispose(); stop()
})

it('leaves the merge to the tab that holds the write lock', async () => {
  let grant!: () => void
  const locks = { request: vi.fn(async (_name: string, _o: unknown, cb: (lock: object) => Promise<void>) => {
    await new Promise<void>(resolve => { grant = resolve }); return cb({}) }) }
  vi.stubGlobal('navigator', { locks })
  const h = harness(); await store(h.provider, otherCode, record('old'))
  const v = h.start(); v.importCode(code, { previous }); v.enable()
  await vi.waitFor(() => expect(v.getView().status).toBe('restoring'), { timeout: 5000 })
  await new Promise(resolve => setTimeout(resolve, 50))
  expect(v.getView()).toMatchObject({ status: 'restoring', previousPending: 1 }); expect(h.box.data).toEqual(empty())
  grant(); await ready(v)
  expect(h.box.data).toEqual(record('old'))
})

it.each(['save', 'restore'])('retains candidates until main ack and reports omitted parts after retry via %s', async method => {
  const h = harness(), bytes = utf8('dummy'), id = 'kept'
  const source = await derivePartKeys(app, otherCode, id), destination = await derivePartKeys(app, code, id)
  const main = { room: oldRoom, slot: oldKeys.slot }, part = { room: oldRoom, slot: source.slot }
  await store(h.provider, otherCode, { ...record('old'), files: [{ id, size: bytes.length }] })
  await client(h.provider).saveWithKeys(source, bytes, { schema: PART_SCHEMA, seq: 1, parent: null, comp: 'none' })
  let file: Uint8Array | null = null
  h.adapter.parts = { list: s => s.files, read: async () => file, has: async () => !!file, write: async (_, b) => { file = b } }
  h.provider.quota.add(destination.slot); h.provider.quota.add(keys.slot)
  const v = h.start(), seen: unknown[] = []
  v.subscribe(view => { if (view.moved) seen.push(view.moved) })
  v.importCode(code, { previous }); v.enable(); await ready(v)
  expect(v.getView().previousPending).toBeUndefined()
  expect(v.getView().moved).toBeUndefined()
  await v.saveNow()
  expect(v.getView().status).toBe('error')
  expect(seen).toEqual([])
  v.dispose()

  h.provider.quota.delete(keys.slot)
  const again = h.start(); await ready(again)
  expect(again.getView().moved).toBeUndefined()
  await again.saveNow()
  expect(again.getView().moved).toEqual([main])
  again.dispose()

  if (method === 'restore') h.provider.quota.clear()
  const retry = h.start(); await ready(retry)
  if (method === 'save') {
    expect(retry.getView().moved).toEqual([main])
    h.provider.quota.clear()
    file = utf8('other')
    await retry.saveNow()
    expect(retry.getView().moved).toEqual([main])
    file = bytes
    await retry.saveNow()
  } else await vi.waitFor(() => expect(retry.getView().moved).toHaveLength(2))
  expect(retry.getView().moved).toEqual([main, part])
  retry.dispose()

  const restored = h.start()
  expect(restored.getView().moved).toEqual([main, part])
  restored.importCode(third)
  expect(restored.getView().moved).toBeUndefined()
}, 15000)
