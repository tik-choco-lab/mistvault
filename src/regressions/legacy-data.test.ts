import { describe, expect, it, vi } from 'vitest'
import {
  appStateKey, createScopeVault, decryptBlob, deriveAutoRoom, deriveEscrowKeys, derivePartKeys,
  defaultSettings, gunzip, headHash, loadAppState, loadSettings, PART_SCHEMA, saveSettings, SETTINGS_KEY, sha256, signHead, utf8, verifyHead,
} from '../index.js'
import type { EscrowHead, EscrowKeys } from '../index.js'
import { vector } from '../core/vectors.fixture.js'
import { DEFAULT_MAX_PART_BYTES } from '../parts.js'
import { scopeStateKey } from '../scopeKey.js'
import { client, empty, harness } from '../testing/regression-helpers.js'
import type { MemoryProvider } from '../testing/regression-helpers.js'
import { decode, device, load, manifest, nextSchema, providerFrom, puts, schema, stored, versions } from './legacy-data.fixture.js'

async function readByCid(p: MemoryProvider, head: EscrowHead, keys: EscrowKeys) {
  expect(await verifyHead(head, keys)).toBe(true)
  const blob = await p.storageGet(head.cid)
  expect(await sha256(blob)).toBe(head.sha256)
  const bytes = await decryptBlob(keys.encKey, keys.slot, head.seq, blob)
  return JSON.parse(new TextDecoder().decode(head.comp === 'gzip' ? await gunzip(bytes) : bytes))
}

it('writes v1 part heads while published and current clients share a vault', async () => {
  // Every release in versions.json rejects unknown part schemas and would lose
  // access to the attachment. Changing the write format requires a documented migration.
  expect(PART_SCHEMA).toBe('tc-vault/part/1')
  const { fixture: f } = load(versions[0].version)
  const h = device(f, f.first)
  const v = h.start(), id = 'new-attachment', bytes = utf8('新しい添付')
  h.parts.set(id, bytes)
  h.edit({ ...h.box.data, files: [...h.box.data.files, { id, size: bytes.length }] })
  await v.saveNow()
  expect(v.getView().status).toBe('saved')
  const { slot } = await derivePartKeys(f.app, f.code, id)
  expect(puts(h.provider)).toContain(slot)
  expect(h.provider.heads.get(slot)).toMatchObject({ schema: 'tc-vault/part/1', v: 1, comp: 'none' })
})

it('keeps an app disabled in memory when another controller changes the settings', () => {
  const h = harness(), key = appStateKey(h.adapter.app), future = '{ "v": 2 }'
  h.storage.setItem(key, future)
  const v = h.start()
  v.setAppEnabled(false)
  saveSettings({ ...defaultSettings(), mode: 'auto', code: 'tcv1-' + 'a'.repeat(26) }, h.storage)
  expect(v.getView()).toMatchObject({ appEnabled: false, status: 'off' })
  expect(h.storage.getItem(key)).toBe(future)
})

describe.each(versions)('published MistVault $version', pin => {
  const { bytes, fixture: f } = load(pin.version)
  const { app, room, code, first, second, interrupted, scope } = f
  const slot = second.expected.slot, old = second.provider.heads[slot]
  const keys = () => deriveEscrowKeys(app, code)

  it('matches the frozen bytes and pinned npm provenance, including the current release', async () => {
    expect(await sha256(bytes)).toBe(manifest[pin.version + '.json'])
    expect(f.generator).toMatchObject(pin)
    expect(f.vector).toEqual({ slot: vector.slot, writer: vector.writer_b64u, autoRoom: vector.autoRoom })
    const { app, roomId } = vector.input
    expect(await deriveEscrowKeys(app, roomId)).toMatchObject({ slot: f.vector.slot, writer: f.vector.writer })
    expect(await deriveAutoRoom(app, roomId)).toBe(f.vector.autoRoom)
  })

  it('verifies every published signature, decrypts every slot and rejoins the chunks', async () => {
    const previous = first.provider.heads[slot]
    expect(previous).toMatchObject({ seq: 1, parent: null, comp: 'gzip', schema })
    expect(old).toMatchObject({ seq: 2, parent: await headHash(previous), comp: 'gzip', schema })
    expect(second.provider.blobs[previous.cid]).toBe(first.provider.blobs[previous.cid])
    for (const snapshot of [first, second, scope, interrupted]) {
      const { expected, provider } = snapshot
      const secret = snapshot === scope ? f.roomId : code
      const reader = client(providerFrom(snapshot), room)
      const main = await deriveEscrowKeys(app, secret)
      expect(main).toMatchObject({ slot: expected.slot, writer: expected.writer })
      expect(await deriveAutoRoom(snapshot === scope ? app : 'tc-vault', secret)).toBe(expected.autoRoom)
      expect(Object.keys(provider.heads).sort()).toEqual(Object.keys(expected.slots).sort())
      const restored = new Map<string, Uint8Array>()
      for (const [id, head] of Object.entries(provider.heads)) {
        const { partId, plaintextSha256, ...fields } = expected.slots[id]
        const derived = partId ? await derivePartKeys(app, secret, partId) : main
        expect(derived.slot).toBe(id)
        expect(derived.writer).toBe(fields.writer)
        expect(head).toMatchObject(fields)
        expect(await verifyHead(head, derived)).toBe(true)
        const latest = await reader.fetchLatestWithKeys(derived)
        expect(latest?.head).toEqual(head)
        const plaintext = latest!.plaintext
        expect(await sha256(plaintext)).toBe(plaintextSha256)
        if (partId) {
          expect(head.schema).toBe(PART_SCHEMA)
          expect(plaintext).toEqual(decode(snapshot.parts[partId]))
          restored.set(partId, plaintext)
        } else {
          expect(JSON.parse(new TextDecoder().decode(plaintext))).toEqual(expected.body)
        }
      }
      if (snapshot !== scope) {
        expect(expected.chunks).toHaveLength(3)
        expect(await sha256(Buffer.concat(expected.chunks!.map(id => restored.get(id)!)))).toBe(expected.fileSha256)
      }
    }
  })

  it('restores only referenced parts on an empty device', async () => {
    const h = device(f, second, true), v = h.start()
    expect(v.importCode(code)).toBe(true)
    expect(v.configure('custom', room)).toBe(true)
    await v.restoreNow()
    expect(h.box.data).toEqual(second.expected.body)
    expect(h.parts.size).toBe(3)
    for (const { id } of second.expected.body.files) expect(h.parts.get(id)).toEqual(decode(second.parts[id]))
    expect(v.getView()).toMatchObject({ status: 'restored', lastSeq: 2, parts: { pending: 0 } })
    expect(puts(h.provider)).toEqual([])
  })

  it('reopens the saved settings and inventory without uploading unchanged parts', async () => {
    const h = device(f, second)
    expect(loadSettings(h.storage)).toMatchObject({ v: 1, code, mode: 'custom', room })
    const before = loadAppState(app, h.storage)
    expect(before).toMatchObject({ lastSeq: 2, lastHash: await headHash(old), dirty: false, partsObservedSeq: 2 })
    expect(before.parts.removed.unreferencedSince).toBe(h.now())
    const v = h.start()
    await v.restoreNow()
    await v.saveNow()
    expect(v.getView()).toMatchObject({ lastSeq: 2, status: 'restored', parts: { pending: 0 } })
    expect(loadAppState(app, h.storage).parts).toEqual(before.parts)
    expect(puts(h.provider)).toEqual([])
    expect(stored(h.provider)).toEqual(second.provider)
  })

  it('reopens the scope with its saved configuration and watermark', async () => {
    const h = device(f, scope)
    const key = scopeStateKey(app, f.roomId)
    expect(Object.keys(scope.storage)).toEqual([key])
    const state = JSON.parse(scope.storage[key])
    expect(state).toMatchObject({ v: 1, lastSeq: 1, lastHash: await headHash(scope.provider.heads[scope.expected.slot]) })
    h.box.data = empty()
    const v = createScopeVault({ app, roomId: f.roomId, nodeId: 'reader', adapter: h.adapter,
      storage: h.storage, transport: h.provider, now: h.now })
    try {
      expect(v.getView()).toMatchObject({ config: state.cfg, lastSeq: 1, providerSeen: true })
      await v.restoreNow()
      expect(h.box.data).toEqual(scope.expected.body)
      expect(puts(h.provider)).toEqual([])
    } finally { v.dispose() }
  })

  function migration() {
    const h = device(f, second)
    h.adapter.schema = nextSchema
    h.adapter.legacySchemas = [schema]
    h.adapter.parse = vi.fn(h.adapter.parse)
    return h
  }

  it('migrates on save and preserves the previous ciphertext by CID', async () => {
    const h = migration(), v = h.start()
    await v.saveNow()
    expect(h.adapter.parse).toHaveBeenCalledWith(second.expected.body, schema)
    expect(v.getView().status).toBe('saved')
    const next = h.provider.heads.get(slot)!
    expect(next).toMatchObject({ schema: nextSchema, seq: old.seq + 1, parent: await headHash(old) })
    expect(puts(h.provider)).toEqual([slot])
    expect(await readByCid(h.provider, next, await keys())).toEqual(second.expected.body)
    expect(await readByCid(h.provider, old, await keys())).toEqual(second.expected.body)
  })

  it('finishes an interrupted save without resending the acknowledged new part', async () => {
    const h = device(f, interrupted), state = loadAppState(app, h.storage)
    const part = await derivePartKeys(app, code, 'new-part'), previous = interrupted.provider.heads[slot]
    expect(state).toMatchObject({ dirty: true, lastSeq: 1, lastHash: await headHash(previous) })
    expect(state.parts['new-part'].headHash).toBe(await headHash(interrupted.provider.heads[part.slot]))
    expect(interrupted.expected.body.files.map(p => p.id)).not.toContain('new-part')
    expect(interrupted.box.files.map(p => p.id)).toContain('new-part')
    const v = h.start()
    await v.saveNow()
    expect(v.getView()).toMatchObject({ status: 'saved', lastSeq: 2 })
    expect(puts(h.provider)).toEqual([slot])
    expect(h.provider.heads.get(slot)?.parent).toBe(await headHash(previous))
    expect(await readByCid(h.provider, h.provider.heads.get(slot)!, await keys())).toEqual(interrupted.box)
    expect(loadAppState(app, h.storage).dirty).toBe(false)
  })

  it.each(['storage', 'quota'])('keeps the original when migration fails at %s', async failure => {
    const h = migration(), before = loadAppState(app, h.storage)
    if (failure === 'storage') h.provider.storageAdd.mockRejectedValueOnce(new Error('Offline'))
    else h.provider.quota.add(slot)
    const v = h.start()
    await v.saveNow()
    expect(v.getView()).toMatchObject({ status: 'error', error: expect.stringContaining(failure === 'storage' ? 'Offline' : 'quota') })
    expect(h.adapter.parse).toHaveBeenCalledWith(second.expected.body, schema)
    const after = stored(h.provider)
    if (failure === 'storage') expect(after).toEqual(second.provider)
    else {
      // storageAdd precedes escrow_put. A quota rejection leaves an extra, unreachable blob.
      expect(puts(h.provider)).toEqual([slot])
      expect(after).toMatchObject(second.provider)
      expect(after.heads).toEqual(second.provider.heads)
      expect(h.provider.blobs.size).toBe(Object.keys(second.provider.blobs).length + 1)
    }
    expect(await readByCid(h.provider, old, await keys())).toEqual(second.expected.body)
    expect(loadAppState(app, h.storage)).toMatchObject({ v: 1, dirty: true, lastSeq: 2, lastHash: before.lastHash, parts: before.parts })
    expect(h.box.data).toEqual(second.box)
  })

  it('refuses an unsupported adapter schema before applying or saving', async () => {
    const h = device(f, second)
    h.box.data = empty()
    h.adapter.schema = nextSchema
    const v = h.start()
    await v.saveNow()
    expect(v.getView()).toMatchObject({ status: 'error', error: 'Unsupported vault schema' })
    expect(h.box.data).toEqual(empty())
    expect(puts(h.provider)).toEqual([])
    expect(stored(h.provider)).toEqual(second.provider)
  })

  it('ignores a future wire head without treating it as an empty slot', async () => {
    const h = device(f, second), p = h.provider
    const future = { ...old, v: 2 }
    p.heads.set(slot, future as EscrowHead)
    const reply = p.reply.bind(p)
    // The v1 encoder would reject this response before it reached the client.
    p.reply = (room, message) => {
      if (message.type !== 'escrow_head') return reply(room, message)
      for (const cb of p.messages.get(room) ?? []) cb('provider', utf8(JSON.stringify(message)))
    }
    vi.useFakeTimers()
    const v = h.start()
    await vi.waitFor(() => expect(p.requests.some(m => m.type === 'escrow_get')).toBe(true), { interval: 1 })
    await vi.advanceTimersByTimeAsync(4000)
    expect(v.getView()).toMatchObject({ status: 'error', error: 'Escrow request timed out' })
    expect(puts(p)).toEqual([])
    expect(p.heads.get(slot)).toEqual(future)
  })

  it('keeps a signed future part pending on a fresh device and never uploads a placeholder', async () => {
    const h = device(f, second, true), id = 'file-a.0'
    const part = await derivePartKeys(app, code, id)
    const { sig, ...fields } = second.provider.heads[part.slot]
    const future = await signHead({ ...fields, schema: 'tc-vault/part/2' }, part)
    h.provider.heads.set(part.slot, future)
    h.storage.setItem(SETTINGS_KEY, second.storage[SETTINGS_KEY])
    const v = h.start()
    await v.restoreNow()
    expect(v.getView().parts.pending).toBe(1)
    expect(h.parts.has(id)).toBe(false)
    await v.saveNow()
    expect(puts(h.provider)).not.toContain(part.slot)
    expect(h.provider.heads.get(part.slot)).toEqual(future)
  })

  it('reports an oversized part and saves the main data without replacing a future head', async () => {
    const h = device(f, second), id = 'file-a.0'
    const part = await derivePartKeys(app, code, id)
    const { sig, ...fields } = second.provider.heads[part.slot]
    const future = await signHead({ ...fields, schema: 'tc-vault/part/2' }, part)
    h.provider.heads.set(part.slot, future)
    const v = h.start()
    await v.restoreNow()
    h.edit({ ...h.box.data, files: h.box.data.files.map(file =>
      file.id === id ? { id, size: DEFAULT_MAX_PART_BYTES + 1 } : file) })
    await v.saveNow()
    expect(v.getView()).toMatchObject({ lastSeq: 3, parts: { omitted: 1 }, omittedParts: [id] })
    expect(puts(h.provider)).toEqual([slot])
    expect(h.provider.heads.get(part.slot)).toEqual(future)
  })

  it('refuses to replace a signed future part from a device holding older bytes', async () => {
    const h = device(f, second), id = 'file-a.0'
    const part = await derivePartKeys(app, code, id), before = second.provider.heads[part.slot]
    const newer = new Uint8Array(h.parts.get(id)!.length).fill(42)
    const put = await client(h.provider, room).saveWithKeys(part, newer,
      { schema: 'tc-vault/part/2', comp: 'none', seq: before.seq + 1, parent: await headHash(before) })
    expect(put.type).toBe('ack')
    const future = h.provider.heads.get(part.slot)!, requests = h.provider.requests.length
    h.edit({ ...h.box.data, records: { ...h.box.data.records, note: { at: 3, value: '三日目' } } })
    const v = h.start()
    await v.saveNow()
    expect(v.getView()).toMatchObject({ status: 'error', error: 'Unsupported part schema', lastSeq: 2 })
    expect(h.provider.requests.slice(requests).flatMap(m => m.type === 'escrow_put' ? [m.head.slot] : [])).toEqual([])
    expect(h.provider.heads.get(part.slot)).toEqual(future)
    expect(h.provider.heads.get(slot)).toEqual(old)
  })

  it('preserves future app state v2 while re-saving identical content', async () => {
    // With no usable watermark the in-memory session still starts dirty.
    const h = device(f, second), key = appStateKey(app)
    const future = JSON.stringify({ ...JSON.parse(second.storage[key]), v: 2, futureField: true }, null, 2)
    h.storage.setItem(key, future)
    const v = h.start()
    await v.restoreNow()
    expect(h.storage.getItem(key)).toBe(future)
    await v.saveNow()
    expect(h.storage.getItem(key)).toBe(future)
    expect(v.getView()).toMatchObject({ status: 'saved', lastSeq: 3 })
    const next = h.provider.heads.get(slot)!
    expect(next).toMatchObject({ seq: 3, parent: await headHash(old), schema })
    expect(await readByCid(h.provider, next, await keys())).toEqual(second.expected.body)
    for (const { id } of second.expected.body.files) {
      const latest = await client(h.provider, room).fetchLatestWithKeys(await derivePartKeys(app, code, id))
      expect(latest?.plaintext).toEqual(decode(second.parts[id]))
    }
  })

  it.each(['settings', 'app'])('leaves remote data alone at startup with future %s v2', async kind => {
    const h = device(f, second)
    const key = kind === 'settings' ? SETTINGS_KEY : appStateKey(app)
    const future = JSON.stringify({ ...JSON.parse(second.storage[key]), v: 2, futureField: true })
    h.storage.setItem(key, future)
    const v = h.start()
    await v.restoreNow()
    expect(v.getView().status).toBe(kind === 'settings' ? 'off' : 'restored')
    expect(h.storage.getItem(key)).toBe(future)
    expect(puts(h.provider)).toEqual([])
    expect(stored(h.provider)).toEqual(second.provider)
  })

  it('keeps future settings v2 off without resetting app state or starting a session', async () => {
    const h = device(f, second)
    const future = JSON.stringify({ ...JSON.parse(second.storage[SETTINGS_KEY]), v: 2, futureField: true }, null, 2)
    h.storage.setItem(SETTINGS_KEY, future)
    const v = h.start()
    expect(v.configure('custom', room)).toBe(false)
    expect(v.importCode(code)).toBe(false)
    expect(v.enable()).toBe(false)
    expect(v.disable()).toBe(false)
    saveSettings({ ...defaultSettings(), code, mode: 'auto' }, h.storage)
    await v.restoreNow()
    await v.saveNow()
    expect(v.getView()).toMatchObject({ status: 'off', hasCode: false })
    expect(h.provider.join).not.toHaveBeenCalled()
    expect(h.storage.getItem(SETTINGS_KEY)).toBe(future)
    expect(h.storage.getItem(appStateKey(app))).toBe(second.storage[appStateKey(app)])
  })

  it('preserves future scope state v2 and keeps the active scope in memory', async () => {
    const h = device(f, scope), key = scopeStateKey(app, f.roomId)
    const future = JSON.stringify({ ...JSON.parse(scope.storage[key]), v: 2, futureField: true }, null, 2)
    h.storage.setItem(key, future)
    h.box.data = empty()
    const v = createScopeVault({ app, roomId: f.roomId, nodeId: 'reader', adapter: h.adapter,
      storage: h.storage, transport: h.provider, now: h.now, defaultConfig: () => ({ mode: 'custom', room }) })
    try {
      expect(await v.materializeDefault()).toBe(true)
      await v.restoreNow()
      expect(h.box.data).toEqual(scope.expected.body)
      expect(h.storage.getItem(key)).toBe(future)
      await v.saveNow()
      expect(v.getView()).toMatchObject({ status: 'saved', lastSeq: 2, providerSeen: true })
      expect(h.storage.getItem(key)).toBe(future)
      const main = await deriveEscrowKeys(app, f.roomId)
      expect(await readByCid(h.provider, h.provider.heads.get(main.slot)!, main)).toEqual(scope.expected.body)
    } finally { v.dispose() }
  })
})
