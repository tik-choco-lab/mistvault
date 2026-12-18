import assert from 'node:assert/strict'
import { sha, sleep, until } from './harness.mjs'

const MIB = 1024 * 1024
const settled = device => ['upToDate', 'restored', 'saved'].includes(device.vault.getView().status)
async function opened(t, device) {
  const from = performance.now()
  await device.reopen()
  await until(`${device.name} reaches a provider`, () => settled(device), 660000)
  const ms = Math.round(performance.now() - from)
  t.limit(ms > 60000, `${device.name} needed ${Math.round(ms / 1000)} s to reach a provider`)
  return device
}
/** Keeps asking for a save, as a user would, until a provider confirms it. */
async function savedEventually(device, version) {
  const from = performance.now()
  await until(`v${version.number} is acknowledged`, async () => { await device.vault.saveNow(); return device.vault.getView().status === 'saved' }, 660000, 1000)
  device.confirm(version)
  return Math.round(performance.now() - from)
}
const writer = t => opened(t, t.cluster.device('writer'))
async function saved(t, device, options) {
  const version = device.edit(options), ms = await device.save(version)
  t.record(`save v${version.number}`, { ms, seq: version.seq, acceptedBy: version.acceptedBy, hash: version.hash })
  return version
}
async function replicated(t, version, copies, label = `v${version.number} has ${copies} copies`) {
  const result = await t.cluster.replicated(version, copies)
  t.record(label, result)
  return result
}
const outcome = r => r.version ? `v${r.version}` : r.empty ? 'nothing' : `the records of v${r.recordsVersion} without ${r.missing} attachment(s)`
const mainOf = async provider => (await provider.slots()).find(row => row.slot === provider.cluster.mainSlot)
const started = providers => Promise.all(providers.map(p => p.start()))
const killed = providers => Promise.all(providers.map(p => p.kill()))
/** v1 on every provider, then v2 while `old` is down, then only `old` is running. */
async function onlyOldProvider(t, file = 0) {
  const { cluster } = t, w = await writer(t)
  const v1 = await saved(t, w)
  await replicated(t, v1, 3)
  // Clients ask the provider with the lowest node ID first, so this is the worst case.
  const old = cluster.providers.toSorted((a, b) => a.node < b.node ? -1 : 1)[0]
  await old.kill()
  const v2 = await saved(t, w, { file })
  await replicated(t, v2, 2)
  await w.close()
  const newer = cluster.live()
  await killed(newer)
  await old.start()
  return { w, v1, v2, old, newer }
}

async function saveLegacyData(t, device, first) {
  const version = device.edit({ file: 128 * 1024, splitFile: first ? 2 * MIB + 137 : 0 })
  let ms
  try { ms = await device.save(version) } catch (error) {
    // Several parts at once can exceed the provider's request wait ("busy"). Retry as a user would.
    t.limit(true, `v${version.number} first save failed (${error.message.split('\n')[0]}); retried`)
    ms = await savedEventually(device, version)
  }
  t.record(`save v${version.number}`, { ms, seq: version.seq, acceptedBy: version.acceptedBy, hash: version.hash })
  const heads = device.partHeads
  t.record('part writes', { heads })
  // The mixed edit adds a new attachment, so checking the format cannot pass vacuously.
  assert(heads.length, 'no part PUT observed')
  for (const head of heads) {
    assert.equal(head.schema, 'tc-vault/part/1')
    assert.equal(head.v, 1)
  }
  await replicated(t, version, t.cluster.replicas)
  await device.close() // Do not let the writer serve any of the restored bytes.
  return version
}

async function restoreLegacyData(t, version, api, keepOpen = false) {
  const device = t.cluster.device('reader', api)
  const result = await t.restore(`fresh reader of v${version.number}`, [version], undefined, { device, keepOpen })
  assert(!result.error, result.error)
  assert.equal(result.hash, version.hash, 'body SHA-256')
  // Each part ID contains its original SHA-256. Also check the file in the app's chunk order.
  const parts = version.data.files.map(({ id }) => {
    const hash = sha(device.bytes.get(id))
    assert.equal('f:' + hash, id, 'attachment SHA-256')
    return hash
  })
  const { chunks, hash } = JSON.parse(device.data.records.file.value)
  assert(chunks.length > 1)
  const file = sha(Buffer.concat(chunks.map(id => device.bytes.get(id))))
  assert.equal(file, hash, 'reassembled file SHA-256')
  t.record('verified SHA-256', { body: result.hash, parts, file })
  return device
}

export const scenarios = {
  'legacy-write': {
    title: 'published writer, fresh current editor, fresh published reader',
    async run(t, published) {
      const old = await opened(t, t.cluster.device('writer', published))
      const first = await saveLegacyData(t, old, true)
      const editor = await restoreLegacyData(t, first, undefined, true)
      const edited = await saveLegacyData(t, editor, false)
      await restoreLegacyData(t, edited, published)
    },
  },

  'legacy-read': {
    title: 'current writer, fresh published reader',
    async run(t, published) {
      const first = await saveLegacyData(t, await writer(t), true)
      await restoreLegacyData(t, first, published)
    },
  },

  failover: {
    title: 'save, kill providers one by one, restore from the others', providers: 3,
    async run(t) {
      const { cluster } = t, w = await writer(t)
      const v1 = await saved(t, w, { file: 3 * MIB })
      await replicated(t, v1, 3)
      await w.close() // the writer caches the blob too, so it must be gone before a restore proves anything
      const accepting = cluster.providers.find(p => p.name === v1.acceptedBy)
      await accepting.kill()
      await t.restore(`accepting provider ${accepting.name} killed`, [v1])
      await cluster.live()[0].kill()
      await t.restore(`only ${cluster.live()[0].name} left`, [v1])
    },
  },

  interrupt: {
    title: 'kill the provider or the writer in the middle of a save', providers: 3,
    async run(t) {
      const { cluster } = t
      let w = await writer(t), previous = await saved(t, w)
      await replicated(t, previous, 3)
      for (const [victim, event, part, delay] of [
        ['provider', 'put', true, 20], ['provider', 'put', true, 80], ['provider', 'put', false, 0], ['provider', 'put', false, 8], ['provider', 'ack', false, 0],
        ['writer', 'put', true, 20], ['writer', 'put', true, 80], ['writer', 'put', false, 0], ['writer', 'put', false, 8],
      ]) {
        const label = `${victim} killed ${delay} ms after ${part ? 'attachment' : 'main'} ${event.toUpperCase()}`
        const version = w.edit({ file: 12 * MIB }), reached = w.next(event, part), saving = w.vault.saveNow()
        const target = await reached
        if (delay) await sleep(delay)
        if (victim === 'provider') {
          await target.kill()
          const from = performance.now()
          await saving
          const view = w.vault.getView(), acknowledged = view.status === 'saved'
          t.record(label, { version: version.number, target: target.name, acknowledged, waitedMs: Math.round(performance.now() - from), ...(view.error ? { error: view.error } : {}) })
          if (acknowledged) w.confirm(version)
          else t.limit(true, `${label}: the save did not move to another provider (${view.error}); ${view.status === 'error' ? 'the app shows an error and keeps the edit' : view.status}`)
          // An online writer also serves the blob from its own cache; take it away to test the providers alone.
          const { copies } = acknowledged ? await cluster.onDisk(version) : { copies: null }
          if (acknowledged) t.record('copies without the target', { copies })
          await w.close()
          const r = await t.restore(`${label}; target and writer down`, acknowledged ? null : [previous, version], 30000)
          if (acknowledged) t.limit(r.version !== version.number, `${label}: v${version.number} was acknowledged, but a new device got ${outcome(r)} while ${target.name} was down`)
          await target.start(); await t.connected()
          await opened(t, w)
          if (!acknowledged) { t.record('saved on retry', { version: version.number, ms: await savedEventually(w, version) }) }
        } else {
          await w.daemon.kill(); w.vault.dispose(); w.vault = undefined
          t.record(label, { version: version.number, target: target.name })
          await t.restore(`${label}; before the writer returns`, [previous, version])
          await opened(t, w)
          t.record('saved after the writer returned', { version: version.number, ms: await savedEventually(w, version) })
        }
        await replicated(t, version, 3, `${label}: recovered to 3 copies`)
        await t.restore(`${label}; after recovery`, [version])
        previous = version
      }
    },
  },

  churn: {
    title: 'several departures, restarts and re-replication with a spare provider', providers: 4,
    async run(t) {
      const { cluster } = t, w = await writer(t)
      const v1 = await saved(t, w, { file: 3 * MIB })
      const { holders } = await replicated(t, v1, 3)
      const old = cluster.providers.find(p => holders.main.includes(p.name) && p.name !== v1.acceptedBy)
      await old.kill()
      t.record('killed a holder', { provider: old.name, deadAfterSecs: cluster.deadAfter })
      await replicated(t, v1, 3, 'a replacement copy exists')
      const v2 = await saved(t, w, { file: 2 * MIB })
      await replicated(t, v2, 3)
      await w.close()
      const gone = cluster.live().filter(p => p.name !== cluster.live()[0].name)
      await killed(gone)
      await t.restore(`${gone.map(p => p.name)} killed together, only ${cluster.live()[0].name} left`, [v2])
      await cluster.live()[0].kill()
      let from = performance.now()
      await started(gone)
      await t.restore('all providers had stopped; two restarted', [v2])
      t.record('full outage to restored', { ms: Math.round(performance.now() - from) })
      from = performance.now()
      await old.start()
      const seqs = []
      await until('the old provider learns v2', async () => {
        const seq = (await mainOf(old))?.seq
        if (seqs.at(-1)?.seq !== seq) seqs.push({ seq, ms: Math.round(performance.now() - from) })
        return seq === v2.seq
      }, 120000, 10)
      t.record('old provider rejoined', { provider: old.name, seqs })
      await t.restore('just after the old provider rejoined', [v2])
      await started(cluster.providers.filter(p => !p.alive))
      await replicated(t, v2, 3, 'all providers back')
      const w2 = await opened(t, cluster.device('writer'))
      await until('a second writer starts from v2', () => w2.inspect().version === v2.number)
      const v3 = await saved(t, w2)
      await replicated(t, v3, 3)
      await t.restore('saved after the churn', [v3])
    },
  },

  stale: {
    title: 'only a provider with an old version returns, then the others', providers: 3,
    async run(t) {
      const { cluster } = t, { w, v1, v2, old, newer } = await onlyOldProvider(t)
      const alone = await t.restore(`only outdated ${old.name} running`, [v1, v2])
      t.limit(alone.version === v1.number, `only ${old.name} (missed v2) running: a new device adopted v1 with status "restored" and no warning`)
      await opened(t, w)
      await sleep(12000) // more than two polls
      t.expect(w.inspect().version === v2.number, 'a device that already had v2 must keep it')
      const view = w.vault.getView(), seq = (await mainOf(old)).seq
      t.record('device that has v2, with the outdated provider', { status: view.status, lastSeq: view.lastSeq, providerSeq: seq })
      t.limit(seq < v2.seq && view.status === 'upToDate', `a device with v2 reports "upToDate" against a provider that only has v1 and does not upload v2 again`)
      await w.close()
      const from = performance.now()
      await started(newer)
      const early = await t.restore('while the newer providers rejoin', [v1, v2])
      t.limit(early.version === v1.number, 'while the newer providers were rejoining, a new device still got v1')
      await until('the outdated provider learns v2', async () => (await mainOf(old))?.seq === v2.seq, 120000, 20)
      t.record('outdated provider learned v2', { msAfterRestart: Math.round(performance.now() - from) })
      await t.restore('outdated provider has converged', [v2])
      await replicated(t, v2, 3)
      await killed(newer)
      await t.restore(`only ${old.name} again, now updated`, [v2])
    },
  },

  conflict: {
    title: 'a new device saves on an outdated provider, then the newer providers return', providers: 3,
    async run(t) {
      const { cluster } = t, { w, v1, v2, old, newer } = await onlyOldProvider(t, MIB)
      const other = await opened(t, cluster.device('writer'))
      t.record('new device on the outdated provider', { adopted: other.inspect().version })
      await until('the new device saves by itself', async () => (await mainOf(old)).seq === v2.seq, 30000)
      t.record('unchanged v1 was saved again', { seq: v2.seq })
      await other.close()
      await started(newer); await t.connected()
      await sleep(20000)
      t.record('two different heads with the same seq', { providers: await cluster.copies() })
      const seen = []
      for (let i = 0; i < 3; i++) seen.push((await t.restore('during the conflict', [v1, v2])).version)
      t.limit(seen.includes(v1.number), `two heads with seq ${v2.seq}: new devices got ${seen.map(n => `v${n}`).join(', ')}; the providers do not resolve it themselves`)
      await opened(t, w)
      const v3 = await saved(t, w)
      await replicated(t, v3, 3, 'the next save resolves the conflict')
      const r = await t.restore('after the next save', [v3])
      t.expect(r.version === v3.number && 'added-2' in v3.data.records, 'v2 edits survive the conflict')
    },
  },

  overwrite: {
    title: 'a new device edits on an outdated provider, then the newer providers return', providers: 3,
    async run(t) {
      const { cluster } = t, { w, v2, old, newer } = await onlyOldProvider(t, MIB)
      const other = await opened(t, cluster.device('writer'))
      await until('the new device saves by itself', async () => (await mainOf(old)).seq === v2.seq, 30000)
      const v3 = await saved(t, other)
      await other.close()
      await started(newer); await t.connected()
      await replicated(t, v3, 3, 'the branch without v2 replaces v2 everywhere')
      const r = await t.restore('a new device after convergence', [v3])
      t.limit(r.version === v3.number, 'v3 was based on v1 but has a higher seq than v2, so the v2 edits are gone from every provider until a device that still has v2 connects')
      await opened(t, w)
      const merged = w.register(); await savedEventually(w, merged)
      t.expect('added-2' in merged.data.records && 'added-3' in merged.data.records && merged.data.files.length === 1, 'the merge contains v2 and v3 edits')
      await replicated(t, merged, 3, 'merged version')
      await t.restore('after the device with v2 returned', [merged])
    },
  },

  reupload: {
    title: 'a device repairs an attachment on an outdated provider, then the newer providers return', providers: 3,
    async run(t) {
      const { cluster } = t, { w, v2, newer } = await onlyOldProvider(t, MIB)
      await opened(t, w); await sleep(12000)
      await started(newer); await t.connected()
      await cluster.warm(cluster.providers); await sleep(60000)
      const { holders, conflicts } = await cluster.onDisk(v2)
      t.record('two minutes later', { holders, conflicts })
      t.limit(conflicts.length, `the attachment uploaded again with the same seq stays in conflict (${conflicts}); the copies hold the same bytes, but the status did not return to healthy`)
      await w.close()
      for (const last of cluster.providers) {
        await killed(cluster.live().filter(p => p !== last)); if (!last.alive) await last.start()
        const { holders: left } = await cluster.onDisk(v2)
        const r = await t.restore(`only ${last.name} running`, null, 30000)
        t.limit(r.version !== v2.number, `only ${last.name} running (on disk: ${JSON.stringify(left)}): v2 was not restored`)
      }
    },
  },

  window: {
    title: 'lose the accepting provider before any copy is made', providers: 3,
    async run(t) {
      const { cluster } = t, w = await writer(t)
      const v1 = await saved(t, w)
      await replicated(t, v1, 3)
      // A provider pulls no copies in its first 60 seconds, so restarting all of them opens the window reliably.
      await killed(cluster.providers); await started(cluster.providers); await t.connected()
      await until('the writer reaches a provider', () => w.vault.getView().status !== 'noProvider' && !!w.vault.getView().lastSeq)
      const v2 = w.edit()
      const ms = await savedEventually(w, v2)
      const accepting = w.accepting()
      await sleep(2000)
      t.record('v2 acknowledged', { ms, acceptedBy: accepting.name, ...await cluster.onDisk(v2).then(d => ({ copies: d.copies })), status: await cluster.copies() })
      await accepting.kill()
      await t.restore('accepting provider killed before replication, writer online', null, 30000)
      await sleep(80000)
      const disk = await cluster.onDisk(v2)
      t.record('80 s later, writer still connected', { copies: disk.copies, status: await cluster.copies(), writer: w.vault.getView().status,
        v1BlobsOnDisk: cluster.live().filter(p => p.diskHashes().has(v1.blob)).map(p => p.name) })
      t.limit(disk.copies === 0, 'the writer stayed connected with v2 but did not upload it again')
      await w.close()
      const r = await t.restore('accepting provider and writer gone', null, 30000)
      t.limit(r.version !== v2.number, `an acknowledged save had one copy; without ${accepting.name} and the writer a new device got ${outcome(r)}`)
      await accepting.start(); await t.connected()
      await replicated(t, v2, 3, 'accepting provider returned')
      await t.restore('after the accepting provider returned', [v2])
    },
  },

  corrupt: {
    title: 'blobs are cut short or altered on disk', providers: 3,
    async run(t) {
      const { cluster } = t, w = await writer(t)
      const v1 = await saved(t, w, { file: 3 * MIB })
      await replicated(t, v1, 3)
      await w.close()
      const [bad, ...good] = cluster.providers
      await killed(cluster.providers)
      t.record('damaged while stopped', { provider: bad.name, blobs: bad.damageBlobs() })
      await bad.start()
      const r = await t.restore(`only damaged ${bad.name} running`, null, 30000)
      t.expect(r.empty, 'nothing may be adopted from damaged blobs')
      const from = performance.now()
      await started(good); await t.connected()
      await t.restore('intact providers returned', [v1])
      await replicated(t, v1, 3, 'damaged blobs replaced')
      t.record('repair time', { msAfterRestart: Math.round(performance.now() - from) })
      await killed(good)
      await t.restore(`only repaired ${bad.name} left`, [v1])
    },
  },
}
