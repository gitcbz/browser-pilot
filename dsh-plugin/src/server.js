// Pilot server: loopback HTTP + WebSocket endpoint the browser extension dials into.
// It tracks the single connected browser, forwards method calls and surfaces events.
import http from 'node:http'
import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { attachWebSocketServer } from './wss.js'

export const PROTOCOL_VERSION = 2

const ERROR_CODES = new Set([
  'NOT_CONNECTED',
  'NO_TAB',
  'BAD_PARAMS',
  'NOT_FOUND',
  'TIMEOUT',
  'PAGE_ERROR',
  'UNSUPPORTED',
  'INTERNAL'
])

export class PilotError extends Error {
  constructor(code, message, details) {
    super(message || code)
    this.name = 'PilotError'
    this.code = ERROR_CODES.has(code) ? code : 'INTERNAL'
    if (details !== undefined) this.details = details
  }
}

const DEFAULT_CONFIG = {
  host: '127.0.0.1',
  port: 39411,
  token: '',
  requestTimeoutMs: 20000,
  pingIntervalMs: 20000,
  idleTimeoutMs: 75000,
  logLimit: 120
}

const EXTENSION_ORIGIN = /^(chrome|edge|moz|safari-web)-extension:\/\//i

export class PilotServer extends EventEmitter {
  constructor(config = {}) {
    super()
    this.config = { ...DEFAULT_CONFIG, ...config }
    this.server = null
    this.ws = null
    this.client = null
    this.hello = null
    this.tabs = []
    this.pending = new Map()
    this.requests = 0
    this.startedAt = null
    this.lastError = null
    this.logLines = []
    this.pingTimer = null
    this.loopbackOnly = ['127.0.0.1', 'localhost', '::1'].includes(this.config.host)
  }

  log(message) {
    const line = `${new Date().toISOString()} ${message}`
    this.logLines.push(line)
    if (this.logLines.length > this.config.logLimit) this.logLines.shift()
  }

  get connected() {
    return Boolean(this.client && this.hello)
  }

  get endpoint() {
    return `ws://${this.config.host}:${this.config.port}/pilot`
  }

  get activeTabId() {
    const active = this.tabs.find((tab) => tab.active)
    return (active ?? this.tabs[0])?.tabId
  }

  async start() {
    if (this.server) return this
    let lastError
    for (let attempt = 0; attempt < 10; attempt += 1) {
      try {
        await this.#listen()
        this.startedAt = Date.now()
        this.log(`listening on http://${this.config.host}:${this.config.port} (ws ${this.endpoint})`)
        return this
      } catch (error) {
        lastError = error
        if (error && error.code === 'EADDRINUSE') {
          // Another Harness window may still hold the port for a moment.
          await new Promise((resolve) => setTimeout(resolve, 300))
          continue
        }
        throw error
      }
    }
    this.lastError = lastError
    throw new PilotError(
      'INTERNAL',
      `port ${this.config.port} is already in use; change "port" in the dsh-browser-pilot row of cordis.patch.yml`
    )
  }

  #listen() {
    return new Promise((resolve, reject) => {
      const server = http.createServer((req, res) => this.#onHttp(req, res))
      server.on('error', reject)
      server.on('clientError', (_error, socket) => {
        try {
          socket.destroy()
        } catch {
          /* ignore */
        }
      })
      server.listen(this.config.port, this.config.host, () => {
        server.off('error', reject)
        server.on('error', (error) => this.log(`server error: ${error.message}`))
        this.server = server
        this.ws = attachWebSocketServer(server, {
          path: '/pilot',
          log: (line) => this.log(line),
          verify: (req, url) => {
            const origin = req.headers.origin
            if (origin && !EXTENSION_ORIGIN.test(origin)) {
              return { ok: false, reason: `origin ${origin} is not a browser extension` }
            }
            if (this.config.token && url.searchParams.get('token') !== this.config.token) {
              return { ok: false, reason: 'token mismatch' }
            }
            return { ok: true }
          },
          onPeer: (peer, req) => this.#onPeer(peer, req)
        })
        this.pingTimer = setInterval(() => this.#tick(), this.config.pingIntervalMs)
        this.pingTimer.unref?.()
        resolve()
      })
    })
  }

  #onHttp(req, res) {
    const url = new URL(req.url || '/', `http://${this.config.host}:${this.config.port}`)
    const write = (status, body) => {
      const text = JSON.stringify(body, null, 2)
      res.writeHead(status, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store'
      })
      res.end(text)
    }
    if (url.pathname === '/health' || url.pathname === '/') {
      write(200, this.status())
      return
    }
    if (req.method === 'POST' && (url.pathname === '/call' || url.pathname === '/batch')) {
      this.#onCall(req, res, url, write)
      return
    }
    write(404, { ok: false, error: 'not found' })
  }

  /**
   * Script surface: let a local script drive repeated steps without going through the model.
   * POST /call  {"method":"input.pointer","params":{...}}
   * POST /batch {"steps":[{"method":"…","params":{…}}],"intervalMs":60,"stopOnError":true}
   */
  #onCall(req, res, url, write) {
    const token = this.config.token
    if (token) {
      const supplied = req.headers['x-pilot-token'] || url.searchParams.get('token')
      if (supplied !== token) {
        write(403, { ok: false, error: { code: 'BAD_PARAMS', message: 'token mismatch' } })
        return
      }
    }
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > 2 * 1024 * 1024) {
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      let payload
      try {
        payload = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
      } catch (error) {
        write(400, { ok: false, error: { code: 'BAD_PARAMS', message: `invalid JSON: ${error.message}` } })
        return
      }
      const run = async () => {
        if (url.pathname === '/call') {
          const method = payload.method
          if (typeof method !== 'string') {
            write(400, { ok: false, error: { code: 'BAD_PARAMS', message: 'method is required' } })
            return
          }
          return { ok: true, result: await this.request(method, payload.params ?? {}, { timeoutMs: payload.timeoutMs }) }
        }
        const steps = Array.isArray(payload.steps) ? payload.steps : []
        if (!steps.length) {
          write(400, { ok: false, error: { code: 'BAD_PARAMS', message: 'steps must be a non-empty array' } })
          return
        }
        const intervalMs = Math.max(0, Math.min(5000, Number(payload.intervalMs) || 0))
        const results = []
        for (let index = 0; index < steps.length; index += 1) {
          const step = steps[index] || {}
          const started = Date.now()
          try {
            const value = await this.request(step.method, step.params ?? {}, { timeoutMs: step.timeoutMs })
            results.push({ index, ok: true, method: step.method, ms: Date.now() - started, result: value })
          } catch (error) {
            results.push({
              index,
              ok: false,
              method: step.method,
              ms: Date.now() - started,
              error: { code: error.code || 'INTERNAL', message: error.message }
            })
            if (payload.stopOnError !== false) break
          }
          if (intervalMs) await new Promise((resolve) => setTimeout(resolve, intervalMs))
        }
        return { ok: results.every((item) => item.ok), results }
      }
      run()
        .then((body) => write(200, body))
        .catch((error) =>
          write(400, { ok: false, error: { code: error.code || 'INTERNAL', message: error.message } })
        )
    })
    req.on('error', () => {
      try {
        res.destroy()
      } catch {
        /* ignore */
      }
    })
  }

  #onPeer(peer, req) {
    const origin = req.headers.origin || ''
    this.log(`extension connected from ${peer.remote} origin=${origin || '(none)'}`)
    peer.sendJson({
      type: 'welcome',
      protocol: PROTOCOL_VERSION,
      serverVersion: '1.0.0',
      sessionId: randomUUID()
    })
    const helloTimer = setTimeout(() => {
      if (!peer.helloSent) {
        this.log('closing peer: no hello within 15s')
        peer.close(4008, 'hello timeout')
      }
    }, 15000)
    helloTimer.unref?.()

    peer.on('message', (message) => this.#onMessage(peer, message))
    peer.on('pong', () => {
      peer.lastPong = Date.now()
    })
    peer.on('protocol-error', (reason) => this.log(`protocol error: ${reason}`))
    peer.on('close', () => {
      clearTimeout(helloTimer)
      if (this.client !== peer) return
      this.client = null
      this.hello = null
      this.tabs = []
      for (const [, entry] of this.pending) {
        clearTimeout(entry.timer)
        entry.reject(new PilotError('NOT_CONNECTED', 'the browser extension disconnected'))
      }
      this.pending.clear()
      this.log('extension disconnected')
      this.emit('disconnect')
    })
  }

  #onMessage(peer, message) {
    if (!message || typeof message !== 'object') return
    switch (message.type) {
      case 'hello': {
        peer.helloSent = true
        if (this.client && this.client !== peer) {
          this.log('replacing previous extension connection')
          const old = this.client
          this.client = null
          old.close(4001, 'replaced by a newer connection')
        }
        this.client = peer
        this.hello = {
          protocol: message.protocol,
          extVersion: message.extVersion,
          browser: message.browser ?? null,
          capabilities: Array.isArray(message.capabilities) ? message.capabilities : [],
          overlay: message.overlay ?? null
        }
        this.tabs = Array.isArray(message.tabs) ? message.tabs : []
        this.lastError = null
        this.log(
          `hello: ${this.hello.browser?.name ?? 'browser'} ${this.hello.browser?.version ?? ''} ` +
            `ext ${this.hello.extVersion ?? '?'} tabs=${this.tabs.length}`
        )
        this.emit('connect', this.hello)
        return
      }
      case 'reply': {
        const entry = this.pending.get(message.id)
        if (!entry) return
        this.pending.delete(message.id)
        clearTimeout(entry.timer)
        if (message.ok) {
          entry.resolve(message.result)
        } else {
          const error = message.error ?? {}
          entry.reject(new PilotError(error.code || 'INTERNAL', error.message || 'extension error', error.details))
        }
        return
      }
      case 'event': {
        this.emit('event', {
          event: message.event,
          tabId: message.tabId,
          payload: message.payload ?? {}
        })
        return
      }
      case 'tabs': {
        this.tabs = Array.isArray(message.tabs) ? message.tabs : this.tabs
        if (this.hello) this.hello.tabs = this.tabs
        this.emit('tabs', this.tabs)
        return
      }
      case 'pong':
        peer.lastPong = Date.now()
        return
      default:
        return
    }
  }

  #tick() {
    if (!this.client) return
    const now = Date.now()
    const last = Math.max(this.client.lastSeen || 0, this.client.lastPong || 0)
    if (now - last > this.config.idleTimeoutMs) {
      this.log('closing idle extension connection')
      this.client.close(4000, 'idle timeout')
      return
    }
    this.client.ping()
    this.client.sendJson({ type: 'ping', ts: now })
  }

  request(method, params = {}, options = {}) {
    const { timeoutMs = this.config.requestTimeoutMs, signal } = options
    if (!this.connected || !this.client) {
      return Promise.reject(
        new PilotError(
          'NOT_CONNECTED',
          'no browser is connected. Load browser-pilot/extension as an unpacked extension in Chrome/Edge ' +
            `(chrome://extensions -> developer mode -> Load unpacked) and check that its Bridge URL is ${this.endpoint}.`
        )
      )
    }
    if (signal?.aborted) return Promise.reject(new PilotError('INTERNAL', 'aborted'))
    const id = `r${++this.requests}`
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new PilotError('TIMEOUT', `${method} did not answer within ${timeoutMs}ms`))
      }, timeoutMs)
      timer.unref?.()
      const onAbort = () => {
        this.pending.delete(id)
        clearTimeout(timer)
        reject(new PilotError('INTERNAL', 'aborted'))
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      this.pending.set(id, {
        method,
        resolve: (value) => {
          signal?.removeEventListener('abort', onAbort)
          resolve(value)
        },
        reject: (error) => {
          signal?.removeEventListener('abort', onAbort)
          reject(error)
        },
        timer
      })
      try {
        this.client.sendJson({ type: 'request', id, method, params, timeoutMs })
      } catch (error) {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(new PilotError('NOT_CONNECTED', `failed to send request: ${String(error)}`))
      }
    })
  }

  findTab(tabId) {
    return this.tabs.find((tab) => tab.tabId === tabId)
  }

  status() {
    return {
      ok: true,
      version: '1.0.0',
      protocol: PROTOCOL_VERSION,
      connected: this.connected,
      endpoint: this.endpoint,
      tokenRequired: Boolean(this.config.token),
      loopbackOnly: this.loopbackOnly,
      browser: this.hello?.browser ?? null,
      extensionVersion: this.hello?.extVersion ?? null,
      capabilities: this.hello?.capabilities ?? [],
      overlay: this.hello?.overlay ?? null,
      tabs: this.tabs,
      activeTabId: this.activeTabId ?? null,
      uptimeMs: this.startedAt ? Date.now() - this.startedAt : 0,
      pendingRequests: this.pending.size,
      lastError: this.lastError
    }
  }

  async close() {
    if (this.pingTimer) clearInterval(this.pingTimer)
    this.pingTimer = null
    if (this.ws) this.ws.close()
    this.ws = null
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer)
      entry.reject(new PilotError('NOT_CONNECTED', 'bridge server closed'))
    }
    this.pending.clear()
    this.client = null
    this.hello = null
    this.tabs = []
    const server = this.server
    this.server = null
    if (server) {
      await new Promise((resolve) => {
        server.close(() => resolve())
        setTimeout(resolve, 500).unref?.()
      })
    }
    this.log('pilot server closed')
  }
}
