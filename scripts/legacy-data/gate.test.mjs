import assert from 'node:assert/strict'
import test from 'node:test'
import { gate } from './gate.mjs'
import { pins } from './lib.mjs'

const sha = 'a'.repeat(40)
const passed = { commit: sha, dirty: false, ok: true }
function reports() {
  const cross = { ...passed, results: [] }
  const mistl = { ...passed, network: { external: [] }, scenarios: {} }
  for (const pin of pins.versions) {
    cross.results.push({ ...pin, backward: { ok: true }, migration: { ok: true }, forward: { ok: true } })
    for (const scenario of ['legacy-write', 'legacy-read']) {
      mistl.scenarios[scenario + '@' + pin.version] = { ...passed, ...pin, scenario, failures: [], limits: ['slow'] }
    }
  }
  return { cross, mistl }
}

test('accepts every pin for one clean commit with or without MISTL', () => {
  const { cross, mistl } = reports()
  gate(sha, cross)
  gate(sha, cross, mistl)
})

for (const key of ['cross', 'mistl']) test('requires the exact clean commit and overall success in ' + key, () => {
  const reportsByName = reports(), { cross, mistl } = reportsByName
  const check = () => gate(sha, cross, mistl)
  const report = reportsByName[key]
  report.commit = 'b'.repeat(40)
  assert.throws(check, /wrong commit/)
  report.commit = sha
  report.dirty = true
  assert.throws(check, /clean worktree/)
  delete report.dirty
  assert.throws(check, /clean worktree/)
  report.dirty = false
  report.ok = false
  assert.throws(check, /did not pass/)
})

test('rejects missing or duplicate pins and integrity drift', () => {
  const { cross } = reports(), check = () => gate(sha, cross)
  const last = cross.results.pop()
  assert.throws(check, /one result/)
  cross.results.push(cross.results[0])
  assert.throws(check, /Missing version/)
  cross.results.pop()
  cross.results.push({ ...last, integrity: 'wrong' })
  assert.throws(check, /integrity/)
})

for (const check of ['backward', 'migration', 'forward']) test('rejects failed or missing ' + check + ' despite overall success', () => {
  const { cross } = reports(), row = cross.results.at(-1)
  row[check].ok = false
  assert.throws(() => gate(sha, cross), new RegExp(check))
  delete row[check]
  assert.throws(() => gate(sha, cross), new RegExp(check))
})

for (const scenario of ['legacy-write', 'legacy-read']) test('requires a passing ' + scenario + ' for each pin', () => {
  const { cross, mistl } = reports(), check = () => gate(sha, cross, mistl)
  const id = scenario + '@' + pins.versions.at(-1).version, row = mistl.scenarios[id]
  row.failures.push('missing attachment')
  assert.throws(check, /failures/)
  row.failures = []
  row.integrity = 'wrong'
  assert.throws(check, /integrity/)
  row.dirty = true
  assert.throws(check, /clean worktree/)
  delete mistl.scenarios[id]
  assert.throws(check, /Missing legacy-/)
})

test('rejects a failed MISTL network audit', () => {
  const { cross, mistl } = reports()
  mistl.network.external.push('192.0.2.1')
  assert.throws(() => gate(sha, cross, mistl), /network audit/)
})
