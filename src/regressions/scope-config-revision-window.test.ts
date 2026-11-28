import { expect, it } from 'vitest'
import { createScopeVault } from '../index.js'
import { app, harness } from '../testing/regression-helpers.js'

it('keeps local configuration editable when a peer sends an out-of-window revision', () => {
  const h = harness()
  const options = { app, roomId: 'editable-folder', nodeId: 'local', adapter: h.adapter,
    transport: h.provider, storage: h.storage, defaultConfig: () => ({ mode: 'off' as const, room: '' }) }
  const vault = createScopeVault(options)
  try {
    expect(vault.configure('off')).toBe(true)
    vault.receiveConfig({ mode: 'off', room: '', by: 'peer', rev: Number.MAX_SAFE_INTEGER - 1001 }, 'peer')
  } finally {
    vault.dispose()
  }
  const reloaded = createScopeVault(options)
  try {
    expect(reloaded.configure('auto')).toBe(true)
  } finally {
    reloaded.dispose()
  }
})
