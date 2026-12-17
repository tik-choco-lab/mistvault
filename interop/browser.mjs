// Runs AI, vault and app together on one real mistlib node per page, over WebRTC between isolated
// Chromium contexts on this machine. Run `npm run build` first. Signaling stays on 127.0.0.1.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { extname, join, normalize } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'
import { startRelay } from './relay.mjs'

const dist = fileURLToPath(new URL('dist/', import.meta.url))
const types = { '.html': 'text/html', '.js': 'text/javascript', '.wasm': 'application/wasm' }
const server = createServer(async (request, response) => {
  const path = normalize(new URL(request.url, 'http://localhost').pathname).replace(/^\/$/, '/index.html')
  try {
    const body = await readFile(join(dist, path))
    response.writeHead(200, { 'content-type': types[extname(path)] ?? 'application/octet-stream' }).end(body)
  } catch { response.writeHead(404).end() }
})
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
const origin = `http://127.0.0.1:${server.address().port}/`
const relay = await startRelay(), browser = await chromium.launch()
const expected = JSON.parse(await readFile(new URL('node_modules/@tik-choco/mistlib/package.json', import.meta.url), 'utf8')).version
const parts = ['ai', 'vault', 'app'], outside = []

async function open(setup) {
  // A new context has its own storage, so nothing is shared but the network.
  const context = await browser.newContext(), page = await context.newPage()
  const local = url => ['127.0.0.1', 'localhost'].includes(new URL(url).hostname) || /^(data|blob):/.test(url)
  page.on('request', request => { if (!local(request.url())) outside.push(request.url()) })
  page.on('websocket', socket => { if (!local(socket.url())) outside.push(socket.url()) })
  if (process.env.DEBUG) page.on('console', message => console.log(`[${setup.nodeId}]`, message.text()))
  page.on('pageerror', error => console.error(`[${setup.nodeId}]`, error))
  await page.goto(origin)
  const engine = await page.evaluate(async o => { window.api = await window.start(o); return window.api.engine }, setup)
  assert.equal(engine, expected, 'the loaded WASM is the installed engine')
  return { context, call: (name, ...args) => page.evaluate(([n, a]) => window.api[n](...a), [name, args]) }
}

async function scenario(shared, order) {
  const run = randomUUID(), rooms = Object.fromEntries(parts.map(part => [part, `${part}-${run}`]))
  const base = { relay: relay.url, invite: run, rooms, shared }
  const peer = await open({ ...base, role: 'peer', nodeId: `peer-${run}` })
  const page = await open({ ...base, role: 'page', nodeId: `page-${run}` })
  const use = {
    ai: async label => assert.equal(await page.call('ask', label), 'echo:' + label),
    vault: label => page.call('save', label), app: label => page.call('chat', label),
  }
  await Promise.all(parts.map(part => use[part]('start')))
  for (const [index, ended] of order.entries()) {
    await page.call('end', ended)
    const left = order.slice(index + 1)
    for (let tries = 0; (await page.call('joined'))[ended]; tries++) {
      assert(tries < 50, `${ended} room is still joined`); await new Promise(resolve => setTimeout(resolve, 100))
    }
    assert.deepEqual(await page.call('joined'), Object.fromEntries(parts.map(part => [part, left.includes(part)])))
    for (const part of left) await use[part](`after ${ended}`)
  }
  // A page that never saw the data restores it over the network.
  const fresh = await open({ ...base, role: 'page', nodeId: `fresh-${run}` })
  await fresh.call('restored', 'start')
  assert.deepEqual(await fresh.call('notes'), await page.call('notes'))
  const seen = await peer.call('seen')
  assert(seen.ai.every(type => ['consumer_hello', 'llm_request'].includes(type)), 'AI room carries only AI messages')
  assert(seen.vault.every(type => type.startsWith('escrow_')), 'vault room carries only vault messages')
  assert(seen.app.every(text => text === 'start' || text.startsWith('after ')), 'app room carries only app messages')
  assert.deepEqual(await peer.call('failures'), [])
  for (const { context } of [peer, page, fresh]) await context.close()
}

let failed = false
try {
  for (const shared of ['mistai', 'mistseed']) for (const order of [['ai', 'vault', 'app'], ['vault', 'app', 'ai'], ['app', 'ai', 'vault']]) {
    const started = performance.now(), name = `${shared} node, ending ${order.join(' > ')}`
    await scenario(shared, order)
    console.log(`PASS ${name} (${((performance.now() - started) / 1000).toFixed(1)} s)`)
  }
  assert.deepEqual(outside, [], 'no request left this machine')
  console.log(`engine ${expected}, Chromium ${browser.version()}`)
} catch (error) { failed = true; console.error('FAIL', error) } finally {
  await browser.close(); await relay.close(); server.close(); server.closeAllConnections()
}
process.exit(failed ? 1 : 0)
