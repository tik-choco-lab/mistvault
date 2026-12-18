// Usage: node e2e/mistl-recovery/run.mjs --mistl <development binary> [--scenario name[,name]] [--legacy version[,version]] [--json file] [--trace] [--keep]
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { checkout, pins, unpackPublished } from '../../scripts/legacy-data/lib.mjs'

const self = fileURLToPath(import.meta.url), repo = path.resolve(path.dirname(self), '../..')
const { values: options } = parseArgs({ options: {
  mistl: { type: 'string', default: process.env.MISTL_BIN }, scenario: { type: 'string', default: 'all' },
  legacy: { type: 'string', multiple: true, default: [] }, json: { type: 'string' },
  trace: { type: 'boolean' }, keep: { type: 'boolean' },
} })
const legacy = name => name === 'legacy-write' || name === 'legacy-read'
const requested = new Set(options.legacy.flatMap(value => value.split(',')))
for (const version of requested) assert(pins.versions.some(pin => pin.version === version), 'unknown legacy version: ' + version)
assert.ok(options.mistl, 'pass --mistl <development binary> or set MISTL_BIN')
options.mistl = path.resolve(options.mistl)
assert.ok(existsSync(path.join(repo, 'dist/index.js')), 'run npm run build first')

if (!process.env.MISTVAULT_E2E_ISOLATED) {
  // Read-only file system except the run's own directory, and a PID namespace so every daemon dies with the run.
  const version = spawnSync(options.mistl, ['--version'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] })
  assert.match(version.stdout ?? '', /\bdev\b/, 'use a development build of mistl; installed releases are refused')
  const root = mkdtempSync(path.join(tmpdir(), 'mistvault-recovery-'))
  // npm needs the registry and its cache. Only import the verified files inside bwrap.
  const packages = []
  if (options.scenario === 'all' || options.scenario.split(',').some(legacy)) {
    for (const pin of pins.versions) {
      if (requested.size && !requested.has(pin.version)) continue
      try {
        const { dir, sha1 } = unpackPublished(pin, root)
        packages.push({ ...pin, dir, tarballSha1: sha1 })
      } catch (error) { packages.push({ ...pin, error: error.message }) }
    }
  }
  writeFileSync(path.join(root, 'packages.json'), JSON.stringify(packages))
  const report = options.json && path.resolve(options.json)
  if (report) mkdirSync(path.dirname(report), { recursive: true })
  const args = [self, '--mistl', options.mistl, '--scenario', options.scenario, '--json', path.join(root, 'report.json'), ...(options.trace ? ['--trace'] : [])]
  const child = spawn('bwrap', ['--unshare-user', '--unshare-pid', '--die-with-parent', '--new-session', '--ro-bind', '/', '/',
    '--dev', '/dev', '--proc', '/proc', '--bind', root, root, '--chdir', repo, '--setenv', 'MISTVAULT_E2E_ISOLATED', root, '--setenv', 'TMPDIR', root,
    process.execPath, ...args], { stdio: 'inherit' })
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => child.kill('SIGKILL'))
  child.on('error', error => { console.error(`bubblewrap is required for isolation: ${error.message}`) })
  child.on('close', code => {
    if (report && existsSync(path.join(root, 'report.json'))) writeFileSync(report, readFileSync(path.join(root, 'report.json')))
    if (options.keep) console.log(`state kept in ${root}`); else rmSync(root, { recursive: true, force: true })
    process.exit(code ?? 1)
  })
} else await main(process.env.MISTVAULT_E2E_ISOLATED)

async function main(root) {
  const { NetworkAudit, Cluster, log } = await import('./harness.mjs')
  const { scenarios } = await import('./scenarios.mjs')
  const audit = new NetworkAudit(options.trace)
  audit.start()
  const names = options.scenario === 'all' ? Object.keys(scenarios) : [...new Set(options.scenario.split(','))]
  for (const name of names) assert.ok(Object.hasOwn(scenarios, name), `unknown scenario: ${name}; choose from ${Object.keys(scenarios)}`)
  const packages = JSON.parse(readFileSync(path.join(root, 'packages.json')))
  if (names.some(legacy)) assert(packages.length, 'no pinned packages selected')
  const report = { ...checkout(), mistl: spawnSync(options.mistl, ['--version'], { encoding: 'utf8' }).stdout.trim().replace(/\s+/g, ' '),
    mistl_sha256: createHash('sha256').update(readFileSync(options.mistl)).digest('hex'), node: process.version, scenarios: {} }
  for (const name of names) for (const pkg of legacy(name) ? packages : [null]) {
    const start = performance.now()
    const id = pkg ? name + '@' + pkg.version : name
    const { title, run, ...setup } = scenarios[name]
    log(`=== ${id}: ${title}`)
    const cluster = new Cluster({ binary: options.mistl, root: path.join(root, id), audit, ...setup })
    const result = report.scenarios[id] = { title, providers: cluster.size, replicas: cluster.replicas, deadAfterSecs: cluster.deadAfter, steps: [], failures: [], limits: [] }
    if (pkg) Object.assign(result, { scenario: name, version: pkg.version, gitHead: pkg.gitHead, integrity: pkg.integrity,
      tarballSha1: pkg.tarballSha1, commit: report.commit, dirty: report.dirty, mistl: report.mistl })
    const t = {
      cluster,
      record(step, value = {}) { result.steps.push({ step, ...value }); log(`${step}: ${JSON.stringify(value)}`) },
      /** A broken guarantee: wrong bytes, a mixed version, or a promised copy that is missing. */
      expect(ok, message) { if (!ok) { result.failures.push(message); log(`FAIL ${message}`) } return ok },
      /** A measured condition in which the wanted redundancy or freshness is not available. */
      limit(hit, message) { if (hit) { result.limits.push(message); log(`LIMIT ${message}`) } return hit },
    }
    t.connected = async () => {
      const ms = await cluster.connected()
      t.record('restarted providers see each other', { ms })
      t.limit(ms > 60000, `a restarted provider was not connected to the others for ${Math.round(ms / 1000)} s`)
    }
    t.restore = async (label, allowed, timeout, options) => {
      const r = await cluster.restoreFresh(label, timeout, options)
      result.steps.push({ step: 'restore', ...r })
      t.expect(r.empty || r.recordsVersion !== null, `${label}: records do not match any saved version`)
      t.expect(!r.damaged, `${label}: a damaged attachment was adopted`)
      if (allowed) t.expect(allowed.some(v => v.number === r.version), `${label}: restored ${r.version ? `v${r.version}` : 'no complete version'}, expected ${allowed.map(v => `v${v.number}`).join(' or ')}`)
      const found = r.foundProviderMs === null ? `no provider was found within ${Math.round(r.ms / 1000)} s` : r.foundProviderMs > 30000 ? `finding a running provider took ${Math.round(r.foundProviderMs / 1000)} s` : ''
      t.limit(found, `${label}: ${found}`)
      return r
    }
    try {
      if (pkg?.error) throw new Error(pkg.error)
      const api = pkg && await import(pathToFileURL(path.join(pkg.dir, 'dist/index.js')))
      await cluster.start()
      await run(t, api)
    }
    catch (error) {
      result.failures.push(error.message); log(`FAIL ${error.stack}`)
      t.record('state at failure', { providers: await Promise.all(cluster.live().map(async p => [p.name, await p.slots().catch(e => e.message)])),
        devices: cluster.devices.filter(d => d.vault).map(d => [d.name, d.vault.getView().status, d.vault.getView().lastSeq]) })
    }
    finally { await cluster.stop() }
    result.ms = Math.round(performance.now() - start)
    result.ok = !result.failures.length
    log(`=== ${id}: ${result.ok ? 'PASS' : 'FAIL'}, ${result.limits.length} limit(s)`)
  }
  report.network = { signaling: 'own relay on 127.0.0.1, no STUN/TURN', ...audit.finish() }
  report.ok = !report.network.external.length && Object.values(report.scenarios).every(r => r.ok)
  log(`network audit: ${JSON.stringify(report.network)}`)
  if (options.json) writeFileSync(options.json, JSON.stringify(report, null, 2) + '\n')
  for (const [name, r] of Object.entries(report.scenarios)) {
    console.log(`${r.failures.length ? 'FAIL' : 'PASS'} ${name}`)
    for (const message of r.failures) console.log(`  failure: ${message}`)
    for (const message of r.limits) console.log(`  limit: ${message}`)
  }
  process.exit(report.ok ? 0 : 1)
}
