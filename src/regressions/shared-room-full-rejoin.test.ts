import { expect, it, vi } from 'vitest'
import { createScopeVaultManager, deriveEscrowKeys } from '../index.js'
import { app, harness, MemoryProvider, memoryStorage, record } from '../testing/regression-helpers.js'
import type { Data } from '../testing/regression-helpers.js'

it('rejoins a shared escrow room when every scope has lost discovery', async () => {
  vi.useFakeTimers()
  const provider = new MemoryProvider()
  provider.online = false
  // This transport needs a fresh room join to attach to a restarted provider.
  provider.join.mockImplementation(async () => {
    provider.online = provider.join.mock.calls.length > 1
  })
  const h = harness(provider), room = 'storage-room'
  h.edit(record('work to back up'))
  const first = { roomId: 'first-folder', adapter: h.adapter, defaultConfig: () => ({ mode: 'custom' as const, room }) }
  const second = { ...first, roomId: 'second-folder', adapter: harness(provider).adapter }
  const manager = createScopeVaultManager<Data>({ app, nodeId: 'a', storage: memoryStorage(), transportFor: () => provider })
  try {
    manager.sync([first])
    await vi.waitFor(() => expect(provider.requests.filter(message => message.type === 'escrow_hello')).toHaveLength(1))
    await vi.advanceTimersByTimeAsync(1000)
    manager.sync([first, second])
    await vi.waitFor(() => expect(provider.requests.filter(message => message.type === 'escrow_hello')).toHaveLength(2))
    expect(provider.join).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(30000)
    await manager.get(first.roomId)!.saveNow()

    const main = await deriveEscrowKeys(app, first.roomId)
    expect(provider.heads.get(main.slot)?.seq).toBe(1)
  } finally {
    manager.dispose()
    await vi.advanceTimersByTimeAsync(10000)
  }
})
