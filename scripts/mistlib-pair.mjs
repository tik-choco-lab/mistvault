#!/usr/bin/env node
// Treats @tik-choco/mistlib (engine) and @tik-choco/mistlib-web (wrapper) as one unit. See docs/mistlib-pair.md.
//   check   the pinned pair is exact, published and compatible
//   try     install one pair in a scratch copy and run the project's checks there
//   update  find the newest pair that may be adopted automatically and try it
// The working tree is never modified. Needs only Node.js, npm and git.
import { execFileSync, spawnSync } from 'node:child_process'
import { appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'

export const ENGINE = '@tik-choco/mistlib', WRAPPER = '@tik-choco/mistlib-web'
const EXACT = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/
const sections = ['dependencies', 'devDependencies']

function parse(version) {
  const match = EXACT.exec(version ?? '')
  return match && { core: match.slice(1, 4).map(Number), pre: match[4]?.split('.') ?? [] }
}
export function compare(a, b) {
  const x = parse(a), y = parse(b)
  for (let i = 0; i < 3; i++) if (x.core[i] !== y.core[i]) return x.core[i] - y.core[i]
  if (!x.pre.length || !y.pre.length) return y.pre.length - x.pre.length
  for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i++) {
    const p = x.pre[i], q = y.pre[i]
    if (p === q) continue
    if (p === undefined || q === undefined) return p === undefined ? -1 : 1
    const n = /^\d+$/.test(p), m = /^\d+$/.test(q)
    if (n && m) return Number(p) - Number(q)
    return n !== m ? (n ? -1 : 1) : p < q ? -1 : 1
  }
  return 0
}
/** Same range as `^from`: before 1.0.0 a minor bump is breaking, before 0.1.0 a patch is too. */
export function compatible(from, to) {
  const a = parse(from).core, b = parse(to).core
  const fixed = a[0] ? 1 : a[1] ? 2 : 3
  return a.slice(0, fixed).every((n, i) => n === b[i])
}

/** Why this pair cannot work at all, or null. Applies to any pair, including hand-picked betas. */
export function pairProblem(pair, wrapperDoc, engineDoc) {
  const problem = (name, version, doc) => !parse(version) ? `${name} must be pinned to an exact version, not ${version ?? 'missing'}`
    : !Object.hasOwn(doc.versions, version) ? `${name}@${version} is not published` : null
  const wrong = problem(WRAPPER, pair.wrapper, wrapperDoc)
  if (wrong) return wrong
  const wanted = wrapperDoc.versions[pair.wrapper].peerDependencies?.[ENGINE]
  if (!parse(wanted)) return `${WRAPPER}@${pair.wrapper} does not pin one engine (${wanted ?? 'no peer'})`
  const engine = problem(ENGINE, pair.engine, engineDoc)
  if (engine) return engine
  if (wanted !== pair.engine) return `${WRAPPER}@${pair.wrapper} needs ${ENGINE}@${wanted}, not ${pair.engine}`
  return null
}

/** Why a newer, valid pair still needs a person, or null. */
function policyProblem(current, next, wrapperDoc, engineDoc) {
  for (const [name, from, to, doc] of [[WRAPPER, current.wrapper, next.wrapper, wrapperDoc], [ENGINE, current.engine, next.engine, engineDoc]]) {
    if (parse(to).pre.length) return `${name}@${to} is a prerelease`
    const latest = doc['dist-tags']?.latest
    if (!parse(latest) || compare(to, latest) > 0) return `${name}@${to} is newer than the latest tag (${latest})`
    if (doc.versions[to].deprecated) return `${name}@${to} is deprecated`
    if (['preinstall', 'install', 'postinstall'].some(hook => doc.versions[to].scripts?.[hook])) return `${name}@${to} runs an install script`
    if (compare(to, from) < 0) return `${name}@${to} is older than ${from}`
    if (!compatible(from, to)) return `${name} ${from} -> ${to} is a breaking change`
  }
  return null
}

/** Newest wrapper first. `skipped` explains every newer wrapper that was passed over. */
export function select(current, wrapperDoc, engineDoc) {
  const skipped = []
  for (const wrapper of Object.keys(wrapperDoc.versions).filter(v => parse(v) && compare(v, current.wrapper) > 0).sort((a, b) => compare(b, a))) {
    const next = { wrapper, engine: wrapperDoc.versions[wrapper].peerDependencies?.[ENGINE] }
    const reason = pairProblem(next, wrapperDoc, engineDoc) ?? policyProblem(current, next, wrapperDoc, engineDoc)
    if (!reason) return { next, skipped }
    skipped.push({ ...next, reason })
  }
  for (const engine of Object.keys(engineDoc.versions).filter(v => parse(v) && compare(v, current.engine) > 0)) {
    if (!Object.values(wrapperDoc.versions).some(v => v.peerDependencies?.[ENGINE] === engine)) skipped.push({ engine, reason: 'no published wrapper pins this engine' })
  }
  return { next: null, skipped }
}

const readJson = path => JSON.parse(readFileSync(path, 'utf8'))
const other = path => path !== '' && path !== `node_modules/${ENGINE}` && path !== `node_modules/${WRAPPER}`

/** Pinned versions, after checking that package.json and the lockfile agree and hold one copy of each. */
export function readPair(dir) {
  const pkg = readJson(join(dir, 'package.json')), lock = readJson(join(dir, 'package-lock.json')).packages
  const pin = name => {
    const found = sections.filter(section => pkg[section]?.[name] !== undefined)
    if (found.length !== 1) throw new Error(`${name} must be listed once in dependencies or devDependencies`)
    const version = pkg[found[0]][name]
    if (!parse(version)) throw new Error(`${name} must be pinned to an exact version, not ${version}`)
    const copies = Object.keys(lock).filter(path => path.endsWith(`node_modules/${name}`))
    if (copies.length !== 1 || copies[0] !== `node_modules/${name}`) throw new Error(`the lockfile must hold exactly one ${name}`)
    if (lock[copies[0]].version !== version) throw new Error(`the lockfile has ${name}@${lock[copies[0]].version}, package.json has ${version}`)
    return version
  }
  return { wrapper: pin(WRAPPER), engine: pin(ENGINE) }
}

/** Packages other than the pair that an install moved; adopting a pair must not change anything else. */
export function unrelatedChanges(before, after) {
  const id = entry => entry && JSON.stringify([entry.version, entry.resolved, entry.integrity, entry.link])
  return [...new Set([...Object.keys(before.packages), ...Object.keys(after.packages)])].filter(other)
    .filter(path => id(before.packages[path]) !== id(after.packages[path]))
}
/** Keeps every other entry as it was: npm versions differ in which metadata they write. */
export function mergeLock(before, after) {
  const packages = Object.fromEntries(Object.keys(before.packages).map(path => [path, (other(path) ? before : after).packages[path]]))
  return { ...before, packages }
}

const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm'
async function packument(name, root) {
  const registry = execFileSync(npm, ['config', 'get', 'registry'], { cwd: root, encoding: 'utf8' }).trim().replace(/\/$/, '')
  const response = await fetch(`${registry}/${name.replace('/', '%2f')}`, { signal: AbortSignal.timeout(30_000) })
  if (!response.ok) throw new Error(`${registry} answered ${response.status} for ${name}`)
  return response.json()
}

/** Installs the pair in a scratch copy of the repository and runs `scripts` there. */
function attempt(root, project, pair, scripts, out) {
  const work = mkdtempSync(join(tmpdir(), 'mistlib-pair-')), steps = []
  const run = (label, dir, args) => {
    console.log(`\n> ${label}`)
    const started = Date.now(), { status, error } = spawnSync(npm, args, { cwd: join(work, dir), stdio: ['ignore', 'inherit', 'inherit'] })
    const ok = status === 0
    steps.push({ step: label, ok, seconds: Math.round((Date.now() - started) / 100) / 10 })
    if (!ok) throw new Error(`${label} failed${error ? `: ${error.message}` : ''}`)
  }
  try {
    // Tracked and new files only: never node_modules, build output or ignored local files.
    const files = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { cwd: root, encoding: 'utf8' })
    for (const file of new Set(files.split('\0').filter(Boolean))) {
      if (!existsSync(join(root, file))) continue
      mkdirSync(dirname(join(work, file)), { recursive: true })
      copyFileSync(join(root, file), join(work, file))
    }
    const dir = join(work, project), manifest = join(dir, 'package.json'), lockfile = join(dir, 'package-lock.json')
    const text = readFileSync(manifest, 'utf8'), pkg = JSON.parse(text), before = readJson(lockfile)
    for (const [name, version] of [[WRAPPER, pair.wrapper], [ENGINE, pair.engine]]) {
      const section = sections.find(s => pkg[s]?.[name] !== undefined)
      if (!section) throw new Error(`${name} is not a dependency of ${project}`)
      pkg[section][name] = version
    }
    writeFileSync(manifest, JSON.stringify(pkg, null, /^([ \t]+)"/m.exec(text)?.[1] ?? 2) + '\n')
    run('resolve with strict peer dependencies', project, ['install', '--package-lock-only', '--ignore-scripts', '--strict-peer-deps', '--no-audit', '--no-fund'])
    const after = readJson(lockfile), moved = unrelatedChanges(before, after)
    if (moved.length) throw new Error(`the pair also changes ${moved.join(', ')}`)
    writeFileSync(lockfile, JSON.stringify(mergeLock(before, after), null, 2) + '\n')
    if (project !== '.') run('clean install of the repository', '.', ['ci', '--strict-peer-deps', '--no-audit', '--no-fund'])
    run('clean install with strict peer dependencies', project, ['ci', '--strict-peer-deps', '--no-audit', '--no-fund'])
    run('list the installed pair', project, ['ls', ENGINE, WRAPPER])
    const locked = readPair(dir)
    const installed = { wrapper: readJson(join(dir, 'node_modules', WRAPPER, 'package.json')).version, engine: readJson(join(dir, 'node_modules', ENGINE, 'package.json')).version }
    for (const key of ['wrapper', 'engine']) if (locked[key] !== pair[key] || installed[key] !== pair[key]) throw new Error(`installed ${key} ${installed[key]}, wanted ${pair[key]}`)
    for (const script of scripts) run(`npm run ${script}`, project, ['run', script])
    if (out) for (const file of [manifest, lockfile]) copyFileSync(file, join(out, file === manifest ? 'package.json' : 'package-lock.json'))
    return { ok: true, steps }
  } catch (error) {
    return { ok: false, steps, reason: error.message }
  } finally { rmSync(work, { recursive: true, force: true }) }
}

async function main() {
  const { values: o, positionals: [command, ...rest] } = parseArgs({ allowPositionals: true, options: {
    project: { type: 'string', default: '.' }, run: { type: 'string', default: 'typecheck,test,build' },
    wrapper: { type: 'string' }, engine: { type: 'string' }, out: { type: 'string' } } })
  if (!['check', 'try', 'update'].includes(command) || rest.length || command === 'try' && !(o.wrapper && o.engine)) {
    console.error('usage: mistlib-pair.mjs check | update [--out DIR] | try --wrapper V --engine V   [--project DIR] [--run script,script]')
    return 2
  }
  const root = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim()
  const result = { status: '', project: o.project }
  const scripts = o.run.split(',').filter(Boolean), out = o.out && resolve(o.out)
  // Never leave an earlier run's files where a rejected result could be mistaken for an accepted one.
  if (out) { mkdirSync(out, { recursive: true }); for (const file of ['package.json', 'package-lock.json', 'result.json']) rmSync(join(out, file), { force: true }) }
  try {
    if (command !== 'check') {
      const known = readJson(join(root, o.project, 'package.json')).scripts ?? {}
      const missing = scripts.filter(script => !known[script])
      if (!scripts.length || missing.length) throw new Error(`no such check: ${missing.join(', ') || '(none given)'}`)
    }
    result.current = readPair(join(root, o.project))
    const [wrapperDoc, engineDoc] = await Promise.all([packument(WRAPPER, root), packument(ENGINE, root)])
    const problem = pairProblem(result.current, wrapperDoc, engineDoc)
    if (problem && command !== 'try') throw new Error(problem)
    if (command === 'check') result.status = 'ok'
    else {
      const choice = command === 'try' ? { next: { wrapper: o.wrapper, engine: o.engine }, skipped: [] } : select(result.current, wrapperDoc, engineDoc)
      result.skipped = choice.skipped
      if (!choice.next) result.status = 'up-to-date'
      else {
        result.candidate = choice.next
        const bad = pairProblem(choice.next, wrapperDoc, engineDoc)
        if (bad) throw new Error(bad)
        const trial = attempt(root, o.project, choice.next, scripts, command === 'update' ? out : undefined)
        result.steps = trial.steps
        if (!trial.ok) throw new Error(trial.reason)
        result.status = command === 'update' ? 'ready' : 'ok'
      }
    }
  } catch (error) { result.status = 'rejected'; result.reason = error.message }
  const json = JSON.stringify(result, null, 2)
  console.log('\n' + json)
  if (out) writeFileSync(join(out, 'result.json'), json + '\n')
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### mistlib pair: ${result.status}\n\n\`\`\`json\n${json}\n\`\`\`\n`)
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `status=${result.status}\n`)
  return result.status === 'rejected' ? 1 : 0
}
if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) process.exitCode = await main()
