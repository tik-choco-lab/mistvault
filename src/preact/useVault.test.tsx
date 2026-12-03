// @vitest-environment happy-dom
import { expect, it, vi } from 'vitest'
import { render } from 'preact'
import { act } from 'preact/test-utils'
import { useVault } from './useVault.js'
import type { VaultView } from '../controller.js'
import type { VaultPanelController } from '../remote.js'

const view: VaultView = { mode: 'off', room: '', autoRoom: '', hasCode: false, appEnabled: true,
  status: 'off', savedAt: 0, restoredAt: 0, lastSeq: 0, parts: { stored: 0, pending: 0, omitted: 0 } }
function source(initial?: VaultView) {
  let subscriber: ((view: VaultView) => void) | undefined
  const off = vi.fn()
  const controller: VaultPanelController = {
    subscribe(cb) { subscriber = cb; if (initial) cb(initial); return off },
    enable() {}, disable() {}, setAppEnabled() {}, configure: () => true, importCode: () => true,
    revealCode: () => null, saveNow: async () => {}, restoreNow: async () => {},
  }
  return { controller, off, push(next: VaultView) { subscriber?.(next) } }
}

it('supports missing getView and a synchronous first push, and ignores replaced subscriptions', () => {
  const root = document.createElement('div')
  const first = source(), second = source({ ...view, status: 'saved' })
  function Panel({ controller }: { controller: VaultPanelController }) {
    return <p>{useVault(controller)?.status ?? 'loading'}</p>
  }
  try {
    act(() => render(<Panel controller={first.controller} />, root))
    expect(root.textContent).toBe('loading')
    act(() => first.push({ ...view, status: 'searching' }))
    expect(root.textContent).toBe('searching')
    act(() => render(<Panel controller={second.controller} />, root))
    expect(first.off).toHaveBeenCalledOnce(); expect(root.textContent).toBe('saved')
    act(() => first.push({ ...view, status: 'error' }))
    expect(root.textContent).toBe('saved')
  } finally { act(() => render(null, root)) }
  expect(second.off).toHaveBeenCalledOnce()
})
