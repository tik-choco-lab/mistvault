import { vaultMessage } from '../i18n.js'
import { validVaultRoom } from '../settings.js'
import type { VaultMode } from '../settings.js'
import type { Dom } from './dom.js'
import type { MaybePromise } from '../remote.js'

interface RoomControlsProps {
  locale?: string
  mode: VaultMode
  room: string
  controller: { configure(mode: VaultMode, room: string): MaybePromise<boolean> }
  disableUnchanged?: boolean
  onInvalid(): void
}
export class RoomControls {
  private previous?: RoomControlsProps
  private mode: VaultMode = 'off'
  private room = ''
  private pending = false
  private generation = 0
  constructor(private update: () => void) {}
  reset() { this.generation++; this.pending = false; this.previous = undefined }
  private async apply(props: RoomControlsProps) {
    if (this.pending) return
    const generation = this.generation
    this.pending = true; this.update()
    try {
      const result = props.controller.configure(this.mode, this.room)
      if (!(typeof result === 'boolean' ? result : await result) && generation === this.generation) props.onInvalid()
    } catch {
      if (generation === this.generation) props.onInvalid()
    } finally {
      if (generation === this.generation) { this.pending = false; this.update() }
    }
  }
  render({ node: n }: Dom, props: RoomControlsProps) {
    if (this.previous?.controller !== props.controller) this.reset()
    if (this.previous?.mode !== props.mode || this.previous?.room !== props.room || this.previous?.controller !== props.controller) {
      this.mode = props.mode; this.room = props.room
    }
    this.previous = props
    const t = (key: Parameters<typeof vaultMessage>[1]) => vaultMessage(props.locale, key)
    return [n('mode-label', 'label', {}, t('mode'), n('mode', 'select', { value: this.mode, disabled: this.pending,
      onchange: e => { this.mode = (e.currentTarget as HTMLSelectElement).value as VaultMode; this.update() } },
    n('auto', 'option', { value: 'auto' }, t('auto')), n('custom', 'option', { value: 'custom' }, t('custom')), n('off', 'option', { value: 'off' }, t('off')))),
    this.mode === 'custom' && n('custom-room-label', 'label', {}, t('room'), n('custom-room', 'input', { value: this.room, maxLength: 96, disabled: this.pending,
      attrs: { 'aria-invalid': String(!validVaultRoom(this.room)) }, oninput: e => { this.room = (e.currentTarget as HTMLInputElement).value; this.update() } })),
    n('apply', 'button', { type: 'button', disabled: this.pending || this.mode === 'custom' && !validVaultRoom(this.room) ||
      !!props.disableUnchanged && this.mode === props.mode && (this.mode !== 'custom' || this.room === props.room),
      onclick: () => { void this.apply(props) } }, t('apply'))]
  }
}
