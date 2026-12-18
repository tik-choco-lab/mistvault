import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { checkFixtures, checkRegistry } from './check.mjs'
import { name, sha256 } from './lib.mjs'

const pin = { version: '1.2.3', gitHead: '1'.repeat(40), integrity: 'sha512-' + 'A'.repeat(86) + '==' }
const pins = { versions: [pin], excluded: [] }
const file = pin.version + '.json'

function project(t, generator = pin) {
  const root = mkdtempSync(join(tmpdir(), 'legacy-guard-')), dir = join(root, 'fixtures/legacy-data')
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(dir, { recursive: true })
  const bytes = JSON.stringify({ generator })
  writeFileSync(join(dir, file), bytes)
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify({ [file]: sha256(bytes) }))
  writeFileSync(join(root, 'legacy-data.test.ts'), "it('fixture', () => {})")
  return { dir, root, check: (config = pins) => checkFixtures(config, root) }
}

test('accepts a complete offline fixture and detects a one-byte change', t => {
  const { check, dir } = project(t)
  check()
  writeFileSync(join(dir, file), ' ', { flag: 'a' })
  assert.throws(check, /SHA-256 mismatch/)
})

for (const key of Object.keys(pin)) test('detects a re-locked fixture with the wrong ' + key, t => {
  const { check } = project(t, { ...pin, [key]: 'different' })
  assert.throws(check, new RegExp('generator.' + key))
})

test('requires the tests, every fixture and exact manifest coverage', t => {
  const { root, check, dir } = project(t)
  assert.throws(() => check({ ...pins, versions: [...pins.versions, { ...pin, version: '2.0.0' }] }), /Manifest/)
  writeFileSync(join(root, 'legacy-data.test.ts'), '')
  assert.throws(check, /Missing legacy data tests/)
  rmSync(join(dir, file))
  assert.throws(check, /Missing or unexpected fixture/)
})

test('rejects unexplained exclusions and duplicate coverage', t => {
  const { check } = project(t)
  assert.throws(() => check({ ...pins, excluded: [{ version: '1.0.0', reason: ' ' }] }), /exclusion reason/)
  assert.throws(() => check({ ...pins, excluded: [{ ...pin, reason: 'duplicate' }] }), /Duplicate/)
})

function registry(versions, integrity = pin.integrity) {
  return (...args) => {
    if (args[0] === name) {
      assert.deepEqual(args, [name, 'versions', 'time'])
      return { versions, time: { '1.3.0': '2026-01-01' } }
    }
    assert.deepEqual(args, [name + '@' + pin.version, 'dist.integrity'])
    return integrity
  }
}

test('ignores staging and prereleases but requires new stable releases or a reason', t => {
  const published = ['0.0.0-stage', pin.version, '1.3.0-beta.1']
  checkRegistry(pins, registry(published))
  published.push('1.3.0')
  assert.throws(() => checkRegistry(pins, registry(published)), /Unaccounted npm release 1.3.0/)
  const config = { ...pins, excluded: [{ version: '1.3.0', reason: 'fixture for exclusion test' }] }
  project(t).check(config)
  checkRegistry(config, registry(published))
})

test('fails on missing releases, integrity drift or registry errors', () => {
  assert.throws(() => checkRegistry(pins, registry(['0.0.0-stage'])), /Missing npm release/)
  assert.throws(() => checkRegistry(pins, registry([pin.version], 'wrong')), /integrity mismatch/)
  assert.throws(() => checkRegistry(pins, () => { throw new Error('unreachable') }), /unreachable/)
})
