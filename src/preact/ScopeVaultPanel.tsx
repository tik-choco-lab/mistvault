import { h } from 'preact'
import { useLayoutEffect, useRef } from 'preact/hooks'
import type { ScopeVault } from '../scopeVault.js'
import type { ScopeVaultPanelElement } from '../elements/index.js'
import '../elements/index.js'

export interface ScopeVaultPanelProps { vault: ScopeVault; locale?: string }
export function ScopeVaultPanel({ vault, locale }: ScopeVaultPanelProps) {
  const ref = useRef<ScopeVaultPanelElement>(null)
  useLayoutEffect(() => { Object.assign(ref.current!, { locale, vault }) })
  return h('mistvault-scope-panel', { ref })
}
