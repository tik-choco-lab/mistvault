import { expect, it } from 'vitest'
import { createScopeVault, utf8 } from '../index.js'
import { app, client, harness, MemoryProvider, record, schema } from '../testing/regression-helpers.js'

it('keeps the new destination’s restore when the previous destination was still applying', async () => {
  const h = harness(), nextProvider = new MemoryProvider()
  const roomId = 'folder-switching-destination'
  const oldRoom = 'previous-destination', newRoom = 'new-destination'
  for (const [provider, room, snapshot] of [
    [h.provider, oldRoom, record('old destination', 1)],
    [nextProvider, newRoom, record('new destination', 2)],
  ] as const) {
    const result = await client(provider, room).saveCheckpoint(app, roomId, utf8(JSON.stringify(snapshot)),
      { schema, seq: 1, parent: null })
    expect(result.type).toBe('ack')
  }

  let signalOldApply!: () => void
  let releaseOldApply!: () => void
  const oldApplyStarted = new Promise<void>(resolve => { signalOldApply = resolve })
  const oldApplyReleased = new Promise<void>(resolve => { releaseOldApply = resolve })
  const apply = h.adapter.apply
  h.adapter.apply = async state => {
    if (state.records.item.value === 'old destination') {
      signalOldApply()
      await oldApplyReleased
    }
    await apply(state)
  }
  let provider = h.provider
  const vault = createScopeVault({
    app, roomId, nodeId: 'a', storage: h.storage, adapter: h.adapter, transport: () => provider,
    defaultConfig: () => ({ mode: 'custom', room: oldRoom }),
  })
  let releaseTimer: ReturnType<typeof setTimeout> | undefined
  try {
    const previousRestore = vault.restoreNow()
    await oldApplyStarted
    provider = nextProvider
    expect(vault.configure('custom', newRoom)).toBe(true)

    const nextRestore = vault.restoreNow()
    // Also release the old apply if a fixed session serializes the two restores.
    const timeout = new Promise<void>(resolve => { releaseTimer = setTimeout(resolve, 500) })
    await Promise.race([nextRestore, timeout])
    releaseOldApply()
    await Promise.all([previousRestore, nextRestore])

    expect(vault.getView()).toMatchObject({ room: newRoom, lastSeq: 1 })
    expect(h.box.data.records.item.value).toBe('new destination')
  } finally {
    clearTimeout(releaseTimer)
    releaseOldApply()
    vault.dispose()
  }
})
