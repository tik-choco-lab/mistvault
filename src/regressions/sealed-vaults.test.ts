import { expect, it, vi } from 'vitest'
import { deriveAutoRoom, deriveEscrowKeys, derivePartKeys, utf8 } from '../core/crypto.js'
import type { EscrowKeys } from '../core/crypto.js'
import { headHash, stableStringify } from '../core/head.js'
import type { EscrowHead } from '../core/head.js'
import { encodeEscrowMessage, parseEscrowMessage } from '../core/protocol.js'
import type { CheckHeads } from '../index.js'
import { PART_SCHEMA } from '../parts.js'
import { app, client, code, empty, harness, MemoryProvider, otherCode, ready, record, schema } from '../testing/regression-helpers.js'
import type { Data } from '../testing/regression-helpers.js'

const room = await deriveAutoRoom('tc-vault', otherCode)
const oldKeys = await deriveEscrowKeys(app, otherCode), keys = await deriveEscrowKeys(app, code)
const previous = [{ code: otherCode, sealed: true }]
/** Writes the next generation, as any device that knows the code can, and returns its head. */
async function put(provider: MemoryProvider, to: EscrowKeys, bytes: Uint8Array, type = schema): Promise<EscrowHead> {
  const head = provider.heads.get(to.slot)
  const result = await client(provider, 'elsewhere').saveWithKeys(to, bytes, { schema: type, comp: 'none', seq: (head?.seq ?? 0) + 1, parent: head ? await headHash(head) : null })
  expect(result.type).toBe('ack')
  return provider.heads.get(to.slot)!
}
const store = (provider: MemoryProvider, data: Data) => put(provider, oldKeys, utf8(stableStringify(data)))
/** A root that fixed these heads and holds no others. */
const root = (heads: Record<string, string>) => vi.fn<CheckHeads>(async (_room, slots) => slots.map(slot => ({ slot, head: heads[slot] ?? null })))
type Vault = ReturnType<ReturnType<typeof harness>['start']>
const failed = (v: Vault) => vi.waitFor(() => expect(v.getView().status).toBe('error'), { timeout: 10000 })
function open(h: ReturnType<typeof harness>, checkHeads?: CheckHeads, list: { code: string; sealed?: boolean }[] = previous) {
  const v = h.start(h.provider, { checkHeads })
  expect(v.importCode(code, { previous: list })).toBe(true); v.enable()
  return v
}
async function unconfirmed(h: ReturnType<typeof harness>, v: Vault) {
  await failed(v)
  expect(v.getView().previousPending).toBe(1)
  expect(h.box.data).toEqual(empty()); expect(h.provider.heads.has(keys.slot)).toBe(false)
}

it('merges a sealed vault whose head matches the trusted record', async () => {
  const h = harness(), check = root({ [oldKeys.slot]: await headHash(await store(h.provider, record('old'))) })
  const v = open(h, check); await ready(v); await v.saveNow()
  expect(check.mock.calls).toEqual([[room, [oldKeys.slot]]])
  expect(h.box.data).toEqual(record('old')); expect(v.getView().previousPending).toBeUndefined()
  expect(h.provider.heads.has(keys.slot)).toBe(true)
})

it('leaves a validly signed but different head unconfirmed until the fixed one is available', async () => {
  const h = harness(), fixed = await store(h.provider, record('old'))
  const forged = await store(h.provider, record('written after removal', 9))
  const v = open(h, root({ [oldKeys.slot]: await headHash(fixed) }))
  await unconfirmed(h, v)
  h.provider.heads.delete(forged.slot); await v.restoreNow(); await unconfirmed(h, v)
  h.provider.heads.set(fixed.slot, fixed); await v.saveNow()
  expect(h.box.data).toEqual(record('old')); expect(v.getView().previousPending).toBeUndefined()
}, 20000)

it('finds the fixed head although another provider answers with a different one', async () => {
  const h = harness(), fixed = await store(h.provider, record('old'))
  await store(h.provider, record('written after removal', 9))
  const send = h.provider.send.bind(h.provider)
  vi.spyOn(h.provider, 'send').mockImplementation((r, to, bytes) => {
    const message = parseEscrowMessage(bytes)!
    const reply = (m: Parameters<typeof encodeEscrowMessage>[0]) => { for (const cb of h.provider.messages.get(r) ?? []) cb('root', encodeEscrowMessage(m)) }
    if (to !== 'root') send(r, to, bytes)
    if (r !== room) return
    if (message.type === 'escrow_hello') setTimeout(() => reply({ v: 1, type: 'escrow_provider', version: 1, maxBlob: 1 << 20 }), 50)
    if (to === 'root' && message.type === 'escrow_get') reply({ v: 1, type: 'escrow_head', id: message.id, slot: message.slot, head: fixed })
  })
  const v = open(h, root({ [oldKeys.slot]: await headHash(fixed) })); await ready(v)
  expect(h.box.data).toEqual(record('old')); expect(v.getView().previousPending).toBeUndefined()
})

const hash = 'a'.repeat(64)
it.each<[string, CheckHeads | undefined]>([
  ['there is no trusted record', undefined],
  ['it never answers', () => new Promise(() => {})],
  ['it fails', async () => { throw new Error('offline') }],
  ['it returns nothing', async () => null],
  ['it leaves the slot out', async () => [{ slot: '0'.repeat(32), head: null }]],
  ['the answer has no head', async (_room, slots) => [{ slot: slots[0] } as never]],
  ['the hash is malformed', async (_room, slots) => [{ slot: slots[0], head: hash.toUpperCase() }]],
  ['the answer contradicts itself', async (_room, slots) => [{ slot: slots[0], head: null }, { slot: slots[0], head: hash }]],
])('does not use a sealed vault when %s', async (_name, check) => {
  const real = setTimeout
  vi.spyOn(globalThis, 'setTimeout').mockImplementation(((cb: () => void, ms?: number) => real(cb, ms === 20000 ? 200 : ms)) as typeof setTimeout)
  const h = harness(); await store(h.provider, record('old'))
  const v = open(h, check); await unconfirmed(h, v); await v.saveNow(); await unconfirmed(h, v)
})

it('confirms an empty sealed vault from null alone, whatever providers hold', async () => {
  const h = harness(); await store(h.provider, record('written after removal'))
  const v = open(h, root({})); await ready(v)
  expect(h.box.data).toEqual(empty()); expect(v.getView().previousPending).toBeUndefined()
  expect(h.provider.join).not.toHaveBeenCalledWith(room)
  await v.saveNow()
  expect(v.getView().moved).toBeUndefined()
})

it('checks attachments of a sealed vault too', async () => {
  const h = harness(), files = new Map<string, Uint8Array>(), bytes = utf8('file')
  const [kept, unknown] = await Promise.all(['kept', 'unknown'].map(id => derivePartKeys(app, otherCode, id)))
  const main = await store(h.provider, { ...record('old'), files: [{ id: 'kept', size: 4 }, { id: 'unknown', size: 4 }] })
  const fixed = await put(h.provider, kept, bytes, PART_SCHEMA)
  await put(h.provider, kept, utf8('evil'), PART_SCHEMA); await put(h.provider, unknown, utf8('evil'), PART_SCHEMA)
  h.adapter.parts = { list: s => s.files, read: async id => files.get(id) ?? null, has: async id => files.has(id), write: async (id, b) => { files.set(id, b) } }
  const check = root({ [main.slot]: await headHash(main), [kept.slot]: await headHash(fixed) })
  const v = open(h, check); await failed(v)
  expect(v.getView().previousPending).toBe(1); expect(files.size).toBe(0); expect(h.provider.heads.has(keys.slot)).toBe(false)
  expect(v.getView().moved).toBeUndefined()
  expect(check).toHaveBeenCalledWith(room, [kept.slot, unknown.slot])
  h.provider.heads.set(kept.slot, fixed); await v.saveNow()
  expect(v.getView().moved).toEqual([{ room, slot: main.slot }, { room, slot: kept.slot }])
  expect([...files]).toEqual([['kept', bytes]]); expect(v.getView().previousPending).toBeUndefined()
}, 20000)

it('keeps the mark across restarts and repeated entries, and rejects a malformed one', async () => {
  const h = harness(); await store(h.provider, record('old'))
  expect(h.start().importCode(code, { previous: [{ code: otherCode, sealed: 'yes' as never }] })).toBe(false)
  const v = open(h, undefined, [...previous, { code: otherCode, sealed: false }]); await unconfirmed(h, v); v.dispose()
  await unconfirmed(h, h.start())
})

it('does not reuse moved slots from an unsealed import when the source becomes sealed', async () => {
  const h = harness(); await store(h.provider, record('old'))
  const v = open(h, undefined, [{ code: otherCode }]); await ready(v); await v.saveNow()
  expect(v.getView().moved).toEqual([{ room, slot: oldKeys.slot }])
  v.importCode(code, { previous })
  await failed(v)
  expect(v.getView().previousPending).toBe(1)
  expect(v.getView().moved).toBeUndefined()
})

it('reports a retried attachment after another device advances the main head', async () => {
  const h = harness(), bytes = utf8('dummy'), id = 'kept'
  const source = await derivePartKeys(app, otherCode, id), destination = await derivePartKeys(app, code, id)
  const files = [{ id, size: bytes.length }]
  const main = await store(h.provider, { ...record('old'), files })
  const part = await put(h.provider, source, bytes, PART_SCHEMA)
  const check = root({ [main.slot]: await headHash(main), [part.slot]: await headHash(part) })
  const movedMain = { room, slot: main.slot }, movedPart = { room, slot: part.slot }
  let file: Uint8Array | null = null
  h.adapter.parts = { list: s => s.files, read: async () => file, has: async () => !!file, write: async (_, b) => { file = b } }

  h.provider.quota.add(destination.slot)
  const v = open(h, check); await ready(v); await v.saveNow()
  expect(v.getView().moved).toEqual([movedMain])
  expect(h.provider.heads.has(destination.slot)).toBe(false)
  v.dispose()

  const updated = { ...record('new', 2), files }
  const next = await put(h.provider, keys, utf8(stableStringify(updated)))
  const retry = h.start(); await ready(retry); await retry.saveNow()
  expect(h.box.data).toEqual(updated)
  expect(retry.getView().parts.omitted).toBe(1)
  expect(retry.getView().moved).toEqual([movedMain])
  h.provider.quota.delete(destination.slot)
  await retry.saveNow()
  expect(h.provider.heads.has(destination.slot)).toBe(true)
  expect(h.provider.heads.get(keys.slot)).toEqual(next)
  expect(retry.getView().moved).toEqual([movedMain, movedPart])
  retry.dispose()
  expect(h.start().getView().moved).toEqual([movedMain, movedPart])
}, 15000)
