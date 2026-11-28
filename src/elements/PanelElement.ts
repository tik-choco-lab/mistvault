import { Dom } from './dom.js'

type Source<V> = { getView(): V; subscribe(cb: (view: V) => void): () => void }
const HTMLElementBase = globalThis.HTMLElement ?? class {} as typeof HTMLElement

export abstract class PanelElement<V, S extends Source<V>> extends HTMLElementBase {
  static observedAttributes = ['locale']
  private active = false
  private currentSource?: S
  private view?: V
  private unsubscribe?: () => void
  protected dom = new Dom(this)
  protected abstract renderPanel(view: V, source: S): void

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
  disconnectedCallback() { this.active = false; this.unsubscribe?.(); this.unsubscribe = undefined; this.view = undefined }
  private bind() {
    this.unsubscribe?.(); this.unsubscribe = undefined; this.view = undefined
    const source = this.source
    if (this.active && source) {
      this.unsubscribe = source.subscribe(view => { this.view = view; this.render() })
      this.view = source.getView()
    }
    this.render()
  }
  protected render() {
    if (!this.active) return
    if (this.source && this.view) this.renderPanel(this.view, this.source)
    else this.dom.finish()
  }
}
