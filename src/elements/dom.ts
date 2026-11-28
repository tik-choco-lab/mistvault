export type Child = Node | string | false | null | undefined | Child[]
type Props<K extends keyof HTMLElementTagNameMap> = Partial<HTMLElementTagNameMap[K]> & { attrs?: Record<string, string> }

function flatten(values: Child[]): (Node | string)[] {
  return values.flatMap(value => Array.isArray(value) ? flatten(value) : value === false || value == null ? [] : [value])
}
function children(parent: Node, values: Child[]) {
  const next = flatten(values).map((value, i) => {
    if (typeof value !== 'string') return value
    const old = parent.childNodes[i]
    if (old?.nodeType === 3) { if (old.nodeValue !== value) old.nodeValue = value; return old }
    return parent.ownerDocument!.createTextNode(value)
  })
  const wanted = new Set(next)
  for (const child of Array.from(parent.childNodes)) if (!wanted.has(child)) parent.removeChild(child)
  let cursor = parent.firstChild
  for (const child of next) {
    if (child !== cursor) parent.insertBefore(child, cursor)
    cursor = child.nextSibling
  }
}

export class Dom {
  private nodes = new Map<string, HTMLElement>()
  private used = new Set<string>()
  constructor(private host: HTMLElement) {}
  node = <K extends keyof HTMLElementTagNameMap>(key: string, tag: K, props: Props<K>, ...content: Child[]): HTMLElementTagNameMap[K] => {
    let node = this.nodes.get(key) as HTMLElementTagNameMap[K] | undefined
    if (!node) { node = this.host.ownerDocument.createElement(tag); this.nodes.set(key, node) }
    this.used.add(key)
    children(node, content)
    for (const [name, value] of Object.entries(props.attrs ?? {})) if (node.getAttribute(name) !== value) node.setAttribute(name, value)
    for (const [name, value] of Object.entries(props)) if (name !== 'attrs' && Reflect.get(node, name) !== value) Reflect.set(node, name, value)
    return node
  }
  finish(...content: Child[]) {
    children(this.host, content)
    for (const key of this.nodes.keys()) if (!this.used.has(key)) this.nodes.delete(key)
    this.used.clear()
  }
}

export const selectInput = (e: FocusEvent) => (e.currentTarget as HTMLInputElement).select()
