// End-to-end test: real Edge/Chrome + the unpacked extension + the DSH host plugin.
//
// Boots a static fixture, starts the pilot bridge, launches a throwaway browser profile with
// the extension loaded, then drives the page purely through the pilot_* tools.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import net from 'node:net'
import { spawn } from 'node:child_process'
import { PilotServer } from '../dsh-plugin/src/server.js'
import { createTools } from '../dsh-plugin/src/tools/index.js'

const ROOT = path.resolve(import.meta.dirname, '..')
const EXT_DIR = path.join(ROOT, 'extension')
const FIXTURE_DIR = path.join(ROOT, 'test', 'fixture')
const ARTIFACTS = path.join(ROOT, 'test', 'artifacts')
let fixturePort = 39700
let bridgePort = 39411
let extDir = EXT_DIR
let FIXTURE = `http://127.0.0.1:${fixturePort}/`

const results = []
let failures = 0

function check(name, condition, detail) {
  results.push({ name, ok: Boolean(condition), detail })
  if (!condition) failures += 1
  const mark = condition ? 'PASS' : 'FAIL'
  console.log(`${mark}  ${name}${detail && !condition ? `\n      ${String(detail).replace(/\n/g, '\n      ')}` : ''}`)
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitFor(predicate, timeoutMs, label) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (await predicate()) return true
    await sleep(100)
  }
  throw new Error(`timed out after ${timeoutMs}ms waiting for ${label}`)
}

// ---------------------------------------------------------------- fixture server

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png' }

function startFixtureServer() {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', FIXTURE)
    const rel = url.pathname === '/' ? 'index.html' : decodeURIComponent(url.pathname).replace(/^\/+/, '')
    const file = path.join(FIXTURE_DIR, rel)
    if (!file.startsWith(FIXTURE_DIR) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      res.writeHead(404).end('not found')
      return
    }
    res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-store' })
    res.end(fs.readFileSync(file))
  })
  return new Promise((resolve) => server.listen(fixturePort, '127.0.0.1', () => resolve(server)))
}

// ---------------------------------------------------------------- tools on real modules

function makeDeps(server, config) {
  let shotIndex = 0
  return {
    server,
    config,
    request: (method, params, options) => server.request(method, params, options),
    saveShot(shot, name) {
      shotIndex += 1
      const ext = shot.format === 'jpeg' ? 'jpg' : 'png'
      const file = path.join(ARTIFACTS, `${name || 'shot'}-${shotIndex}.${ext}`)
      const base64 = String(shot.dataUrl).replace(/^data:[^;]+;base64,/, '')
      fs.writeFileSync(file, Buffer.from(base64, 'base64'))
      return { path: file }
    }
  }
}

function pngSize(file) {
  const buffer = fs.readFileSync(file)
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) }
}

// ---------------------------------------------------------------- browser

async function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer()
    probe.once('error', reject)
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address()
      probe.close(() => resolve(port))
    })
  })
}

/**
 * Copy the extension and point its default bridge URL at the test port, so the test never
 * collides with the installed plugin (which owns 39411 while DSH runs).
 */
function prepareExtensionCopy(port) {
  const target = path.join(ARTIFACTS, `extension-${port}`)
  fs.rmSync(target, { recursive: true, force: true })
  fs.cpSync(EXT_DIR, target, { recursive: true })
  const protocolFile = path.join(target, 'lib', 'protocol.js')
  const source = fs.readFileSync(protocolFile, 'utf8')
  fs.writeFileSync(
    protocolFile,
    source.replace('ws://127.0.0.1:39411/pilot', `ws://127.0.0.1:${port}/pilot`)
  )
  return target
}

function findBrowser(kind) {
  const candidates =
    kind === 'edge'
      ? [
          'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
          'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'
        ]
      : ['C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', 'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe']
  return candidates.find((candidate) => fs.existsSync(candidate))
}

async function launchBrowser(kind, logFile) {
  const exe = findBrowser(kind)
  if (!exe) return null
  const profile = path.join(os.tmpdir(), `pilot-e2e-${kind}-${Date.now()}`)
  fs.mkdirSync(profile, { recursive: true })
  const args = [
    `--user-data-dir=${profile}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-component-update',
    '--disable-background-networking',
    '--disable-sync',
    '--disable-features=DisableLoadExtensionCommandLineSwitch',
    `--disable-extensions-except=${extDir}`,
    `--load-extension=${extDir}`,
    '--window-size=1280,900',
    '--window-position=40,40',
    'about:blank'
  ]
  const out = fs.openSync(logFile, 'a')
  const child = spawn(exe, args, { stdio: ['ignore', out, out], windowsHide: false })
  return { child, profile, exe, kind }
}

async function closeBrowser(handle) {
  if (!handle) return
  try {
    handle.child.kill()
  } catch {
    /* ignore */
  }
  await sleep(1200)
  for (let attempt = 0; attempt < 6; attempt += 1) {
    try {
      fs.rmSync(handle.profile, { recursive: true, force: true })
      break
    } catch {
      await sleep(400)
    }
  }
}

// ---------------------------------------------------------------- main

async function main() {
  fs.mkdirSync(ARTIFACTS, { recursive: true })
  bridgePort = await freePort()
  fixturePort = await freePort()
  FIXTURE = `http://127.0.0.1:${fixturePort}/`
  extDir = prepareExtensionCopy(bridgePort)
  const fixtureServer = await startFixtureServer()
  const server = new PilotServer({ port: bridgePort, requestTimeoutMs: 20000 })
  await server.start()

  const config = {
    banner: 'DSH正在操作你的浏览器',
    requestTimeoutMs: 20000,
    maxOutlineElements: 300
  }
  const deps = makeDeps(server, config)
  const tools = new Map(createTools(deps).map((tool) => [tool.name, tool]))

  const call = async (name, args = {}) => {
    const tool = tools.get(name)
    if (!tool) throw new Error(`unknown tool ${name}`)
    const value = await tool.execute(args, { signal: undefined })
    return value
  }
  const evalText = async (expression) => {
    const result = await call('pilot_eval', { expression, tabId })
    return result.result
  }

  const logFile = path.join(ARTIFACTS, 'browser.log')
  let browser = await launchBrowser('edge', logFile)
  if (!browser) browser = await launchBrowser('chrome', logFile)
  if (!browser) throw new Error('no Chrome or Edge binary found')

  let tabId = null
  try {
    await waitFor(() => server.connected, 45000, 'the extension to connect')
    check('extension connects to the bridge', true)
    check('hello reports a Chromium browser', Boolean(server.hello?.browser?.name), JSON.stringify(server.hello?.browser))

    const status = await call('pilot_status')
    check('pilot_status shows connected', /connected: yes/.test(status.text), status.text)

    const opened = await call('pilot_tabs', { action: 'open', url: FIXTURE })
    tabId = opened.tabId
    check('pilot_tabs opens the fixture', Number.isInteger(tabId), opened.text)

    await call('pilot_navigate', { action: 'goto', url: FIXTURE, tabId })
    await call('pilot_wait', { selector: '#btn-primary', ms: 4000, tabId })

    // --- read
    const outline = await call('pilot_read', { mode: 'outline', tabId })
    check('outline lists interactive elements with refs', /e\d+\s+button/.test(outline.text) && outline.text.includes('开始'), outline.text.slice(0, 600))
    const text = await call('pilot_read', { mode: 'text', tabId })
    check('text mode returns page copy', text.text.includes('虚拟鼠标测试页'), text.text.slice(0, 300))
    const forms = await call('pilot_read', { mode: 'forms', tabId })
    check('forms mode lists the name field', forms.text.includes('姓名') && forms.text.includes('城市'), forms.text.slice(0, 600))

    const element = await call('pilot_read', { mode: 'element', selector: '#btn-primary', tabId })
    const ref = /ref:\s*(e\d+)/.exec(element.text)?.[1]
    check('element mode assigns a ref', Boolean(ref), element.text)
    check('element mode reports the box', /box:\s*-?\d+,-?\d+ \d+x\d+/.test(element.text), element.text)

    // --- click by ref, then by selector
    const click = await call('pilot_pointer', { action: 'click', ref, tabId })
    check('click by ref reports the target', /button/.test(click.text) && click.text.includes('开始'), click.text)
    await sleep(120)
    const logText = await evalText("document.getElementById('log').textContent")
    check('click handler ran', logText.includes('已开始'), logText)

    const click2 = await call('pilot_pointer', { action: 'click', selector: '#greet', tabId })
    check('click by selector works', /greet|button/.test(click2.text) || click2.text.includes('button'), click2.text)

    // --- typing
    const typed = await call('pilot_type', { selector: '#name', text: '张三', clear: true, tabId })
    check('typing reports the new value', typed.text.includes('张三'), typed.text)
    const value = await evalText("document.getElementById('name').value")
    check('input value updated', value.includes('张三'), value)
    await call('pilot_pointer', { action: 'click', selector: '#greet', tabId })
    await sleep(120)
    const greeting = await evalText("document.getElementById('greeting').textContent")
    check('typed value reaches the app', greeting.includes('你好，张三'), greeting)

    // --- checkbox, select
    await call('pilot_pointer', { action: 'click', selector: '#agree', tabId })
    const checked = await evalText("document.getElementById('agree').checked")
    check('checkbox toggled', checked === true, String(checked))
    const selected = await call('pilot_select', { selector: '#city', label: '上海', tabId })
    check('select by label', selected.text.includes('上海') || selected.text.includes('sh'), selected.text)
    const cityValue = await evalText("document.getElementById('city').value")
    check('select changed the value', cityValue.includes('sh'), cityValue)

    // --- double click
    const dbl = await call('pilot_pointer', { action: 'dblclick', selector: '#dbl', tabId })
    check('double click reports its target', dbl.text.includes('dbl'), dbl.text)
    await sleep(150)
    const dblCount = await evalText("document.getElementById('dbl-count').textContent")
    check('dblclick handler fired exactly once', dblCount.trim() === '1', dblCount)

    // --- drag
    const rect = await evalText("(() => { const r = document.getElementById('knob').getBoundingClientRect(); return { left: r.left, top: r.top, width: r.width, height: r.height } })()")
    const drag = await call('pilot_pointer', {
      action: 'drag',
      selector: '#knob',
      toX: Math.round(rect.left + rect.width / 2 + 200),
      toY: Math.round(rect.top + rect.height / 2),
      steps: 16,
      tabId
    })
    check('drag reports the drop point', /dropped/.test(drag.text), drag.text)
    await sleep(150)
    const knobLeft = await evalText("parseFloat(document.getElementById('knob').style.left || '8')")
    check('drag moved the knob', Number(knobLeft) > 40, String(knobLeft))

    // --- scroll
    const scrolled = await call('pilot_scroll', { dy: 700, x: 400, y: 400, tabId })
    check('scroll reports movement', /scrolled/.test(scrolled.text), scrolled.text)
    const scrollY = await evalText('window.scrollY')
    check('page actually scrolled', Number(scrollY) > 300, String(scrollY))

    const swipe = await call('pilot_scroll', { dy: -800, gesture: 'swipe', x: 400, y: 400, tabId })
    check('swipe gesture works', /scrolled/.test(swipe.text), swipe.text)

    // --- wait for an element that already exists
    const waited = await call('pilot_wait', { selector: '#bottom', ms: 800, tabId })
    check('wait finds an existing selector', /waited/.test(waited.text), waited.text)

    // --- eval through the DevTools protocol (works despite the page CSP)
    const mainWorld = await evalText('window.__pageFlag')
    check('eval reaches page globals', mainWorld.includes('main-world-ok'), mainWorld)
    const domEval = await evalText('document.querySelectorAll("button").length')
    check('eval can read the DOM', Number(domEval) >= 2, String(domEval))

    await call('start_pilot',{tabId})
    const banner="document.querySelector('dsh-pilot-overlay')?.shadowRoot.querySelector('.wrap[data-state=active] .banner .label')?.textContent ?? ''"
    check('start pins operation notice',await evalText(banner)==='DSH正在操作…')
    await call('pilot_navigate',{action:'reload',tabId,waitMs:900})
    await call('pilot_wait',{selector:'#btn-primary',tabId,ms:700})
    check('persistent notice survives reload',await evalText(banner)==='DSH正在操作…')
    await call('end_pilot',{tabId})
    check('end clears the persistent notice',await evalText(banner)!=='DSH正在操作…')

    // --- overlay + screenshots
    const overlay = await call('pilot_overlay', { mode: 'on', tabId })
    check('overlay can be pinned on', /mode=on/.test(overlay.text), overlay.text)
    await call('pilot_pointer', { action: 'move', selector: '#greet', tabId })
    await call('pilot_scroll', { dy: 0, selector: '#greet', tabId }).catch(() => {})
    await sleep(350)
    const shotOverlay = await call('pilot_screenshot', { keepOverlay: true, name: 'overlay-on', tabId })
    const overlayFile = shotOverlay.path
    check('screenshot with the frame is written', fs.existsSync(overlayFile), overlayFile)
    if (fs.existsSync(overlayFile)) {
      const size = pngSize(overlayFile)
      check('screenshot has real pixels', size.width >= 640 && size.height >= 400, JSON.stringify(size))
      console.log(`      frame screenshot: ${overlayFile} (${size.width}x${size.height})`)
    }

    await call('pilot_overlay', { mode: 'auto', tabId })
    const shotClean = await call('pilot_screenshot', { name: 'page-clean', tabId })
    check('clean screenshot is written', fs.existsSync(shotClean.path), shotClean.text)
    console.log(`      clean screenshot: ${shotClean.path}`)

    // --- navigation to a second page and back
    await call('pilot_navigate', { action: 'goto', url: `${FIXTURE}second.html`, tabId })
    await call('pilot_wait', { selector: '#back', ms: 4000, tabId })
    const page2 = await call('pilot_read', { mode: 'text', tabId })
    check('reading the second page works', page2.text.includes('第二页'), page2.text.slice(0, 200))
    await call('pilot_navigate', { action: 'back', tabId, waitMs: 900 })
    await call('pilot_wait', { selector: '#btn-primary', ms: 4000, tabId })
    const back = await call('pilot_read', { mode: 'outline', tabId })
    check('going back restores the first page', back.text.includes('开始'), back.text.slice(0, 200))

    // --- error path
    let errorText = ''
    try {
      await call('pilot_pointer', { action: 'click', selector: '#does-not-exist', tabId })
    } catch (error) {
      errorText = String(error.message || error)
    }
    check('missing selector is a NOT_FOUND error', /NOT_FOUND/.test(errorText), errorText)

    // --- tab lifecycle
    const extra = await call('pilot_tabs', { action: 'open', url: `${FIXTURE}second.html` })
    check('opening another tab works', Number.isInteger(extra.tabId), extra.text)
    const closed = await call('pilot_tabs', { action: 'close', tabId: extra.tabId })
    check('closing a tab works', /close tab/.test(closed.text), closed.text)
  } finally {
    await closeBrowser(browser)
    await server.close()
    await new Promise((resolve) => fixtureServer.close(resolve))
  }

  console.log(`\n${results.length - failures}/${results.length} checks passed`)
  if (failures) process.exitCode = 1
}

main().catch(async (error) => {
  console.error('E2E failed:', error)
  process.exitCode = 1
})
