// The AI, vault and app halves of one page, and the remote peer that answers them.
// Shared by the fake-transport tests and the real-browser check.
import { ConsumerClient, Network, ProviderService, type ProviderHelloMsg } from '@tik-choco/mistai'
import { createMistVaultTransport, createVault, defaultSettings, saveSettings } from '../dist/index.js'
import type { MistNodeLike, VaultAdapter } from '../dist/index.js'
import { MemoryProvider, memoryStorage } from '../dist/testing/index.js'

export interface Rooms { ai: string; vault: string; app: string }
export interface BlobStore { add(name: string, bytes: Uint8Array): Promise<string>; get(cid: string): Promise<Uint8Array> }
export type CreateNode = (nodeId: string) => MistNodeLike
export const VAULT_CODE = 'tcv1-aaaaaaaaaaaaaaaaaaaaaaaaaa'
const RAW = 0
const text = (bytes: unknown) => new TextDecoder().decode(bytes as Uint8Array)
const within = <T>(work: Promise<T>, ms: number, label: string) => new Promise<T>((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error(`${label} did not finish within ${ms} ms`)), ms)
  work.then(resolve, reject).finally(() => clearTimeout(timer))
})
async function until(done: () => boolean, ms: number, label: string) {
  const end = Date.now() + ms
  while (!done()) {
    if (Date.now() > end) throw new Error(`${label} did not happen within ${ms} ms`)
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

/** Every room the three stacks use goes through `createNode`, the page's shared node. */
export async function startPage(createNode: CreateNode, nodeId: string, rooms: Rooms, blobs: BlobStore, waitMs = 2000) {
  const heard: string[] = []
  const ai = new ConsumerClient({ createNode, nodeId, providerWaitTimeoutMs: waitMs, requestTimeoutMs: waitMs })
  await ai.connect(rooms.ai)

  let notes: string[] = []
  const changed = new Set<() => void>()
  const adapter: VaultAdapter<string[]> = {
    app: 'tc-interop', schema: 'interop/1', snapshot: () => [...notes], parse: value => value as string[],
    merge: (a, b) => [...new Set([...a, ...b])].sort(), apply: next => { notes = next },
    subscribe(cb) { changed.add(cb); return () => { changed.delete(cb) } },
  }
  const storage = memoryStorage()
  saveSettings({ ...defaultSettings(), code: VAULT_CODE, mode: 'custom', room: rooms.vault }, storage)
  const vault = createVault({ adapter, storage, transport: () => createMistVaultTransport({
    createNode: () => createNode(nodeId), storageAdd: blobs.add, storageGet: blobs.get }) })

  const app = createNode(nodeId)
  app.onEvent((type, _from, payload, room) => { if (type === RAW) heard.push(`${room}|${text(payload)}`) })
  await app.init()
  await (app.joinRoomAsync ? app.joinRoomAsync(rooms.app) : app.joinRoom(rooms.app))

  return {
    heard, notes: () => notes, vaultStatus: () => vault.getView(),
    async ask(content: string) { return ai.requestChat(rooms.ai, [{ role: 'user', content }], { model: 'echo' }) },
    async save(note: string) {
      const before = vault.getView().lastSeq
      notes = [...new Set([...notes, note])].sort(); for (const cb of changed) cb()
      // The vault keeps looking for a provider, so a save before discovery is retried.
      const end = Date.now() + waitMs
      while (vault.getView().lastSeq <= before) {
        if (Date.now() > end) throw new Error('vault save: ' + JSON.stringify(vault.getView()))
        await within(vault.saveNow(), waitMs, 'vault save')
        await new Promise(resolve => setTimeout(resolve, 10))
      }
    },
    restored: (note: string) => until(() => notes.includes(note), waitMs, `restoring ${note}`),
    async chat(message: string) {
      const reply = `${rooms.app}|echo:${message}`, end = Date.now() + waitMs
      const before = heard.filter(item => item === reply).length
      // The remote peer may still be connecting; repeat until it answers.
      while (heard.filter(item => item === reply).length === before) {
        if (Date.now() > end) throw new Error(`app room did not echo ${message}`)
        app.sendMessage(null, new TextEncoder().encode(message), 0, rooms.app)
        await new Promise(resolve => setTimeout(resolve, 100))
      }
    },
    end: { ai: () => ai.disconnect(), vault: () => vault.dispose(), app: () => app.leaveRoom() },
  }
}
export type Page = Awaited<ReturnType<typeof startPage>>

/** Answers the AI, vault and app rooms with real mistai and tc-escrow messages. */
export async function startPeer(createNode: CreateNode, nodeId: string, rooms: Rooms, blobs: BlobStore) {
  const seen: Record<keyof Rooms, string[]> = { ai: [], vault: [], app: [] }
  const hello: ProviderHelloMsg = { v: 1, type: 'provider_hello', models: ['echo'], services: ['chat'] }
  const network: Network = new Network({ createNode, nodeId, callbacks: {
    onPeerConnected: peer => network.send(peer, hello),
    onMessage: (from, message) => {
      seen.ai.push(message.type)
      if (message.type === 'consumer_hello') network.send(from, hello)
      else void provider.handleMessage(from, message)
    },
  } })
  const provider = new ProviderService((to, message) => network.send(to, message), async (messages, _model, onDelta) => {
    const reply = `echo:${messages.at(-1)?.content ?? ''}`
    onDelta(reply)
    return reply
  })
  await network.join(rooms.ai)

  const escrow = new MemoryProvider(), vault = createNode(nodeId)
  // A put announces a CID; fetch the encrypted blob as a real provider would.
  escrow.beforePut = async message => { escrow.blobs.set(message.head.cid, await blobs.get(message.head.cid)) }
  escrow.onMessage(rooms.vault, (_from, bytes) => vault.sendMessage(null, bytes, 0, rooms.vault))
  vault.onEvent((type, _from, payload) => {
    if (type !== RAW) { escrow.advertise(); return }
    const bytes = payload as Uint8Array
    seen.vault.push((JSON.parse(text(bytes)) as { type: string }).type)
    escrow.send(rooms.vault, null, bytes)
  })
  await vault.init()
  await (vault.joinRoomAsync ? vault.joinRoomAsync(rooms.vault) : vault.joinRoom(rooms.vault))

  const app = createNode(nodeId)
  app.onEvent((type, from, payload) => {
    if (type !== RAW) return
    seen.app.push(text(payload))
    app.sendMessage(from, new TextEncoder().encode('echo:' + text(payload)), 0, rooms.app)
  })
  await app.init()
  await (app.joinRoomAsync ? app.joinRoomAsync(rooms.app) : app.joinRoom(rooms.app))
  return { seen, heads: escrow.heads, failures: escrow.failures }
}
