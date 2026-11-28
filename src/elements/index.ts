import { VaultPanelElement } from './VaultPanelElement.js'
import { ScopeVaultPanelElement } from './ScopeVaultPanelElement.js'
import type { PendingHandledResult } from './VaultPanelElement.js'

export { VaultPanelElement, ScopeVaultPanelElement }
export type { PendingHandledResult }

declare global {
  interface HTMLElementTagNameMap {
    'mistvault-panel': VaultPanelElement
    'mistvault-scope-panel': ScopeVaultPanelElement
  }
  interface HTMLElementEventMap {
    'mistvault-pending-handled': CustomEvent<PendingHandledResult>
  }
}

export function defineMistvaultElements() {
  if (typeof customElements === 'undefined' || typeof HTMLElement === 'undefined') return
  if (!customElements.get('mistvault-panel')) customElements.define('mistvault-panel', VaultPanelElement)
  if (!customElements.get('mistvault-scope-panel')) customElements.define('mistvault-scope-panel', ScopeVaultPanelElement)
}
defineMistvaultElements()
