// Isolated MISTL processes plus MistVault devices that talk to them through local IPC.
import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, statSync, truncateSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import * as current from '../../dist/index.js'

// Each device stands for a separate machine, so devices must not share this process's Web Locks.
Object.defineProperty(globalThis, 'navigator', { value: {}, configurable: true })

const MIB = 1024 * 1024
export const APP = 'recovery-e2e', SCHEMA = 'recovery-e2e/1'
export const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
export const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const started = performance.now()
export const log = message => console.log(`[${((performance.now() - started) / 1000).toFixed(1).padStart(6)}s] ${message}`)
export async function until(label, probe, timeout = 60000, interval = 200) {
  const end = performance.now() + timeout
  let last
  while (performance.now() < end) {
    try { const value = await probe(); if (value) return value } catch (error) { last = error }
    await sleep(interval)
  }
  throw new Error(`timed out after ${timeout / 1000}s: ${label}${last ? ` (${last.message})` : ''}`)
}
async function freePort() {
  const server = net.createServer()
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
  const { port } = server.address()
  await new Promise(resolve => server.close(resolve))
  return port
}
// `ip` also lists addresses of interfaces that are down, which ICE may offer and the kernel still delivers locally.
const own = new Set(JSON.parse(execFileSync('ip', ['-j', 'addr'], { encoding: 'utf8' })).flatMap(i => i.addr_info.map(a => a.local.toLowerCase())))
const localAddress = value => {
  const address = value.toLowerCase().replace(/%.*$/, '').replace(/^::ffff:/, '')
  return own.has(address) || /^127\./.test(address) || ['::1', '0.0.0.0', '::', '*'].includes(address)
}
/**
 * The only signaling relay is ours on 127.0.0.1 and there is no STUN or TURN, so peers can pair only this
 * machine's addresses. This watches for mistakes: every connected socket, and with strace every destination.
 */
export class NetworkAudit {
  constructor(trace) { this.trace = trace; this.samples = 0; this.files = []; this.external = new Set(); this.destinations = new Set() }
  start() { this.timer = setInterval(() => this.sample(), 2000) }
  sample() {
    const { stdout, status } = spawnSync('ss', ['-tunapH'], { encoding: 'utf8', maxBuffer: 32 * MIB })
    if (status !== 0) throw new Error('ss failed; the network cannot be audited')
    this.samples++
    for (const line of stdout.split('\n')) if (line.includes('users:')) { // the PID namespace names only our processes
      const peer = line.trim().split(/\s+/)[5].replace(/:[^:]*$/, '').replace(/^\[|\]$/g, '')
      this.note(peer)
    }
  }
  note(address) { if (!['*', '0.0.0.0', '::'].includes(address)) this.destinations.add(address); if (!localAddress(address)) this.external.add(address) }
  wrap(binary, file) {
    if (!this.trace) return [binary]
    this.files.push(file)
    return ['strace', '-D', '-f', '-qq', '--seccomp-bpf', '-e', 'trace=connect,sendto,sendmsg,sendmmsg', '-e', 'signal=none', '-s', '0', '-A', '-o', file, binary]
  }
  finish() {
    clearInterval(this.timer); this.sample()
    for (const file of new Set(this.files)) for (const match of readFileSync(file, 'utf8')
      .matchAll(/sin_addr=inet_addr\("([^"]+)"\)|inet_pton\(AF_INET6, "([^"]+)"/g)) this.note(match[1] ?? match[2])
    return { socketSamples: this.samples, syscallTrace: this.trace, destinations: this.destinations.size, external: [...this.external] }
  }
}

/** One real MISTL daemon with its own state directory, identity and process. */
export class Daemon {
  constructor(cluster, name, role) { Object.assign(this, { cluster, name, role, child: null }) }
  get data() { return path.join(this.cluster.root, 'dev', this.name, 'data') }
  get alive() { return !!this.child && this.child.exitCode === null && this.child.signalCode === null }
  async prepare() {
    const { room, relayPort, replicas, deadAfter } = this.cluster
    const config = path.join(this.cluster.root, 'dev', this.name, 'config')
    mkdirSync(config, { recursive: true }); mkdirSync(this.data, { recursive: true })
    const relay = this.role === 'relay'
    writeFileSync(path.join(config, 'config.toml'), [
      '[update]', 'auto_check = false', 'auto_apply = false', 'auto_restart = false',
      '[ui]', 'enabled = false', 'listen = "127.0.0.1:0"',
      '[ai]', `api_listen = "127.0.0.1:${await freePort()}"`,
      '[web]', 'enabled = false', `listen = "127.0.0.1:${await freePort()}"`,
      '[network]', `signaling_relays = ["ws://127.0.0.1:${relayPort}"]`, 'ice_servers = []',
      '[nostr]', `enabled = ${relay}`, `listen = "127.0.0.1:${relay ? relayPort : await freePort()}"`,
      'rooms = []', 'signaling_bridge = false', 'upstreams = []', 'bridge_relays = []',
      // Only devices use the ordinary store. Providers serve blobs from escrow storage alone.
      ...(this.role === 'device' ? ['[storage]', `room_ids = ["${room}"]`] : []),
      ...(this.role === 'provider' ? ['[escrow]', 'enabled = true', `rooms = ["${room}"]`,
        `auto_replicas = ${replicas}`, `dead_after_secs = ${deadAfter}`] : []), ''].join('\n'))
    writeFileSync(path.join(this.data, 'network-state.json'), '{"schema":1,"enabled":true}\n')
  }
  async start() {
    assert.ok(!this.alive, `${this.name} is already running`)
    if (!existsSync(this.data)) await this.prepare()
    const out = openSync(path.join(this.data, 'daemon.log'), 'a')
    const [command, ...prefix] = this.cluster.audit.wrap(this.cluster.binary, path.join(this.data, 'network.trace'))
    this.child = spawn(command, [...prefix, '--state-dir', this.cluster.root, '--instance', this.name, '--no-tray', 'daemon', 'run'],
      { stdio: ['ignore', out, out], env: { PATH: process.env.PATH, HOME: path.join(this.cluster.root, 'home'), TMPDIR: this.cluster.temp(this.name),
        RUST_LOG: 'mistl=info,mistl::escrow=debug' } })
    closeSync(out)
    await until(`${this.name} starts`, async () => {
      if (!this.alive) throw new Error('daemon exited')
      return (await this.call('daemon.status', {}, 3000)).network?.state === 'on'
    }, 30000, 100)
    this.startedAt = performance.now()
    this.did ??= (await this.call('key.did')).did
    this.node ??= sha(this.did).slice(0, 16)
  }
  async call(cmd, args = {}, timeout = 60000) {
    const info = JSON.parse(readFileSync(path.join(this.data, 'daemon.json'), 'utf8'))
    assert.equal(info.pid, this.child.pid, `${this.name}: stale discovery file`)
    return new Promise((resolve, reject) => {
      const socket = net.createConnection({ host: '127.0.0.1', port: info.port }), chunks = []
      const finish = (error, value) => {
        clearTimeout(timer); socket.destroy()
        if (error) reject(new Error(`${this.name} ${cmd}: ${error.message}`)); else resolve(value)
      }
      const timer = setTimeout(() => finish(new Error('IPC timeout')), timeout)
      socket.on('error', finish)
      socket.on('end', () => finish(new Error('IPC closed')))
      socket.on('connect', () => socket.write(JSON.stringify({ token: info.token, channel: info.channel, instance: info.instance,
        ipc_version: info.ipc_version, cmd, args }) + '\n'))
      socket.on('data', chunk => {
        chunks.push(chunk)
        if (!chunk.includes(10)) return
        try {
          const reply = JSON.parse(Buffer.concat(chunks).toString('utf8'))
          if (reply.ok) finish(null, reply.data); else finish(new Error(String(reply.error)))
        } catch (error) { finish(error) }
      })
    })
  }
  /** SIGKILL: no shutdown hook runs, like a crash or a power cut of the process. */
  async kill() {
    if (!this.alive) return
    const exited = new Promise(resolve => this.child.once('exit', resolve))
    this.child.kill('SIGKILL'); await exited
  }
  blobs() {
    const root = path.join(this.data, 'escrow', 'blobs')
    return existsSync(root) ? readdirSync(root).map(name => path.join(root, name, 'blob.bin')).filter(existsSync) : []
  }
  /** Hashes every durable blob on disk instead of trusting the status output. */
  diskHashes() { return new Set(this.blobs().map(file => sha(readFileSync(file)))) }
  damageBlobs() {
    const files = this.blobs()
    files.forEach((file, index) => {
      const size = statSync(file).size
      if (index % 2) { const bytes = readFileSync(file); bytes[size >> 1] ^= 0xff; writeFileSync(file, bytes) }
      else truncateSync(file, size >> 1)
    })
    return files.length
  }
  async slots() { return (await this.call('escrow.auto.slots', { room: this.cluster.room }, 5000)).slots }
}

export class Cluster {
  constructor({ binary, root, audit, providers = 3, replicas = 3, deadAfter = 60 }) {
    Object.assign(this, { binary, root, audit, replicas, deadAfter, size: providers, daemons: [], devices: [], versions: new Map(), heads: new Map(), serial: 0 })
    this.room = 'recovery-e2e-' + randomBytes(8).toString('hex')
    this.code = current.generateVaultCode()
    this.providers = []
    mkdirSync(path.join(root, 'home'), { recursive: true })
  }
  temp(name) { const dir = path.join(this.root, 'tmp', name); mkdirSync(dir, { recursive: true }); return dir }
  add(name, role) { const daemon = new Daemon(this, name, role); this.daemons.push(daemon); return daemon }
  async start() {
    this.relayPort = await freePort()
    this.relay = this.add('relay', 'relay'); await this.relay.start()
    this.providers = Array.from({ length: this.size }, (_, i) => this.add(`p${i + 1}`, 'provider'))
    await Promise.all(this.providers.map(daemon => daemon.start()))
    this.mainSlot = (await current.deriveEscrowKeys(APP, this.code)).slot
    await this.connected(this.providers)
    log(`providers connected: ${this.providers.map(p => `${p.name}=${p.node}`).join(' ')}`)
    // A provider pulls copies only after 60 seconds of uptime; start from that steady state.
    await this.warm(this.providers)
  }
  async warm(providers) { await sleep(Math.max(0, ...providers.map(p => 62000 - (performance.now() - p.startedAt)))) }
  /** mistlib may elect dead peers (kept for ten minutes) to answer a newcomer, so a restarted peer can stay unseen for a while. */
  async connected(providers = this.providers, timeout = 660000) {
    const from = performance.now()
    await until(`providers ${providers.map(p => p.name)} see each other`, async () => {
      for (const p of providers) {
        const entry = (await p.call('escrow.status', {}, 5000)).rooms.find(r => r.room === this.room)
        if (!providers.every(q => entry?.auto?.providers.some(x => x.did === q.did && x.online))) return false
      }
      return true
    }, timeout)
    return Math.round(performance.now() - from)
  }
  named(node) { return this.providers.find(p => p.node === node)?.name ?? node }
  live() { return this.providers.filter(p => p.alive) }
  async slotsOf(version) {
    return [this.mainSlot, ...await Promise.all(version.data.files.map(async f => (await current.derivePartKeys(APP, this.code, f.id)).slot))]
  }
  /**
   * Which running providers have an intact blob of each slot on disk, read from the files themselves.
   * The main checkpoint must be exactly the saved blob; an attachment may be any upload of the same bytes.
   */
  async onDisk(version, providers = this.live()) {
    const slots = await this.slotsOf(version), rows = await Promise.all(providers.map(p => p.slots()))
    const hashes = providers.map(p => p.diskHashes()), holders = {}, conflicts = []
    for (const slot of slots) {
      const main = slot === this.mainSlot, name = main ? 'main' : `part-${slot.slice(0, 8)}`
      const entries = rows.map(row => row.find(r => r.slot === slot)), seq = main ? version.seq : Math.max(0, ...entries.map(e => e?.seq ?? 0))
      const blobs = main ? [version.blob] : [...this.heads.get(`${slot}/${seq}`) ?? []]
      holders[name] = providers.filter((_, i) => entries[i]?.seq === seq && blobs.some(hash => hashes[i].has(hash))).map(p => p.name)
      if (entries.some(e => e?.state === 'conflict')) conflicts.push(name)
    }
    return { holders, conflicts, copies: Math.min(...Object.values(holders).map(names => names.length)), rows }
  }
  /**
   * Waits until every slot has `copies` intact blobs on running providers (`copiedMs`), then for the status to agree
   * (`healthyMs`, not expected with fewer copies than `auto_replicas`). Also times a status that claims more than the disks hold.
   */
  async replicated(version, copies, timeout = 660000) {
    const from = performance.now(), elapsed = () => Math.round(performance.now() - from)
    let optimisticMs = 0, last = from, copiedMs
    const { holders, conflicts } = await until(`${copies} copies of v${version.number} on ${this.live().map(p => p.name)}`, async () => {
      const disk = await this.onDisk(version), now = performance.now()
      const main = disk.rows.map(row => row.find(r => r.slot === this.mainSlot))
      const healthy = main.every(r => r?.state === 'healthy' && r.seq === version.seq && r.confirmed >= copies)
      if (disk.copies < copies && healthy) optimisticMs += now - last
      last = now
      if (disk.copies < copies) return false
      copiedMs ??= elapsed()
      return (healthy || copies < this.replicas) && disk
    }, timeout, 50)
    return { copiedMs, ...(copies < this.replicas ? {} : { healthyMs: elapsed() }),
      ...(optimisticMs > 500 ? { statusTooOptimisticMs: Math.round(optimisticMs) } : {}), holders, ...(conflicts.length ? { conflicts } : {}) }
  }
  async copies(slot = this.mainSlot) {
    const row = async p => { const e = (await p.slots()).find(r => r.slot === slot); return e ? `${p.name}:seq${e.seq},${e.state},${e.confirmed}/${e.target}` : `${p.name}:none` }
    return Promise.all(this.live().map(row))
  }
  device(name, api) { const device = new Device(this, `${name}-${++this.serial}`, api); this.devices.push(device); return device }
  /** Restores on a device that has never held this data, then compares it with every saved version. */
  async restoreFresh(label, timeout = 660000, { device = this.device('reader'), keepOpen = false } = {}) {
    // A new device saves unchanged data again after 8 seconds, so a reader must not write.
    device.readOnly = true
    await device.daemon.start()
    const from = performance.now()
    device.open()
    let error
    try {
      await until('fresh restore', () => { const v = device.vault.getView(); return v.status === 'restored' || v.status === 'upToDate' ? v.restoredAt && !v.parts.pending : false }, timeout, 20)
    } catch { const v = device.vault.getView(); error = `${v.status}${v.error ? `: ${v.error}` : ''}, pending attachments ${v.parts.pending}` }
    const ms = Math.round(performance.now() - from)
    const state = device.inspect()
    const result = { label, ms, foundProviderMs: device.foundAt ? Math.round(device.foundAt - from) : null, ...state, servedBy: this.named(device.lastHeadFrom), rejoins: device.rejoins, ...(error ? { error } : {}) }
    if (keepOpen) device.readOnly = false
    else await device.close()
    log(`restore "${label}": ${state.version ? `v${state.version}` : state.empty ? 'nothing adopted' : `v${state.recordsVersion} records, ${state.missing} attachment(s) missing`} in ${ms} ms (provider found after ${result.foundProviderMs} ms) from ${result.servedBy}${error ? ` [${error}]` : ''}`)
    return result
  }
  async stop() {
    for (const device of this.devices) device.vault?.dispose()
    await Promise.all(this.daemons.map(daemon => daemon.kill()))
  }
}

function memoryStorage() {
  const values = new Map()
  return { get length() { return values.size }, clear: () => values.clear(), key: n => [...values.keys()][n] ?? null,
    getItem: k => values.get(k) ?? null, removeItem: k => { values.delete(k) }, setItem: (k, v) => { values.set(k, v) } }
}
/** An app installation: local data, vault state, and the MISTL process that carries its traffic. */
export class Device {
  constructor(cluster, name, api = current) {
    Object.assign(this, { cluster, name, api, stringify: api.stableStringify ?? current.stableStringify,
      daemon: cluster.add(name, 'device'), storage: memoryStorage(), partHeads: [],
      data: { records: {}, files: [] }, bytes: new Map(), listeners: new Set(), events: [], waits: new Set(), rejoins: 0 })
    api.saveSettings({ ...api.defaultSettings(), code: cluster.code, mode: 'custom', room: cluster.room }, this.storage)
  }
  open() {
    const device = this
    this.vault = this.api.createVault({ storage: this.storage, transport: this.transport(), poll: { intervalMs: 5000, whenHidden: true }, adapter: {
      app: APP, schema: SCHEMA,
      snapshot: () => structuredClone(device.data),
      parse(value) { if (!value || typeof value.records !== 'object' || !Array.isArray(value.files)) throw new Error('invalid data'); return value },
      merge(local, remote) {
        const records = { ...remote.records }
        for (const [id, r] of Object.entries(local.records)) if (!records[id] || r.at >= records[id].at) records[id] = r
        return { records, files: [...new Map([...remote.files, ...local.files].map(f => [f.id, f])).values()].sort((a, b) => a.id < b.id ? -1 : 1) }
      },
      apply(next) { device.data = structuredClone(next); device.changed() },
      subscribe(cb) { device.listeners.add(cb); return () => device.listeners.delete(cb) },
      parts: {
        list: state => state.files, has: async id => device.bytes.has(id), read: async id => device.bytes.get(id) ?? null,
        async write(id, bytes) { device.bytes.set(id, new Uint8Array(bytes)) },
      },
    } })
    return this.vault
  }
  changed() { for (const cb of this.listeners) cb() }
  /** Fictional data only: random text, an optional attachment and an optional chunked file. */
  edit({ text = 64 * 1024, file = 0, splitFile = 0 } = {}) {
    const number = this.cluster.versions.size + 1, data = structuredClone(this.data)
    data.records[`added-${number}`] = { at: number, value: `dummy-${number}` }
    data.records.revision = { at: number, value: `dummy-${number}` }
    data.records.body = { at: number, value: randomBytes(text).toString('base64') }
    const add = bytes => {
      const id = 'f:' + sha(bytes)
      this.bytes.set(id, bytes); data.files.push({ id, size: bytes.length })
      return id
    }
    if (file) add(new Uint8Array(randomBytes(file)))
    if (splitFile) {
      const bytes = new Uint8Array(randomBytes(splitFile)), chunks = []
      for (let i = 0; i < bytes.length; i += MIB) chunks.push(add(bytes.slice(i, i + MIB)))
      data.records.file = { at: number, value: JSON.stringify({ chunks, hash: sha(bytes) }) }
    }
    data.files.sort((a, b) => a.id < b.id ? -1 : 1)
    this.data = data; this.changed()
    return this.register(number)
  }
  /** Makes the current local data a known version, so later restores can be matched to it. */
  register(number = this.cluster.versions.size + 1) {
    const version = { number, data: structuredClone(this.data), hash: sha(this.stringify(this.data)) }
    this.cluster.versions.set(version.hash, version)
    return version
  }
  async save(version) {
    const from = performance.now()
    await this.vault.saveNow()
    const view = this.vault.getView()
    assert.equal(view.status, 'saved', `save v${version.number}: ${view.status} ${view.error ?? ''}`)
    this.confirm(version)
    return Math.round(performance.now() - from)
  }
  /** Remembers how the latest acknowledged save is stored. */
  confirm(version) { Object.assign(version, { seq: this.vault.getView().lastSeq, acceptedBy: this.accepting().name, blob: this.acknowledged }) }
  /** The provider that confirmed this device's latest main checkpoint. */
  accepting() {
    const { peer } = this.events.findLast(e => e.type === 'escrow_ack' && e.slot === this.cluster.mainSlot)
    return this.cluster.providers.find(p => p.node === peer)
  }
  inspect() {
    const hash = sha(this.stringify(this.data)), version = this.cluster.versions.get(hash)
    const missing = this.data.files.filter(f => !this.bytes.has(f.id)).length
    const damaged = this.data.files.filter(f => this.bytes.has(f.id) && 'f:' + sha(this.bytes.get(f.id)) !== f.id).length
    return { hash, version: version && !missing && !damaged ? version.number : null, recordsVersion: version?.number ?? null,
      empty: !Object.keys(this.data.records).length, missing, damaged }
  }
  get lastHeadFrom() { return this.events.findLast(e => e.type === 'escrow_head' && e.slot === this.cluster.mainSlot)?.peer }
  /** Resolves with the provider when the device sends (`put`) or gets confirmed (`ack`) a PUT. */
  next(event, part = false) { return new Promise(resolve => this.waits.add({ event, part, resolve: id => resolve(this.cluster.providers.find(p => p.node === id)) })) }
  notify(event, slot, peer) {
    for (const wait of [...this.waits]) if (wait.event === event && wait.part === (slot !== this.cluster.mainSlot)) { this.waits.delete(wait); wait.resolve(peer) }
  }
  async close() { this.vault?.dispose(); this.vault = undefined; await this.daemon.kill() }
  async reopen() { await this.daemon.start(); return this.open() }
  /**
   * The production client code runs unchanged above this adapter. MISTL's IPC replaces the browser's WASM node:
   * requests go to `escrow.client.request`, blobs to `store.put`/`store.get`, peer events come from `topology.status`.
   * That IPC does not carry escrow_hello, so a hello becomes a real GET to the provider, and its answer
   * over the peer-to-peer network becomes the provider advertisement. Leaving and rejoining restarts the
   * device's daemon, because that is what announces it to the room again, as rejoining does in a browser.
   */
  transport() {
    const device = this, { cluster, daemon, events } = this, { room } = cluster
    const messages = new Set(), peers = new Set(), online = new Set()
    let timer, polling = false, joined = false, rejoin = false
    const emit = (from, message) => { const bytes = new TextEncoder().encode(JSON.stringify(message)); for (const cb of [...messages]) cb(from, bytes) }
    const hello = async id => {
      try {
        await daemon.call('escrow.client.request', { room, peer: id, request: { v: 1, type: 'escrow_get', slot: '0'.repeat(32) } }, 40000)
        device.foundAt ??= performance.now()
        if (joined) emit(id, { v: 1, type: 'escrow_provider', version: 1, maxBlob: 33554432, features: ['delete', 'delete-continue'] })
      } catch { /* not reachable now; a peer event or the client's rejoin asks again */ }
    }
    const poll = async () => {
      if (polling || !daemon.alive) return
      polling = true
      try {
        const rooms = (await daemon.call('topology.status', {}, 5000)).room_peers
        const now = new Set(rooms.find(r => r.room === room)?.peers.filter(p => !/disconnect|failed|closed/i.test(p.state)).map(p => p.node_id)
          .filter(id => cluster.providers.some(p => p.node === id)))
        if (!joined) return
        for (const id of [...online]) if (!now.has(id)) { online.delete(id); for (const cb of [...peers]) cb(id, false) }
        for (const id of now) if (!online.has(id)) { online.add(id); for (const cb of [...peers]) cb(id, true) }
      } catch { /* the daemon is stopping */ } finally { polling = false }
    }
    const subscribe = (set, cb) => { set.add(cb); return () => set.delete(cb) }
    const request = async (to, message) => {
      const slot = message.slot ?? message.head?.slot, at = performance.now()
      if (message.type === 'escrow_put') {
        if (slot !== cluster.mainSlot) {
          const { v, schema, comp } = message.head
          this.partHeads.push({ slot, v, schema, comp })
        }
        this.notify('put', slot, to)
      }
      const { id, ...body } = message
      if (message.head) {
        const key = `${slot}/${message.head.seq}`
        cluster.heads.set(key, (cluster.heads.get(key) ?? new Set()).add(message.head.sha256))
      }
      try {
        const reply = await daemon.call('escrow.client.request', { room, peer: to, request: body }, 40000)
        if (reply.type === 'escrow_ack') { this.notify('ack', slot, to); if (slot === cluster.mainSlot) this.acknowledged = message.head.sha256 }
        events.push({ type: reply.type, code: reply.code, seq: reply.seq ?? reply.head?.seq, peer: to, slot, ms: performance.now() - at })
        if (joined) emit(to, { ...reply, id })
      } catch (error) { events.push({ type: 'lost', request: message.type, seq: message.head?.seq, peer: to, slot, error: error.message }) }
    }
    const file = name => path.join(cluster.temp(daemon.name), name)
    let serial = 0
    return {
      async join() {
        joined = true
        if (rejoin && daemon.alive) { await daemon.kill(); if (device.vault) await daemon.start(); device.rejoins++ }
        if (!joined) return
        timer = setInterval(poll, 200); await poll()
      },
      leave() { joined = false; rejoin = true; clearInterval(timer); online.clear() },
      send(_room, to, bytes) {
        const message = JSON.parse(new TextDecoder().decode(bytes))
        if (message.type === 'escrow_hello') for (const id of to ? [to] : cluster.providers.map(p => p.node)) void hello(id)
        else if (!device.readOnly || message.type === 'escrow_get') void request(to, message)
      },
      onMessage: (_room, cb) => subscribe(messages, cb), onPeer: (_room, cb) => subscribe(peers, cb),
      async storageAdd(name, bytes) {
        const dir = file(`put-${++serial}`); mkdirSync(dir, { recursive: true })
        writeFileSync(path.join(dir, name), bytes)
        try { return (await daemon.call('store.put', { path: path.join(dir, name) })).cid } finally { rmSync(dir, { recursive: true }) }
      },
      async storageGet(cid) {
        const output = file(`get-${++serial}`)
        await daemon.call('store.get', { id: cid, output })
        try { return new Uint8Array(readFileSync(output)) } finally { rmSync(output) }
      },
    }
  }
}
