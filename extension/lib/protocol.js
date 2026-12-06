export const PROTOCOL_VERSION = 2

export const ERR = {
  NOT_CONNECTED: 'NOT_CONNECTED',
  NO_TAB: 'NO_TAB',
  BAD_PARAMS: 'BAD_PARAMS',
  NOT_FOUND: 'NOT_FOUND',
  TIMEOUT: 'TIMEOUT',
  PAGE_ERROR: 'PAGE_ERROR',
  UNSUPPORTED: 'UNSUPPORTED',
  INTERNAL: 'INTERNAL'
}

export class PilotError extends Error {
  constructor(code, message, details) {
    super(message || code)
    this.name = 'PilotError'
    this.code = Object.values(ERR).includes(code) ? code : ERR.INTERNAL
    if (details !== undefined) this.details = details
  }
}

export const DEFAULT_CONFIG = {
  serverUrl: 'ws://127.0.0.1:39411/pilot',
  token: '',
  autoConnect: true,
  overlayMode: 'auto',
  banner: 'DSH正在操作你的浏览器'
}

export function normalizeConfig(raw) {
  const config = { ...DEFAULT_CONFIG, ...(raw && typeof raw === 'object' ? raw : {}) }
  config.serverUrl = String(config.serverUrl || DEFAULT_CONFIG.serverUrl).trim()
  config.token = String(config.token || '').trim()
  config.overlayMode = ['auto', 'on', 'off'].includes(config.overlayMode) ? config.overlayMode : 'auto'
  config.banner = String(config.banner || '').trim() || DEFAULT_CONFIG.banner
  return config
}

/** Build the WebSocket URL, folding in the optional token. */
export function buildSocketUrl(config) {
  let url
  try {
    url = new URL(config.serverUrl)
  } catch {
    return { error: `bridge URL is not a valid URL: ${config.serverUrl}` }
  }
  if (url.protocol !== 'ws:' && url.protocol !== 'wss:') {
    return { error: 'bridge URL must start with ws:// or wss://' }
  }
  if (config.token) url.searchParams.set('token', config.token)
  return { url: url.toString() }
}
