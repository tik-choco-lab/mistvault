import { vaultMessage } from '../i18n.js'
import type { ScopeVault, ScopeVaultView } from '../scopeVault.js'
import { PanelElement } from './PanelElement.js'
import { RoomControls } from './RoomControls.js'
import { selectInput } from './dom.js'

export class ScopeVaultPanelElement extends PanelElement<ScopeVaultView, ScopeVault> {
  private notice = ''
  private rooms = new RoomControls(() => this.render())
  private actions = new Set<string>()
  get vault() { return this.source }
  set vault(value: ScopeVault | undefined) { this.source = value }
  connectedCallback() { this.upgradeProperties(['vault', 'locale']); super.connectedCallback() }
  protected onBindingChanged() { this.rooms.reset(); this.actions.clear(); this.notice = '' }
  private async runAction(key: string, action: () => Promise<void>) {
    if (this.actions.has(key) || !this.isCurrentBinding(this.binding)) return
    const binding = this.binding
    this.actions.add(key); this.render()
    try { await action() }
    catch { if (this.isCurrentBinding(binding)) this.notice = vaultMessage(this.locale, 'invalid') }
    finally { if (this.isCurrentBinding(binding)) { this.actions.delete(key); this.render() } }
  }

  protected renderPanel(view: ScopeVaultView, vault: ScopeVault) {
    const t = (key: Parameters<typeof vaultMessage>[1]) => vaultMessage(this.locale, key)
    const n = this.dom.node, busy = view.mode === 'off' || view.status === 'saving' || view.status === 'restoring'
    const copyRoom = async () => {
      const binding = this.binding
      let notice: 'copied' | 'copyError'
      try { await navigator.clipboard.writeText(view.room); notice = 'copied' }
      catch { notice = 'copyError' }
      if (this.isCurrentBinding(binding)) { this.notice = t(notice); this.render() }
    }
    this.dom.finish(n('panel', 'section', { className: 'mv-panel mv-stack', attrs: { 'aria-label': t('title') } }, n('title', 'h2', {}, t('title')),
      n('status-card', 'div', { className: 'mv-status-card' }, n('status', 'div', { className: 'mv-status-text', attrs: { role: 'status', 'data-state': view.status } },
        n('status-title', 'strong', {}, t(`status_${view.status}`)), !!view.error && n('status-error', 'span', { className: 'mv-error' }, view.error)),
      n('status-actions', 'div', { className: 'mv-actions' },
        n('save', 'button', { type: 'button', disabled: busy || this.actions.has('save'), onclick: () => { void this.runAction('save', () => vault.saveNow()) } }, t('save')),
        n('restore', 'button', { type: 'button', disabled: busy || this.actions.has('restore'), onclick: () => { void this.runAction('restore', () => vault.restoreNow()) } }, t('restore')))),
      !!view.hasParts && view.parts.omitted > 0 && n('parts-omitted', 'p', { className: 'mv-error', attrs: { role: 'alert' } },
        vaultMessage(this.locale, 'partsOmitted', view.parts)),
      n('settings', 'div', { className: 'mv-stack' }, this.rooms.render(this.dom, { locale: this.locale, mode: view.mode, room: view.config.room,
        controller: vault, disableUnchanged: !!view.config.by, onInvalid: () => { this.notice = t('invalidRoom'); this.render() } })),
      view.mode !== 'off' && n('room', 'div', { className: 'mv-room' }, n('room-row', 'div', { className: 'mv-room-row' },
        n('room-label', 'label', {}, t('room'), n('room-input', 'input', { readOnly: true, value: view.room, placeholder: t('roomPending'), onfocus: selectInput })),
        n('room-copy', 'button', { type: 'button', disabled: !view.room, onclick: () => { void copyRoom() } }, t('copy'))),
        n('room-hint', 'p', { className: 'mv-muted mv-hint' }, t('scopeRoomHint'))),
      !!this.notice && n('notice', 'p', { className: 'mv-notice', attrs: { role: 'status' } }, this.notice)))
  }
}
