import { expect, it, vi } from 'vitest'
import { deriveEscrowKeys, utf8 } from '../core/crypto.js'
import type { EscrowMessage } from '../core/protocol.js'
import { app, client, code, harness, MemoryProvider, ready, record, remote, schema, seed, settings } from '../testing/regression-helpers.js'

/** Like mistl while it moves existing data into a replicated room: refuses every request with `busy`. */
class MigratingProvider extends MemoryProvider {
  migrating = false
  refused: EscrowMessage['type'][] = []
  override async answer(room: string, m: EscrowMessage) {
    if (!this.migrating || !('id' in m)) return super.answer(room, m)
    this.refused.push(m.type)
    this.reply(room, { v: 1, type: 'escrow_error', id: m.id, code: 'busy', message: 'busy' })
  }
}
// Far below the 4 s read and 45 s write timeouts, so a dropped answer cannot pass.
const FAST_MS = 1000
async function fast<T>(run: () => Promise<T>): Promise<T> {
  const started = performance.now(), result = await run()
  expect(performance.now() - started).toBeLessThan(FAST_MS)
  return result
}

it('ends reads, writes and deletions at once during a migration, and accepts them afterwards', async () => {
  const provider = new MigratingProvider(), keys = await deriveEscrowKeys(app, code)
  const { head } = await seed(provider, record('stored')), c = client(provider)
  await c.waitForProvider()
  provider.migrating = true
  await fast(() => expect(c.getHead(keys.slot)).rejects.toMatchObject({ code: 'busy' }))
  expect(await fast(() => c.put(head))).toMatchObject({ type: 'error', code: 'busy' })
  expect(await fast(() => c.deleteWithKeys(keys, head))).toMatchObject({ type: 'error', code: 'busy' })
  expect(provider.refused).toEqual(['escrow_get', 'escrow_put', 'escrow_delete'])

  provider.migrating = false
  expect(await c.getHead(keys.slot)).toEqual(head)
  expect(await c.put(head)).toMatchObject({ type: 'ack', seq: 1 })
  expect(await c.deleteWithKeys(keys, head)).toEqual({ type: 'deleted' })
})
it('sends a save again by itself until the migration ends', async () => {
  const provider = new MigratingProvider(), c = client(provider)
  await c.waitForProvider()
  provider.migrating = true
  const saving = c.saveWithKeys(await deriveEscrowKeys(app, code), utf8('{}'), { schema, seq: 1, parent: null })
  await vi.waitFor(() => expect(provider.refused).toEqual(['escrow_put', 'escrow_put']), { timeout: FAST_MS })
  provider.migrating = false
  expect(await saving).toMatchObject({ type: 'ack', seq: 1 })
})
it('shows a vault opened during a migration as busy, then restores and saves on retry', async () => {
  const provider = new MigratingProvider(), h = harness(provider)
  await seed(provider, record('stored'))
  settings(h.storage)
  provider.migrating = true
  const v = h.start()
  // Three reads with short pauses between them, still less than one read timeout.
  await vi.waitFor(() => expect(v.getView().status).toBe('error'), { timeout: 3000 })
  expect(v.getView().error).toContain('busy')
  provider.migrating = false
  await v.restoreNow()
  await ready(v)
  expect(h.box.data).toEqual(record('stored'))
  h.edit(record('edited', 2))
  await v.saveNow()
  expect(v.getView()).toMatchObject({ status: 'saved' })
  expect(v.getView().error).toBeUndefined()
  expect(await remote(provider)).toEqual(record('edited', 2))
})
