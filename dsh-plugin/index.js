// Browser Pilot — Host half of the DSH plugin.
//
// Opens a loopback HTTP/WebSocket bridge that the companion Chrome/Edge extension dials into,
// then registers the pilot_* tools: a virtual arrow cursor that clicks, double-clicks, swipes and
// types inside the user's already-open browser, plus DOM/screenshot reading. The real operating
// system pointer is never touched, and the page shows a wavy colored frame while the agent works.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { PilotServer } from './src/server.js'
import { createTools } from './src/tools/index.js'

export const inject = ['tools']

export const DEFAULTS = {
  host: '127.0.0.1',
  port: 39411,
  token: '',
  requestTimeoutMs: 20000,
  idleHideMs: 3500,
  banner: 'DSH正在操作你的浏览器',
  outputDir: '',
  maxOutlineElements: 300
}

function decodeDataUrl(dataUrl) {
  const match = /^data:([^;,]+)?(;base64)?,(.*)$/s.exec(String(dataUrl ?? ''))
  if (!match) throw new Error('unexpected image payload from the extension')
  const isBase64 = Boolean(match[2])
  return isBase64 ? Buffer.from(match[3], 'base64') : Buffer.from(decodeURIComponent(match[3]), 'utf8')
}

export function apply(ctx, config = {}) {
  const userConfig = config && typeof config === 'object' ? config : {}
  const resolved = { ...DEFAULTS, ...userConfig }
  const log = (message) => {
    try {
      if (typeof ctx.logger?.info === 'function') ctx.logger.info(`[browser-pilot] ${message}`)
      else console.log(`[browser-pilot] ${message}`)
    } catch {
      // Logging must never break activation.
    }
  }

  // The extension reads these via `hello`; restarting the plugin keeps the same values.
  const server = new PilotServer(resolved)
  server.overlayDefaults = { mode: 'auto', idleHideMs: resolved.idleHideMs, banner: resolved.banner }
  server.startError = null

  const shotDir = resolved.outputDir || path.join(os.tmpdir(), 'dsh-browser-pilot')
  try {
    fs.mkdirSync(shotDir, { recursive: true })
  } catch (error) {
    log(`cannot create output directory ${shotDir}: ${error.message}`)
  }

  let shotIndex = 0
  // One pointer per agent: a subagent's session id maps to a stable number, label and color,
  // so two agents working at once never share an arrow.
  const CURSOR_PALETTE = ['#6366f1', '#ec4899', '#f59e0b', '#10b981', '#06b6d4', '#8b5cf6', '#ef4444', '#84cc16']
  const cursorRegistry = new Map()
  const cursorFor = (sessionId) => {
    const key = String(sessionId || 'main')
    let entry = cursorRegistry.get(key)
    if (!entry) {
      const index = cursorRegistry.size + 1
      entry = {
        sessionId: key,
        agent: `agent-${index}`,
        index,
        label: `#${index}`,
        color: CURSOR_PALETTE[(index - 1) % CURSOR_PALETTE.length]
      }
      cursorRegistry.set(key, entry)
    }
    return entry
  }

  const deps = {
    server,
    config: resolved,
    cursorFor,
    cursors: () => [...cursorRegistry.values()],
    async request(method, params = {}, options = {}) {
      if (server.startError) {
        throw new Error(
          `[INTERNAL] the pilot bridge is not listening: ${server.startError}. ` +
            'Change "port" in the dsh-browser-pilot row of cordis.patch.yml or free that port, then restart the harness.'
        )
      }
      return server.request(method, params, options)
    },
    saveShot(shot, name) {
      shotIndex += 1
      const stamp = new Date().toISOString().replace(/[:.]/g, '-')
      const stem = String(name || 'pilot').replace(/[^A-Za-z0-9._-]+/g, '-').slice(0, 40) || 'pilot'
      const ext = shot?.format === 'jpeg' ? 'jpg' : 'png'
      const file = path.join(shotDir, `${stem}-${stamp}-${shotIndex}.${ext}`)
      const bytes = decodeDataUrl(shot.dataUrl)
      fs.writeFileSync(file, bytes)
      return { path: file, bytes: bytes.length }
    }
  }

  ctx.effect(() => {
    const onConnect = (hello) => {
      log(`browser connected: ${hello?.browser?.name ?? 'browser'} (extension ${hello?.extVersion ?? '?'})`)
      // Push the default overlay policy so a fresh extension matches this plugin's config.
      server
        .request('overlay.configure', {
          scope: 'all',
          mode: server.overlayDefaults.mode,
          banner: server.overlayDefaults.banner,
          idleHideMs: server.overlayDefaults.idleHideMs
        })
        .catch(() => {})
    }
    const onDisconnect = () => log('browser disconnected; tools will report NOT_CONNECTED until it reconnects')
    const onEvent = ({ event, tabId, payload }) => {
      if (event === 'page.error') log(`page error in tab ${tabId}: ${payload?.message ?? ''}`)
    }
    server.on('connect', onConnect)
    server.on('disconnect', onDisconnect)
    server.on('event', onEvent)
    return () => {
      server.off('connect', onConnect)
      server.off('disconnect', onDisconnect)
      server.off('event', onEvent)
    }
  })

  ctx.effect(() => {
    server
      .start()
      .then(() => log(`listening on ${server.endpoint} (health: http://${resolved.host}:${resolved.port}/health)`))
      .catch((error) => {
        server.startError = error.message
        log(`failed to start: ${error.message}`)
      })
    return () => {
      void Promise.resolve(server.close()).catch(() => {})
      log('pilot server stopped')
    }
  })

  ctx.effect(() => {
    const tools = createTools(deps)
    // pilot_batch replays other pilot tools; the registry is filled before any call arrives.
    const byName = new Map(tools.map((definition) => [definition.name, definition]))
    deps.invoke = (name, args, exec) => {
      const definition = byName.get(name)
      if (!definition) throw new Error(`[BAD_PARAMS] unknown tool ${name}`)
      return definition.execute(args, exec)
    }
    const disposers = tools.map((definition) => ctx.tools.register(definition))
    log(`registered ${tools.length} tools: ${tools.map((definition) => definition.name).join(', ')}`)
    return () => {
      deps.invoke = undefined
      for (const dispose of disposers.reverse()) {
        try {
          dispose()
        } catch {
          // ignore cleanup races
        }
      }
    }
  })
}
