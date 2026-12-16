// Usage: node e2e/mistl-recovery/run.mjs --mistl <development binary> [--scenario name[,name]] [--json file] [--trace] [--keep]
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const self = fileURLToPath(import.meta.url), repo = path.resolve(path.dirname(self), '../..')
const options = { mistl: process.env.MISTL_BIN, scenario: 'all', json: '', trace: false, keep: false }
for (let i = 2; i < process.argv.length; i++) {
  const name = process.argv[i].replace(/^--/, '')
  assert.ok(name in options && process.argv[i].startsWith('--'), `unknown option: ${process.argv[i]}`)
  options[name] = typeof options[name] === 'boolean' ? true : process.argv[++i]
}
assert.ok(options.mistl, 'pass --mistl <development binary> or set MISTL_BIN')
options.mistl = path.resolve(options.mistl)
assert.ok(existsSync(path.join(repo, 'dist/index.js')), 'run npm run build first')

if (!process.env.MISTVAULT_E2E_ISOLATED) {
  // Read-only file system except the run's own directory, and a PID namespace so every daemon dies with the run.
  const version = spawnSync(options.mistl, ['--version'], { encoding: 'utf8' })
  assert.match(version.stdout ?? '', /\bdev\b/, 'use a development build of mistl; installed releases are refused')
  const root = mkdtempSync(path.join(tmpdir(), 'mistvault-recovery-'))
  const report = options.json && path.resolve(options.json)
  if (report) mkdirSync(path.dirname(report), { recursive: true })
  const args = [self, '--mistl', options.mistl, '--scenario', options.scenario, '--json', path.join(root, 'report.json'), ...(options.trace ? ['--trace'] : [])]
  const child = spawn('bwrap', ['--unshare-user', '--unshare-pid', '--die-with-parent', '--new-session', '--ro-bind', '/', '/',
    '--dev', '/dev', '--proc', '/proc', '--bind', root, root, '--chdir', repo, '--setenv', 'MISTVAULT_E2E_ISOLATED', root, '--setenv', 'TMPDIR', root,
    process.execPath, ...args], { stdio: 'inherit' })
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => child.kill('SIGKILL'))
  child.on('error', error => { console.error(`bubblewrap is required for isolation: ${error.message}`); process.exit(1) })
  child.on('exit', code => {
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
  const names = options.scenario === 'all' ? Object.keys(scenarios) : options.scenario.split(',')
  for (const name of names) assert.ok(scenarios[name], `unknown scenario: ${name}; choose from ${Object.keys(scenarios)}`)
  const report = { mistl: spawnSync(options.mistl, ['--version'], { encoding: 'utf8' }).stdout.trim().replace(/\s+/g, ' '),
    mistl_sha256: createHash('sha256').update(readFileSync(options.mistl)).digest('hex'), node: process.version, scenarios: {} }
  for (const name of names) {
    const { title, run, ...setup } = scenarios[name]
    log(`=== ${name}: ${title}`)
    const cluster = new Cluster({ binary: options.mistl, root: path.join(root, name), audit, ...setup })
    const result = report.scenarios[name] = { title, providers: cluster.size, replicas: cluster.replicas, deadAfterSecs: cluster.deadAfter, steps: [], failures: [], limits: [] }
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
    t.restore = async (label, allowed, timeout) => {
      const r = await cluster.restoreFresh(label, timeout)
      result.steps.push({ step: 'restore', ...r })
      t.expect(r.empty || r.recordsVersion !== null, `${label}: records do not match any saved version`)
      t.expect(!r.damaged, `${label}: a damaged attachment was adopted`)
      if (allowed) t.expect(allowed.some(v => v.number === r.version), `${label}: restored ${r.version ? `v${r.version}` : 'no complete version'}, expected ${allowed.map(v => `v${v.number}`).join(' or ')}`)
      const found = r.foundProviderMs === null ? `no provider was found within ${Math.round(r.ms / 1000)} s` : r.foundProviderMs > 30000 ? `finding a running provider took ${Math.round(r.foundProviderMs / 1000)} s` : ''
      t.limit(found, `${label}: ${found}`)
      return r
    }
    try { await cluster.start(); await run(t) }
    catch (error) {
      result.failures.push(error.message); log(`FAIL ${error.stack}`)
      t.record('state at failure', { providers: await Promise.all(cluster.live().map(async p => [p.name, await p.slots().catch(e => e.message)])),
        devices: cluster.devices.filter(d => d.vault).map(d => [d.name, d.vault.getView().status, d.vault.getView().lastSeq]) })
    }
    finally { await cluster.stop() }
    log(`=== ${name}: ${result.failures.length ? 'FAIL' : 'PASS'}, ${result.limits.length} limit(s)`)
  }
  report.network = { signaling: 'own relay on 127.0.0.1, no STUN/TURN', ...audit.finish() }
  log(`network audit: ${JSON.stringify(report.network)}`)
  if (options.json) writeFileSync(options.json, JSON.stringify(report, null, 2) + '\n')
  for (const [name, r] of Object.entries(report.scenarios)) {
    console.log(`${r.failures.length ? 'FAIL' : 'PASS'} ${name}`)
    for (const message of r.failures) console.log(`  failure: ${message}`)
    for (const message of r.limits) console.log(`  limit: ${message}`)
  }
  process.exit(report.network.external.length || Object.values(report.scenarios).some(r => r.failures.length) ? 1 : 0)
}
