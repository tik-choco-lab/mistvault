import { expect, it } from 'vitest'
import { createScopeVaultManager, utf8 } from '../index.js'
import { app, client, harness, record, schema } from '../testing/regression-helpers.js'
import type { Data } from '../testing/regression-helpers.js'

it('keeps the latest restore when a removed scope is reopened while its old apply is pending', async () => {
  const h = harness(), roomId = 'folder-reopened', room = 'storage-room'
  const remote = client(h.provider, room)
  const first = await remote.saveCheckpoint(app, roomId, utf8(JSON.stringify(record('old', 1))), {
    schema, seq: 1, parent: null,
  })
  if (first.type !== 'ack') throw new Error('Could not seed the old checkpoint')

  let started!: () => void
  let resume!: () => void
  const applying = new Promise<void>(resolve => { started = resolve })
  const paused = new Promise<void>(resolve => { resume = resolve })
  const apply = h.adapter.apply
  h.adapter.apply = async snapshot => {
    if (snapshot.records.item.value === 'old') { started(); await paused }
    await apply(snapshot)
  }
  const scope = { roomId, adapter: h.adapter, isWriter: () => false,
    defaultConfig: () => ({ mode: 'custom' as const, room }) }
  const manager = createScopeVaultManager<Data>({ app, nodeId: 'follower', storage: h.storage, transportFor: () => h.provider })
  let releaseTimer: ReturnType<typeof setTimeout> | undefined
  try {
    manager.sync([scope])
    const original = manager.get(roomId)!
    const originalRestore = original.restoreNow()
    await applying
    manager.sync([])

    const second = await remote.saveCheckpoint(app, roomId, utf8(JSON.stringify(record('new', 2))), {
      schema, seq: 2, parent: first.hash,
    })
    expect(second.type).toBe('ack')
    manager.sync([scope])
    const reopened = manager.get(roomId)!
    const reopenedRestore = reopened.restoreNow()
    await Promise.race([reopenedRestore, new Promise<void>(resolve => { releaseTimer = setTimeout(resolve, 500) })])
    resume()
    await Promise.all([originalRestore, reopenedRestore])

    expect(reopened.getView().lastSeq).toBe(2)
    expect(h.box.data.records.item.value).toBe('new')
  } finally {
    clearTimeout(releaseTimer)
    resume()
    manager.dispose()
  }
})
