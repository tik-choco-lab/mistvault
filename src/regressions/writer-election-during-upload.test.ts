import { expect, it } from 'vitest'
import { createScopeVault } from '../index.js'
import { app, harness, record } from '../testing/regression-helpers.js'

it('does not publish the checkpoint after losing election while uploading its blob', async () => {
  const h = harness()
  let writer = true
  const vault = createScopeVault({
    app, roomId: 'handoff-folder', nodeId: 'a', storage: h.storage, adapter: h.adapter, transport: h.provider,
    defaultConfig: () => ({ mode: 'custom', room: 'storage-room' }), isWriter: () => writer,
  })
  try {
    await vault.restoreNow()
    h.edit(record('edited by the old writer'))
    const upload = h.provider.storageAdd.getMockImplementation()!
    h.provider.storageAdd.mockImplementationOnce(async (name, bytes) => {
      writer = false
      return upload(name, bytes)
    })

    await vault.saveNow()
    expect(h.provider.storageAdd).toHaveBeenCalledTimes(1)
    expect(h.provider.requests.filter(message => message.type === 'escrow_put')).toHaveLength(0)
  } finally {
    vault.dispose()
  }
})
