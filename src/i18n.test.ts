import { expect, it } from 'vitest'
import { en, ja, messages, vaultMessage } from './i18n.js'
import type { VaultMessages } from './i18n.js'

it('falls back to English for optional messages missing from a legacy translation', () => {
  const { scopeRoomHint, extraRooms, copyAll, invalidRoom, partsOmitted, ...old } = ja
  const legacy: VaultMessages = old
  messages.ja = legacy
  try {
    for (const key of ['scopeRoomHint', 'extraRooms', 'copyAll', 'invalidRoom', 'partsOmitted'] as const) {
      expect(vaultMessage('ja', key)).toBe(en[key])
    }
    expect(vaultMessage('ja', 'title')).toBe(ja.title)
  } finally { messages.ja = ja }
})
