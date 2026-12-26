import { parseVaultCode } from './code.js'
import { PART_ID_RE } from './core/crypto.js'
import type { VaultAppState } from './appState.js'
import { HASH_RE, SLOT_RE } from './core/head.js'
import { isRecord } from './core/parse.js'
import type { VaultSettings } from './settings.js'
import { validVaultRoom } from './settings.js'
import { isForeign, read, write } from './stored.js'

/** A vault used before the current code. Without `room`, its data is in the automatic room of its code. */
export interface PreviousVault {
  code: string; room?: string
  /** Read-only since a device was removed. Used only as far as `VaultOptions.checkHeads` vouches for it. */
  sealed?: boolean
}
/** The head hash (as in `parent`) that a trusted record holds for a slot, or null if it holds none. */
export interface SlotHead { slot: string; head: string | null }
/**
 * Asks a trusted record, such as the root device, for the heads of a sealed vault. Leave out slots it did not
 * answer for; they stay unconfirmed. Gets 1 to 64 slots.
 */
export type CheckHeads = (room: string, slots: string[]) => Promise<readonly SlotHead[] | null | undefined>
export const PREVIOUS_KEY = 'tc-vault:previous-v1'
export const MAX_PREVIOUS_VAULTS = 32
export const previousDoneKey = (app: string): string => 'tc-vault:previous:' + app + ':v1'

const id = (entry: PreviousVault) => entry.code + '\n' + (entry.room ?? '')
// An earlier unsealed import cannot vouch for slots once the source is sealed.
const sourceId = (entry: PreviousVault) => id(entry) + (entry.sealed ? '\nsealed' : '')
/** Returns null for an invalid list. Repeated entries and the current code are dropped. */
export function parsePreviousVaults(input: unknown, current: string): PreviousVault[] | null {
  if (!Array.isArray(input)) return null
  const entries = new Map<string, PreviousVault>()
  for (const item of input as unknown[]) {
    const code = isRecord(item) ? parseVaultCode(item.code) : null
    if (!code || !isRecord(item) || item.room !== undefined && (typeof item.room !== 'string' || !validVaultRoom(item.room)) ||
      item.sealed !== undefined && typeof item.sealed !== 'boolean') return null
    if (code === current) continue
    const entry: PreviousVault = { code, ...(item.room !== undefined ? { room: item.room } : {}) }
    if (item.sealed || entries.get(id(entry))?.sealed) entry.sealed = true
    entries.set(id(entry), entry)
  }
  return entries.size <= MAX_PREVIOUS_VAULTS ? [...entries.values()] : null
}

/** Rejects unless every slot is answered for, so that a missing answer never passes for an empty vault. */
export async function trustedHeads(check: CheckHeads | undefined, room: string, slots: string[], signal: AbortSignal): Promise<Map<string, string | null>> {
  if (!check) throw new Error('no trusted record to check a sealed vault against')
  const known = new Map<string, string | null>()
  for (let i = 0; i < slots.length; i += 64) {
    signal.throwIfAborted()
    let timer: ReturnType<typeof setTimeout> | undefined, abort!: () => void
    const stopped = new Promise<never>((_, reject) => {
      abort = () => reject(signal.reason)
      timer = setTimeout(() => reject(new Error('the trusted record did not answer')), 20000)
      signal.addEventListener('abort', abort, { once: true })
    })
    const asked = slots.slice(i, i + 64)
    try {
      const answer = await Promise.race([check(room, [...asked]), stopped])
      for (const slot of asked) {
        const heads = Array.isArray(answer) ? (answer as SlotHead[]).filter(item => item?.slot === slot) : []
        const head = heads[0]?.head
        if (heads.length !== 1 || head !== null && !(typeof head === 'string' && HASH_RE.test(head)))
          throw new Error('the trusted record did not answer for a sealed vault')
        known.set(slot, head)
      }
    } finally { clearTimeout(timer); signal.removeEventListener('abort', abort) }
  }
  return known
}

/** A source slot whose contents have been saved in the current vault. */
export interface MovedSlot { room: string; slot: string }
export interface PreviousPart { id: string; slot: string; hash: string; moved?: boolean }
interface Transfer extends MovedSlot {
  source: string
  /** Acknowledged main head. Also gates later retries of omitted parts. */
  ack?: { room: string; hash: string }
  parts: PreviousPart[]
}
// The empty room denotes the automatic destination for this code, even before key derivation.
type Destination = Pick<VaultSettings, 'code' | 'room'>
interface Progress { done: string[]; transfers: Transfer[] }
function validTransfer(t: unknown): t is Transfer {
  return isRecord(t) && typeof t.source === 'string' && typeof t.room === 'string' && validVaultRoom(t.room) &&
    typeof t.slot === 'string' && SLOT_RE.test(t.slot) &&
    (t.ack === undefined || isRecord(t.ack) && typeof t.ack.room === 'string' &&
      (t.ack.room === '' || validVaultRoom(t.ack.room)) && typeof t.ack.hash === 'string' && HASH_RE.test(t.ack.hash)) &&
    Array.isArray(t.parts) && t.parts.every(p => isRecord(p) && typeof p.id === 'string' && PART_ID_RE.test(p.id) &&
      typeof p.slot === 'string' && SLOT_RE.test(p.slot) && typeof p.hash === 'string' && HASH_RE.test(p.hash) &&
      (p.moved === undefined || typeof p.moved === 'boolean'))
}

/**
 * Previous vaults that this app still has to merge. Both records name the current code, so switching
 * codes, even from a version that does not know them, makes them inapplicable. Memory covers missing storage.
 */
export function createPreviousVaults(app: string, storage?: Storage) {
  let remembered: { code: string; previous: PreviousVault[] } | undefined
  const key = previousDoneKey(app)
  let fallback: { code: string; progress: Progress } | undefined
  const list = (code: string): PreviousVault[] => {
    const raw = read(PREVIOUS_KEY, storage)
    if (isRecord(raw) && raw.v === 1 && raw.code === code) return parsePreviousVaults(raw.previous, code) ?? []
    return remembered?.code === code ? remembered.previous : []
  }
  const stored = (code: string): Progress => {
    if (fallback?.code === code) return fallback.progress
    const raw = read(key, storage)
    if (!isRecord(raw) || raw.v !== 1 || raw.code !== code || !Array.isArray(raw.done)) return { done: [], transfers: [] }
    return { done: raw.done.filter((x): x is string => typeof x === 'string'),
      transfers: Array.isArray(raw.transfers) ? raw.transfers.filter(validTransfer) : [] }
  }
  const save = (code: string, progress: Progress) => {
    fallback = { code, progress }
    if (!storage || isForeign(read(key, storage))) return
    try {
      storage.setItem(key, JSON.stringify({ v: 1, code, ...progress }))
      fallback = undefined
    } catch { /* Keep progress in memory when storage is unavailable. */ }
  }
  const activeTransfers = (code: string, progress: Progress) => {
    if (!progress.transfers.length) return []
    const known = new Set(list(code).map(sourceId))
    return progress.transfers.filter(t => known.has(t.source))
  }
  return {
    /** Shared by every app on this origin. False if a newer version owns the record. */
    set(code: string, previous: PreviousVault[]): boolean {
      if (isForeign(read(PREVIOUS_KEY, storage))) return false
      remembered = { code, previous }
      return write(PREVIOUS_KEY, { v: 1, code, previous }, storage)
    },
    pending(code: string): PreviousVault[] {
      const entries = code ? list(code) : []
      if (!entries.length) return entries
      const done = new Set(stored(code).done)
      return entries.filter(entry => !done.has(sourceId(entry)))
    },
    finish(code: string, entry: PreviousVault, transfer?: MovedSlot & { parts: PreviousPart[] }): void {
      const progress = stored(code), source = sourceId(entry)
      const known = new Set(list(code).map(sourceId))
      if (!known.has(source)) return
      progress.done = [...new Set([...progress.done, source].filter(x => known.has(x)))]
      progress.transfers = progress.transfers.filter(t => known.has(t.source) && t.source !== source)
      if (transfer) progress.transfers.push({ source, ...transfer })
      // Store the candidate slots atomically with the mark that prevents another import.
      save(code, progress)
    },
    acknowledge({ code, room }: Destination, state: VaultAppState, confirmed: Set<string> | undefined, main: boolean): void {
      if (!state.lastHash) return
      const progress = stored(code)
      let changed = false
      for (const t of activeTransfers(code, progress)) {
        if (main && (t.ack?.room !== room || t.parts.some(p => !p.moved))) {
          if (t.ack?.room !== room) for (const p of t.parts) delete p.moved
          t.ack = { room, hash: state.lastHash }
          changed = true
        }
        // Another device may advance the main head before this room accepts an omitted part.
        if (t.ack?.room !== room) continue
        for (const p of t.parts) {
          if (p.moved || !confirmed?.has(p.id)) continue
          const part = state.parts[p.id]
          if (part?.headHash && part.hash === p.hash) { p.moved = true; changed = true }
        }
      }
      if (changed) save(code, progress)
    },
    moved({ code, room }: Destination): MovedSlot[] {
      const slots = new Map<string, MovedSlot>()
      if (code) for (const t of activeTransfers(code, stored(code))) {
        if (t.ack?.room !== room) continue
        const add = (slot: string) => slots.set(t.room + '\n' + slot, { room: t.room, slot })
        add(t.slot)
        for (const part of t.parts) if (part.moved) add(part.slot)
      }
      return [...slots.values()]
    },
  }
}
export type PreviousVaults = ReturnType<typeof createPreviousVaults>
