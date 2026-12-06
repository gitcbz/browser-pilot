// Minimal RFC 6455 WebSocket server side, no dependencies.
// Only what the pilot bridge needs: one JSON text channel, ping/pong, close, fragments.
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
const MAX_MESSAGE = 64 * 1024 * 1024

function acceptKey(key) {
  return createHash('sha1').update(key + GUID).digest('base64')
}

function encodeFrame(opcode, payload, fin = true) {
  const len = payload.length
  let header
  if (len < 126) {
    header = Buffer.alloc(2)
    header[1] = len
  } else if (len < 65536) {
    header = Buffer.alloc(4)
    header[1] = 126
    header.writeUInt16BE(len, 2)
  } else {
    header = Buffer.alloc(10)
    header[1] = 127
    header.writeBigUInt64BE(BigInt(len), 2)
  }
  header[0] = (fin ? 0x80 : 0) | (opcode & 0x0f)
  return Buffer.concat([header, payload])
}

export class WsPeer extends EventEmitter {
  constructor(socket) {
    super()
    this.socket = socket
    this.buf = Buffer.alloc(0)
    this.frag = []
    this.open = true
    this.closeEmitted = false
    this.lastSeen = Date.now()
    this.lastPong = 0
    this.remote = `${socket.remoteAddress}:${socket.remotePort}`
    socket.setNoDelay(true)
    socket.on('data', (chunk) => this.#onData(chunk))
    socket.on('error', (error) => this.#emitClose(error))
    socket.on('close', () => this.#emitClose())
  }

  #emitClose(error) {
    if (this.closeEmitted) return
    this.closeEmitted = true
    this.open = false
    this.emit('close', error)
  }

  sendJson(value) {
    const text = typeof value === 'string' ? value : JSON.stringify(value)
    this.#raw(encodeFrame(0x1, Buffer.from(text, 'utf8')))
  }

  ping() {
    this.#raw(encodeFrame(0x9, Buffer.alloc(0)))
  }

  close(code = 1000, reason = '') {
    if (!this.open) return
    const body = Buffer.alloc(2 + Buffer.byteLength(reason))
    body.writeUInt16BE(code, 0)
    body.write(reason, 2)
    try {
      this.#raw(encodeFrame(0x8, body))
    } catch {
      /* socket already gone */
    }
    this.open = false
    setTimeout(() => {
      try {
        this.socket.destroy()
      } catch {
        /* ignore */
      }
    }, 50).unref?.()
  }

  #raw(frame) {
    if (!this.open) return
    try {
      this.socket.write(frame)
    } catch {
      this.#emitClose()
    }
  }

  #onData(chunk) {
    this.lastSeen = Date.now()
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk
    if (this.buf.length > MAX_MESSAGE) {
      this.close(1009, 'message too big')
      return
    }
    while (this.buf.length >= 2 && this.open) {
      const b0 = this.buf[0]
      const b1 = this.buf[1]
      const fin = (b0 & 0x80) !== 0
      const opcode = b0 & 0x0f
      const masked = (b1 & 0x80) !== 0
      let len = b1 & 0x7f
      let offset = 2
      if (len === 126) {
        if (this.buf.length < 4) return
        len = this.buf.readUInt16BE(2)
        offset = 4
      } else if (len === 127) {
        if (this.buf.length < 10) return
        const big = this.buf.readBigUInt64BE(2)
        if (big > BigInt(MAX_MESSAGE)) {
          this.close(1009, 'message too big')
          return
        }
        len = Number(big)
        offset = 10
      }
      let maskKey = null
      if (masked) {
        if (this.buf.length < offset + 4) return
        maskKey = this.buf.subarray(offset, offset + 4)
        offset += 4
      }
      if (this.buf.length < offset + len) return
      let payload = this.buf.subarray(offset, offset + len)
      if (maskKey) {
        payload = Buffer.from(payload)
        for (let i = 0; i < payload.length; i += 1) payload[i] ^= maskKey[i & 3]
      }
      this.buf = this.buf.subarray(offset + len)

      if (opcode === 0x8) {
        try {
          this.#raw(encodeFrame(0x8, Buffer.alloc(0)))
        } catch {
          /* ignore */
        }
        this.socket.destroy()
        this.#emitClose()
        return
      }
      if (opcode === 0x9) {
        this.#raw(encodeFrame(0xa, payload))
        continue
      }
      if (opcode === 0xa) {
        this.lastPong = Date.now()
        this.emit('pong')
        continue
      }
      if (opcode === 0x1 || opcode === 0x0) {
        this.frag.push(payload)
        if (!fin) continue
        const whole = Buffer.concat(this.frag)
        this.frag = []
        let message
        try {
          message = JSON.parse(whole.toString('utf8'))
        } catch {
          this.emit('protocol-error', 'invalid json frame')
          continue
        }
        this.emit('message', message)
        continue
      }
      this.close(1003, 'unsupported opcode')
      return
    }
  }
}

/**
 * Accept WebSocket upgrades on `path` and hand each peer to `onPeer`.
 * `verify(req, url)` may return `{ ok: false, code, reason }` to refuse the upgrade.
 */
export function attachWebSocketServer(httpServer, { path = '/pilot', verify, onPeer, log = () => {} }) {
  const peers = new Set()
  const onUpgrade = (req, socket, head) => {
    let url
    try {
      url = new URL(req.url, 'http://127.0.0.1')
    } catch {
      socket.destroy()
      return
    }
    if (url.pathname !== path) {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n')
      socket.destroy()
      return
    }
    const verdict = verify ? verify(req, url) : { ok: true }
    if (!verdict.ok) {
      log(`refused upgrade from ${req.socket.remoteAddress}: ${verdict.reason}`)
      socket.write(`HTTP/1.1 ${verdict.code || 403} Forbidden\r\nConnection: close\r\n\r\n`)
      socket.destroy()
      return
    }
    const key = req.headers['sec-websocket-key']
    if (typeof key !== 'string' || req.headers.upgrade?.toLowerCase() !== 'websocket') {
      socket.destroy()
      return
    }
    socket.write(
      [
        'HTTP/1.1 101 Switching Protocols',
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Accept: ${acceptKey(key)}`,
        '',
        ''
      ].join('\r\n')
    )
    const peer = new WsPeer(socket)
    if (head && head.length) peer.buf = Buffer.concat([peer.buf, head])
    peers.add(peer)
    peer.on('close', () => peers.delete(peer))
    onPeer(peer, req)
  }
  httpServer.on('upgrade', onUpgrade)
  return {
    peers,
    close() {
      httpServer.off('upgrade', onUpgrade)
      for (const peer of peers) peer.close(1001, 'server shutting down')
      peers.clear()
    }
  }
}
