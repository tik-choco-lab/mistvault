// In-memory stand-in for mistlib-web's MistNode: one event callback per node, many rooms, asynchronous joins.
import { vi } from 'vitest'

type Handler = (type: number, from: string, payload: unknown, room?: string) => void
let bus = new Set<FakeMistNode>()
/** Nodes built by the page under test, in construction order. */
export let built: FakeMistNode[] = []
export function resetBus() { bus = new Set(); built = [] }
const later = (work: () => void) => { setTimeout(work, 0) }

export class FakeMistNode {
  readonly id: string
  readonly rooms = new Set<string>()
  initialized = false
  handler: Handler | null = null
  failJoin: string | null = null
  constructor(id: string) { this.id = id; built.push(this) }
  init = vi.fn(async () => { this.initialized = true; bus.add(this) })
  setConfig = vi.fn(() => true)
  onEvent(handler: Handler) { this.handler = handler }
  isRoomJoined(room: string) { return this.rooms.has(room) }
  joinRoom = vi.fn((room: string) => { this.enter(room) })
  joinRoomAsync = vi.fn(async (room: string) => {
    await new Promise(resolve => setTimeout(resolve, 5))
    if (this.failJoin === room) throw new Error('join failed')
    this.enter(room)
  })
  private enter(room: string) {
    if (this.rooms.has(room)) return
    this.rooms.add(room)
    for (const other of bus) if (other !== this && other.rooms.has(room)) {
      later(() => other.handler?.(2, this.id, null, room))
      later(() => this.handler?.(2, other.id, null, room))
    }
  }
  leaveRoom = vi.fn((room: string) => {
    if (!this.rooms.delete(room)) return
    for (const other of bus) if (other !== this && other.rooms.has(room)) later(() => other.handler?.(3, this.id, null, room))
  })
  leaveAllRooms = vi.fn(() => { for (const room of [...this.rooms]) this.leaveRoom(room); this.initialized = false; bus.delete(this) })
  sendMessage = vi.fn((to: string | null | undefined, payload: Uint8Array, _delivery?: number, room?: string) => {
    if (!room || !this.rooms.has(room)) throw new Error('Room not joined')
    for (const other of bus) {
      if (other === this || !other.rooms.has(room) || to && to !== other.id) continue
      const bytes = payload.slice()
      later(() => { if (other.rooms.has(room)) other.handler?.(0, this.id, bytes, room) })
    }
  })
}
