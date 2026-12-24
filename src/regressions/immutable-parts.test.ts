import { afterEach, describe, expect, it, vi } from 'vitest'
import { createScopeVault } from '../index.js'
import { uploadParts } from '../parts.js'
import type { PartContext, VaultParts } from '../parts.js'
import { defaultAppState, loadAppState } from '../settings.js'
import { derivePartKeys, sha256, utf8 } from '../core/crypto.js'
import { headHash } from '../core/head.js'
import { app, client, code, empty, harness, MemoryProvider, record, settings } from '../testing/regression-helpers.js'
import type { Data } from '../testing/regression-helpers.js'

const id = 'f:attachment', bytes = utf8('attachment')
const files = [{ id, size: bytes.length }]
const referenced = (value = 'first', at = 1): Data => ({ ...record(value, at), files })
function localParts(immutable?: boolean) {
  const read = vi.fn(async (_id: string): Promise<Uint8Array | null> => bytes)
  const parts: VaultParts<Data> = { list: s => s.files, read, has: async () => true, write: vi.fn(async () => {}),
    ...(immutable === undefined ? {} : { immutable }) }
  return { parts, read }
}
const scopes: { dispose(): void }[] = []
afterEach(() => { for (const v of scopes.splice(0)) v.dispose() })

async function vault(kind: 'personal' | 'scope', immutable?: boolean) {
  const h = harness(), local = localParts(immutable), roomId = 'immutable-scope'
  h.box.data = referenced(); h.adapter.parts = local.parts
  if (kind === 'personal') settings(h.storage)
  const v = kind === 'personal' ? h.start() : createScopeVault({ adapter: h.adapter, storage: h.storage,
    transport: h.provider, app, roomId, nodeId: 'node-a', defaultConfig: () => ({ mode: 'custom', room: 'vault' }) })
  if (kind === 'scope') scopes.push(v)
  await v.saveNow()
  expect(v.getView()).toMatchObject({ status: 'saved', lastSeq: 1, parts: { stored: 1, omitted: 0 } })
  const keys = await derivePartKeys(app, kind === 'personal' ? code : roomId, id)
  return { h, v, keys, read: local.read }
}

describe.each(['personal', 'scope'] as const)('immutable parts in a %s vault', kind => {
  it('does not read recorded parts for main-only or unchanged saves', async () => {
    const { h, v, keys, read } = await vault(kind, true)
    expect(read).toHaveBeenCalledTimes(1)
    read.mockClear(); h.provider.requests.length = 0
    h.edit(referenced('second', 2)); await v.saveNow()
    expect(v.getView().lastSeq).toBe(2)
    // The heads are still checked both before the main PUT and after its ACK.
    const order = h.provider.requests.flatMap(m => m.type === 'escrow_put' ? ['put'] :
      m.type === 'escrow_get' && m.slot === keys.slot ? ['check'] : [])
    expect(order).toEqual(['check', 'put', 'check'])
    await v.saveNow()
    expect(v.getView().lastSeq).toBe(2)
    expect(read).not.toHaveBeenCalled()
    expect(h.provider.heads.get(keys.slot)?.seq).toBe(1)
  })

  it('does not omit a stored part whose local bytes are gone', async () => {
    const { h, v, read } = await vault(kind, true)
    read.mockClear(); read.mockResolvedValue(null)
    h.edit(referenced('second', 2)); await v.saveNow()
    expect(v.getView()).toMatchObject({ lastSeq: 2, parts: { stored: 1, omitted: 0 } })
    expect(read).not.toHaveBeenCalled()
  })

  it('repairs a part deleted during the main PUT', async () => {
    const { h, v, keys, read } = await vault(kind, true), c = client(h.provider)
    read.mockClear()
    let deleted = false
    h.provider.beforePut = async m => {
      if (deleted || m.head.slot === keys.slot) return
      deleted = true
      expect(await c.deleteWithKeys(keys, h.provider.heads.get(keys.slot)!)).toEqual({ type: 'deleted' })
    }
    h.edit(referenced('second', 2)); await v.saveNow()
    expect(deleted).toBe(true); expect(read).toHaveBeenCalledTimes(1)
    expect((await c.fetchLatestWithKeys(keys))?.plaintext).toEqual(bytes)
  })

  it.each([undefined, false])('keeps reading parts when immutable is %s', async immutable => {
    const { h, v, read } = await vault(kind, immutable)
    read.mockClear()
    h.edit(referenced('second', 2)); await v.saveNow()
    expect(read).toHaveBeenCalledTimes(2)
    await v.saveNow()
    expect(read).toHaveBeenCalledTimes(3)
  })
})

describe('immutable part fallbacks', () => {
  async function uploaded(immutable = true) {
    const provider = new MemoryProvider(), c = client(provider), local = localParts(immutable)
    const ctx: PartContext<Data> = { app, code, client: c, state: defaultAppState(), adapter: local.parts,
      active: () => true, persist: vi.fn(), collecting: new Set() }
    await uploadParts(ctx, referenced())
    const keys = await derivePartKeys(app, code, id)
    local.read.mockClear()
    return { provider, c, ctx, keys, read: local.read }
  }
  async function expectStored(t: Awaited<ReturnType<typeof uploaded>>, seq: number) {
    expect(t.read).toHaveBeenCalledTimes(1)
    const head = t.provider.heads.get(t.keys.slot)!
    expect(head.seq).toBe(seq)
    expect((await t.c.fetchLatestWithKeys(t.keys))?.plaintext).toEqual(bytes)
    expect(t.ctx.state.parts[id]).toMatchObject({ seq, hash: await sha256(bytes), headHash: await headHash(head) })
    expect(t.ctx.state.omitted).toEqual([])
    t.read.mockClear(); await uploadParts(t.ctx, referenced())
    expect(t.read).not.toHaveBeenCalled()
  }

  it('restores a missing slot', async () => {
    const t = await uploaded(); t.provider.heads.delete(t.keys.slot)
    await uploadParts(t.ctx, referenced()); await expectStored(t, 1)
  })
  it('restores a deleted slot', async () => {
    const t = await uploaded()
    expect(await t.c.deleteWithKeys(t.keys, t.provider.heads.get(t.keys.slot)!)).toEqual({ type: 'deleted' })
    await uploadParts(t.ctx, referenced()); await expectStored(t, 2)
  })
  it('uploads over a newer generation', async () => {
    const t = await uploaded(), head = t.provider.heads.get(t.keys.slot)!
    const other = await t.c.saveWithKeys(t.keys, utf8('other'), { schema: head.schema, comp: 'none', seq: 2, parent: await headHash(head) })
    expect(other.type).toBe('ack')
    await uploadParts(t.ctx, referenced()); await expectStored(t, 3)
  })
  it('uploads over a different head with the same sequence', async () => {
    const t = await uploaded(); t.provider.heads.delete(t.keys.slot)
    const other = await t.c.saveWithKeys(t.keys, utf8('other'), { schema: 'tc-vault/part/1', comp: 'none', seq: 1, parent: null })
    expect(other.type).toBe('ack')
    await uploadParts(t.ctx, referenced()); await expectStored(t, 2)
  })
  it('uploads a part without a record', async () => {
    const t = await uploaded(); t.ctx.state.parts = {}
    await uploadParts(t.ctx, referenced()); await expectStored(t, 2)
  })
  it('verifies an older record without a head hash and then completes it', async () => {
    const t = await uploaded(), { headHash: _, ...old } = t.ctx.state.parts[id]
    t.ctx.state.parts = { [id]: old }
    await uploadParts(t.ctx, referenced()); await expectStored(t, 1)
  })
  it('advances a part being collected', async () => {
    const t = await uploaded(); t.ctx.collecting!.add(id)
    await uploadParts(t.ctx, referenced()); t.ctx.collecting!.clear(); await expectStored(t, 2)
  })
  it('advances a part whose collection starts during the head check', async () => {
    const t = await uploaded(), get = t.c.getHead.bind(t.c)
    vi.spyOn(t.c, 'getHead').mockImplementationOnce(async slot => { const head = await get(slot); t.ctx.collecting!.add(id); return head })
    await uploadParts(t.ctx, referenced()); t.ctx.collecting!.clear(); await expectStored(t, 2)
  })
  it('still refuses to replace an unknown part schema', async () => {
    const t = await uploaded(), head = t.provider.heads.get(t.keys.slot)!
    const next = await t.c.saveWithKeys(t.keys, bytes, { schema: 'tc-vault/part/2', comp: 'none', seq: 2, parent: await headHash(head) })
    if (next.type !== 'ack') throw new Error('Seed failed')
    // Even a record pointing at that head must not vouch for a format this version cannot read.
    t.ctx.state.parts = { [id]: { seq: next.seq, hash: await sha256(bytes), headHash: next.hash } }
    await expect(uploadParts(t.ctx, referenced())).rejects.toThrow('Unsupported part schema')
    expect(t.provider.heads.get(t.keys.slot)?.seq).toBe(2)
  })
  it('omits missing slots without local bytes and parts over the size limit', async () => {
    const t = await uploaded(); t.provider.heads.delete(t.keys.slot); t.read.mockResolvedValue(null)
    await uploadParts(t.ctx, referenced())
    expect(t.ctx.state.omitted).toEqual([id])
    const big = await uploaded(); big.ctx.adapter.maxBytes = bytes.length - 1
    await uploadParts(big.ctx, referenced())
    expect(big.ctx.state.omitted).toEqual([id]); expect(big.read).not.toHaveBeenCalled()
  })
})

it('uploads changed bytes under the same ID without the declaration', async () => {
  const h = harness(), local = localParts(); settings(h.storage)
  h.box.data = { ...empty(), files }; h.adapter.parts = local.parts
  const v = h.start(); await v.saveNow()
  const changed = utf8('ATTACHMENT'); local.read.mockResolvedValue(changed)
  await v.saveNow()
  const keys = await derivePartKeys(app, code, id)
  expect((await client(h.provider).fetchLatestWithKeys(keys))?.plaintext).toEqual(changed)
  expect(loadAppState(app, h.storage).parts[id].seq).toBe(2)
})
