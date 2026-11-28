import { expect, it, vi } from 'vitest'
import { createScopeVaultManager, deriveEscrowKeys } from '../index.js'
import { app, harness, record } from '../testing/regression-helpers.js'
import type { Data } from '../testing/regression-helpers.js'

it('flushes the last edit when the manager removes a restored scope', async () => {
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

    h.edit(record('edited just before leaving'))
    manager.sync([])

    await vi.waitFor(() => expect(h.provider.heads.get(slot)?.seq).toBe(2))
  } finally {
    manager.dispose()
  }
})
