import { afterEach, expect, expectTypeOf, it, vi } from 'vitest'
import type { VaultController, VaultView } from './controller.js'
import { connectVaultController, exposeVaultController } from './remote.js'
import type { VaultChannel, VaultPanelController } from './remote.js'

const code = 'tcv1-aaaaaaaaaaaaaaaaaaaaaaaaaa'
function pair() {
  const messages: unknown[] = []
  const listeners = [new Set<(message: unknown) => void>(), new Set<(message: unknown) => void>()]
  const [server, client] = listeners.map((own, i): VaultChannel => ({
    send(message) { messages.push(message); for (const cb of listeners[1 - i]) cb(message) },
    onMessage(cb) { own.add(cb); return () => { own.delete(cb) } },
  }))
  return { server, client, messages, listeners }
}
function controller() {
  let view: VaultView = { mode: 'off', room: '', autoRoom: 'auto-room', appEnabled: true, hasCode: false,
    status: 'off', savedAt: 0, restoredAt: 0, lastSeq: 0, parts: { stored: 0, pending: 0, omitted: 0 } }
  let secret: string | null = null
  const listeners = new Set<(view: VaultView) => void>()
  function update(next: Partial<VaultView>) {
    view = { ...view, ...next }
    for (const cb of listeners) cb(view)
  }
  const vault = {
    getView: () => view, subscribe(cb) { listeners.add(cb); return () => { listeners.delete(cb) } },
    enable: () => update({ mode: 'auto' }), disable: () => update({ mode: 'off' }),
    setAppEnabled: on => update({ appEnabled: on }),
    configure: (mode, room = '') => { update({ mode, room }); return true },
    importCode: input => { secret = input; update({ hasCode: true }); return true },
    revealCode: vi.fn(() => secret), saveNow: vi.fn(async () => {}), restoreNow: vi.fn(async () => {}),
    dispose: vi.fn(),
  } satisfies VaultController
  return { vault, listeners, update }
}
afterEach(() => vi.useRealTimers())

it('keeps the synchronous controller structurally compatible with the panel interface', () => {
  expectTypeOf<VaultController>().toExtend<VaultPanelController>()
})

it('reports refused settings changes over the existing void RPCs', async () => {
  const { server, client } = pair()
  const stop = exposeVaultController({ ...controller().vault, enable: () => false, disable: () => false }, server)
  const remote = connectVaultController(client)
  try {
    await expect(remote.enable()).rejects.toThrow('Vault settings change refused')
    await expect(remote.disable()).rejects.toThrow('Vault settings change refused')
  } finally { remote.dispose(); stop() }
})

it('round-trips calls and views without including a code in routine view messages', async () => {
  const { server, client, messages, listeners } = pair()
  const { vault, update, listeners: subscribers } = controller()
  const stop = exposeVaultController(vault, server)
  const remote = connectVaultController(client)
  const changed = vi.fn()
  const off = remote.subscribe(changed)
  await vi.waitFor(() => expect(changed).toHaveBeenCalledWith(vault.getView()))
  expect(remote.getView?.()).toEqual(vault.getView())
  expect(await remote.importCode(code)).toBe(true)
  expect(await remote.configure('custom', 'second-room')).toBe(true)
  await remote.enable(); await remote.disable(); await remote.setAppEnabled(false)
  await remote.saveNow(); await remote.restoreNow()
  update({ savedAt: 200, hasParts: true, omittedParts: ['dummy-id'], parts: { stored: 0, pending: 0, omitted: 1 } })
  expect(remote.getView?.()?.parts.omitted).toBe(1)
  expect(JSON.stringify(messages)).not.toContain('dummy-id')
  // A controller with runtime-only extra fields must not leak them onto the channel.
  update({ code, parts: { stored: 1, pending: 0, omitted: 0, code } } as Partial<VaultView>)
  expect(remote.getView?.()?.savedAt).toBe(200)
  expect(vault.saveNow).toHaveBeenCalledOnce(); expect(vault.restoreNow).toHaveBeenCalledOnce()
  expect(vault.revealCode).not.toHaveBeenCalled()
  expect(await remote.revealCode()).toBe(code)
  const views = messages.filter(m => (m as { type?: string }).type === 'view')
  expect(views.length).toBeGreaterThan(2)
  expect(JSON.stringify(views)).not.toContain(code)
  expect(views.every(m => !Object.hasOwn((m as { view: VaultView }).view, 'code'))).toBe(true)
  off()
  expect(listeners[1].size).toBe(0)
  expect(remote.getView?.()?.savedAt).toBe(200)
  update({ room: 'third-room' })
  const fresh = vi.fn(), offFresh = remote.subscribe(fresh)
  await vi.waitFor(() => expect(fresh).toHaveBeenCalledWith(expect.objectContaining({ room: 'third-room' })))
  offFresh(); remote.dispose(); stop()
  expect(listeners.every(set => set.size === 0)).toBe(true)
  expect(subscribers.size).toBe(0)
  expect(vault.dispose).not.toHaveBeenCalled()
})

it('isolates shared-channel clients and rejects unknown methods, malformed arguments and controller errors', async () => {
  const { server, client, messages } = pair()
  const { vault } = controller()
  const stop = exposeVaultController(vault, server)
  const first = connectVaultController(client), second = connectVaultController(client)
  const a = vi.fn(), b = vi.fn()
  first.subscribe(a); second.subscribe(b)
  await vi.waitFor(() => expect(a).toHaveBeenCalled())
  await vi.waitFor(() => expect(b).toHaveBeenCalled())
  const requestIds = messages.filter(m => (m as { type?: string }).type === 'request').map(m => (m as { id: string }).id)
  expect(new Set(requestIds).size).toBe(2)
  const sent = messages.length
  client.send({ mistvault: 'other', type: 'request', id: 'foreign', method: 'revealCode', args: [] })
  server.send({ mistvault: 'vault-rpc', type: 'view', view: { mode: 'custom' } })
  server.send({ mistvault: 'other', type: 'view', view: { ...vault.getView(), room: 'foreign' } })
  expect(first.getView?.()).toEqual(vault.getView())
  expect(messages.length).toBe(sent + 3)
  expect(vault.revealCode).not.toHaveBeenCalled()
  client.send({ mistvault: 'vault-rpc', type: 'request', id: 'unknown', method: 'dispose', args: [] })
  client.send({ mistvault: 'vault-rpc', type: 'request', id: 'bad', method: 'revealCode', args: [true] })
  expect(messages).toContainEqual(expect.objectContaining({ id: 'unknown', ok: false, error: 'Unknown vault RPC method' }))
  expect(messages).toContainEqual(expect.objectContaining({ id: 'bad', ok: false }))
  expect(vault.dispose).not.toHaveBeenCalled(); expect(vault.revealCode).not.toHaveBeenCalled()
  vault.saveNow.mockRejectedValueOnce(new Error('offline'))
  await expect(first.saveNow()).rejects.toThrow('offline')
  await expect(second.saveNow()).resolves.toBeUndefined()
  first.dispose(); second.dispose(); stop()
})

it('times out unanswered calls and rejects pending calls on disposal', async () => {
  vi.useFakeTimers()
  const { client, listeners } = pair()
  const remote = connectVaultController(client, { timeoutMs: 25 })
  const timed = expect(remote.saveNow()).rejects.toThrow('timed out')
  await vi.advanceTimersByTimeAsync(25); await timed
  const pending = expect(remote.restoreNow()).rejects.toThrow('disposed')
  remote.dispose()
  await pending
  await expect(remote.revealCode()).rejects.toThrow('disposed')
  expect(listeners[1].size).toBe(0)
  expect(vi.getTimerCount()).toBe(0)
})
