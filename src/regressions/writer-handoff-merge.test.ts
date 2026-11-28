import { expect, it, vi } from 'vitest'
import { createScopeVault, deriveEscrowKeys } from '../index.js'
import { app, client, empty, harness, MemoryProvider, memoryStorage, record } from '../testing/regression-helpers.js'
import type { Data } from '../testing/regression-helpers.js'

it('merges the previous writer’s checkpoint before saving an edit made during handoff', async () => {
  let held = false
  vi.stubGlobal('navigator', { locks: {
    async request(_name: string, _options: unknown, run: (lock: object | null) => Promise<void>) {
      if (held) return run(null)
      held = true
      try { await run({}) } finally { held = false }
    },
  } })

  const provider = new MemoryProvider(), storage = memoryStorage()
  const a = harness(provider, storage), b = harness(provider, storage)
  const roomId = 'folder-with-two-tabs', room = 'storage-room'
  let leader = 'b'
  function open(nodeId: string, adapter: typeof a.adapter) {
    return createScopeVault({
      app, roomId, nodeId, storage, adapter, transport: provider,
      defaultConfig: () => ({ mode: 'custom', room }), isWriter: () => leader === nodeId,
    })
  }
  const follower = open('a', a.adapter), writer = open('b', b.adapter)
  let edited = false
  const unsubscribe = writer.subscribe(view => {
    if (view.status !== 'saved' || edited) return
    edited = true
    a.edit(record('local tab edit', 2))
    leader = 'a'
  })
  try {
    await Promise.all([follower.restoreNow(), writer.restoreNow()])
    b.edit({ ...empty(), records: { remote: { at: 1, value: 'previous writer edit' } } })
    await writer.saveNow()
    expect(edited).toBe(true)
    await follower.saveNow()

    const latest = await client(provider, room).fetchLatestWithKeys(await deriveEscrowKeys(app, roomId))
    expect(latest?.head.seq).toBe(2)
    const data: Data = JSON.parse(new TextDecoder().decode(latest!.plaintext))
    expect(data.records).toEqual({
      item: { at: 2, value: 'local tab edit' },
      remote: { at: 1, value: 'previous writer edit' },
    })
  } finally {
    unsubscribe()
    follower.dispose()
    writer.dispose()
    vi.unstubAllGlobals()
  }
})
