// One browser page running the published engine and wrapper. browser.mjs drives it.
import { createSharedNodeScope } from '@tik-choco/mistai'
import { MistNode, getVersion, storage_add, storage_get } from '@tik-choco/mistlib-web'
import { createSharedMistaiNode } from '@tik-choco/mistseed/mistai'
import { configureNode, ensureNode } from '@tik-choco/mistseed/node'
import { startPage, startPeer } from '../stacks.js'
import type { CreateNode, Rooms } from '../stacks.js'

export interface Setup { role: 'page' | 'peer'; shared: 'mistai' | 'mistseed'; nodeId: string; relay: string; invite: string; rooms: Rooms }
const blobs = { add: storage_add, get: storage_get }

async function start(o: Setup) {
  const config = { iceServers: [], signaling: { mode: 'nostr', nostr: {
    relays: [o.relay], discoveryKind: 25049, messageKind: 25050, ttlSeconds: 600, inviteSalt: 'interop', inviteCode: o.invite } } }
  let real: MistNode | undefined, createNode: CreateNode
  if (o.shared === 'mistseed') {
    sessionStorage.setItem('interop:node-id', o.nodeId)
    configureNode({ app: 'interop', config })
    createNode = createSharedMistaiNode
    real = await ensureNode()
  } else createNode = createSharedNodeScope(id => (real = new MistNode(id, config)))
  const joined = () => Object.fromEntries(Object.entries(o.rooms).map(([name, room]) => [name, real!.isRoomJoined(room)]))
  const engine = await getVersion()
  if (o.role === 'peer') {
    const peer = await startPeer(createNode, o.nodeId, o.rooms, blobs)
    return { engine, joined, seen: () => peer.seen, failures: () => peer.failures.map(String), heads: () => peer.heads.size }
  }
  const page = await startPage(createNode, o.nodeId, o.rooms, blobs, 45_000)
  return { engine, joined, ask: page.ask, save: page.save, chat: page.chat, restored: page.restored, notes: page.notes,
    heard: () => page.heard, end: (part: keyof Rooms) => page.end[part]() }
}
declare global { interface Window { start: typeof start; api: Awaited<ReturnType<typeof start>> } }
window.start = start
