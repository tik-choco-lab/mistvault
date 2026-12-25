import { parseVaultCode } from './code.js'
import { HASH_RE } from './core/head.js'
import { isRecord } from './core/parse.js'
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

/**
 * Previous vaults that this app still has to merge. Both records name the current code, so switching
 * codes, even from a version that does not know them, makes them inapplicable. Memory covers missing storage.
 */
export function createPreviousVaults(app: string, storage?: Storage) {
  let remembered: { code: string; previous: PreviousVault[] } | undefined
  const finished = new Set<string>()
  const list = (code: string): PreviousVault[] => {
    const raw = read(PREVIOUS_KEY, storage)
    if (isRecord(raw) && raw.v === 1 && raw.code === code) return parsePreviousVaults(raw.previous, code) ?? []
    return remembered?.code === code ? remembered.previous : []
  }
  const stored = (code: string): string[] => {
    const raw = read(previousDoneKey(app), storage)
    return isRecord(raw) && raw.v === 1 && raw.code === code && Array.isArray(raw.done)
      ? raw.done.filter((x): x is string => typeof x === 'string') : []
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
      const done = new Set(stored(code))
      return entries.filter(entry => !done.has(id(entry)) && !finished.has(code + '\n' + id(entry)))
    },
    finish(code: string, entry: PreviousVault): void {
      finished.add(code + '\n' + id(entry))
      const known = new Set(list(code).map(id))
      const done = new Set([...stored(code), id(entry)].filter(x => known.has(x)))
      write(previousDoneKey(app), { v: 1, code, done: [...done] }, storage)
    },
  }
}
export type PreviousVaults = ReturnType<typeof createPreviousVaults>
