// Loopback-only Nostr relay: enough of NIP-01 for mistlib signaling.
import { WebSocket, WebSocketServer } from 'ws'

export async function startRelay() {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0, maxPayload: 1024 * 1024 })
  await new Promise((resolve, reject) => { server.once('listening', resolve); server.once('error', reject) })
  const clients = new Map(), retained = new Map()
  const matches = (event, filters) => filters.some(f =>
    (!f.kinds || f.kinds.includes(event.kind)) && (!f.authors || f.authors.includes(event.pubkey)) &&
    (!f.since || event.created_at >= f.since) && Object.entries(f).filter(([key]) => key.startsWith('#'))
      .every(([key, values]) => event.tags.some(tag => tag[0] === key.slice(1) && values.includes(tag[1]))))
  const send = (socket, value) => { if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(value)) }
  server.on('connection', socket => {
    const subscriptions = new Map()
    clients.set(socket, subscriptions)
    socket.on('close', () => clients.delete(socket)); socket.on('error', () => {})
    socket.on('message', data => {
      let message
      try { message = JSON.parse(data.toString()) } catch { socket.close(1007); return }
      const [type, id, ...filters] = Array.isArray(message) ? message : []
      if (type === 'REQ') {
        subscriptions.set(id, filters)
        for (const event of retained.values()) if (matches(event, filters)) send(socket, ['EVENT', id, event])
        send(socket, ['EOSE', id])
      } else if (type === 'CLOSE') subscriptions.delete(id)
      else if (type === 'EVENT') {
        const event = id
        send(socket, ['OK', event.id, true, ''])
        // Kinds 20000-29999 are ephemeral.
        if (event.kind < 20000 || event.kind >= 30000) retained.set(event.id, event)
        for (const [peer, subs] of clients) for (const [sub, f] of subs) if (matches(event, f)) send(peer, ['EVENT', sub, event])
      }
    })
  })
  return {
    url: `ws://127.0.0.1:${server.address().port}`,
    async close() { for (const socket of server.clients) socket.terminate(); await new Promise(resolve => server.close(resolve)) },
  }
}
