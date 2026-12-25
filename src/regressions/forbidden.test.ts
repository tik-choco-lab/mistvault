import { expect, it, vi } from 'vitest'
import type { EscrowMessage } from '../core/protocol.js'
import { MemoryProvider, harness, ready, record, remote, settings } from '../testing/regression-helpers.js'

class DenyingProvider extends MemoryProvider {
  denied = new Set<EscrowMessage['type']>()
  override async answer(room: string, m: EscrowMessage) {
    if (this.denied.has(m.type) && 'id' in m) this.reply(room, { v: 1, type: 'escrow_error', id: m.id, code: 'forbidden', message: 'forbidden' })
    else await super.answer(room, m)
  }
}

// The limits below are shorter than the 4 s read and 45 s write timeouts.
it.each(['escrow_get', 'escrow_put'] as const)('shows a denied %s as a permission error and recovers once allowed', async type => {
  const provider = new DenyingProvider(), h = harness(provider)
  settings(h.storage); h.box.data = record('local'); provider.denied.add(type)
  const v = h.start()
  if (type === 'escrow_put') { await ready(v); void v.saveNow() }
  await vi.waitFor(() => expect(v.getView().status).toBe('error'), { timeout: 3000 })
  expect(v.getView().error).toContain('Permission denied')
  provider.denied.clear()
  await v.saveNow()
  expect(v.getView()).toMatchObject({ status: 'saved' })
  expect(v.getView().error).toBeUndefined()
  expect(await remote(provider)).toEqual(record('local'))
})
