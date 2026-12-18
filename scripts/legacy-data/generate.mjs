// Manual only. Never use these deterministic secrets, IVs or clocks for real data.
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { app, chunks, code, device, json, name, pins, Provider, room, sha256, withPublished, writeNotes } from './lib.mjs'

const generatedAt = '2026-12-18T00:00:00.000Z'
const roomId = 'fixture-scope'
const base64 = map => Object.fromEntries([...map].map(([k, v]) => [k, Buffer.from(v).toString('base64')]))
const fixtures = fileURLToPath(new URL('../../src/regressions/fixtures/legacy-data/', import.meta.url))

// xorshift32, reset per package so selecting one version gives the same bytes.
function deterministic() {
  let seed = 0x609afe13
  Date.now = () => Date.parse(generatedAt)
  crypto.getRandomValues = array => {
    for (let i = 0; i < array.length; i++) {
      seed ^= seed << 13
      seed ^= seed >>> 17
      seed ^= seed << 5
      array[i] = seed & 255
    }
    return array
  }
  crypto.randomUUID = () => {
    const b = crypto.getRandomValues(Buffer.alloc(16))
    b[6] = (b[6] & 15) | 64
    b[8] = (b[8] & 63) | 128
    return b.toString('hex').replace(/^(........)(....)(....)(....)/, '$1-$2-$3-$4-')
  }
}

async function derivation(api, app, roomId) {
  const { slot, writer } = await api.deriveEscrowKeys(app, roomId)
  return { slot, writer, autoRoom: await api.deriveAutoRoom(app, roomId) }
}

async function capture(api, provider, local, secret, view) {
  const keys = await api.deriveEscrowKeys(app, secret)
  const client = new api.EscrowClient(provider, room)
  const slots = {}
  async function read(keys, partId) {
    const { slot, writer } = keys
    const { head, plaintext } = await client.fetchLatestWithKeys(keys)
    const { seq, parent, schema, comp } = head
    slots[slot] = { writer, partId, seq, parent, schema, comp, plaintextSha256: sha256(plaintext) }
    return plaintext
  }
  try {
    const body = JSON.parse(new TextDecoder().decode(await read(keys)))
    assert.equal(slots[keys.slot].comp, 'gzip')
    for (const [id, bytes] of local.parts) {
      const part = await read(await api.derivePartKeys(app, secret, id), id)
      assert.deepEqual(part, bytes)
    }
    assert.equal(Object.keys(slots).length, provider.heads.size)
    return {
      provider: { heads: Object.fromEntries(provider.heads), tombstones: Object.fromEntries(provider.tombstones),
        blobs: base64(provider.blobs) },
      storage: Object.fromEntries(local.values), box: structuredClone(local.box.data), parts: base64(local.parts),
      expected: { slot: keys.slot, writer: keys.writer, autoRoom: view.autoRoom, slots, body,
        ...(local.parts.size && { chunks, fileSha256: sha256(Buffer.concat(chunks.map(id => local.parts.get(id)))) }) },
    }
  } finally {
    client.dispose()
  }
}

async function scope(api) {
  const provider = new Provider(api), local = device({ attachments: false })
  const vault = api.createScopeVault({ app, roomId, nodeId: 'fixture-node', adapter: local.adapter,
    storage: local.storage, transport: provider, defaultConfig: () => ({ mode: 'custom', room }) })
  try {
    assert(await vault.materializeDefault())
    local.edit(1, '共有のメモ', [])
    await vault.saveNow()
    assert.equal(vault.getView().status, 'saved', vault.getView().error)
    return await capture(api, provider, local, roomId, vault.getView())
  } finally {
    vault.dispose()
  }
}

async function generate(pin, api, tarballSha1) {
  deterministic()
  // Pinned from vectors.fixture.ts. Keep the generator independent of the checkout's source.
  const vector = await derivation(api, 'tc-linkai', 'Test-Room_42')
  assert.deepEqual(vector, { slot: 'f07a5b5be1c8ef4609958f767e53e6ae',
    writer: 'mUaEOZcygLoXuqvRyBN440jjKFUKA4bcBiKDUO6_KAo', autoRoom: 'tce-75ccfa7c694d3c53f7a8f4bf' })
  const fixture = {
    generator: { package: name, ...pin, tarballSha1, scriptSha256: sha256(readFileSync(new URL(import.meta.url))),
      libSha256: sha256(readFileSync(new URL('lib.mjs', import.meta.url))), node: process.version, generatedAt,
      command: 'node scripts/legacy-data/generate.mjs --version ' + pin.version },
    notice: 'Dummy test data. The vault code, keys, signatures and ciphertext derive from a fake test code and protect nothing real.',
    app, room, code, roomId, vector,
  }
  const record = async (key, provider, local, view) => { fixture[key] = await capture(api, provider, local, code, view) }
  await writeNotes(api, record)
  fixture.scope = await scope(api)
  await writeNotes(api, record, true)
  return json(fixture)
}

const { values: { version, check, work = tmpdir() } } = parseArgs({ options: {
  version: { type: 'string' }, check: { type: 'boolean' }, work: { type: 'string' },
} })
const selected = pins.versions.filter(pin => version === undefined || pin.version === version)
assert(selected.length, 'No matching pinned version')
mkdirSync(work, { recursive: true })
const scratch = mkdtempSync(join(work, 'legacy-data-'))
try {
  const lock = join(fixtures, 'manifest.json')
  const manifest = version && existsSync(lock) ? JSON.parse(readFileSync(lock)) : {}
  for (const pin of selected) {
    const file = pin.version + '.json'
    let bytes = await withPublished(pin, scratch, (api, sha1) => generate(pin, api, sha1))
    const target = join(fixtures, file)
    if (check && existsSync(target)) {
      // Tool versions are provenance only; every data byte must still match.
      const frozen = JSON.parse(readFileSync(target)).generator, generated = JSON.parse(bytes)
      for (const key of ['node', 'scriptSha256', 'libSha256']) {
        if (frozen[key] === generated.generator[key]) continue
        console.warn('Note: ' + file + ' ' + key + ' was ' + frozen[key] + ', now ' + generated.generator[key])
        generated.generator[key] = frozen[key]
      }
      bytes = json(generated)
    }
    writeFileSync(join(scratch, file), bytes)
    manifest[file] = sha256(bytes)
  }
  writeFileSync(join(scratch, 'manifest.json'), json(manifest))
  if (!check) mkdirSync(fixtures, { recursive: true })
  for (const file of [...selected.map(p => p.version + '.json'), 'manifest.json']) {
    const bytes = readFileSync(join(scratch, file)), target = join(fixtures, file)
    if (check) {
      const frozen = readFileSync(target)
      if (!frozen.equals(bytes)) {
        const at = bytes.findIndex((byte, i) => byte !== frozen[i])
        throw new Error(file + ' differs at byte ' + (at < 0 ? bytes.length : at) +
          ' (frozen ' + sha256(frozen) + ', generated ' + sha256(bytes) + ')')
      }
    } else writeFileSync(target, bytes)
    console.log(check ? 'Matched' : 'Wrote', file)
  }
} finally {
  rmSync(scratch, { recursive: true, force: true })
}
