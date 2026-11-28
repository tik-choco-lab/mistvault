import { expect, it, vi } from 'vitest'
import { createScopeVault, createScopeVaultManager, deriveEscrowKeys, utf8 } from '../index.js'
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

it('reopens and saves after disposal times out on an unsettled snapshot', async () => {
  const h = harness(), roomId = 'folder-reopened-after-timeout', room = 'storage-room'
  const options = { app, roomId, nodeId: 'a', storage: h.storage, transport: h.provider,
    defaultConfig: () => ({ mode: 'custom' as const, room }) }
  const original = createScopeVault({ ...options, adapter: h.adapter })
  try {
    await original.saveNow()
    h.edit(record('pending edit'))
    h.adapter.snapshot = vi.fn(() => new Promise<Data>(() => {}))
    const hung = original.saveNow()
    await vi.waitFor(() => expect(h.adapter.snapshot).toHaveBeenCalledOnce())
    vi.useFakeTimers()
    original.dispose()
    await vi.advanceTimersByTimeAsync(10000)
    vi.useRealTimers()

    const replacement = harness(h.provider, h.storage)
    replacement.box.data = record('reopened edit', 2)
    const reopened = createScopeVault({ ...options, adapter: replacement.adapter })
    try {
      await reopened.saveNow()
      await hung
      const latest = await client(h.provider, room).fetchLatestWithKeys(await deriveEscrowKeys(app, roomId))
      expect(reopened.getView().lastSeq).toBe(2)
      expect(JSON.parse(new TextDecoder().decode(latest!.plaintext))).toEqual(replacement.box.data)
      expect(replacement.box.data).toEqual(record('reopened edit', 2))
    } finally { reopened.dispose() }
  } finally { original.dispose() }
})

it('does not apply an old restore whose snapshot resolves after reopening', async () => {
  const h = harness(), roomId = 'folder-reopened-late-restore', room = 'storage-room'
  const remote = client(h.provider, room)
  expect((await remote.saveCheckpoint(app, roomId, utf8(JSON.stringify(record('old', 1))), {
    schema, seq: 1, parent: null,
  })).type).toBe('ack')
  let resume!: (data: Data) => void
  const paused = new Promise<Data>(resolve => { resume = resolve })
  h.adapter.snapshot = vi.fn(() => paused)
  const apply = vi.spyOn(h.adapter, 'apply')
  const options = { app, roomId, nodeId: 'a', storage: h.storage, transport: h.provider,
    defaultConfig: () => ({ mode: 'custom' as const, room }) }
  const original = createScopeVault({ ...options, adapter: h.adapter, isWriter: () => false })
  try {
    await vi.waitFor(() => expect(h.adapter.snapshot).toHaveBeenCalledOnce())
    original.dispose()
    const replacement = harness(h.provider, h.storage, h.box)
    replacement.box.data = record('new', 2)
    const reopened = createScopeVault({ ...options, adapter: replacement.adapter })
    try {
      await reopened.saveNow()
      resume(record('old', 1))
      await paused
      expect(apply).not.toHaveBeenCalled()
      expect(replacement.box.data).toEqual(record('new', 2))
      expect(reopened.getView().lastSeq).toBe(2)
    } finally { reopened.dispose() }
  } finally { resume(record('old', 1)); original.dispose() }
})
