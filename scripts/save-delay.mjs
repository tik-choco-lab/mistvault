#!/usr/bin/env node
// Measures how much a shorter save delay would write. Run `npm run build` first; prints Markdown.
//   node scripts/save-delay.mjs [--delays 8,4,2,1] [--sizes 10,100,1000,5000] (seconds, kB of JSON)
// Bytes per save are measured on the built package with an in-memory provider. The number of saves
// follows the rule in src/session.ts: save after `delay` of quiet, or 60 s after the first unsaved edit.
// Every save sends the whole state again. Attachments are separate and not included.
import { realpathSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'

export const MAXIMUM = 60
/** Times of the saves for sorted edit times, in seconds. The save itself is taken to be instant. */
export function saveTimes(edits, delay, maximum = MAXIMUM) {
  const saves = []
  let first, due
  for (const at of edits) {
    if (due !== undefined && due <= at) { saves.push(due); first = undefined }
    first ??= at
    due = Math.min(at + delay, first + maximum)
  }
  if (due !== undefined) saves.push(due)
  return saves
}
const every = (step, total) => Array.from({ length: Math.ceil(total / step) }, (_, i) => i * step)
export const patterns = {
  'one edit': [0],
  'edit every 1.5 s for 10 min': every(1.5, 600),
  'edit every 5 s for 10 min': every(5, 600),
  'edit every 30 s for 10 min': every(30, 600),
}

/** Deterministic text of unrelated words, so that it compresses roughly like notes. */
function text(bytes, seed) {
  let x = seed, out = ''
  const next = n => { x = (Math.imul(x, 1103515245) + 12345) >>> 0; return (x >>> 8) % n }
  const words = Array.from({ length: 4000 }, () => Array.from({ length: 2 + next(9) }, () => 'etaoinshrdlucmfwypvbgkjqxz'[Math.min(next(26), next(26))]).join(''))
  while (out.length < bytes) out += words[Math.min(next(4000), next(4000))] + ' '
  return out.slice(0, bytes)
}
export async function measureSave(kilobytes, rounds = 5) {
  const { createVault } = await import('../dist/index.js')
  const { MemoryProvider, memoryStorage } = await import('../dist/testing/index.js')
  const provider = new MemoryProvider(), listeners = new Set()
  let data = Object.fromEntries(Array.from({ length: kilobytes }, (_, i) => ['note-' + i, { at: 1, text: text(970, i + 1) }]))
  let uploaded = 0, messages = 0
  const { storageAdd } = provider, send = provider.send.bind(provider)
  provider.storageAdd = (name, bytes) => { uploaded += bytes.byteLength; return storageAdd(name, bytes) }
  provider.send = (room, to, bytes) => { messages += bytes.byteLength; send(room, to, bytes) }
  const vault = createVault({ storage: memoryStorage(), transport: provider, adapter: {
    app: 'save-delay', schema: 'save-delay/1', snapshot: () => structuredClone(data), parse: x => x,
    merge: (local, remote) => ({ ...remote, ...local }), apply: next => { data = next },
    subscribe: cb => { listeners.add(cb); return () => listeners.delete(cb) } } })
  try {
    vault.enable(); await vault.saveNow()
    if (vault.getView().status !== 'saved') throw new Error('First save failed: ' + JSON.stringify(vault.getView()))
    uploaded = messages = 0
    const start = performance.now()
    for (let i = 0; i < rounds; i++) {
      data['note-0'] = { at: i + 2, text: text(970, 100000 + i) }
      const seq = vault.getView().lastSeq
      for (const cb of listeners) cb()
      await vault.saveNow()
      if (vault.getView().lastSeq !== seq + 1) throw new Error('Expected exactly one save: ' + JSON.stringify(vault.getView()))
    }
    return { json: Buffer.byteLength(JSON.stringify(data)), bytes: Math.round((uploaded + messages) / rounds), ms: (performance.now() - start) / rounds }
  } finally { vault.dispose() }
}

const size = bytes => bytes >= 999500 ? (bytes / 1e6).toFixed(1) + ' MB' : (bytes / 1e3).toFixed(bytes < 99500 ? 1 : 0) + ' kB'
const row = cells => console.log('| ' + cells.join(' | ') + ' |')
function numbers(value, name, integer) {
  const list = value.split(',').map(Number)
  if (!list.every(n => Number.isFinite(n) && n > 0 && (!integer || Number.isInteger(n)))) throw new Error('Invalid --' + name)
  return list
}
async function main() {
  const { values } = parseArgs({ options: { delays: { type: 'string', default: '8,4,2,1' }, sizes: { type: 'string', default: '10,100,1000,5000' } } })
  const delays = numbers(values.delays, 'delays'), sizes = numbers(values.sizes, 'sizes', true)
  const measured = []
  for (const kilobytes of sizes) measured.push(await measureSave(kilobytes))
  row(['State as JSON', 'Written per save', 'Time per save']); row(['---:', '---:', '---:'])
  for (const m of measured) row([size(m.json), size(m.bytes), m.ms.toFixed(0) + ' ms'])
  for (const [name, edits] of Object.entries(patterns)) {
    console.log(`\n${name}\n`)
    row(['Delay', 'Saves', ...measured.map(m => size(m.json))]); row(['---:', '---:', ...measured.map(() => '---:')])
    for (const delay of delays) {
      const saves = saveTimes(edits, delay).length
      row([delay + ' s', saves, ...measured.map(m => size(m.bytes * saves))])
    }
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) await main()
