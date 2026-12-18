import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { closeSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { name, pins, sha256 } from './lib.mjs'

const stable = /^\d+\.\d+\.\d+$/
const filenames = versions => versions.map(p => p.version + '.json').sort()

export function checkFixtures({ versions, excluded }, regressions) {
  assert(versions.length > 0, 'No pinned releases')
  const seen = new Set()
  for (const { version } of [...versions, ...excluded]) {
    assert.match(version, stable)
    assert(!seen.has(version), 'Duplicate pin or exclusion for ' + version)
    seen.add(version)
  }
  for (const { version, reason } of excluded) {
    assert(typeof reason === 'string' && reason.trim(), 'Missing exclusion reason for ' + version)
  }

  const dir = join(regressions, 'fixtures/legacy-data')
  const lock = JSON.parse(readFileSync(join(dir, 'manifest.json')))
  assert.deepEqual(Object.keys(lock).sort(), filenames(versions), 'Manifest must cover exactly the pinned versions')
  assert.deepEqual(readdirSync(dir).filter(f => f.endsWith('.json') && f !== 'manifest.json').sort(),
    filenames(versions), 'Missing or unexpected fixture')
  for (const { version, gitHead, integrity } of versions) {
    assert.match(gitHead, /^[a-f0-9]{40}$/)
    assert.match(integrity, /^sha512-[a-zA-Z0-9+/]{86}==$/)
    const file = version + '.json', bytes = readFileSync(join(dir, file))
    assert.equal(sha256(bytes), lock[file], 'Fixture SHA-256 mismatch for ' + file)
    const { generator } = JSON.parse(bytes)
    for (const [key, value] of Object.entries({ version, gitHead, integrity })) {
      assert.equal(generator[key], value, 'Wrong generator.' + key + ' in ' + file)
    }
  }
  assert(readFileSync(join(regressions, 'legacy-data.test.ts'), 'utf8').trim(), 'Missing legacy data tests')
}

function npmView(spec, ...fields) {
  // A regular file also works where child-process socket pairs are restricted.
  const dir = mkdtempSync(join(tmpdir(), 'mistvault-view-'))
  try {
    const file = join(dir, 'registry.json'), fd = openSync(file, 'w')
    try {
      execFileSync('npm', ['view', spec, ...fields, '--json'], { stdio: ['ignore', fd, 'inherit'] })
    } finally { closeSync(fd) }
    return JSON.parse(readFileSync(file))
  } finally { rmSync(dir, { recursive: true, force: true }) }
}

export function checkRegistry({ versions, excluded }, view = npmView) {
  const registry = view(name, 'versions', 'time')
  assert(Array.isArray(registry.versions) && registry.versions.length, 'Missing npm versions')
  const known = new Set([...versions, ...excluded].map(p => p.version))
  for (const version of registry.versions) {
    if (version === '0.0.0-stage' || version.includes('-')) continue
    assert(known.has(version), 'Unaccounted npm release ' + version + ' (' + registry.time?.[version] + ')')
  }
  for (const { version, integrity } of versions) {
    assert(registry.versions.includes(version), 'Missing npm release ' + version)
    assert.equal(view(name + '@' + version, 'dist.integrity'), integrity, 'Registry integrity mismatch for ' + version)
  }
}

if (import.meta.main) {
  const { values: { registry } } = parseArgs({ options: { registry: { type: 'boolean' } } })
  checkFixtures(pins, fileURLToPath(new URL('../../src/regressions/', import.meta.url)))
  if (registry) checkRegistry(pins)
  console.log('Verified', pins.versions.length, 'legacy data fixtures' + (registry ? ' and npm coverage' : ''))
}
