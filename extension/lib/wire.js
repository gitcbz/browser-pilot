// WebSocket client that lives in the MV3 service worker.
//
// MV3 notes:
//  - The socket is opened from the worker top level and re-opened by chrome.alarms every 30s;
//    WebSocket traffic also counts as worker activity on Chrome 116+.
//  - Every reconnect re-sends `hello` with a fresh tab list.
import { PROTOCOL_VERSION, ERR, buildSocketUrl } from './protocol.js'

const BACKOFF_MS = [800, 1500, 3000, 6000, 12000, 25000]

export class PilotClient {
  constructor({ getConfig, buildHello, onRequest, onStateChange }) {
    this.getConfig = getConfig
    this.buildHello = buildHello
    this.onRequest = onRequest
    this.onStateChange = onStateChange || (() => {})
    this.ws = null
    this.helloDone = false
    this.attempt = 0
    this.reconnectTimer = null
    this.welcomeTimer = null
    this.closedByUs = false
    this.lastError = ''
    this.connectedAt = 0
    this.connectionCount = 0
  }

  get state() {
    if (this.ws && this.ws.readyState === WebSocket.OPEN && this.helloDone) return 'connected'
    if (this.ws && this.ws.readyState === WebSocket.OPEN) return 'handshaking'
    if (this.ws && this.ws.readyState === WebSocket.CONNECTING) return 'connecting'
    return 'disconnected'
  }

  get connected() {
    return this.state === 'connected'
  }

  async status() {
    const config = await this.getConfig()
    return {
      state: this.state,
      attempt: this.attempt,
      connectionCount: this.connectionCount,
      lastError: this.lastError,
      connectedAt: this.connectedAt,
      serverUrl: config.serverUrl,
      tokenSet: Boolean(config.token),
      overlayMode: config.overlayMode,
      banner: config.banner
    }
  }

  reconnectNow() {
    this.clearReconnectTimer()
    this.attempt = 0
    this.closedByUs = false
    if (this.ws) {
      try {
        this.ws.close(4000, 'manual reconnect')
      } catch {
        /* ignore */
      }
      this.ws = null
    }
    this.helloDone = false
    return this.connect(true)
  }

  clearReconnectTimer() {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
  }

  clearWelcomeTimer() {
    if (this.welcomeTimer) {
      clearTimeout(this.welcomeTimer)
      this.welcomeTimer = null
    }
  }

  async connect(force = false) {
    const config = await this.getConfig()
    if (!config.autoConnect && !force) return
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
      return
    }
    const built = buildSocketUrl(config)
    if (built.error) {
      this.fail(built.error)
      return
    }
    this.closedByUs = false
    let socket
    try {
      socket = new WebSocket(built.url)
    } catch (error) {
      this.fail(`WebSocket construction failed: ${error?.message || error}`)
      this.scheduleReconnect()
      return
    }
    this.ws = socket
    this.helloDone = false
    this.onStateChange()

    socket.onopen = () => {
      if (this.ws !== socket) return
      this.connectionCount += 1
      this.connectedAt = Date.now()
      this.attempt = 0
      this.lastError = ''
      // The server speaks first (`welcome`); send hello right away as well so a server
      // that waits for the client still completes the handshake.
      this.welcomeTimer = setTimeout(() => this.sendHello(), 400)
      this.onStateChange()
    }
    socket.onmessage = event=>{if(this.ws===socket) this.handleFrame(event.data)}
    socket.onerror = () => {
      if (this.ws === socket) this.lastError = 'websocket error'
    }
    socket.onclose = (event) => {
      if (this.ws !== socket) return
      this.ws = null
      this.helloDone = false
      this.clearWelcomeTimer()
      this.lastError = `socket closed (code ${event.code}${event.reason ? `: ${event.reason}` : ''})`
      this.onStateChange()
      if (this.closedByUs) return
      if (event.code === 4001) {
        this.scheduleReconnect(5000)
        return
      }
      this.scheduleReconnect()
    }
  }

  scheduleReconnect(delayHint) {
    this.clearReconnectTimer()
    const delay = delayHint ?? BACKOFF_MS[Math.min(this.attempt, BACKOFF_MS.length - 1)]
    this.attempt = Math.min(this.attempt + 1, BACKOFF_MS.length)
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      this.connect()
    }, delay)
    this.onStateChange()
  }

  handleFrame(raw) {
    let frame
    try {
      frame = JSON.parse(raw)
    } catch {
      return
    }
    if (!frame || typeof frame !== 'object') return
    if (frame.type === 'welcome') {
      this.clearWelcomeTimer()
      if (Number(frame.protocol) !== PROTOCOL_VERSION && !this.lastError) {
        this.lastError = `server protocol ${frame.protocol} != ${PROTOCOL_VERSION}`
      }
      this.sendHello()
      return
    }
    if (frame.type === 'ping') {
      this.sendFrame({ type: 'pong', ts: Date.now() })
      return
    }
    if (frame.type === 'request') this.dispatchRequest(frame)
  }

  async sendHello() {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return
    const socket=this.ws
    let hello
    try {
      hello = await this.buildHello()
    } catch (error) {
      this.lastError = `hello build failed: ${error?.message || error}`
      this.onStateChange()
      return
    }
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return
    if(this.ws!==socket||this.helloDone||!this.sendFrame(hello)) return
    this.helloDone = true
    this.onStateChange()
  }

  async dispatchRequest(frame) {
    const socket=this.ws
    const id = frame?.id != null ? String(frame.id) : null
    if (!id) return
    const timeoutMs = Number(frame.timeoutMs) > 0 ? Number(frame.timeoutMs) : 20000
    let replied = false
    const reply = (body) => {
      if (replied) return
      replied = true
      if(this.ws===socket) this.sendFrame(body)
    }
    const timer = setTimeout(() => {
      reply({
        type: 'reply',
        id,
        ok: false,
        error: { code: ERR.TIMEOUT, message: `${frame.method} did not finish within ${timeoutMs}ms` }
      })
    }, timeoutMs + 1000)
    try {
      const result = await this.onRequest(frame)
      clearTimeout(timer)
      reply({ type: 'reply', id, ok: true, result: result === undefined ? {} : result })
    } catch (error) {
      clearTimeout(timer)
      const body = {
        code: error?.code || ERR.INTERNAL,
        message: error?.message ? String(error.message) : String(error)
      }
      if (error?.details !== undefined) body.details = error.details
      reply({ type: 'reply', id, ok: false, error: body })
    }
  }

  sendFrame(frame) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false
    try {
      this.ws.send(JSON.stringify(frame))
      return true
    } catch {
      return false
    }
  }

  sendEvent(event, tabId, payload) {
    const frame = { type: 'event', event, payload }
    if (tabId != null) frame.tabId = tabId
    return this.sendFrame(frame)
  }

  sendTabs(tabs) {
    return this.sendFrame({ type: 'tabs', tabs })
  }

  fail(message) {
    this.lastError = String(message)
    this.onStateChange()
  }
}
