// Runs the pair check against a throwaway registry on 127.0.0.1; nothing is fetched from or sent to npm.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { after, before } from 'node:test'
import { fileURLToPath } from 'node:url'
import { ENGINE, WRAPPER, compare, compatible, mergeLock, pairProblem, select, unrelatedChanges } from './mistlib-pair.mjs'

const doc = (versions, latest) => ({ versions, 'dist-tags': { latest } })
const wrapper = (engine, extra) => ({ peerDependencies: { [ENGINE]: engine }, ...extra })
const now = { wrapper: '0.3.1-beta.7', engine: '0.8.0-beta.6' }
const nowDocs = { '0.3.1-beta.7': wrapper('0.8.0-beta.6') }

test('orders versions and treats 0.x minors as breaking', () => {
  const sorted = ['0.3.0', '0.3.1-beta.2', '0.3.1-beta.10', '0.3.1-rc.1', '0.3.1', '0.10.0', '1.0.0']
  assert.deepEqual([...sorted].reverse().sort(compare), sorted)
  for (const [from, to, expected] of [['0.3.1-beta.7', '0.3.2', true], ['0.3.1', '0.4.0', false], ['0.8.0', '1.0.0', false], ['1.2.0', '1.9.0', true], ['1.2.0', '2.0.0', false], ['0.0.1', '0.0.2', false]])
    assert.equal(compatible(from, to), expected, `${from} -> ${to}`)
})

test('explains why each newer pair is not automatic', () => {
  const engines = doc({ '0.8.0-beta.6': {}, '0.8.0-beta.7': {}, '0.8.0': {}, '0.8.1': { deprecated: 'bad' }, '0.8.2': { scripts: { postinstall: 'x' } }, '0.9.0': {} }, '0.9.0')
  const cases = { '0.3.1-beta.8': ['0.8.0-beta.7', /prerelease/], '0.3.2': ['0.8.0-beta.7', /mistlib@0.8.0-beta.7 is a prerelease/], '0.3.3': ['0.8.7', /mistlib@0.8.7 is not published/],
    '0.3.4': ['>=0.8.0', /does not pin one engine/], '0.3.5': ['0.8.1', /deprecated/], '0.3.6': ['0.8.2', /install script/], '0.3.7': ['0.9.0', /breaking/], '0.4.0': ['0.8.0', /breaking/], '0.4.1': ['0.8.0', /newer than the latest tag/] }
  const { next, skipped } = select(now, doc({ ...nowDocs, ...Object.fromEntries(Object.entries(cases).map(([v, [engine]]) => [v, wrapper(engine)])) }, '0.4.0'), engines)
  assert.equal(next, null)
  for (const [version, [, reason]] of Object.entries(cases)) assert.match(skipped.find(s => s.wrapper === version).reason, reason)
})

test('takes the newest allowed pair below a breaking one', () => {
  const { next, skipped } = select(now, doc({ ...nowDocs, '0.3.1': wrapper('0.8.0'), '0.3.2': wrapper('0.8.0'), '0.4.0': wrapper('0.9.0') }, '0.4.0'),
    doc({ '0.8.0-beta.6': {}, '0.8.0': {}, '0.9.0': {} }, '0.9.0'))
  assert.deepEqual(next, { wrapper: '0.3.2', engine: '0.8.0' })
  assert.deepEqual(skipped.map(s => s.wrapper), ['0.4.0'])
})

test('never goes back to an older engine', () => {
  const { next, skipped } = select({ wrapper: '0.3.1', engine: '0.8.2' }, doc({ '0.3.1': wrapper('0.8.2'), '0.3.2': wrapper('0.8.1') }, '0.3.2'), doc({ '0.8.1': {}, '0.8.2': {} }, '0.8.2'))
  assert.equal(next, null); assert.match(skipped[0].reason, /older/)
})

test('rejects a mismatched pin even when both versions exist', () => {
  assert.match(pairProblem({ ...now, engine: '0.8.0-beta.7' }, doc(nowDocs), doc({ '0.8.0-beta.6': {}, '0.8.0-beta.7': {} })), /needs .*0\.8\.0-beta\.6, not 0\.8\.0-beta\.7/)
})

test('reports other moved packages and keeps their lock entries as written', () => {
  const pair = v => ({ [`node_modules/${ENGINE}`]: { version: v } })
  const old = { packages: { '': {}, ...pair('1'), 'node_modules/a': { version: '1', libc: ['musl'] } } }
  assert.deepEqual(unrelatedChanges(old, { packages: { '': {}, ...pair('2'), 'node_modules/a': { version: '2' }, 'node_modules/b': { version: '1' } } }), ['node_modules/a', 'node_modules/b'])
  const same = { packages: { '': {}, ...pair('2'), 'node_modules/a': { version: '1' } } }
  assert.deepEqual(unrelatedChanges(old, same), [])
  assert.deepEqual(mergeLock(old, same).packages, { '': {}, ...pair('2'), 'node_modules/a': { version: '1', libc: ['musl'] } })
})

// --- The real command, real npm, fake registry. ---
let work, server, env
const packages = new Map()
before(async () => {
  work = mkdtempSync(join(tmpdir(), 'mistlib-pair-test-'))
  server = createServer((request, response) => {
    const path = decodeURIComponent(request.url.slice(1)), file = path.startsWith('tgz/') && join(work, path)
    if (file && existsSync(file)) { response.end(readFileSync(file)); return }
    const found = packages.get(path)
    response.statusCode = found ? 200 : 404
    response.end(JSON.stringify(found ?? {}))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  env = { ...process.env, npm_config_registry: `http://127.0.0.1:${server.address().port}/`, npm_config_cache: join(work, 'cache'), npm_config_update_notifier: 'false',
    npm_config_strict_peer_deps: 'false', TMPDIR: join(work, 'scratch'), GITHUB_STEP_SUMMARY: '', GITHUB_OUTPUT: '' }
  mkdirSync(env.TMPDIR); mkdirSync(join(work, 'tgz'))
})
after(() => { server.close(); server.closeAllConnections(); rmSync(work, { recursive: true, force: true }) })

function publish(name, version, manifest = {}, source = 'export const ok = true\n', latest = false) {
  const dir = mkdtempSync(join(work, 'src-')), full = { name, version, type: 'module', main: 'index.js', ...manifest }
  writeFileSync(join(dir, 'package.json'), JSON.stringify(full)); writeFileSync(join(dir, 'index.js'), source)
  const [{ filename }] = JSON.parse(execFileSync('npm', ['pack', '--json', '--pack-destination', join(work, 'tgz')], { cwd: dir, encoding: 'utf8', env }))
  const body = readFileSync(join(work, 'tgz', filename))
  const entry = packages.get(name) ?? { name, versions: {}, 'dist-tags': {} }
  entry.versions[version] = { ...full, dist: { tarball: `${env.npm_config_registry}tgz/${filename}`, integrity: 'sha512-' + createHash('sha512').update(body).digest('base64') } }
  if (latest || !entry['dist-tags'].latest) entry['dist-tags'].latest = version
  packages.set(name, entry)
}
const run = (cwd, command, ...args) => new Promise(resolve => {
  const child = spawn(command, args, { cwd, env }); let output = ''
  for (const stream of [child.stdout, child.stderr]) stream.on('data', data => { output += data })
  child.on('close', code => resolve({ code, output }))
})
async function project(extra = {}) {
  packages.clear()
  publish(ENGINE, now.engine); publish(WRAPPER, now.wrapper, { peerDependencies: { [ENGINE]: now.engine } })
  publish('helper', '1.0.0')
  for (const [name, manifest] of Object.entries(extra)) publish(name, '1.0.0', manifest)
  const dir = mkdtempSync(join(work, 'app-'))
  const check = `node -e "import('${ENGINE}').then(m => process.exit(m.ok ? 0 : 1))"`
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'app', private: true, scripts: { typecheck: check, test: check, build: check },
    dependencies: { [ENGINE]: now.engine, [WRAPPER]: now.wrapper, helper: '^1.0.0', ...Object.fromEntries(Object.keys(extra).map(name => [name, '1.0.0'])) } }, null, 2) + '\n')
  writeFileSync(join(dir, '.gitignore'), 'node_modules/\nout/\n')
  const installed = await run(dir, 'npm', 'install', '--package-lock-only', '--strict-peer-deps')
  assert.equal(installed.code, 0, installed.output)
  execFileSync('git', ['init', '-q'], { cwd: dir })
  publish('helper', '1.1.0', {}, undefined, true) // Must not be picked up along the way.
  return dir
}
async function update(dir) {
  const files = ['package.json', 'package-lock.json'], original = files.map(file => readFileSync(join(dir, file), 'utf8'))
  const { code, output } = await run(dir, process.execPath, fileURLToPath(new URL('mistlib-pair.mjs', import.meta.url)), 'update', '--out', 'out')
  assert.deepEqual(files.map(file => readFileSync(join(dir, file), 'utf8')), original, 'the working tree is untouched')
  assert.deepEqual(readdirSync(env.TMPDIR).filter(name => name.startsWith('mistlib-pair-')), [], 'the scratch copy is removed')
  return { code, output, files: readdirSync(join(dir, 'out')).sort(), result: JSON.parse(readFileSync(join(dir, 'out/result.json'), 'utf8')) }
}
const release = source => { publish(ENGINE, '0.8.0', {}, source, true); publish(WRAPPER, '0.3.1', { peerDependencies: { [ENGINE]: '0.8.0' } }, undefined, true) }

test('a matching stable pair passes every step and changes only the pair', async () => {
  const dir = await project(); release()
  const { code, output, files, result } = await update(dir)
  assert.equal(code, 0, output); assert.equal(result.status, 'ready')
  assert.deepEqual(result.candidate, { wrapper: '0.3.1', engine: '0.8.0' })
  assert.deepEqual(files, ['package-lock.json', 'package.json', 'result.json'])
  const lock = JSON.parse(readFileSync(join(dir, 'out/package-lock.json'), 'utf8')).packages
  assert.equal(lock[`node_modules/${ENGINE}`].version, '0.8.0'); assert.equal(lock['node_modules/helper'].version, '1.0.0')
  assert.deepEqual(result.steps.map(step => step.ok), Array(6).fill(true))
})

test('an unpublished engine or a beta leaves everything as it is', async () => {
  const dir = await project()
  publish(WRAPPER, '0.3.1', { peerDependencies: { [ENGINE]: '0.8.0' } }, undefined, true)
  publish(ENGINE, '0.8.0-beta.8'); publish(WRAPPER, '0.3.1-beta.8', { peerDependencies: { [ENGINE]: '0.8.0-beta.8' } })
  const { code, files, result } = await update(dir)
  assert.equal(code, 0); assert.equal(result.status, 'up-to-date'); assert.deepEqual(files, ['result.json'])
  assert.deepEqual(result.skipped.map(s => s.wrapper), ['0.3.1', '0.3.1-beta.8'])
})

test('strict peer dependencies of another package stop the update', async () => {
  const dir = await project({ '@tik-choco/mistseed': { peerDependencies: { [WRAPPER]: '0.3.1-beta.7' } } }); release()
  const { code, output, files, result } = await update(dir)
  assert.equal(code, 1); assert.equal(result.status, 'rejected'); assert.deepEqual(files, ['result.json'])
  assert.match(output, /ERESOLVE/); assert.match(result.reason, /strict peer dependencies/)
})

test('a pair that installs but fails the checks is not adopted', async () => {
  const dir = await project(); release('export const ok = false\n')
  const { code, files, result } = await update(dir)
  assert.equal(code, 1); assert.match(result.reason, /npm run typecheck failed/); assert.deepEqual(files, ['result.json'])
})
