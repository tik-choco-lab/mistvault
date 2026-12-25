import { expect, it, vi } from 'vitest'
import { deriveEscrowKeys } from '../core/crypto.js'
import { headHash } from '../core/head.js'
import { encodeEscrowMessage } from '../core/protocol.js'
import type { EscrowMessage } from '../core/protocol.js'
import { app, client, code, harness, MemoryProvider, ready, record, remote, seed, settings } from '../testing/regression-helpers.js'

const slot = (await deriveEscrowKeys(app, code)).slot
const gets = (provider: MemoryProvider) => provider.requests.filter(m => m.type === 'escrow_get').length
const puts = (provider: MemoryProvider) => provider.requests.filter(m => m.type === 'escrow_put').length
const hint = (provider: MemoryProvider, head: string | null, from = 'provider', target = slot) => {
  const bytes = encodeEscrowMessage({ v: 1, type: 'escrow_changed', slot: target, head })
  for (const cb of provider.messages.get('vault') ?? []) cb(from, bytes)
}
// Fake clocks do not wait for real cryptography, so give it a moment after each step.
const realTimeout = setTimeout
async function advance(ms: number, step: number, before?: (i: number) => void) {
  for (let i = 0; i < ms / step; i++) {
    before?.(i); await vi.advanceTimersByTimeAsync(step)
    await new Promise(resolve => realTimeout(resolve, 10))
  }
}
async function pair(provider = new MemoryProvider(), notify = true) {
  provider.notify = notify
  const a = harness(provider), b = harness(provider)
  settings(a.storage); const va = a.start(); await va.saveNow()
  settings(b.storage); const vb = b.start(); await ready(vb); await vb.saveNow()
  await va.restoreNow()
  return { provider, a, b, va, vb }
}
async function single() {
  const h = harness(); settings(h.storage)
  const first = await seed(h.provider, record('first')), v = h.start(); await ready(v)
  h.provider.requests.length = 0
  return { ...h, v, first }
}

it('shows an edit on another visible device within two seconds of the save', async () => {
  const { a, b, va } = await pair()
  const edited = performance.now(), seq = va.getView().lastSeq
  a.edit(record('from A', 5))
  await vi.waitFor(() => expect(va.getView().lastSeq).toBeGreaterThan(seq), { timeout: 15000, interval: 5 })
  const saved = performance.now()
  await vi.waitFor(() => expect(b.box.data.records.item?.value).toBe('from A'), { timeout: 2000, interval: 5 })
  const shown = performance.now()
  console.log(`edit to save ${Math.round(saved - edited)} ms, save to other device ${Math.round(shown - saved)} ms, edit to other device ${Math.round(shown - edited)} ms`)
}, 30000)

it('keeps up with saves in quick succession', async () => {
  const { a, b, va } = await pair()
  for (let i = 1; i <= 5; i++) { a.edit(record('edit ' + i, 10 + i)); await va.saveNow() }
  await vi.waitFor(() => expect(b.box.data.records.item?.value).toBe('edit 5'), { timeout: 2000, interval: 5 })
})

it('still converges through the periodic check when no hint arrives', async () => {
  vi.useFakeTimers()
  const { a, b, va } = await pair(undefined, false)
  a.edit(record('from A', 5)); await va.saveNow()
  await vi.advanceTimersByTimeAsync(50000)
  expect(b.box.data.records.item?.value).not.toBe('from A')
  await vi.advanceTimersByTimeAsync(10000)
  await vi.waitFor(() => expect(b.box.data.records.item?.value).toBe('from A'))
})

it('ignores hints from undiscovered peers, for other slots and for the current head', async () => {
  const { provider, v, first } = await single()
  hint(provider, 'f'.repeat(64), 'stranger'); hint(provider, 'f'.repeat(64), 'provider', '0'.repeat(32)); hint(provider, first.hash)
  await new Promise(resolve => setTimeout(resolve, 50))
  expect(provider.requests).toEqual([]); expect(v.getView().status).toBe('restored')
})

it('limits checks for false and repeated hints and keeps the verified data', async () => {
  const { provider, box, v } = await single()
  vi.useFakeTimers()
  await advance(4000, 100, i => hint(provider, i % 2 ? null : 'f'.repeat(64)))
  expect(gets(provider)).toBeGreaterThan(0); expect(gets(provider)).toBeLessThanOrEqual(5)
  expect(puts(provider)).toBe(0); expect(v.getView().lastSeq).toBe(1)
  expect(box.data).toEqual(record('first'))
})

it('does not go back when hints arrive out of order', async () => {
  const { provider, box, v, first } = await single()
  const second = await seed(provider, record('second', 2), 2, first.hash)
  hint(provider, second.hash)
  await vi.waitFor(() => expect(box.data.records.item.value).toBe('second'))
  provider.requests.length = 0
  hint(provider, first.hash)
  await vi.waitFor(() => expect(gets(provider)).toBe(1), { timeout: 3000 })
  await ready(v)
  expect(box.data.records.item.value).toBe('second'); expect(v.getView().lastSeq).toBe(2)
})

it('rejects an announced head whose signature does not verify', async () => {
  const { provider, box, v, first } = await single()
  await seed(provider, record('forged', 9), 2, first.hash)
  const head = provider.heads.get(slot)!, forged = { ...head, at: head.at + 1 }
  provider.heads.set(slot, forged); hint(provider, await headHash(forged))
  await vi.waitFor(() => expect(v.getView().status).toBe('error'), { timeout: 5000 })
  expect(box.data.records.item.value).toBe('first'); expect(v.getView().lastSeq).toBe(1)
})

it('checks a hint received while hidden once the page is visible', async () => {
  const doc = Object.assign(new EventTarget(), { visibilityState: 'visible' }); vi.stubGlobal('document', doc)
  const { provider, box, first } = await single()
  doc.visibilityState = 'hidden'
  const second = await seed(provider, record('second', 2), 2, first.hash)
  provider.requests.length = 0
  hint(provider, second.hash)
  await new Promise(resolve => setTimeout(resolve, 50))
  expect(gets(provider)).toBe(0)
  doc.visibilityState = 'visible'; doc.dispatchEvent(new Event('visibilitychange'))
  await vi.waitFor(() => expect(box.data.records.item.value).toBe('second'))
})

it('does not let devices with disagreeing merges trigger uploads on each other', async () => {
  vi.useFakeTimers()
  const { provider, a, b, va } = await pair()
  // Each app version normalizes to its own form, so neither accepts the other's result as final.
  for (const [h, name] of [[a, 'A'], [b, 'B']] as const) {
    const merge = h.adapter.merge
    h.adapter.merge = (local, other) => ({ ...merge(local, other), files: [{ id: 'version-' + name, size: 1 }] })
  }
  provider.requests.length = 0
  a.edit(record('edit', 5)); await va.saveNow()
  await advance(40000, 1000)
  expect(b.box.data.records.item.value).toBe('edit')
  expect(puts(provider)).toBe(1)
})

it('asks the provider that announced the change before one that may lag', async () => {
  const provider = new MemoryProvider(), sent: [string | null, EscrowMessage['type']][] = []
  const send = provider.send.bind(provider)
  provider.send = (room, to, bytes) => {
    const { type } = JSON.parse(new TextDecoder().decode(bytes))
    if (type === 'escrow_get') sent.push([to, type]); else send(room, to, bytes)
  }
  const c = client(provider); await c.waitForProvider()
  const advertise = encodeEscrowMessage({ v: 1, type: 'escrow_provider', version: 1, maxBlob: 1024, features: ['notify'] })
  for (const cb of provider.messages.get('vault')!) cb('a-lagging', advertise)
  const heads: (string | null)[] = [], off = c.onChanged(slot, head => heads.push(head))
  const target = async () => { sent.length = 0; void c.getHead(slot).catch(() => {}); await vi.waitFor(() => expect(sent).toHaveLength(1)); return sent[0][0] }
  expect(await target()).toBe('a-lagging')
  hint(provider, null)
  expect(heads).toEqual([null]); expect(await target()).toBe('provider')
  off(); hint(provider, null)
  expect(heads).toHaveLength(1)
})

it('leaves the final data identical on both devices and the provider', async () => {
  const { provider, a, b, va, vb } = await pair()
  a.edit({ ...a.box.data, records: { ...a.box.data.records, a: { at: 5, value: 'A' } } })
  b.edit({ ...b.box.data, records: { ...b.box.data.records, b: { at: 5, value: 'B' } } })
  await va.saveNow(); await vb.saveNow()
  await vi.waitFor(() => { for (const h of [a, b]) expect(Object.keys(h.box.data.records).sort()).toEqual(['a', 'b']) }, { timeout: 4000 })
  expect(Object.keys((await remote(provider)).records).sort()).toEqual(['a', 'b']); expect(provider.failures).toEqual([])
})
