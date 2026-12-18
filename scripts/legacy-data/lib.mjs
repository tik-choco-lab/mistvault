// Shared by the manual generator and the cross-version runner. All vault APIs
// are supplied by the caller, including the provider's wire codec.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

export const name = '@tik-choco/mistvault'
export const pins = JSON.parse(readFileSync(new URL('versions.json', import.meta.url)))
export const sha256 = data => createHash('sha256').update(data).digest('hex')
export const json = data => JSON.stringify(data, null, 2) + '\n'

// The MISTL runner packs before isolation and imports only inside it.
export function unpackPublished(pin, work = tmpdir()) {
  assert.match(pin.version, /^\d+\.\d+\.\d+$/)
  mkdirSync(work, { recursive: true })
  const cwd = mkdtempSync(join(work, 'mistvault-'))
  const cleanup = () => rmSync(cwd, { recursive: true, force: true })
  try {
    execFileSync('npm', ['pack', name + '@' + pin.version, '--ignore-scripts', '--prefer-offline', '--loglevel=error'],
      { cwd, stdio: 'inherit' })
    const [file] = readdirSync(cwd).filter(f => f.endsWith('.tgz'))
    const tarball = readFileSync(join(cwd, file))
    const integrity = 'sha512-' + createHash('sha512').update(tarball).digest('base64')
    assert.equal(integrity, pin.integrity, 'Tarball integrity mismatch for ' + pin.version)
    execFileSync('tar', ['-xzf', file], { cwd, stdio: 'inherit' })
    const pkg = JSON.parse(readFileSync(join(cwd, 'package/package.json')))
    assert.equal(pkg.name, name)
    assert.equal(pkg.version, pin.version)
    return { dir: join(cwd, 'package'), sha1: createHash('sha1').update(tarball).digest('hex'), cleanup }
  } catch (error) {
    cleanup()
    throw error
  }
}

export async function withPublished(pin, work, run) {
  const { dir, sha1, cleanup } = unpackPublished(pin, work)
  try {
    const api = await import(pathToFileURL(join(dir, 'dist/index.js')))
    return await run(api, sha1)
  } finally { cleanup() }
}

export function checkout() {
  const git = (...args) => execFileSync('git', args, { cwd: new URL('../../', import.meta.url),
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }).trim()
  return { commit: git('rev-parse', 'HEAD'), dirty: Boolean(git('status', '--porcelain')) }
}

export class Provider {
  heads = new Map()
  tombstones = new Map()
  blobs = new Map()
  messages = new Map()
  peers = new Map()
  constructor(api) { this.api = api }
  async join() {}
  leave() {}
  onMessage(room, cb) { return this.listen(this.messages, room, cb) }
  onPeer(room, cb) { return this.listen(this.peers, room, cb) }
  listen(map, room, cb) {
    if (!map.has(room)) map.set(room, new Set())
    const set = map.get(room)
    set.add(cb)
    return () => set.delete(cb)
  }
  async storageAdd(_name, bytes) {
    const cid = 'cid-' + sha256(bytes)
    this.blobs.set(cid, new Uint8Array(bytes))
    return cid
  }
  async storageGet(cid) {
    assert(this.blobs.has(cid), 'Missing blob ' + cid)
    return this.blobs.get(cid)
  }
  send(room, _to, bytes) {
    const m = this.api.parseEscrowMessage(bytes)
    assert(m, 'Invalid request')
    const reply = fields => {
      const response = this.api.encodeEscrowMessage({ v: 1, id: m.id, ...fields })
      for (const cb of this.messages.get(room) ?? []) cb('provider', response)
    }
    // Propagate transport failures synchronously to the client.
    if (m.type === 'escrow_put' && m.head.slot === this.failSlot) throw new Error('Interrupted main put')
    void this.answer(m, reply).catch(error => {
      this.failure = error
      reply({ type: 'escrow_error', code: 'bad_request', message: error.message })
    })
  }
  async answer(m, reply) {
    const { verifyHead, headHash, fromBase64url, deleteSigningPayload } = this.api
    if (m.type === 'escrow_hello') return reply({ type: 'escrow_provider', version: 1,
      maxBlob: 33554432, features: ['delete', 'delete-continue'] })
    const slot = m.type === 'escrow_put' ? m.head.slot : m.slot
    const old = this.heads.get(slot) ?? null
    const conflict = () => reply({ type: 'escrow_error', code: 'conflict', head: old, message: 'Changed' })
    if (m.type === 'escrow_get') return reply({ type: 'escrow_head', slot, head: old })
    if (m.type === 'escrow_delete') {
      if (old) {
        const key = await crypto.subtle.importKey('raw', fromBase64url(old.writer), 'Ed25519', false, ['verify'])
        assert(await crypto.subtle.verify('Ed25519', key, fromBase64url(m.sig), deleteSigningPayload(m)))
        if (old.seq !== m.seq || await headHash(old) !== m.head) return conflict()
        this.heads.delete(slot)
        this.tombstones.set(slot, old)
      }
      return reply({ type: 'escrow_deleted', slot })
    }
    assert.equal(m.type, 'escrow_put')
    const h = m.head, previous = old ?? this.tombstones.get(slot)
    assert(await verifyHead(h, { slot, writer: h.writer }))
    const hash = await headHash(h), parent = previous ? await headHash(previous) : null
    if (!old || hash !== parent) {
      if (previous && (h.writer !== previous.writer || h.seq !== previous.seq + 1 || h.parent !== parent)) {
        if (old) return conflict()
        return reply({ type: 'escrow_error', code: 'deleted', head: previous, message: 'Deleted' })
      }
      if (!previous && h.parent !== null) return conflict()
    }
    const blob = this.blobs.get(h.cid)
    assert.equal(blob?.length, h.size)
    assert.equal(sha256(blob), h.sha256)
    this.heads.set(slot, h)
    this.tombstones.delete(slot)
    reply({ type: 'escrow_ack', slot, seq: h.seq, hash })
    this.onAck?.(slot)
  }
}

export const app = 'fixture-app', room = 'fixture-room', code = 'tcv1-dummytestcodenotasecretaaa' // Dummy vault code for tests; not a secret.
export const schema = 'fixture/notes/1', nextSchema = 'fixture/notes/2'
export const chunks = ['file-a.0', 'file-a.1', 'file-a.2']

export function device({ migrate = false, attachments = true } = {}) {
  const values = new Map(), parts = new Map(), parsed = []
  const storage = {
    get length() { return values.size }, key: i => [...values.keys()][i] ?? null,
    getItem: k => values.get(k) ?? null, setItem: (k, v) => values.set(k, v),
    removeItem: k => values.delete(k), clear: () => values.clear(),
  }
  let changed
  const box = { data: { records: {}, files: [] } }
  const adapter = {
    app, schema: migrate ? nextSchema : schema, legacySchemas: migrate ? [schema] : [],
    snapshot: () => structuredClone(box.data),
    parse(value, from) { parsed.push(from); return value },
    merge: (local, remote) => !local.records.note || remote.records.note.at >= local.records.note.at ? remote : local,
    apply(next) { box.data = next },
    subscribe(cb) { changed = cb; return () => { changed = undefined } },
    parts: attachments ? {
      list: data => data.files,
      read: async id => parts.get(id) ?? null,
      has: async id => parts.has(id),
      write: async (id, bytes) => { parts.set(id, bytes) },
    } : undefined,
  }
  function edit(at, text, ids) {
    box.data = {
      records: { note: { at, value: text }, diary: { at: 1, value: '架空の記録。🌱 café '.repeat(64) } },
      files: ids.map(id => ({ id, size: parts.get(id).length })),
    }
    changed()
  }
  return { adapter, box, parts, parsed, storage, values, edit }
}

export function open(api, provider, local) {
  assert.equal(api.parseVaultCode(code), code)
  api.saveSettings({ ...api.defaultSettings(), code, mode: 'custom', room }, local.storage)
  return api.createVault({ adapter: local.adapter, storage: local.storage, transport: provider })
}

export async function writeNotes(api, capture = async () => {}, interrupt = false) {
  const provider = new Provider(api), local = device()
  const main = await api.deriveEscrowKeys(app, code)
  const vault = open(api, provider, local)
  try {
    await vault.restoreNow()
    const bytes = Uint8Array.from({ length: 257 }, (_, i) => (i * 37) % 256)
    chunks.forEach((id, i) => local.parts.set(id, bytes.slice(96 * i, 96 * (i + 1))))
    local.parts.set('removed', api.utf8('削除予定'))
    const ids = [...local.parts.keys()]
    // mapParts has two workers. Admit first uploads in list order so that
    // IV consumption and the persisted inventory never race across workers.
    const gates = new Map()
    for (const id of ids) gates.set((await api.derivePartKeys(app, code, id)).slot, Promise.withResolvers())
    const uploads = [...gates.values()]
    provider.onAck = slot => gates.get(slot)?.resolve()
    const read = local.adapter.parts.read
    local.adapter.parts.read = async id => {
      const i = ids.indexOf(id)
      if (i > 0) {
        let timer
        const timeout = new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('No acknowledgement for ' + ids[i - 1])), 10000)
        })
        try { await Promise.race([uploads[i - 1].promise, timeout]) } finally { clearTimeout(timer) }
      }
      return read(id)
    }
    local.edit(1, '一日目', ids)
    await vault.saveNow()
    assert.equal(vault.getView().status, 'saved', vault.getView().error)
    assert.equal(provider.heads.get(main.slot).seq, 1)
    local.adapter.parts.read = read
    provider.onAck = undefined
    if (!interrupt) await capture('first', provider, local, vault.getView())
    if (interrupt) {
      local.parts.set('new-part', api.utf8('まだ本体にない添付'))
      provider.failSlot = main.slot
      local.edit(2, '未保存の編集', [...ids, 'new-part'])
    } else {
      local.edit(2, '二日目 ✨', chunks)
    }
    await vault.saveNow()
    if (provider.failure) throw provider.failure
    const view = vault.getView()
    assert.equal(view.status, interrupt ? 'error' : 'saved', view.error)
    if (interrupt) assert.match(view.error, /Interrupted main put/)
    assert.equal(provider.heads.get(main.slot).seq, interrupt ? 1 : 2)
    await capture(interrupt ? 'interrupted' : 'second', provider, local, view)
    return { provider, local, main }
  } finally {
    vault.dispose()
  }
}
