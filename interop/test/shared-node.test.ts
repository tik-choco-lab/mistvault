import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createSharedNodeScope } from '@tik-choco/mistai'
import { memoryStorage } from '../../dist/testing/index.js'
import { startPage, startPeer } from '../stacks.js'
import type { BlobStore, CreateNode, Page, Rooms } from '../stacks.js'
import { FakeMistNode, built, resetBus } from './fake-node.js'

// Read lazily: vi.resetModules() must not give mistseed a second copy of the fake.
vi.mock('@tik-choco/mistlib-web', () => ({ get MistNode() { return FakeMistNode } }))

const rooms: Rooms = { ai: 'room-ai', vault: 'room-vault', app: 'room-app' }
type Part = keyof Rooms
const parts: Part[] = ['ai', 'vault', 'app']
let pages: Page[] = [], blobs: BlobStore

beforeEach(() => {
  resetBus(); vi.resetModules()
  vi.stubGlobal('localStorage', memoryStorage()); vi.stubGlobal('sessionStorage', memoryStorage())
  const stored = new Map<string, Uint8Array>()
  blobs = {
    async add(_name, bytes) { const cid = `cid-${stored.size}`; stored.set(cid, bytes.slice()); return cid },
    async get(cid) { const bytes = stored.get(cid); if (!bytes) throw new Error(`no blob ${cid}`); return bytes },
  }
})
afterEach(() => {
  for (const page of pages.splice(0)) for (const part of parts) page.end[part]()
  vi.unstubAllGlobals()
})

const mistaiScope = () => createSharedNodeScope(id => new FakeMistNode(id))
async function mistseedNode(): Promise<CreateNode> {
  const { configureNode } = await import('@tik-choco/mistseed/node')
  const { createSharedMistaiNode } = await import('@tik-choco/mistseed/mistai')
  configureNode({ app: 'interop' })
  return createSharedMistaiNode
}
const shared: [string, () => CreateNode | Promise<CreateNode>][] = [
  ['mistai createSharedNodeScope', mistaiScope],
  ['mistseed createSharedMistaiNode', mistseedNode],
  ['a mistai scope over the mistseed node', async () => createSharedNodeScope(await mistseedNode())],
]

describe.each(shared)('AI, vault and app on %s', (_name, createShared) => {
  async function start(use = rooms) {
    const peer = await startPeer(mistaiScope(), 'peer', use, blobs)
    const createNode = await createShared()
    const page = await startPage(createNode, 'page', use, blobs)
    pages.push(page)
    expect(built).toHaveLength(2)
    return { peer, page, createNode, node: built[1]! }
  }
  const use: Record<Part, (page: Page, label: string) => Promise<void>> = {
    ai: async (page, label) => { expect(await page.ask(label)).toBe('echo:' + label) },
    vault: async (page, label) => page.save(label),
    app: async (page, label) => page.chat(label),
  }

  it('shares one node and keeps each room to its owner', async () => {
    const { peer, page, node } = await start()
    await Promise.all(parts.map(part => use[part](page, 'hello ' + part)))
    expect(node.init).toHaveBeenCalledOnce()
    expect([...node.rooms].sort()).toEqual(Object.values(rooms).sort())
    expect(new Set(peer.seen.app)).toEqual(new Set(['hello app']))
    expect(peer.seen.ai.every(type => type === 'consumer_hello' || type === 'llm_request')).toBe(true)
    expect(peer.seen.vault.every(type => type.startsWith('escrow_'))).toBe(true)
    expect(page.heard.every(item => item === 'room-app|echo:hello app')).toBe(true)
    expect(peer.heads.size).toBe(1); expect(peer.failures).toEqual([])
  })

  const orders = parts.flatMap(a => parts.filter(b => b !== a).map(b => [a, b, parts.find(c => c !== a && c !== b)!]))
  it.each(orders)('ends %s, then %s, then %s without touching the rest', async (...order) => {
    const { page, node } = await start()
    for (const part of parts) await use[part](page, 'before')
    node.leaveRoom.mockClear()
    for (const [index, ended] of order.entries()) {
      page.end[ended]()
      await vi.waitFor(() => expect(node.rooms.has(rooms[ended])).toBe(false))
      expect(node.leaveRoom.mock.calls).toEqual(order.slice(0, index + 1).map(part => [rooms[part]]))
      for (const alive of order.slice(index + 1)) await use[alive](page, `after ${ended}`)
    }
    expect(node.leaveAllRooms).not.toHaveBeenCalled()
    expect(node.initialized).toBe(true)
  })

  it('keeps a room two stacks share until both end', async () => {
    const { page, node } = await start({ ...rooms, app: rooms.ai })
    await use.ai(page, 'one')
    page.end.app()
    expect(node.rooms.has(rooms.ai)).toBe(true)
    await use.ai(page, 'two')
    page.end.ai()
    await vi.waitFor(() => expect(node.rooms.has(rooms.ai)).toBe(false))
    await use.vault(page, 'still saved')
  })

  it('survives a stack that ends while joining and a room that cannot be joined', async () => {
    const { page, node, createNode } = await start()
    const quitter = createNode('page'); await quitter.init()
    void Promise.resolve(quitter.joinRoom('room-quit')).catch(() => {})
    quitter.leaveRoom('room-quit')
    await vi.waitFor(() => expect(node.leaveRoom).toHaveBeenCalledWith('room-quit'))
    node.failJoin = 'room-broken'
    const broken = createNode('page'); await broken.init()
    await Promise.resolve(broken.joinRoom('room-broken')).catch(() => {})
    await new Promise(resolve => setTimeout(resolve, 20))
    broken.leaveRoom()
    expect([...node.rooms].sort()).toEqual(Object.values(rooms).sort())
    for (const part of parts) await use[part](page, 'unharmed')
  })
})
