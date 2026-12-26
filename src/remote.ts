import type { ImportCodeOptions, VaultController, VaultView } from './controller.js'
import { SLOT_RE } from './core/head.js'
import { validVaultRoom } from './settings.js'
import type { VaultMode } from './settings.js'

export type MaybePromise<T> = T | Promise<T>

export interface VaultPanelController {
  getView?(): VaultView | undefined
  subscribe(cb: (view: VaultView) => void): () => void
  enable(): MaybePromise<void>; disable(): MaybePromise<void>
  setAppEnabled(on: boolean): MaybePromise<void>
  configure(mode: VaultMode, room?: string): MaybePromise<boolean>
  importCode(code: string, options?: ImportCodeOptions): MaybePromise<boolean>
  revealCode(): MaybePromise<string | null>
  saveNow(): Promise<void>; restoreNow(): Promise<void>
}

/** A private, trusted channel between contexts of the same application. */
export interface VaultChannel {
  send(message: unknown): void
  onMessage(cb: (message: unknown) => void): () => void
}

const tag = 'vault-rpc'
const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value)
const mode = (value: unknown): value is VaultMode => value === 'auto' || value === 'custom' || value === 'off'
const status = (value: unknown): value is VaultView['status'] =>
  ['off', 'searching', 'noProvider', 'restoring', 'saving', 'saved', 'restored', 'upToDate', 'error'].some(s => s === value)
const number = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value)

// Explicitly project only public view fields, even if a controller adds extra properties.
function publicView(value: unknown): VaultView | undefined {
  if (!record(value)) return
  const { mode: m, appEnabled, room, autoRoom, hasCode, status: s, error, savedAt, restoredAt, lastSeq, parts, hasParts, previousPending } = value
  if (!mode(m) || typeof appEnabled !== 'boolean' || typeof room !== 'string' || typeof autoRoom !== 'string' ||
    typeof hasCode !== 'boolean' || !status(s) || error !== undefined && typeof error !== 'string' ||
    !number(savedAt) || !number(restoredAt) || !number(lastSeq) || !record(parts) ||
    !number(parts.stored) || !number(parts.pending) || !number(parts.omitted) ||
    hasParts !== undefined && typeof hasParts !== 'boolean' ||
    previousPending !== undefined && !number(previousPending)) return
  const moved = []
  if (value.moved !== undefined) {
    if (!Array.isArray(value.moved)) return
    for (const item of value.moved) {
      if (!record(item) || typeof item.room !== 'string' || !validVaultRoom(item.room) ||
        typeof item.slot !== 'string' || !SLOT_RE.test(item.slot)) return
      moved.push({ room: item.room, slot: item.slot })
    }
  }
  return { mode: m, appEnabled, room, autoRoom, hasCode, status: s, savedAt, restoredAt, lastSeq,
    parts: { stored: parts.stored, pending: parts.pending, omitted: parts.omitted },
    ...(error !== undefined ? { error } : {}), ...(hasParts !== undefined ? { hasParts } : {}),
    ...(previousPending !== undefined ? { previousPending } : {}), ...(moved.length ? { moved } : {}) }
}

function invoke(controller: VaultController, method: string, args: unknown[]): unknown {
  switch (method) {
    case 'getView': if (!args.length) return publicView(controller.getView()); break
    case 'enable': if (!args.length) return controller.enable(); break
    case 'disable': if (!args.length) return controller.disable(); break
    case 'setAppEnabled': if (args.length === 1 && typeof args[0] === 'boolean') return controller.setAppEnabled(args[0]); break
    case 'configure':
      if (mode(args[0]) && (args.length === 1 || args.length === 2 && typeof args[1] === 'string'))
        return controller.configure(args[0], args[1] as string | undefined)
      break
    case 'importCode':
      if (typeof args[0] === 'string' && (args.length === 1 || args.length === 2 && record(args[1])))
        return args.length === 1 ? controller.importCode(args[0]) : controller.importCode(args[0], args[1] as ImportCodeOptions)
      break
    case 'revealCode': if (!args.length) return controller.revealCode(); break
    case 'saveNow': if (!args.length) return controller.saveNow(); break
    case 'restoreNow': if (!args.length) return controller.restoreNow(); break
    default: throw new Error('Unknown vault RPC method')
  }
  throw new Error('Invalid vault RPC arguments')
}

/**
 * Expose a controller to a trusted application context. Connect only channels
 * whose peer is authorized to manage this vault. The returned cleanup function
 * removes the RPC and view listeners, but does not dispose the controller.
 *
 * With an already-established chrome.runtime.Port in either extension context:
 * ```ts
 * const channel: VaultChannel = {
 *   send: message => port.postMessage(message),
 *   onMessage(cb) {
 *     port.onMessage.addListener(cb)
 *     return () => port.onMessage.removeListener(cb)
 *   },
 * }
 * const stop = exposeVaultController(controller, channel)
 * port.onDisconnect.addListener(stop)
 * // In the options page, use connectVaultController(channel) instead.
 * ```
 */
export function exposeVaultController(controller: VaultController, channel: VaultChannel): () => void {
  let active = true
  const pushView = (value: VaultView) => {
    const view = publicView(value)
    if (active && view) {
      try { channel.send({ mistvault: tag, type: 'view', view }) }
      catch { /* The peer may have disconnected. */ }
    }
  }
  const offMessage = channel.onMessage(message => {
    if (!active || !record(message) || message.mistvault !== tag || message.type !== 'request' ||
      typeof message.id !== 'string' || !message.id || typeof message.method !== 'string' || !Array.isArray(message.args)) return
    const { id, method, args } = message
    void (async () => {
      let response: unknown
      try {
        const result = await invoke(controller, method, args)
        // These two RPCs have void results. Report a refused change through the error channel.
        if (result === false && (method === 'enable' || method === 'disable')) throw new Error('Vault settings change refused')
        response = { mistvault: tag, type: 'response', id, ok: true, result: result ?? null }
      } catch (error) {
        response = { mistvault: tag, type: 'response', id, ok: false, error: error instanceof Error ? error.message : String(error) }
      }
      if (active) {
        try { channel.send(response) } catch { /* The peer may have disconnected. */ }
      }
    })()
  })
  const offView = controller.subscribe(pushView)
  pushView(controller.getView())
  return () => {
    if (!active) return
    active = false
    offMessage(); offView()
  }
}

/**
 * Connect the UI to a controller in another trusted context.
 *
 * For either end of a private MessageChannel:
 * ```ts
 * const channel: VaultChannel = {
 *   send: message => port.postMessage(message),
 *   onMessage(cb) {
 *     const listener = (event: MessageEvent) => cb(event.data)
 *     port.addEventListener('message', listener)
 *     port.start()
 *     return () => port.removeEventListener('message', listener)
 *   },
 * }
 * const controller = connectVaultController(channel)
 * // Use exposeVaultController(localController, channel) on the other port.
 * // Call controller.dispose() before closing this port.
 * ```
 */
export function connectVaultController(channel: VaultChannel, options?: { timeoutMs?: number }): VaultPanelController & { dispose(): void } {
  let disposed = false, view: VaultView | undefined, sequence = 0, offMessage: (() => void) | undefined
  const prefix = Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join('')
  const timeoutMs = options?.timeoutMs ?? 10000
  const subscribers = new Set<(view: VaultView) => void>()
  const pending = new Map<string, { resolve(value: unknown): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> }>()
  let refreshing = false, revision = 0, observationEpoch = 0, needsRefresh = false
  const publish = (next: VaultView) => {
    view = next; revision++; needsRefresh = false
    for (const cb of subscribers) { try { cb(next) } catch { /* Subscribers are isolated. */ } }
  }
  function detachIfIdle() {
    if (!subscribers.size && !pending.size && offMessage) {
      const off = offMessage; offMessage = undefined
      observationEpoch++; needsRefresh = true
      off()
    }
  }
  function listen() {
    if (offMessage) return
    offMessage = channel.onMessage(message => {
      if (disposed || !record(message) || message.mistvault !== tag) return
      if (message.type === 'view') {
        const next = publicView(message.view)
        if (next) publish(next)
      } else if (message.type === 'response' && typeof message.id === 'string') {
        const request = pending.get(message.id)
        if (!request || !(message.ok === true && Object.hasOwn(message, 'result') || message.ok === false && typeof message.error === 'string')) return
        pending.delete(message.id); clearTimeout(request.timer)
        if (message.ok === true) request.resolve(message.result)
        else request.reject(new Error(message.error as string))
        detachIfIdle()
      }
    })
  }
  function request(method: string, ...args: unknown[]): Promise<unknown> {
    if (disposed) return Promise.reject(new Error('Vault controller disposed'))
    const id = prefix + ':' + ++sequence
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id); reject(new Error('Vault RPC timed out')); detachIfIdle()
      }, timeoutMs)
      pending.set(id, { resolve, reject, timer })
      try { listen(); channel.send({ mistvault: tag, type: 'request', id, method, args }) }
      catch (error) { clearTimeout(timer); pending.delete(id); reject(error); detachIfIdle() }
    })
  }
  async function booleanRequest(method: string, ...args: unknown[]): Promise<boolean> {
    const result = await request(method, ...args)
    if (typeof result !== 'boolean') throw new Error('Invalid vault RPC response')
    return result
  }
  async function voidRequest(method: string, ...args: unknown[]): Promise<void> {
    if (await request(method, ...args) !== null) throw new Error('Invalid vault RPC response')
  }
  function refresh() {
    if (refreshing || disposed) return
    refreshing = true
    const previous = revision, epoch = observationEpoch
    void request('getView').then(value => {
      const next = publicView(value)
      if (!disposed && subscribers.size && revision === previous && next) publish(next)
    }).catch(() => { /* A later push or subscription can supply the view. */ }).finally(() => {
      refreshing = false
      // A subscriber may have joined after an idle detach while the refresh was settling.
      if (subscribers.size && needsRefresh && observationEpoch !== epoch) refresh()
    })
  }
  listen()
  return {
    getView: () => view,
    subscribe(cb) {
      if (disposed) return () => {}
      subscribers.add(cb)
      listen()
      if (view) { try { cb(view) } catch { /* Subscribers are isolated. */ } }
      if (!view || needsRefresh) refresh()
      return () => { subscribers.delete(cb); detachIfIdle() }
    },
    enable: () => voidRequest('enable'), disable: () => voidRequest('disable'),
    setAppEnabled: on => voidRequest('setAppEnabled', on),
    configure: (m, room) => room === undefined ? booleanRequest('configure', m) : booleanRequest('configure', m, room),
    importCode: (code, options) => options === undefined ? booleanRequest('importCode', code) : booleanRequest('importCode', code, options),
    async revealCode() {
      const result = await request('revealCode')
      if (result !== null && typeof result !== 'string') throw new Error('Invalid vault RPC response')
      return result
    },
    saveNow: () => voidRequest('saveNow'), restoreNow: () => voidRequest('restoreNow'),
    dispose() {
      if (disposed) return
      disposed = true; subscribers.clear(); view = undefined
      offMessage?.(); offMessage = undefined
      for (const { reject, timer } of pending.values()) { clearTimeout(timer); reject(new Error('Vault controller disposed')) }
      pending.clear()
    },
  }
}
