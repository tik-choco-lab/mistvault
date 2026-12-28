import { expect, it, vi } from 'vitest'
import { EscrowClient } from '../core/client.js'
import { deriveEscrowKeys, utf8 } from '../core/crypto.js'
import type { EscrowMessage, EscrowPut } from '../core/protocol.js'
import { app, client, code, empty, harness, MemoryProvider, ready, remote, settings } from '../testing/regression-helpers.js'

/** Like mistl: stores one PUT per peer at a time and answers "busy" to any other. */
class SinglePutProvider extends MemoryProvider {
  storing = false
  refused = 0
  /** PUTs refused because of uploads from other peers. */
  occupied = (_put: EscrowPut) => false
  override async answer(room: string, m: EscrowMessage) {
    if (m.type !== 'escrow_put') return super.answer(room, m)
    if (this.storing || this.occupied(m)) {
      this.refused++
      this.reply(room, { v: 1, type: 'escrow_error', id: m.id, code: 'busy', message: 'busy' })
      return
    }
    this.storing = true
    await new Promise(resolve => setTimeout(resolve, 20))
    this.storing = false
    await super.answer(room, m)
  }
  get puts() { return this.requests.filter(m => m.type === 'escrow_put') }
}
const files = Array.from({ length: 6 }, (_, i) => ({ id: 'file-' + i, size: 4 }))
async function vaultWithFiles(provider: SinglePutProvider) {
  const h = harness(provider)
  settings(h.storage)
  const adapter = { ...h.adapter, parts: { list: (s: { files: typeof files }) => s.files, read: async (id: string) => utf8(id.slice(-4)), has: async () => true, write: async () => {} } }
  Object.assign(h.adapter, adapter)
  const vault = h.start()
  await ready(vault)
  await vault.saveNow()
  expect(vault.getView().status).toBe('saved')
  provider.requests.length = 0; provider.refused = 0; provider.storageAdd.mockClear()
  return { h, vault }
}
const save = async (c: EscrowClient, name: string, options: { timeoutMs?: number; signal?: AbortSignal } = {}) =>
  c.saveWithKeys(await deriveEscrowKeys(app, name), utf8(name), { schema: 'test/1', seq: 1, parent: null, ...options })

it('saves six attachments and the list to a provider that stores one PUT at a time', async () => {
  const provider = new SinglePutProvider(), { h, vault } = await vaultWithFiles(provider)
  h.edit({ ...empty(), files })
  await vault.saveNow()
  expect(vault.getView()).toMatchObject({ status: 'saved', parts: { stored: 6, pending: 0, omitted: 0 } })
  expect((await remote(provider)).files).toEqual(files)
  expect(provider.refused).toBe(0)
  expect(provider.puts).toHaveLength(7)
})
it('sends a refused attachment or list again without uploading it twice', async () => {
  const provider = new SinglePutProvider(), { h, vault } = await vaultWithFiles(provider)
  const seen = new Set<string>()
  provider.occupied = put => { const first = !seen.has(put.head.cid); seen.add(put.head.cid); return first }
  h.edit({ ...empty(), files })
  await vault.saveNow()
  expect(vault.getView()).toMatchObject({ status: 'saved', parts: { stored: 6, omitted: 0 } })
  expect((await remote(provider)).files).toEqual(files)
  expect(provider.refused).toBe(7)
  expect(provider.storageAdd).toHaveBeenCalledTimes(7)
})
it('does not count waiting for a busy provider or an earlier save as PUT time', async () => {
  const provider = new SinglePutProvider(), c = new EscrowClient(provider, 'vault', { putTimeoutMs: 400 })
  try {
    await c.waitForProvider()
    let refusals = 2
    provider.occupied = () => refusals-- > 0
    const results = await Promise.all([save(c, 'one'), save(c, 'two')])
    expect(results.map(r => r.type)).toEqual(['ack', 'ack'])
    expect(provider.refused).toBe(2)
  } finally { c.dispose() }
})
it('keeps an explicit timeout as the limit of the whole save', async () => {
  const provider = new SinglePutProvider(), c = client(provider)
  provider.occupied = () => true
  const started = Date.now()
  expect(await save(c, 'one', { timeoutMs: 600 })).toMatchObject({ type: 'error', code: 'busy' })
  expect(Date.now() - started).toBeLessThan(700)
})
it('reports a provider that stays busy after a minute', async () => {
  const provider = new SinglePutProvider(), c = client(provider)
  await c.waitForProvider()
  provider.occupied = () => true
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
  let result: unknown
  const saving = save(c, 'one').then(r => { result = r })
  const started = Date.now()
  while (!result && Date.now() - started < 120000) { await vi.advanceTimersByTimeAsync(50); await new Promise(resolve => setImmediate(resolve)) }
  await saving
  expect(result).toMatchObject({ type: 'error', code: 'busy' })
  expect(Date.now() - started).toBeGreaterThanOrEqual(60000)
  expect(Date.now() - started).toBeLessThan(75000)
})
it('stops waiting when cancelled or closed, and lets later saves continue', async () => {
  const provider = new SinglePutProvider(), c = client(provider), cancel = new AbortController()
  await c.waitForProvider()
  provider.occupied = () => true
  const first = save(c, 'one', { signal: cancel.signal })
  await vi.waitFor(() => expect(provider.refused).toBe(1))
  cancel.abort()
  expect(await first).toMatchObject({ type: 'error', code: 'timeout' })
  provider.occupied = () => false
  expect((await save(c, 'two')).type).toBe('ack')
  provider.occupied = () => true
  const third = save(c, 'three'), waiting = save(c, 'four'), refused = provider.refused
  await vi.waitFor(() => expect(provider.refused).toBeGreaterThan(refused))
  c.dispose()
  expect(await third).toMatchObject({ type: 'error', code: 'closed' })
  expect(await waiting).toMatchObject({ type: 'error', code: 'closed' })
})
