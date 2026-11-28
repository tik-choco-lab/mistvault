import { expect, it, vi } from 'vitest'
import { createScopeVault, deriveEscrowKeys, derivePartKeys, utf8 } from '../index.js'
import { app, empty, harness, record } from '../testing/regression-helpers.js'

it('does not delete attachment slots after the scope loses its writer election', async () => {
  const h = harness(), roomId = 'folder-with-detached-file', id = 'f:attachment', bytes = utf8('saved attachment')
  h.box.data = { ...empty(), files: [{ id, size: bytes.length }] }
  h.adapter.parts = { list: data => data.files, read: async () => bytes, has: async () => true, write: async () => {} }
  let writer = true
  const vault = createScopeVault({ app, roomId, nodeId: 'a', adapter: h.adapter, transport: h.provider,
    storage: h.storage, isWriter: () => writer, partGcGraceMs: 0,
    defaultConfig: () => ({ mode: 'custom', room: 'storage-room' }) })
  const off = vault.subscribe(view => {
    // GC persists the pending deletion before signing and dispatching it.
    if (view.lastSeq === 2 && view.parts.stored === 0) writer = false
  })
  try {
    await vault.saveNow()
    const part = await derivePartKeys(app, roomId, id)
    expect(h.provider.heads.has(part.slot)).toBe(true)
    h.edit(empty())
    await vault.saveNow()
    await vi.waitFor(() => expect(writer).toBe(false))
    expect(h.provider.requests.filter(message => message.type === 'escrow_delete')).toHaveLength(0)
    expect(h.provider.heads.has(part.slot)).toBe(true)
  } finally {
    off()
    vault.dispose()
  }
})

it('uploads a queued scope checkpoint while a background part deletion is stalled', async () => {
  let held = false
  vi.stubGlobal('navigator', { locks: { async request(_name: string, _options: unknown, run: (lock: object | null) => Promise<void>) {
    if (held) return run(null)
    held = true
    try { await run({}) } finally { held = false }
  } } })
  const h = harness(), roomId = 'folder-with-stalled-delete', id = 'f:attachment', bytes = utf8('attachment')
  h.box.data = { ...empty(), files: [{ id, size: bytes.length }] }
  h.adapter.parts = { list: data => data.files, read: async () => bytes, has: async () => true, write: async () => {} }
  const vault = createScopeVault({ app, roomId, nodeId: 'a', adapter: h.adapter, transport: h.provider,
    storage: h.storage, partGcGraceMs: 0, defaultConfig: () => ({ mode: 'custom', room: 'storage-room' }) })
  const answer = h.provider.answer.bind(h.provider)
  h.provider.answer = async (room, message) => {
    if (message.type === 'escrow_delete') await new Promise<void>(() => {})
    await answer(room, message)
  }
  try {
    await vault.saveNow()
    h.edit(empty())
    const removing = vault.saveNow()
    await vi.waitFor(() => expect(h.provider.requests.some(m => m.type === 'escrow_delete')).toBe(true))
    h.edit({ ...record('saved during deletion'), files: [{ id, size: bytes.length }] })
    await vault.saveNow()
    await removing
    const { slot } = await deriveEscrowKeys(app, roomId)
    expect(h.provider.heads.get(slot)?.seq).toBe(3)
    expect(h.provider.heads.get((await derivePartKeys(app, roomId, id)).slot)?.seq).toBe(2)
    expect(vault.getView().lastSeq).toBe(3)
    expect(held).toBe(false)
  } finally { vault.dispose() }
})
