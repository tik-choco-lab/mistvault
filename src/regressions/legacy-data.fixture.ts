/// <reference types="node" />
import { readFileSync } from 'node:fs'
import type { EscrowHead } from '../index.js'
import { empty, harness, MemoryProvider, memoryStorage } from '../testing/regression-helpers.js'
import type { Data } from '../testing/regression-helpers.js'

interface Pin { version: string; gitHead: string; integrity: string }
type Encoded = Record<string, string>
type Derivation = Pick<EscrowHead, 'slot' | 'writer'> & { autoRoom: string }
type Slot = Pick<EscrowHead, 'writer' | 'seq' | 'parent' | 'schema' | 'comp'> & { partId?: string; plaintextSha256: string }
export interface Snapshot {
  provider: { heads: Record<string, EscrowHead>; tombstones: Record<string, EscrowHead>; blobs: Encoded }
  storage: Encoded
  box: Data
  parts: Encoded
  expected: Derivation & { slots: Record<string, Slot>; body: Data; chunks?: string[]; fileSha256?: string }
}
interface Fixture {
  generator: Pin & { generatedAt: string }
  app: string; room: string; code: string; roomId: string; vector: Derivation
  first: Snapshot; second: Snapshot; interrupted: Snapshot; scope: Snapshot
}

const dir = new URL('fixtures/legacy-data/', import.meta.url)
export const { versions }: { versions: Pin[] } = JSON.parse(readFileSync(new URL('../../scripts/legacy-data/versions.json', import.meta.url), 'utf8'))
export const manifest: Encoded = JSON.parse(readFileSync(new URL('manifest.json', dir), 'utf8'))
export function load(version: string) {
  const bytes = readFileSync(new URL(version + '.json', dir))
  const fixture: Fixture = JSON.parse(bytes.toString('utf8'))
  return { bytes, fixture }
}

export const decode = (s: string) => new Uint8Array(Buffer.from(s, 'base64'))
export function providerFrom(snapshot: Snapshot) {
  const p = new MemoryProvider()
  for (const [slot, head] of Object.entries(snapshot.provider.heads)) p.heads.set(slot, { ...head })
  for (const [slot, head] of Object.entries(snapshot.provider.tombstones)) p.tombstones.set(slot, { ...head })
  for (const [cid, blob] of Object.entries(snapshot.provider.blobs)) p.blobs.set(cid, decode(blob))
  return p
}
export function stored(p: MemoryProvider) {
  return { heads: Object.fromEntries(p.heads), tombstones: Object.fromEntries(p.tombstones),
    blobs: Object.fromEntries([...p.blobs].map(([cid, bytes]) => [cid, Buffer.from(bytes).toString('base64')])) }
}
export function puts(p: MemoryProvider) {
  return p.requests.flatMap(m => m.type === 'escrow_put' ? [m.head.slot] : [])
}

export const schema = 'fixture/notes/1', nextSchema = 'fixture/notes/2'
export function device(f: Fixture, snapshot: Snapshot, fresh = false) {
  const storage = memoryStorage(), parts = new Map<string, Uint8Array>()
  if (!fresh) {
    for (const [key, value] of Object.entries(snapshot.storage)) storage.setItem(key, value)
    for (const [id, bytes] of Object.entries(snapshot.parts)) parts.set(id, decode(bytes))
  }
  const h = harness(providerFrom(snapshot), storage, { data: fresh ? empty() : structuredClone(snapshot.box) })
  h.adapter.app = f.app
  h.adapter.schema = schema
  h.adapter.parts = {
    list: data => data.files, read: async id => parts.get(id) ?? null, has: async id => parts.has(id),
    write: async (id, bytes) => { parts.set(id, bytes) },
  }
  // Keep the removed part within its GC grace period, even years from now.
  const now = () => Date.parse(f.generator.generatedAt)
  return { ...h, parts, now, start: () => h.start(h.provider, { now }) }
}
