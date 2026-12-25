import { parseVaultCode } from './code.js'
import { isRecord } from './core/parse.js'
import { validVaultRoom } from './settings.js'
import { isForeign, read, write } from './stored.js'

/** A vault used before the current code. Without `room`, its data is in the automatic room of its code. */
export interface PreviousVault { code: string; room?: string }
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
    if (!code || !isRecord(item) || item.room !== undefined && (typeof item.room !== 'string' || !validVaultRoom(item.room))) return null
    if (code === current) continue
    const entry: PreviousVault = { code, ...(item.room !== undefined ? { room: item.room } : {}) }
    entries.set(id(entry), entry)
  }
  return entries.size <= MAX_PREVIOUS_VAULTS ? [...entries.values()] : null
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
