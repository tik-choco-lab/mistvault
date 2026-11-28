import { expect, it, vi } from 'vitest'
import { createScopeVault, createScopeVaultManager, deriveEscrowKeys, derivePartKeys, headHash, utf8 } from '../index.js'
import { app, client, empty, harness, record, schema } from '../testing/regression-helpers.js'
import type { Data } from '../testing/regression-helpers.js'

it('flushes only the pre-disposal snapshot when the manager removes a restored scope', async () => {
  const h = harness()
  const roomId = 'closing-folder'
  const manager = createScopeVaultManager<Data>({
    app, nodeId: 'a', storage: h.storage, transportFor: () => h.provider,
  })
  try {
    manager.sync([{ roomId, adapter: h.adapter, defaultConfig: () => ({ mode: 'custom', room: 'storage-room' }) }])
    await manager.get(roomId)!.saveNow()
    const { slot } = await deriveEscrowKeys(app, roomId)
    expect(h.provider.heads.get(slot)?.seq).toBe(1)

    const before = record('edited just before leaving')
    h.edit(before)
    manager.sync([])
    h.edit(record('already moved to a new scope', 2))

    await vi.waitFor(() => expect(h.provider.heads.get(slot)?.seq).toBe(2))
    const latest = await client(h.provider, 'storage-room').fetchLatestWithKeys(await deriveEscrowKeys(app, roomId))
    expect(JSON.parse(new TextDecoder().decode(latest!.plaintext))).toEqual(before)
  } finally {
    manager.dispose()
  }
})

it('reuses the disposal snapshot for conflict retries and attachment uploads', async () => {
  const h = harness(), roomId = 'closing-folder-conflict', room = 'storage-room'
  const bytes = utf8('attachment')
  const read = vi.fn(async (_id: string) => bytes)
  h.adapter.parts = { list: data => data.files, read, has: async () => true, write: vi.fn() }
  const vault = createScopeVault({ app, roomId, nodeId: 'a', storage: h.storage, adapter: h.adapter,
    transport: h.provider, defaultConfig: () => ({ mode: 'custom', room }) })
  try {
    await vault.saveNow()
    const keys = await deriveEscrowKeys(app, roomId), remote = client(h.provider, room)
    const newer = { ...empty(), records: { other: { at: 1, value: 'peer edit' } } }
    const result = await remote.saveCheckpoint(app, roomId, utf8(JSON.stringify(newer)), {
      schema, seq: 2, parent: await headHash(h.provider.heads.get(keys.slot)!),
    })
    expect(result.type).toBe('ack')
    const before = { ...record('before disposal'), files: [{ id: 'before', size: bytes.length }] }
    const after = { ...record('after disposal', 2), files: [{ id: 'after', size: bytes.length }] }
    h.edit(before)
    const snapshot = vi.spyOn(h.adapter, 'snapshot')
    vault.dispose()
    h.edit(after)
    await vi.waitFor(() => expect(h.provider.leave).toHaveBeenCalledOnce())
    const latest = await remote.fetchLatestWithKeys(keys)
    expect(latest?.head.seq).toBe(3)
    expect(JSON.parse(new TextDecoder().decode(latest!.plaintext))).toEqual({ ...before, records: { ...newer.records, ...before.records } })
    expect(h.box.data).toEqual(after)
    expect(snapshot).toHaveBeenCalledOnce()
    expect(read.mock.calls.every(([id]) => id === 'before')).toBe(true)
    expect(h.provider.heads.has((await derivePartKeys(app, roomId, 'before')).slot)).toBe(true)
    expect(h.provider.heads.has((await derivePartKeys(app, roomId, 'after')).slot)).toBe(false)
  } finally { vault.dispose() }
})
