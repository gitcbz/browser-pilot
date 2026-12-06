// DSH Browser Pilot — service worker.
//
// Holds the loopback WebSocket to the DSH plugin, routes tool calls to tabs, and brokers
// screenshots / script evaluation. Page-side work (virtual cursor, wavy frame, DOM input)
// happens in content/pilot.js.
import { PilotClient } from './lib/wire.js'
import { PROTOCOL_VERSION, ERR, PilotError } from './lib/protocol.js'
import { getConfig, saveConfig, setLastError } from './lib/config.js'
import { evaluateInPage } from './lib/cdp.js'
import * as tabsApi from './lib/tabs.js'

const CONTENT_FILE = 'content/pilot.js'
const ALARM = 'pilot-keepalive'

const CONTENT_METHODS = /^(page\.(snapshot|meta|wait)|input\.|overlay\.(configure|suspend|resume|state|ping))/

let configCache = null
let tabsRefreshTimer = null

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** Await a Chrome API promise, but never longer than `ms`; returns `fallback` on timeout. */
function withTimeout(promise, ms, fallback) {
  return new Promise((resolve, reject) => {
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      resolve(fallback)
    }, ms)
    Promise.resolve(promise).then(
      (value) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(value)
      },
      (error) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        reject(error)
      }
    )
  })
}

async function currentConfig() {
  if (!configCache) configCache = await getConfig()
  return configCache
}

function browserInfo() {
  const ua = self.navigator?.userAgent || ''
  const edge = /Edg\/([\d.]+)/.exec(ua)
  if (edge) return { name: 'Edge', version: edge[1] }
  const chrome = /(?:Chrome|Chromium)\/([\d.]+)/.exec(ua)
  if (chrome) return { name: 'Chrome', version: chrome[1] }
  return { name: 'Chromium', version: '' }
}

const client = new PilotClient({
  getConfig: currentConfig,
  buildHello: async () => {
    const config = await currentConfig()
    return {
      type: 'hello',
      protocol: PROTOCOL_VERSION,
      extVersion: chrome.runtime.getManifest().version,
      browser: browserInfo(),
      capabilities: ['pointer', 'drag', 'type', 'key', 'select', 'scroll', 'read', 'screenshot', 'eval', 'overlay', 'fine', 'agents'],
      tabs: await tabsApi.listTabs(),
      overlay: { mode: config.overlayMode, banner: config.banner }
    }
  },
  onRequest: (frame) => route(frame.method, frame.params || {}),
  onStateChange: () => {
    if (client.lastError) setLastError(client.lastError).catch(() => {})
    updateBadge()
  }
})

function updateBadge() {
  const text = client.connected ? 'ON' : ''
  chrome.action.setBadgeText({ text }).catch(() => {})
  if (client.connected) chrome.action.setBadgeBackgroundColor({ color: '#22c55e' }).catch(() => {})
}

function scheduleTabsRefresh() {
  if (tabsRefreshTimer) clearTimeout(tabsRefreshTimer)
  tabsRefreshTimer = setTimeout(async () => {
    tabsRefreshTimer = null
    if (!client.connected) return
    try {
      client.sendTabs(await tabsApi.listTabs())
    } catch {
      /* ignore */
    }
  }, 250)
}

// ---------------------------------------------------------------- content plumbing

async function injectContent(tabId) {
  try {
    await chrome.scripting.executeScript({ target: { tabId }, files: [CONTENT_FILE] })
    return true
  } catch (error) {
    const raw = String(error?.message || error)
    if (/cannot access|chrome:\/\/|extension|edge:\/\/|showing error page|The extensions gallery/i.test(raw)) {
      throw new PilotError(
        ERR.PAGE_ERROR,
        `this page cannot be automated (${raw}). Browser-internal pages (chrome://, edge://, the Web Store, PDF viewer) block extensions; open a normal http(s) page.`
      )
    }
    throw new PilotError(ERR.PAGE_ERROR, `cannot inject the pilot script into tab ${tabId}: ${raw}`)
  }
}

const pinKey=tabId=>`pilot.pin.${tabId}`
const pinUpdates=new Map()

function updatePin(tabId,active)
{
    const previous=pinUpdates.get(tabId)||Promise.resolve()
    const task=previous.catch(()=>{}).then(async()=>
    {
        const key=pinKey(tabId)
        if(active)
        {
            const result=await sendToTab(tabId,'overlay.pin',{active:true})
            try { await chrome.storage.session.set({[key]:true}) }
            catch(error)
            {
                await sendToTab(tabId,'overlay.pin',{active:false}).catch(()=>{})
                throw error
            }
            return result
        }
        await chrome.storage.session.remove(key)
        try { return await sendToTab(tabId,'overlay.pin',{active:false}) }
        catch(error)
        {
            if(/Receiving end does not exist|cannot be automated|No tab with id/i.test(error.message)) return {active:false}
            throw error
        }
    })
    pinUpdates.set(tabId,task)
    return task.finally(()=>{if(pinUpdates.get(tabId)===task) pinUpdates.delete(tabId)})
}

async function sendToTab(tabId, method, params = {}) {
  if (!Number.isInteger(tabId)) throw new PilotError(ERR.NO_TAB, 'no target tab')
  const message = { type: 'dsh-pilot:req', method, params }
  let reply = null
  let missing=false
  try {
    reply = await chrome.tabs.sendMessage(tabId,message,{frameId:0})
  } catch(error) {
    if(!/Receiving end does not exist/i.test(String(error?.message||error)))
      throw new PilotError(ERR.PAGE_ERROR,'Page response lost; action may have run. Read the page before retrying.')
    missing=true
  }
  if(missing) {
    await injectContent(tabId)
    await sleep(40)
    try {
      reply = await chrome.tabs.sendMessage(tabId,message,{frameId:0})
    } catch (error) {
      throw new PilotError(ERR.PAGE_ERROR, `the page in tab ${tabId} did not answer: ${error?.message || error}`)
    }
  }
  if (!reply) throw new PilotError(ERR.PAGE_ERROR, `the page in tab ${tabId} returned no reply`)
  if (reply.ok === false) {
    throw new PilotError(reply.error?.code || ERR.INTERNAL, reply.error?.message || 'page action failed', reply.error?.details)
  }
  return reply.result ?? {}
}

async function broadcastOverlay(patch) {
  const tabs = await chrome.tabs.query({})
  let count = 0
  for (const tab of tabs) {
    if (typeof tab.id !== 'number') continue
    try {
      await sendToTab(tab.id, 'overlay.configure', patch)
      count += 1
    } catch {
      /* pages that block extensions are skipped */
    }
  }
  return count
}

// ---------------------------------------------------------------- screenshots / eval

async function captureVisible({ tabId, format = 'png', quality = 80, keepOverlay = false }) {
  const tab = await chrome.tabs.get(tabId)
  if (!tab?.windowId) throw new PilotError(ERR.NO_TAB, `tab ${tabId} has no window`)
  const [previousActive] = await chrome.tabs.query({ active: true, windowId: tab.windowId })
  let switched = false
  if (previousActive?.id != null && previousActive.id !== tabId) {
    await withTimeout(chrome.tabs.update(tabId, { active: true }), 3000, null)
    switched = true
    await sleep(160)
  }
  // captureVisibleTab reads the window, so the window has to be the visible one. Both calls can
  // stall when the OS refuses to focus a window, so neither is allowed to block the capture.
  await withTimeout(chrome.windows.update(tab.windowId, { focused: true }), 1500, null)
  await sleep(120)
  let meta = null
  try {
    meta = await sendToTab(tabId, 'page.meta', {})
  } catch {
    meta = null
  }
  if (!keepOverlay) {
    try {
      await withTimeout(sendToTab(tabId, 'overlay.suspend', {}), 1200, null)
    } catch {
      /* no overlay on this page */
    }
    await sleep(120)
  }
  let dataUrl
  try {
    dataUrl = await withTimeout(
      chrome.tabs.captureVisibleTab(tab.windowId, { format, quality }),
      8000,
      null
    )
    if (!dataUrl) {
      throw new PilotError(
        ERR.PAGE_ERROR,
        'this window did not produce an image within 8s: the browser refuses to capture a window that is ' +
          'minimised, fully covered, or on a locked desktop. Restore the window and retry.'
      )
    }
  } catch (error) {
    if (error instanceof PilotError) throw error
    throw new PilotError(
      ERR.PAGE_ERROR,
      `the browser refused to capture this window (${error?.message || error}). Bring the window to the foreground and retry.`
    )
  } finally {
    if (!keepOverlay) {
      try {
        await withTimeout(sendToTab(tabId, 'overlay.resume', {}), 1200, null)
      } catch {
        /* ignore */
      }
    }
    if (switched && previousActive?.id != null) {
      try {
        await withTimeout(chrome.tabs.update(previousActive.id, { active: true }), 3000, null)
      } catch {
        /* ignore */
      }
    }
  }
  let width = 0
  let height = 0
  try {
    const blob = await (await fetch(dataUrl)).blob()
    const bitmap = await createImageBitmap(blob)
    width = bitmap.width
    height = bitmap.height
    bitmap.close?.()
  } catch {
    /* size is advisory */
  }
  const viewportWidth = meta?.viewport?.width || 0
  return {
    dataUrl,
    format,
    width,
    height,
    devicePixelRatio: viewportWidth ? Number((width / viewportWidth).toFixed(3)) : 1,
    title: meta?.title || tab.title || '',
    url: meta?.url || tab.url || '',
    viewport: meta?.viewport || null
  }
}

// ---------------------------------------------------------------- routing

async function route(method, params) {
  if (typeof method !== 'string') throw new PilotError(ERR.BAD_PARAMS, 'missing method')

  if (method === 'tabs.list') {
    const tabs = await tabsApi.listTabs()
    return { tabs, activeTabId: await tabsApi.activeTabId() }
  }
  if (method === 'tabs.open') {
    const opened = await tabsApi.openTab(params)
    scheduleTabsRefresh()
    return opened
  }
  if (method === 'tabs.activate') {
    const result = await tabsApi.activateTab(params)
    scheduleTabsRefresh()
    return result
  }
  if (method === 'tabs.close') {
    const result = await tabsApi.closeTab(params)
    scheduleTabsRefresh()
    return result
  }
  if (method === 'tabs.navigate') {
    const result = await tabsApi.navigate(params)
    scheduleTabsRefresh()
    return result
  }
  if(method==='overlay.lifecycle')
  {
      if(!Number.isInteger(params.tabId)||typeof params.active!=='boolean') throw new PilotError(ERR.BAD_PARAMS,'tabId and active are required')
      return updatePin(params.tabId,params.active)
  }
  if (method === 'overlay.configure') {
    const patch = {
      mode: params.mode,
      banner: params.banner,
      idleHideMs: params.idleHideMs
    }
    if (params.scope === 'all') {
      await saveConfig({
        overlayMode: patch.mode ?? (await currentConfig()).overlayMode,
        banner: patch.banner !== undefined ? patch.banner : (await currentConfig()).banner
      })
      configCache = null
      const count = await broadcastOverlay(patch)
      return { tabs: count, mode: patch.mode }
    }
    if (!Number.isInteger(params.tabId)) {
      const id = await tabsApi.activeTabId()
      if (id == null) throw new PilotError(ERR.NO_TAB, 'no active tab')
      params = { ...params, tabId: id }
    }
    return sendToTab(params.tabId, 'overlay.configure', patch)
  }
  if (method === 'page.screenshot') {
    if (!Number.isInteger(params.tabId)) {
      const id = await tabsApi.activeTabId()
      if (id == null) throw new PilotError(ERR.NO_TAB, 'no active tab')
      params = { ...params, tabId: id }
    }
    return captureVisible(params)
  }
  if (method === 'page.eval') {
    if (!Number.isInteger(params.tabId)) {
      const id = await tabsApi.activeTabId()
      if (id == null) throw new PilotError(ERR.NO_TAB, 'no active tab')
      params = { ...params, tabId: id }
    }
    return evaluateInPage(params)
  }
  if (CONTENT_METHODS.test(method) || method.startsWith('input.')) {
    let tabId = params.tabId
    if (!Number.isInteger(tabId)) {
      tabId = await tabsApi.activeTabId()
      if (tabId == null) throw new PilotError(ERR.NO_TAB, 'no active tab')
    }
    return sendToTab(tabId, method, params)
  }
  throw new PilotError(ERR.UNSUPPORTED, `unknown method ${method}`)
}

// ---------------------------------------------------------------- lifecycle

function setupAlarms() {
  chrome.alarms.create(ALARM, { periodInMinutes: 0.5 }).catch?.(() => {})
}

chrome.runtime.onInstalled.addListener(() => {
  setupAlarms()
  client.connect(true)
})

chrome.runtime.onStartup.addListener(() => {
  setupAlarms()
  client.connect(true)
})

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name !== ALARM) return
  if (!client.connected) client.connect()
  else client.sendFrame({ type: 'pong', ts: Date.now() })
})

chrome.tabs.onCreated.addListener(scheduleTabsRefresh)
chrome.tabs.onRemoved.addListener(tabId=>
{
    Promise.resolve(pinUpdates.get(tabId)).catch(()=>{}).then(()=>chrome.storage.session.remove(pinKey(tabId))).catch(()=>{})
    scheduleTabsRefresh()
})
chrome.tabs.onActivated.addListener(scheduleTabsRefresh)
chrome.tabs.onUpdated.addListener((_tabId, info) => {
  if (info.status === 'complete' || info.url) scheduleTabsRefresh()
})

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if(message?.type==='pilot:pin-state'&&_sender.frameId===0&&Number.isInteger(_sender.tab?.id))
  {
      const key=pinKey(_sender.tab.id)
      Promise.resolve(pinUpdates.get(_sender.tab.id)).catch(()=>{}).then(()=>chrome.storage.session.get(key))
          .then(data=>sendResponse({active:data[key]===true}),()=>sendResponse(null))
      return true
  }
  if (!message || message.type !== 'pilot:ui') return false
  ;(async () => {
    if (message.action === 'status') {
      sendResponse({
        ok: true,
        client: await client.status(),
        config: await currentConfig()
      })
      return
    }
    if (message.action === 'connect') {
      configCache = null
      await currentConfig()
      await client.reconnectNow()
      sendResponse({ ok: true, client: await client.status() })
      return
    }
    if (message.action === 'save') {
      configCache = await saveConfig(message.patch || {})
      await client.reconnectNow()
      sendResponse({ ok: true, config: configCache, client: await client.status() })
      return
    }
    if (message.action === 'overlay') {
      const config = await saveConfig({ overlayMode: message.mode })
      configCache = config
      const count = await broadcastOverlay({ mode: config.overlayMode, banner: config.banner })
      sendResponse({ ok: true, tabs: count, mode: config.overlayMode })
      return
    }
    if (message.action === 'tabs') {
      sendResponse({ ok: true, tabs: await tabsApi.listTabs() })
      return
    }
    sendResponse({ ok: false, error: `unknown ui action ${message.action}` })
  })().catch((error) => sendResponse({ ok: false, error: String(error?.message || error) }))
  return true
})

// Open the connection as soon as the worker starts.
currentConfig().then(() => client.connect()).catch(() => {})
setupAlarms()
