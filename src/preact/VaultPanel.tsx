import { h } from 'preact'
import { useLayoutEffect, useRef } from 'preact/hooks'
import type { VaultPanelController } from '../remote.js'
import type { VaultPanelElement } from '../elements/index.js'
import '../elements/index.js'

export interface VaultPanelProps {
  controller: VaultPanelController
  locale?: string
  appName?: string
  extraRooms?: string[]
  /** Time before a revealed code is hidden (default 30000 ms). */
  revealTimeoutMs?: number
  /** A device-link code consumed by the application before the panel was mounted. */
  pendingCode?: string | null
  /** Called after a supplied pending code is imported or dismissed. Clear pendingCode in the caller. */
  onPendingHandled?: (result: 'imported' | 'cancelled') => void
}

export function VaultPanel({ controller, locale, appName, pendingCode, onPendingHandled, extraRooms, revealTimeoutMs }: VaultPanelProps) {
  const ref = useRef<VaultPanelElement>(null)
  useLayoutEffect(() => {
    const panel = ref.current!
    const handled = (e: CustomEvent<'imported' | 'cancelled'>) => onPendingHandled?.(e.detail)
    panel.addEventListener('mistvault-pending-handled', handled)
    Object.assign(panel, { locale, appName, pendingCode, extraRooms, revealTimeoutMs, controller })
    return () => panel.removeEventListener('mistvault-pending-handled', handled)
  })
  return h('mistvault-panel', { ref })
}
