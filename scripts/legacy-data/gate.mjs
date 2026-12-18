import assert from 'node:assert/strict'
import { readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { pins } from './lib.mjs'

function candidate(report, sha, label) {
  assert.equal(report.commit, sha, label + ': wrong commit')
  assert.equal(report.dirty, false, label + ': clean worktree required')
  assert.equal(report.ok, true, label + ': checks did not pass')
}

export function gate(sha, cross, mistl) {
  assert.match(sha, /^[a-f0-9]{40}$/, 'Specify the full candidate SHA')
  candidate(cross, sha, 'cross')
  assert(pins.versions.length && Array.isArray(cross.results) && cross.results.length === pins.versions.length,
    'Expected one result per pinned version')
  for (const pin of pins.versions) {
    const row = cross.results.find(r => r.version === pin.version)
    assert(row, 'Missing version ' + pin.version)
    assert.equal(row.integrity, pin.integrity, 'Wrong integrity for ' + pin.version)
    assert(!row.error, pin.version + ': ' + row.error)
    for (const check of ['backward', 'migration', 'forward']) {
      assert.equal(row[check]?.ok, true, pin.version + ': missing or failed ' + check)
    }
  }
  if (mistl === undefined) return
  candidate(mistl, sha, 'MISTL')
  assert.deepEqual(mistl.network?.external, [], 'MISTL network audit did not pass')
  for (const pin of pins.versions) {
    for (const scenario of ['legacy-write', 'legacy-read']) {
      const id = scenario + '@' + pin.version
      const result = mistl.scenarios?.[id]
      assert(result, 'Missing ' + id)
      candidate(result, sha, id)
      assert.equal(result.scenario, scenario, id + ': wrong scenario')
      assert.equal(result.version, pin.version, id + ': wrong version')
      assert.equal(result.integrity, pin.integrity, id + ': wrong integrity')
      assert.equal(result.gitHead, pin.gitHead, id + ': wrong gitHead')
      assert.deepEqual(result.failures, [], id + ': failures')
    }
  }
}

if (import.meta.main) {
  const { values: { sha, results, mistl } } = parseArgs({ options: {
    sha: { type: 'string' }, results: { type: 'string' }, mistl: { type: 'string' },
  } })
  assert(sha && results, 'Specify --sha SHA --results DIR_OR_FILE [--mistl REPORT]')
  const read = file => JSON.parse(readFileSync(file, 'utf8'))
  const cross = read(statSync(results).isDirectory() ? join(results, 'results.json') : results)
  gate(sha, cross, mistl === undefined ? undefined : read(mistl))
  console.log('Verified', pins.versions.length, 'published versions for', sha, mistl ? 'including MISTL' : '')
}
