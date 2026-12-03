import { Dom } from './dom.js'
import { vaultMessage } from '../i18n.js'

type Source<V> = { getView?(): V | undefined; subscribe(cb: (view: V) => void): () => void }
const HTMLElementBase = globalThis.HTMLElement ?? class {} as typeof HTMLElement

export abstract class PanelElement<V, S extends Source<V>> extends HTMLElementBase {
  static observedAttributes = ['locale']
  private active = false
  private currentSource?: S
  private view?: V
  private unsubscribe?: () => void
  protected binding = 0
  protected dom = new Dom(this)
  protected abstract renderPanel(view: V, source: S): void
  protected onBindingChanged() {}
  protected isCurrentBinding(binding: number) { return this.active && this.binding === binding }

  get locale() { return this.getAttribute('locale') ?? undefined }
  set locale(value: string | undefined) { this.setStringAttribute('locale', value) }
  protected setStringAttribute(name: string, value: string | undefined) {
    if (value == null) this.removeAttribute(name)
    else if (this.getAttribute(name) !== value) this.setAttribute(name, value)
  }
  attributeChangedCallback() { this.render() }
  protected get source() { return this.currentSource }
  protected set source(value: S | undefined) {
    if (this.currentSource === value) return
    this.currentSource = value; this.bind()
  }
  protected upgradeProperties(names: string[]) {
    for (const name of names) if (Object.hasOwn(this, name)) {
      const value = Reflect.get(this, name)
      Reflect.deleteProperty(this, name); Reflect.set(this, name, value)
    }
  }
  connectedCallback() { this.active = true; this.bind() }
  disconnectedCallback() { this.active = false; this.bind() }
  private bind() {
    const binding = ++this.binding
    this.unsubscribe?.(); this.unsubscribe = undefined; this.view = undefined
    this.onBindingChanged()
    const source = this.source
    if (this.active && source) {
      this.view = source.getView?.()
      const unsubscribe = source.subscribe(view => {
        if (this.isCurrentBinding(binding)) { this.view = view; this.render() }
      })
      if (this.isCurrentBinding(binding)) this.unsubscribe = unsubscribe
      else unsubscribe()
    }
    this.render()
  }
  protected render() {
    if (!this.active) return
    if (this.source && this.view) this.renderPanel(this.view, this.source)
    else if (this.source) this.dom.finish(this.dom.node('loading', 'p', { className: 'mv-muted', attrs: { role: 'status' } }, vaultMessage(this.locale, 'loading')))
    else this.dom.finish()
  }
}
