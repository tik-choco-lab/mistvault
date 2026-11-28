// @vitest-environment node
import { expect, it } from 'vitest'
import { defineMistvaultElements, ScopeVaultPanelElement, VaultPanelElement } from './index.js'

it('can be imported in environments without a DOM or custom element registry', () => {
  expect(typeof customElements).toBe('undefined')
  expect(typeof VaultPanelElement).toBe('function'); expect(typeof ScopeVaultPanelElement).toBe('function')
  expect(() => defineMistvaultElements()).not.toThrow()
})
