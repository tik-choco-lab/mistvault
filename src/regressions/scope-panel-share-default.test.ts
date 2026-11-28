// @vitest-environment happy-dom
import { h as element, render } from 'preact'
import { act } from 'preact/test-utils'
import { expect, it, vi } from 'vitest'
import { createScopeVault } from '../index.js'
import { ScopeVaultPanel } from '../preact/index.js'
import { app, harness } from '../testing/regression-helpers.js'

it('allows a user to share the current personal escrow default from the scope settings', () => {
  const h = harness(), root = document.createElement('div')
  const vault = createScopeVault({ app, roomId: 'shared-folder', nodeId: 'local', adapter: h.adapter,
    transport: h.provider, storage: h.storage, defaultConfig: () => ({ mode: 'custom', room: 'personal-escrow-room' }) })
  const broadcast = vi.fn()
  const off = vault.onConfig(broadcast)
  document.body.append(root)
  try {
    act(() => { render(element(ScopeVaultPanel, { vault, locale: 'en' }), root) })
    const apply = [...root.querySelectorAll('button')].find(button => button.textContent === 'Apply')!
    expect(vault.getView().config.by).toBe('')
    act(() => { apply.click() })
    expect(broadcast).toHaveBeenCalledExactlyOnceWith({ mode: 'custom', room: 'personal-escrow-room', rev: 1, by: 'local' })
  } finally {
    act(() => { render(null, root) })
    root.remove()
    off()
    vault.dispose()
  }
})
