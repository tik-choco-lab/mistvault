import { expect, it, vi } from 'vitest'
import { createScopeVaultManager } from '../index.js'
import { app, harness, MemoryProvider, memoryStorage } from '../testing/regression-helpers.js'
import type { Data } from '../testing/regression-helpers.js'

it('keeps a joined room connected while another scope retries provider discovery', async () => {
  const provider = new MemoryProvider()
  const manager = createScopeVaultManager<Data>({ app, nodeId: 'a', storage: memoryStorage(), transportFor: () => provider })
  const defaultConfig = () => ({ mode: 'custom' as const, room: 'storage-room' })
  const first = { roomId: 'first-folder', adapter: harness().adapter, defaultConfig }
  const second = { roomId: 'second-folder', adapter: harness().adapter, defaultConfig }
  const hellos = () => provider.requests.filter(message => message.type === 'escrow_hello').length
  try {
    manager.sync([first])
    await manager.get(first.roomId)!.restoreNow()
    expect(manager.get(first.roomId)!.getView().status).toBe('upToDate')

    vi.useFakeTimers()
    provider.online = false
    manager.sync([first, second])
    await vi.waitFor(() => expect(hellos()).toBe(2))
    provider.online = true
    await vi.advanceTimersByTimeAsync(25000)
    await vi.waitFor(() => expect(hellos()).toBe(3))

    expect(provider.leave).not.toHaveBeenCalled()
  } finally {
    manager.dispose()
    vi.useRealTimers()
  }
})

it('rejoins after a discovery probe fails even if a co-tenant missed the provider departure', async () => {
  const provider = new MemoryProvider(), room = 'storage-room'
  provider.join.mockImplementation(async () => { provider.online = true })
  const manager = createScopeVaultManager<Data>({ app, nodeId: 'a', storage: memoryStorage(), transportFor: () => provider })
  const first = { roomId: 'connected', adapter: harness().adapter, defaultConfig: () => ({ mode: 'custom' as const, room }) }
  const second = { ...first, roomId: 'waiting', adapter: harness().adapter }
  try {
    manager.sync([first])
    await manager.get(first.roomId)!.saveNow()
    vi.useFakeTimers()
    provider.online = false
    manager.sync([first, second])
    await vi.waitFor(() => expect(provider.requests.filter(m => m.type === 'escrow_hello')).toHaveLength(2))
    await vi.advanceTimersByTimeAsync(25000)
    expect(provider.requests.filter(m => m.type === 'escrow_hello')).toHaveLength(3)
    expect(provider.leave).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(10000)
    await manager.get(second.roomId)!.saveNow()
    expect(provider.leave).toHaveBeenCalledExactlyOnceWith(room)
    expect(provider.join).toHaveBeenCalledTimes(2)
    expect(manager.get(second.roomId)!.getView().lastSeq).toBe(1)
    manager.sync([first])
    expect(provider.leave).toHaveBeenCalledTimes(1)
    manager.get(first.roomId)!.changed()
    await manager.get(first.roomId)!.saveNow()
    expect(manager.get(first.roomId)!.getView().lastSeq).toBe(2)
  } finally {
    manager.dispose()
    vi.useRealTimers()
  }
})
