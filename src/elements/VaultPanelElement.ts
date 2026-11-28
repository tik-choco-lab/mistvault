import type { VaultController, VaultView } from '../controller.js'
import { consumeVaultLink, parseVaultCode, vaultLink } from '../code.js'
import { vaultMessage } from '../i18n.js'
import type { VaultMessages } from '../i18n.js'
import { PanelElement } from './PanelElement.js'
import { RoomControls } from './RoomControls.js'
import { selectInput } from './dom.js'
import type { Child } from './dom.js'

export type PendingHandledResult = 'imported' | 'cancelled'

export class VaultPanelElement extends PanelElement<VaultView, VaultController> {
  static observedAttributes = ['locale', 'app-name']
  private rooms = new RoomControls(() => this.render())
  private visible = false; private importing = false; private input = ''; private inputError = ''
  private suppliedCode?: string | null
  private propPending: string | null = null; private localPending: string | null = null
  private linkConsumed = false; private confirmError = ''; private notice = ''
  private additionalRooms?: string[]
  private time = Date.now(); private timer?: ReturnType<typeof setInterval>
  private previous?: { controller: VaultController; mode: VaultView['mode']; room: string; pending: string | null; importing: boolean }

  get controller() { return this.source }
  set controller(value: VaultController | undefined) { this.source = value }
  get appName() { return this.getAttribute('app-name') ?? undefined }
  set appName(value: string | undefined) { this.setStringAttribute('app-name', value) }
  get pendingCode() { return this.suppliedCode }
  set pendingCode(value: string | null | undefined) {
    if (value === this.suppliedCode) return
    this.suppliedCode = value; this.propPending = value || null; this.render()
  }
  get extraRooms() { return this.additionalRooms }
  set extraRooms(value: string[] | undefined) { this.additionalRooms = value; this.render() }

  connectedCallback() {
    this.upgradeProperties(['controller', 'locale', 'appName', 'pendingCode', 'extraRooms'])
    super.connectedCallback()
    this.timer = setInterval(() => { this.time = Date.now(); this.render() }, 60000)
  }
  disconnectedCallback() {
    clearInterval(this.timer); this.timer = undefined
    this.visible = false; this.render(); super.disconnectedCallback()
  }

  private t = (key: keyof VaultMessages, values?: Record<string, string | number>) => vaultMessage(this.locale, key, values)
  private async copy(value: string) {
    try { await navigator.clipboard.writeText(value); this.notice = this.t('copied') }
    catch { this.notice = this.t('copyError') }
    this.render()
  }
  private resetImport() { this.importing = false; this.input = ''; this.inputError = '' }
  private closeImport() {
    this.resetImport(); this.render(); this.importButton()?.focus()
  }
  private importButton() { return this.querySelector<HTMLButtonElement>('button[aria-expanded]') }
  private prepareImport() {
    const code = parseVaultCode(this.input)
    if (!code) this.inputError = this.t('invalidCode')
    else { this.inputError = ''; this.notice = ''; this.localPending = code }
    this.render()
  }
  private finishPending(result: PendingHandledResult) {
    const supplied = this.propPending !== null
    if (supplied) this.propPending = null
    else this.localPending = null
    this.resetImport(); this.visible = false; this.confirmError = ''; this.render()
    if (supplied) this.dispatchEvent(new CustomEvent('mistvault-pending-handled', { detail: result, bubbles: true }))
    requestAnimationFrame(() => {
      if (!this.isConnected || this.querySelector('.mv-confirm')) return
      const button = this.importButton()
      if (button?.isConnected && !button.closest('details:not([open])')) button.focus()
      else this.querySelector('h2')?.focus()
    })
  }

  protected renderPanel(view: VaultView, controller: VaultController) {
    if (!this.linkConsumed) {
      this.linkConsumed = true
      try { this.localPending = consumeVaultLink() } catch { this.localPending = null }
    }
    const prev = this.previous, changed = prev?.controller !== controller || prev.mode !== view.mode
    if (changed || prev.room !== view.room) this.visible = false
    if (changed) { this.resetImport(); this.notice = '' }
    if (view.mode === 'off' && prev?.mode !== 'off') this.rooms = new RoomControls(() => this.render())
    const pending = this.propPending ?? this.localPending, parsedPending = pending === null ? null : parseVaultCode(pending)
    if (prev?.pending !== pending) this.confirmError = ''
    this.previous = { controller, mode: view.mode, room: view.room, pending, importing: this.importing }

    const t = this.t, n = this.dom.node
    const button = (key: string, label: keyof VaultMessages, onclick: () => void, props: Partial<HTMLButtonElement> & { attrs?: Record<string, string> } = {}) =>
      n(key, 'button', { type: 'button', onclick, ...props }, t(label))
    const actions = (key: string, ...content: Child[]) => n(key, 'div', { className: 'mv-actions' }, content)
    const stack = (key: string, ...content: Child[]) => n(key, 'div', { className: 'mv-stack' }, content)
    const error = (key: string, message: string) => !!message && n(key, 'p', { className: 'mv-error', attrs: { role: 'alert' } }, message)
    const confirm = pending !== null && n('confirm', 'div', { className: 'mv-confirm',
      attrs: { role: 'group', tabindex: '-1', 'aria-label': t('pendingTitle') + ' ' + t(parsedPending ? 'confirmation' : 'invalidCode') } },
      n('confirm-title', 'h3', {}, t('pendingTitle')), n('confirm-text', 'p', {}, t(parsedPending ? 'confirmation' : 'invalidCode')),
      error('confirm-error', this.confirmError), actions('confirm-actions', !!parsedPending && button('confirm-ok', 'confirm', () => {
        if (!controller.importCode(parsedPending)) { this.confirmError = t('importError'); this.render(); return }
        if (view.mode === 'off') controller.enable()
        this.finishPending('imported')
      }, { className: 'mv-primary' }), button('confirm-cancel', 'cancel', () => this.finishPending('cancelled'))))
    const importButton = (label: 'useCode' | 'importAnother') => button('import-button', label, () => {
      if (this.importing) this.closeImport()
      else { this.importing = true; this.render() }
    }, { attrs: { 'aria-expanded': String(this.importing) } })
    const importForm = this.importing && n('import', 'div', { className: 'mv-import' },
      n('import-label', 'label', {}, t('importLabel'), n('import-input', 'input', { type: 'password', value: this.input, autocomplete: 'off',
        attrs: { 'aria-invalid': String(!!this.inputError) }, oninput: e => {
          this.input = (e.currentTarget as HTMLInputElement).value; this.inputError = ''; this.render()
        }, onkeydown: e => {
          if (e.key === 'Enter') { e.preventDefault(); this.prepareImport() }
          else if (e.key === 'Escape') this.closeImport()
        } })), error('input-error', this.inputError), actions('import-actions',
        button('import-prepare', 'import', () => this.prepareImport(), { className: 'mv-primary' }), button('import-cancel', 'cancel', () => this.closeImport())))
    const busy = view.status === 'saving' || view.status === 'restoring', enabled = view.appEnabled && view.hasCode
    const minutes = Math.max(0, Math.floor((Math.max(this.time, Date.now()) - view.savedAt) / 60000))
    const savedTime = minutes < 1 ? t('savedNow') : minutes < 60 ? t('savedAgo', { minutes }) :
      minutes < 1440 ? t('savedHoursAgo', { hours: Math.floor(minutes / 60) }) :
        minutes < 2880 ? t('savedDayAgo') : t('savedDaysAgo', { days: Math.floor(minutes / 1440) })
    const content = view.mode === 'off' ? n('welcome', 'div', { className: 'mv-welcome' },
      n('explanation', 'p', { className: 'mv-muted' }, t('explanation')), stack('welcome-buttons',
        button('enable', 'turnOn', () => controller.enable(), { className: 'mv-primary' }), importButton('useCode')), importForm) : [
      n('status-card', 'div', { className: 'mv-status-card' },
        n('status', 'div', { className: 'mv-status-text', attrs: { role: 'status', 'aria-live': 'polite', 'data-state': !view.appEnabled ? 'off' : view.status } },
          n('status-title', 'strong', {}, !view.appEnabled && view.status === 'off' ? t('status_appOff') : t(`status_${view.status}`)),
          view.savedAt > 0 && n('saved-time', 'span', { className: 'mv-muted' }, ' ', savedTime),
          !!view.error && n('status-error', 'span', { className: 'mv-error' }, ' ', view.error)),
        actions('status-actions', button('save', 'save', () => { void controller.saveNow() }, { disabled: !enabled || busy }),
          button('restore', 'restore', () => { void controller.restoreNow() }, { disabled: !enabled || busy }))),
      n('switch', 'label', { className: 'mv-switch' }, n('switch-text', 'span', {}, t('app', { app: this.appName || t('appFallback') })),
        n('switch-input', 'input', { type: 'checkbox', attrs: { role: 'switch' }, checked: view.appEnabled,
          onchange: e => controller.setAppEnabled((e.currentTarget as HTMLInputElement).checked) })),
      n('room', 'div', { className: 'mv-room' }, n('room-row', 'div', { className: 'mv-room-row' },
        n('room-label', 'label', {}, t('room'), n('room-input', 'input', { readOnly: true, value: view.room,
          placeholder: t(view.appEnabled ? 'roomPending' : 'roomUnavailable'), onfocus: selectInput })),
        button('room-copy', 'copy', () => { void this.copy(view.room) }, { disabled: !view.room })), n('room-hint', 'p', { className: 'mv-muted mv-hint' }, t('hint'))),
      n('code-details', 'details', { className: 'mv-disclosure', ontoggle: e => {
        if (!(e.currentTarget as HTMLDetailsElement).open && this.visible) { this.visible = false; this.render() }
      } }, n('code-summary', 'summary', {}, t('code')), n('code-body', 'div', { className: 'mv-disclosure-body' },
        n('code-hint', 'p', { className: 'mv-muted' }, t('codeHint')),
        n('code-input', 'input', { className: 'mv-code', attrs: { 'aria-label': t('code') }, readOnly: true, type: this.visible ? 'text' : 'password',
          value: this.visible ? controller.revealCode() ?? '' : view.hasCode ? '0000000000000000' : '', autocomplete: 'off', onfocus: selectInput }),
        actions('code-actions', button('reveal', this.visible ? 'hide' : 'reveal', () => { this.visible = !this.visible; this.render() }, { disabled: !view.hasCode }),
          button('code-copy', 'copy', () => { const code = controller.revealCode(); if (code) void this.copy(code) }, { disabled: !view.hasCode })),
        stack('code-stack', button('link', 'link', () => { const code = controller.revealCode(); if (code) void this.copy(vaultLink(window.location.href, code)) }, { disabled: !view.hasCode }),
          importButton('importAnother')), importForm)),
      n('advanced-details', 'details', { className: 'mv-disclosure' }, n('advanced-summary', 'summary', {}, t('advanced')),
        n('advanced-body', 'div', { className: 'mv-disclosure-body' }, this.rooms.render(this.dom, { locale: this.locale, mode: view.mode, room: view.room, controller,
          onInvalid: () => { this.notice = t('invalid'); this.render() } }))),
      !!view.hasParts && n('parts', 'p', { className: 'mv-parts mv-muted' }, t('parts', view.parts)),
    ]
    const additional = [...new Set(this.extraRooms)].filter(room => room && room !== view.room)
    this.dom.finish(n('panel', 'section', { className: 'mv-panel', attrs: { 'aria-label': t('title') } }, confirm,
      n('title', 'h2', { attrs: { tabindex: '-1' } }, t('title')), content, additional.length > 0 && stack('extra-rooms',
        n('extra-title', 'h3', {}, t('extraRooms')), n('extra-list', 'ul', {}, additional.map(room => n('extra:' + room, 'li', {}, room))),
        button('copy-all', 'copyAll', () => { void this.copy(additional.join('\n')) })),
      !!this.notice && n('notice', 'p', { className: 'mv-notice', attrs: { role: 'status' } }, this.notice)))
    if (this.importing && !prev?.importing) this.querySelector<HTMLInputElement>('.mv-import input')?.focus()
    if (pending !== null && prev?.pending !== pending) this.querySelector<HTMLElement>('.mv-confirm')?.focus()
  }
}
