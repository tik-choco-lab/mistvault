import type { EscrowTransport } from './core/client.js'
import { generateVaultCode, parseVaultCode } from './code.js'
import { appStateKey, browserStorage, defaultAppState, loadAppState, loadSettings, saveAppState, saveSettings,
  SETTINGS_KEY, subscribeSettings, validVaultRoom } from './settings.js'
import type { VaultMode, VaultSettings } from './settings.js'
import { parseAppState } from './appState.js'
import { isForeign, read } from './stored.js'
import type { VaultParts } from './parts.js'
import { createPreviousVaults, parsePreviousVaults } from './previous.js'
import type { CheckHeads, MovedSlot, PreviousVault } from './previous.js'
import { createVaultSession } from './session.js'

export interface VaultAdapter<S> {
  app: string; schema: string
  legacySchemas?: readonly string[]
  snapshot(): S | Promise<S>
  /** `schema` is the restored head's schema (adapter.schema or one of legacySchemas); optional for callers written before it existed. */
  parse(value: unknown, schema?: string): S
  merge(local: S, remote: S): S
  apply(next: S): void | Promise<void>
  subscribe(onChange: () => void): () => void
  parts?: VaultParts<S>
}
export interface VaultView {
  mode: VaultMode; appEnabled: boolean; room: string; autoRoom: string; hasCode: boolean
  status: 'off' | 'searching' | 'noProvider' | 'restoring' | 'saving' | 'saved' | 'restored' | 'upToDate' | 'error'
  error?: string; savedAt: number; restoredAt: number; lastSeq: number
  parts: { stored: number; pending: number; omitted: number }
  /** IDs omitted on the last save, available locally only. Remote panels receive the count. */
  omittedParts?: readonly string[]
  hasParts?: boolean
  /** Previous vaults this app has not merged or confirmed empty yet. While set, do not present the data as complete. */
  previousPending?: number
  /** Source slots saved in the current vault, for reporting moved to root. May repeat across views and restarts. */
  moved?: MovedSlot[]
}
export interface ImportCodeOptions {
  /**
   * Vaults used before this code. Each app merges them once, read-only, and saves nothing until all are confirmed.
   * Replaces the stored list; an empty list gives up on vaults that cannot be reached.
   * Set `sealed` on vaults that a removed device can still write to; they need `VaultOptions.checkHeads`.
   */
  previous?: readonly PreviousVault[]
}
export interface VaultController {
  getView(): VaultView
  subscribe(cb: (view: VaultView) => void): () => void
  enable(): void; disable(): void
  setAppEnabled(on: boolean): void
  configure(mode: VaultMode, room?: string): boolean
  /** Also accepts the current code when `previous` is given. */
  importCode(code: string, options?: ImportCodeOptions): boolean
  revealCode(): string | null
  saveNow(): Promise<void>; restoreNow(): Promise<void>
  dispose(): void
}
export interface VaultOptions<S> {
  adapter: VaultAdapter<S>; transport: EscrowTransport | (() => EscrowTransport)
  storage?: Storage; now?: () => number
  /** Vouches for the heads of `sealed` previous vaults. Without it, or without its answer, they stay unconfirmed. */
  checkHeads?: CheckHeads
  /** Minimum observed time without main references before collecting a part. Defaults to 24 hours. */
  partGcGraceMs?: number
  /** Periodic remote check. Defaults to every 60s, only while the page is visible. */
  poll?: {
    /** Positive finite interval in milliseconds, clamped to at least 1000; invalid values default to 60000. */
    intervalMs?: number
    /** Also poll and reconnect while the page is hidden. */
    whenHidden?: boolean
  }
}

export function createVault<S>(o: VaultOptions<S>): VaultController {
  const app = o.adapter.app, storage = o.storage ?? browserStorage()
  let settings = loadSettings(storage), writing = false, disposed = false
  const previous = createPreviousVaults(app, storage)
  const core = createVaultSession({
    ...o, app, previous, autoRoomApp: 'tc-vault', lockName: 'tc-vault:' + app,
    loadState: () => loadAppState(app, storage), saveState: state => saveAppState(app, state, storage),
    acquire: () => ({ transport: typeof o.transport === 'function' ? o.transport() : o.transport }),
  })
  function start(next: VaultSettings, enabled: boolean) {
    const codeChanged = settings.code !== next.code
    settings = next
    if (codeChanged) core.resetState({ ...defaultAppState(), enabled, dirty: core.state.dirty })
    else core.state.enabled = enabled
    core.start(settings)
    if (codeChanged) core.persist()
  }
  function readSettings() {
    if (disposed || writing || core.writing) return
    const next = loadSettings(storage), raw = read(appStateKey(app), storage)
    const shared = isForeign(raw) ? undefined : parseAppState(raw)
    const enabled = shared?.enabled ?? core.state.enabled
    if (next.code !== settings.code || enabled !== core.state.enabled || next.mode !== settings.mode || next.room !== settings.room) {
      start(next, enabled)
    } else {
      settings = next
      if (shared) core.sharedStateChanged(shared)
    }
  }
  function applySettings(next: VaultSettings): boolean {
    writing = true
    try {
      // Successful saves always advance the revision. A foreign record leaves it at zero.
      if (saveSettings(next, storage).rev === 0) return false
    } finally { writing = false }
    start(next, core.state.enabled)
    return true
  }
  function configure(mode: VaultMode, room = ''): boolean {
    if (disposed || !['auto', 'custom', 'off'].includes(mode) || mode === 'custom' && !validVaultRoom(room)) return false
    return applySettings({ ...settings, mode, room: mode === 'custom' ? room : '',
      code: settings.code || (mode !== 'off' ? generateVaultCode() : '') })
  }
  const offSettings = subscribeSettings(readSettings, storage, globalThis.window, app)
  core.start(settings)
  return {
    getView: core.getView, subscribe: core.subscribe,
    enable: () => { if (!configure('auto')) return false },
    disable: () => { if (!configure('off')) return false }, configure,
    setAppEnabled(on) { if (!disposed) { core.state.enabled = on; core.persist(); core.start(settings) } },
    importCode(input, options) {
      const code = parseVaultCode(input)
      if (!code || disposed) return false
      const list = options?.previous === undefined ? undefined : parsePreviousVaults(options.previous, code)
      if (list === null || isForeign(read(SETTINGS_KEY, storage))) return false
      // Stored first, so that no tab starts on the new code without knowing about the earlier vaults.
      if (list && !previous.set(code, list)) return false
      if (code === settings.code) { if (list) core.start(settings); return true }
      return applySettings({ ...settings, code })
    },
    revealCode: () => settings.code || null,
    saveNow: core.saveNow, restoreNow: core.restoreNow,
    dispose() { disposed = true; offSettings(); core.dispose() },
  }
}
