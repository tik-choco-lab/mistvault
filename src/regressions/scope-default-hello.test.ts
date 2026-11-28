import { expect, it } from 'vitest'
import { createScopeVault, defaultScopeConfig, defaultSettings, saveSettings } from '../index.js'
import { app, code, harness } from '../testing/regression-helpers.js'

it('keeps the personal escrow room when two joining devices exchange hello during initialization', async () => {
  const devices = ['a', 'b'].map(nodeId => {
    const h = harness()
    saveSettings({ ...defaultSettings(), code, mode: 'auto' }, h.storage)
    return createScopeVault({
      app, roomId: 'shared-folder', nodeId, storage: h.storage, adapter: h.adapter, transport: h.provider,
      defaultConfig: () => defaultScopeConfig(h.storage),
    })
  })
  const [a, b] = devices
  try {
    const helloA = a.getView().config
    const helloB = b.getView().config
    a.receiveConfig(helloB, 'b')
    b.receiveConfig(helloA, 'a')

    await Promise.all(devices.map(vault => vault.restoreNow()))
    expect(devices.map(vault => vault.getView().config.mode)).toEqual(['custom', 'custom'])
  } finally {
    for (const vault of devices) vault.dispose()
  }
})
