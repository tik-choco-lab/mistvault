// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { render } from 'preact'
import { act } from 'preact/test-utils'
import { createScopeVault } from '../scopeVault.js'
import { createVault } from '../controller.js'
import { ScopeVaultPanel, VaultPanel } from './index.js'
import { app, harness } from '../testing/regression-helpers.js'

const root = document.createElement('div')
beforeEach(() => { document.body.append(root) })
const controllers: { dispose(): void }[] = []
afterEach(() => {
  act(() => { render(null, root) })
  root.remove()
  for (const v of controllers.splice(0)) v.dispose()
})
function button(label: string) {
  const found = [...root.querySelectorAll('button')].find(el => el.textContent === label)
  if (!found) throw new Error('Missing button ' + label)
  return found
}

it('validates custom rooms, copies the effective room and follows changes from another participant', async () => {
  const h = harness()
  const vault = createScopeVault({ app, adapter: h.adapter, transport: h.provider, storage: h.storage,
    roomId: 'private-scope-id', nodeId: 'node', defaultConfig: () => ({ mode: 'off', room: '' }) })
  controllers.push(vault)
  const copy = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue()
  const save = vi.spyOn(vault, 'saveNow').mockResolvedValue()
  const restore = vi.spyOn(vault, 'restoreNow').mockResolvedValue()
  act(() => { render(<ScopeVaultPanel vault={vault} locale="en" />, root) })
  expect(button('Save now').disabled).toBe(true)
  const select = root.querySelector('select')!
  act(() => { select.value = 'custom'; select.dispatchEvent(new Event('change', { bubbles: true })) })
  const input = root.querySelector('input')!
  function fill(value: string) {
    act(() => { input.value = value; input.dispatchEvent(new Event('input', { bubbles: true })) })
  }
  fill('bad room'); expect(button('Apply').disabled).toBe(true)
  fill('provider-room'); act(() => { button('Apply').click() })
  expect(vault.getView().config.room).toBe('provider-room')
  expect(root.textContent).toContain('Storage → Escrow')
  await act(async () => { button('Copy').click() })
  expect(copy).toHaveBeenCalledWith('provider-room')
  act(() => { button('Save now').click(); button('Restore now').click() })
  expect(save).toHaveBeenCalledOnce(); expect(restore).toHaveBeenCalledOnce()
  act(() => { vault.receiveConfig({ mode: 'off', room: '', rev: 10, by: 'peer' }, 'peer') })
  expect(select.value).toBe('off')
  expect(root.textContent).toContain('Vault is off')
  expect(root.innerHTML).not.toContain('private-scope-id')
})

it('lists distinct additional rooms and copies them even when the personal vault is off', async () => {
  const h = harness()
  const vault = createVault({ adapter: h.adapter, storage: h.storage, transport: h.provider })
  controllers.push(vault)
  const copy = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue()
  act(() => { render(<VaultPanel controller={vault} locale="en" extraRooms={['a', 'b', 'a', '']} />, root) })
  expect([...root.querySelectorAll('li')].map(li => li.textContent)).toEqual(['a', 'b'])
  await act(async () => { button('Copy all rooms').click() })
  expect(copy).toHaveBeenCalledExactlyOnceWith('a\nb')
})
