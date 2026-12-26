// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest'
import { defineMistvaultElements, ScopeVaultPanelElement, VaultPanelElement } from './index.js'
import type { VaultController, VaultView } from '../controller.js'
import type { VaultPanelController } from '../remote.js'
import type { ScopeVault, ScopeVaultView } from '../scopeVault.js'
import { messages } from '../i18n.js'

const code = 'tcv1-aaaaaaaaaaaaaaaaaaaaaaaaaa'
function source<V>(initial: V) {
  let view = initial
  const subscribers = new Set<(view: V) => void>()
  const unsubscribe = vi.fn((cb: (view: V) => void) => { subscribers.delete(cb) })
  return { getView: () => view, subscribe: vi.fn((cb: (view: V) => void) => { subscribers.add(cb); return () => unsubscribe(cb) }),
    subscribers, unsubscribe, update(next: Partial<V>) { view = { ...view, ...next }; for (const cb of subscribers) cb(view) } }
}
function controller(overrides: Partial<VaultView> = {}) {
  const state = source<VaultView>({ mode: 'auto', appEnabled: true, room: 'room-a', autoRoom: 'room-a', hasCode: true,
    status: 'saved', savedAt: Date.now(), restoredAt: 0, lastSeq: 1, parts: { stored: 1, pending: 0, omitted: 0 }, ...overrides })
  return { ...state, enable: vi.fn(), disable: vi.fn(), setAppEnabled: vi.fn(), configure: vi.fn(() => true),
    importCode: vi.fn(() => true), revealCode: vi.fn(() => code), saveNow: vi.fn(async () => {}), restoreNow: vi.fn(async () => {}), dispose: vi.fn() } satisfies VaultController & typeof state
}
function scope(overrides: Partial<ScopeVaultView> = {}) {
  const state = source<ScopeVaultView>({ mode: 'off', room: '', autoRoom: '', status: 'off', savedAt: 0, restoredAt: 0, lastSeq: 0,
    parts: { stored: 0, pending: 0, omitted: 0 }, config: { mode: 'off', room: '', rev: 0, by: '' }, providerSeen: false, ...overrides })
  return { ...state, configure: vi.fn(() => true), materializeDefault: vi.fn(async () => true), receiveConfig: vi.fn(() => true),
    onConfig: vi.fn(() => () => {}), changed: vi.fn(), saveNow: vi.fn(async () => {}), restoreNow: vi.fn(async () => {}), dispose: vi.fn() } satisfies ScopeVault & typeof state
}
function button(root: ParentNode, label: string) {
  const found = [...root.querySelectorAll('button')].find(b => b.textContent === label)
  if (!found) throw new Error('Missing button ' + label)
  return found
}
afterEach(() => { document.body.replaceChildren(); history.replaceState(null, '', '/'); vi.useRealTimers(); vi.restoreAllMocks() })

function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: unknown) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}
function asyncController(overrides: Partial<VaultView> = {}) {
  const sync = controller(overrides)
  const { getView: _, ...rest } = sync
  return { ...rest, enable: vi.fn(async () => {}), disable: vi.fn(async () => {}), setAppEnabled: vi.fn(async (_: boolean) => {}),
    configure: vi.fn(async () => true), importCode: vi.fn(async () => true),
    revealCode: vi.fn(async (): Promise<string | null> => code) } satisfies VaultPanelController
}
async function flush() { for (let i = 0; i < 5; i++) await Promise.resolve() }

it('loads a bridged controller, reveals only on demand, and hides the code after 30 seconds', async () => {
  vi.useFakeTimers()
  const panel = document.createElement('mistvault-panel'), vault = asyncController()
  panel.controller = vault; panel.locale = 'en'; document.body.append(panel)
  expect(panel.textContent).toBe(messages.en.loading)
  expect(panel.querySelector('button')).toBeNull()
  vault.update({})
  const details = panel.querySelector('details')!
  details.open = true
  const field = details.querySelector<HTMLInputElement>('.mv-code')!
  const pending = deferred<string | null>()
  vault.revealCode.mockReturnValueOnce(pending.promise)
  expect(vault.revealCode).not.toHaveBeenCalled()
  button(details, 'Reveal').click()
  expect(button(details, 'Reveal').disabled).toBe(true)
  expect(field.type).toBe('password'); expect(field.value).not.toBe(code)
  pending.resolve(code); await flush()
  expect(field.type).toBe('text'); expect(field.value).toBe(code)
  vault.update({ savedAt: 2 })
  expect(vault.revealCode).toHaveBeenCalledOnce()
  await vi.advanceTimersByTimeAsync(29999)
  expect(field.value).toBe(code)
  await vi.advanceTimersByTimeAsync(1)
  expect(field.type).toBe('password'); expect(field.value).not.toBe(code)
  const clipboard = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue()
  button(details, 'Copy').click(); await flush()
  expect(clipboard).toHaveBeenLastCalledWith(code)
  button(details, 'Copy link for another device').click(); await flush()
  expect(clipboard).toHaveBeenLastCalledWith(expect.stringContaining('#tc-vault=' + code))
  expect(vault.revealCode).toHaveBeenCalledTimes(3)
})

it('does not retain delayed reveals after a disclosure closes, a room changes, or a binding ends', async () => {
  const panel = document.createElement('mistvault-panel'), vault = asyncController()
  panel.controller = vault; panel.locale = 'en'; document.body.append(panel); vault.update({})
  const details = panel.querySelector('details')!, field = details.querySelector<HTMLInputElement>('.mv-code')!
  const start = () => {
    details.open = true
    const pending = deferred<string | null>(); vault.revealCode.mockReturnValueOnce(pending.promise)
    button(details, 'Reveal').click()
    return pending
  }
  const closing = start(); details.open = false; details.dispatchEvent(new Event('toggle'))
  closing.resolve(code); await flush(); expect(field.value).not.toBe(code)
  const changing = start(); vault.update({ room: 'room-b' }); changing.resolve(code)
  await flush(); expect(field.value).not.toBe(code)
  const replaced = start()
  const other = asyncController(); panel.controller = other
  replaced.resolve(code); await flush()
  expect(field.value).not.toBe(code); expect(panel.textContent).toBe(messages.en.loading)
  other.update({})
  const next = panel.querySelector('details')!, nextField = next.querySelector<HTMLInputElement>('.mv-code')!
  next.open = true; button(next, 'Reveal').click(); await flush()
  expect(nextField.value).toBe(code)
  panel.remove(); expect(nextField.value).not.toBe(code); expect(nextField.type).toBe('password')
})

it('waits for async import and configuration, reports false or rejection, and ignores stale results', async () => {
  const panel = document.createElement('mistvault-panel'), vault = asyncController({ mode: 'off', status: 'off' })
  panel.controller = vault; panel.locale = 'en'; document.body.append(panel); vault.update({})
  panel.pendingCode = code
  const imported = deferred<boolean>(); vault.importCode.mockReturnValueOnce(imported.promise)
  button(panel, 'Confirm import').click()
  expect(button(panel, 'Confirm import').disabled).toBe(true)
  expect(button(panel, 'Cancel').disabled).toBe(true)
  imported.resolve(false); await flush()
  expect(panel.querySelector('[role=alert]')?.textContent).toBe(messages.en.importError)
  expect(button(panel, 'Confirm import').disabled).toBe(false)
  expect(vault.enable).not.toHaveBeenCalled()
  const delayed = deferred<boolean>(); vault.importCode.mockReturnValueOnce(delayed.promise)
  button(panel, 'Confirm import').click()
  const replacement = asyncController()
  panel.controller = replacement; replacement.update({})
  delayed.resolve(true); await flush()
  expect(vault.enable).not.toHaveBeenCalled()
  expect(panel.querySelector('.mv-confirm')).not.toBeNull()
  button(panel, 'Cancel').click()
  const configure = deferred<boolean>(); replacement.configure.mockReturnValueOnce(configure.promise)
  button(panel, 'Apply').click(); expect(button(panel, 'Apply').disabled).toBe(true)
  configure.reject(new Error('transport failed')); await flush()
  expect(panel.textContent).toContain(messages.en.invalid)
  expect(button(panel, 'Apply').disabled).toBe(false)
})

it('waits for enable after a successful import and for app and backup actions', async () => {
  const panel = document.createElement('mistvault-panel'), vault = asyncController({ mode: 'off', status: 'off' })
  panel.controller = vault; panel.locale = 'en'; document.body.append(panel); vault.update({})
  panel.pendingCode = code
  const handled = vi.fn(); panel.addEventListener('mistvault-pending-handled', handled)
  const enable = deferred<void>(); vault.enable.mockReturnValueOnce(enable.promise)
  button(panel, 'Confirm import').click(); await flush()
  expect(vault.enable).toHaveBeenCalledOnce(); expect(handled).not.toHaveBeenCalled()
  expect(button(panel, 'Confirm import').disabled).toBe(true)
  vault.update({ mode: 'auto', status: 'saved' })
  enable.resolve(); await flush()
  expect(handled).toHaveBeenCalledWith(expect.objectContaining({ detail: 'imported' }))
  const app = deferred<void>(); vault.setAppEnabled.mockReturnValueOnce(app.promise)
  const toggle = panel.querySelector<HTMLInputElement>('input[role=switch]')!
  toggle.checked = false; toggle.dispatchEvent(new Event('change'))
  expect(vault.setAppEnabled).toHaveBeenCalledWith(false); expect(toggle.disabled).toBe(true)
  app.resolve(); await flush(); expect(toggle.disabled).toBe(false)
  const save = deferred<void>(); vault.saveNow.mockReturnValueOnce(save.promise)
  button(panel, 'Save now').click(); expect(button(panel, 'Save now').disabled).toBe(true)
  save.reject(new Error('save failed')); await flush()
  expect(button(panel, 'Save now').disabled).toBe(false)
  expect(panel.textContent).toContain(messages.en.invalid)
})

it('registers both element classes automatically and safely defines them again', () => {
  defineMistvaultElements(); defineMistvaultElements()
  expect(document.createElement('mistvault-panel')).toBeInstanceOf(VaultPanelElement)
  expect(document.createElement('mistvault-scope-panel')).toBeInstanceOf(ScopeVaultPanelElement)
})

it('renders a personal panel in light DOM and responds synchronously to properties and locale attributes', () => {
  const panel = document.createElement('mistvault-panel'), vault = controller()
  panel.controller = vault; panel.locale = 'en'; panel.appName = 'Notes'; panel.extraRooms = ['room-a', 'room-b', 'room-b', '']
  document.body.append(panel)
  expect(panel.shadowRoot).toBeNull()
  expect(panel.querySelector('section.mv-panel')?.getAttribute('aria-label')).toBe(messages.en.title)
  expect(panel.querySelector('.mv-switch')?.textContent).toBe('Back up Notes data')
  expect([...panel.querySelectorAll('li')].map(li => li.textContent)).toEqual(['room-b'])
  panel.setAttribute('app-name', 'Notebook')
  expect(panel.appName).toBe('Notebook')
  expect(panel.querySelector('.mv-switch')?.textContent).toBe('Back up Notebook data')
  panel.extraRooms = ['room-c']; expect(panel.querySelector('li')?.textContent).toBe('room-c')
  panel.setAttribute('locale', 'ja')
  expect(panel.locale).toBe('ja'); expect(panel.querySelector('h2')?.textContent).toBe(messages.ja.title)
  panel.locale = 'zh-CN'; expect(panel.getAttribute('locale')).toBe('zh-CN')
  expect(panel.querySelector('h2')?.textContent).toBe(messages['zh-CN'].title)
})

it('observes the controller only while connected, rebinds on replacement and reads fresh views on reconnect', () => {
  const panel = document.createElement('mistvault-panel'), first = controller(), next = controller({ room: 'room-b' })
  panel.locale = 'en'; panel.controller = first
  expect(first.subscribe).not.toHaveBeenCalled()
  document.body.append(panel); expect(first.subscribe).toHaveBeenCalledOnce()
  first.update({ status: 'saving' }); expect(button(panel, 'Save now').disabled).toBe(true)
  panel.controller = next
  expect(first.unsubscribe).toHaveBeenCalledOnce(); expect(first.subscribers.size).toBe(0)
  expect(next.subscribe).toHaveBeenCalledOnce(); expect(panel.querySelector<HTMLInputElement>('.mv-room input')?.value).toBe('room-b')
  panel.remove(); expect(next.unsubscribe).toHaveBeenCalledOnce(); expect(next.subscribers.size).toBe(0)
  next.update({ status: 'restoring', room: 'room-c' })
  document.body.append(panel); expect(next.subscribe).toHaveBeenCalledTimes(2)
  expect(panel.querySelector<HTMLInputElement>('.mv-room input')?.value).toBe('room-c')
  expect(button(panel, 'Restore now').disabled).toBe(true)
  panel.controller = undefined; expect(next.unsubscribe).toHaveBeenCalledTimes(2); expect(panel.childElementCount).toBe(0)
})

it('supports assigning a controller after connecting and keeps disclosure and input identity on updates', () => {
  const panel = document.createElement('mistvault-panel'), vault = controller()
  panel.locale = 'en'; document.body.append(panel); expect(panel.childElementCount).toBe(0)
  panel.controller = vault; expect(vault.subscribe).toHaveBeenCalledOnce()
  const advanced = panel.querySelectorAll('details')[1], select = advanced.querySelector('select')!
  advanced.open = true; select.value = 'custom'; select.dispatchEvent(new Event('change'))
  const input = advanced.querySelector('input')!
  input.focus(); input.value = 'invalid room'; input.dispatchEvent(new Event('input'))
  expect(button(panel, 'Apply').disabled).toBe(true)
  vault.update({ status: 'restoring' })
  expect(panel.querySelectorAll('details')[1]).toBe(advanced); expect(advanced.open).toBe(true)
  expect(advanced.querySelector('input')).toBe(input); expect(input.value).toBe('invalid room'); expect(document.activeElement).toBe(input)
  input.value = 'custom-room'; input.dispatchEvent(new Event('input')); button(panel, 'Apply').click()
  expect(vault.configure).toHaveBeenCalledWith('custom', 'custom-room')
})

it('bubbles a pending-handled event with its result only for supplied codes', () => {
  const panel = document.createElement('mistvault-panel'), vault = controller({ mode: 'off', status: 'off' })
  const handled = vi.fn((e: CustomEvent<'imported' | 'cancelled'>) => e.detail)
  const parent = document.createElement('div'); document.body.append(parent); parent.addEventListener('mistvault-pending-handled', handled)
  panel.controller = vault; panel.locale = 'en'; parent.append(panel)
  panel.pendingCode = code
  expect(panel.querySelector('[role=group]')).not.toBeNull(); expect(vault.importCode).not.toHaveBeenCalled()
  button(panel, 'Cancel').click()
  expect(handled).toHaveBeenCalledOnce(); expect(handled.mock.results[0].value).toBe('cancelled')
  expect(handled.mock.calls[0][0].bubbles).toBe(true); expect(handled.mock.calls[0][0].target).toBe(panel)
  panel.appName = 'New name'; panel.pendingCode = code
  expect(panel.querySelector('[role=group]')).toBeNull()
  panel.pendingCode = null; panel.pendingCode = code; button(panel, 'Confirm import').click()
  expect(vault.importCode).toHaveBeenCalledExactlyOnceWith(code); expect(vault.enable).toHaveBeenCalledOnce()
  expect(handled).toHaveBeenCalledTimes(2); expect(handled.mock.results[1].value).toBe('imported')
  panel.pendingCode = null
  button(panel, 'Use a code from another device').click()
  const input = panel.querySelector<HTMLInputElement>('.mv-import input')!
  input.value = code; input.dispatchEvent(new Event('input')); button(panel, 'Import code').click()
  button(panel.querySelector('.mv-confirm')!, 'Cancel').click(); expect(handled).toHaveBeenCalledTimes(2)
})

it('renders scope settings and updates when its vault or locale changes', () => {
  const panel = document.createElement('mistvault-scope-panel'), vault = scope()
  panel.setAttribute('locale', 'en'); document.body.append(panel); panel.vault = vault
  expect(panel.shadowRoot).toBeNull(); expect(panel.querySelector('section.mv-panel.mv-stack')).not.toBeNull()
  expect(button(panel, 'Save now').disabled).toBe(true)
  expect(button(panel, 'Apply').disabled).toBe(false)
  vault.update({ mode: 'custom', room: 'scope-room', status: 'saved', config: { mode: 'custom', room: 'scope-room', by: 'peer', rev: 1 } })
  expect(panel.querySelector<HTMLInputElement>('.mv-room input')?.value).toBe('scope-room')
  expect(button(panel, 'Apply').disabled).toBe(true); button(panel, 'Save now').click(); expect(vault.saveNow).toHaveBeenCalledOnce()
  panel.setAttribute('locale', 'zh-TW'); expect(panel.querySelector('h2')?.textContent).toBe(messages['zh-TW'].title)
  panel.locale = 'ja'; expect(panel.getAttribute('locale')).toBe('ja')
  panel.vault = scope(); expect(vault.unsubscribe).toHaveBeenCalledOnce(); expect(panel.querySelector('.mv-room')).toBeNull()
})

it('subscribes and unsubscribes scope vaults on connection and refreshes on reconnect', () => {
  const panel = document.createElement('mistvault-scope-panel'), vault = scope()
  panel.locale = 'en'; panel.vault = vault; expect(vault.subscribe).not.toHaveBeenCalled()
  document.body.append(panel); expect(vault.subscribe).toHaveBeenCalledOnce()
  panel.remove(); expect(vault.unsubscribe).toHaveBeenCalledOnce(); expect(vault.subscribers.size).toBe(0)
  vault.update({ mode: 'auto', status: 'saved', room: 'new-room', config: { mode: 'auto', room: '', rev: 1, by: 'peer' } })
  document.body.append(panel); expect(vault.subscribe).toHaveBeenCalledTimes(2)
  expect(panel.querySelector<HTMLInputElement>('.mv-room input')?.value).toBe('new-room')
  panel.remove(); expect(vault.unsubscribe).toHaveBeenCalledTimes(2)
})

it('warns about omitted attachments in both panels without displaying local IDs', () => {
  const panel = document.createElement('mistvault-panel'), vault = controller()
  const scoped = document.createElement('mistvault-scope-panel'), other = scope({ mode: 'auto', status: 'saved' })
  panel.controller = vault; scoped.vault = other
  panel.locale = scoped.locale = 'ja'
  document.body.append(panel, scoped)
  for (const [element, source] of [[panel, vault], [scoped, other]] as const) {
    source.update({ hasParts: true, parts: { stored: 1, pending: 0, omitted: 2 }, omittedParts: ['dummy-a', 'dummy-b'] })
    expect(element.querySelector('[role=alert]')?.textContent).toContain('2 件')
    expect(element.textContent).not.toContain('dummy-')
    source.update({ parts: { stored: 3, pending: 0, omitted: 0 }, omittedParts: undefined })
    expect(element.querySelector('[role=alert]')).toBeNull()
  }
})
