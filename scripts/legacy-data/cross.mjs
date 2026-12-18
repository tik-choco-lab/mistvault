// Weekly compatibility exercise. Both ends use built JavaScript.
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import * as current from '../../dist/index.js'
import { app, checkout, code, device, json, nextSchema, open, pins, room, schema, withPublished, writeNotes } from './lib.mjs'

const { values: { out } } = parseArgs({ options: { out: { type: 'string' } } })
assert(out, 'Specify --out DIR')
const report = { date: new Date().toISOString(), node: process.version, ...checkout(), results: [] }
mkdirSync(out, { recursive: true })

async function read(api, { provider, local, main }, migrate = false) {
  const before = provider.heads.get(main.slot)
  const target = device({ migrate }), vault = open(api, provider, target)
  try {
    await vault.restoreNow()
    const view = vault.getView()
    assert.equal(view.status, 'restored', view.error)
    assert.equal(view.lastSeq, 2)
    assert.equal(view.parts.pending, 0)
    assert(target.parsed.includes(schema))
    assert.deepEqual(target.box.data, local.box.data)
    assert.equal(target.parts.size, local.box.data.files.length)
    for (const { id } of local.box.data.files) assert.deepEqual(target.parts.get(id), local.parts.get(id))
    assert.deepEqual(provider.heads.get(main.slot), before)
    if (!migrate) return

    await vault.saveNow()
    assert.equal(vault.getView().status, 'saved', vault.getView().error)
    const reader = new api.EscrowClient(provider, room)
    try {
      const { head, plaintext } = await reader.fetchLatestWithKeys(await api.deriveEscrowKeys(app, code))
      assert.equal(head.schema, nextSchema)
      assert.equal(head.seq, before.seq + 1)
      assert.equal(head.parent, await api.headHash(before))
      assert.deepEqual(JSON.parse(new TextDecoder().decode(plaintext)), local.box.data)
      assert(provider.blobs.has(before.cid))
    } finally { reader.dispose() }
  } finally { vault.dispose() }
}

async function measure(run) {
  const start = performance.now()
  try {
    await run()
    return { ok: true, ms: Math.round(performance.now() - start) }
  } catch (error) {
    process.exitCode = 1
    console.error(error)
    return { ok: false, ms: Math.round(performance.now() - start), error: error.message }
  }
}

for (const pin of pins.versions) {
  const row = { ...pin }
  report.results.push(row)
  try {
    await withPublished(pin, undefined, async published => {
      let saved
      row.backward = await measure(async () => {
        saved = await writeNotes(published)
        await read(current, saved)
      })
      if (saved) row.migration = await measure(() => read(current, saved, true))
      row.forward = await measure(async () => {
        const written = await writeNotes(current)
        assert.equal(written.provider.heads.size, written.local.parts.size + 1)
        for (const [slot, head] of written.provider.heads) {
          if (slot !== written.main.slot) assert.equal(head.schema, 'tc-vault/part/1')
        }
        await read(published, written)
      })
    })
  } catch (error) {
    console.error(error)
    process.exitCode = 1
    row.error = error.message
  }
}

report.ok = report.results.length > 0 && report.results.every(r => !r.error && r.backward?.ok && r.migration?.ok && r.forward?.ok)
if (!report.ok) process.exitCode = 1
const cell = result => result ? (result.ok ? '合格' : '失敗') + ' (' + result.ms + ' ms)' : '未実行'
const matrix = [
  '# 公開版と開発版の相互読み込み',
  '',
  report.date + '、Node.js ' + report.node + '、commit `' + report.commit + '`、dirty `' + report.dirty + '`、' + (report.ok ? '合格' : '失敗'),
  '',
  '| 公開版 | 公開版で保存 → 開発版で復元 | 開発版で移行 | 開発版で保存 → 公開版で復元 |',
  '| --- | --- | --- | --- |',
  ...report.results.map(r => '| ' + [r.version, cell(r.backward), cell(r.migration), cell(r.forward)].join(' | ') + ' |'),
  '',
  '復元の時間には本体と添付の 2 世代分の保存を含みます。移行は公開版の第 2 世代を別の端末で復元し、スキーマを更新して再び読み込むまでの時間です。npm からの取得と展開は含みません。',
  '',
  '測定値は [results.json](results.json) にも記録しています。',
  '',
].join('\n')
writeFileSync(join(out, 'results.json'), json(report))
writeFileSync(join(out, 'matrix.md'), matrix)
console.log(matrix)
