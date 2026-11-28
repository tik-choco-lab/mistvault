import { expect, it } from 'vitest'
import { createScopeVault, derivePartKeys, utf8 } from '../index.js'
import { app, empty, harness } from '../testing/regression-helpers.js'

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
    expect(writer).toBe(false)
    expect(h.provider.requests.filter(message => message.type === 'escrow_delete')).toHaveLength(0)
    expect(h.provider.heads.has(part.slot)).toBe(true)
  } finally {
    off()
    vault.dispose()
  }
})
