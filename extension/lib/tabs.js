// Tab operations used by the bridge plus the popup.
import { ERR, PilotError } from './protocol.js'

export function normalizeUrl(raw) {
  const value = String(raw || '').trim()
  if (!value) throw new PilotError(ERR.BAD_PARAMS, 'a url is required')
  if (/^[a-z][a-z0-9+.-]*:/i.test(value)) return value
  return `https://${value.replace(/^\/+/, '')}`
}

export async function listTabs() {
  const tabs = await chrome.tabs.query({})
  return tabs
    .filter((tab) => typeof tab.id === 'number')
    .map((tab) => ({
      tabId: tab.id,
      title: tab.title || '',
      url: tab.url || tab.pendingUrl || '',
      active: Boolean(tab.active),
      windowId: tab.windowId
    }))
}

export async function activeTabId() {
  const tabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true })
  return tabs.find((tab) => typeof tab.id === 'number')?.id ?? null
}

export async function openTab({ url, active = true }) {
  const target = normalizeUrl(url)
  const tab = await chrome.tabs.create({ url: target, active })
  return { tabId: tab.id, url: tab.url || tab.pendingUrl || target }
}

export async function activateTab({ tabId }) {
  const tab = await chrome.tabs.update(tabId, { active: true })
  if (tab?.windowId != null) {
    try {
      await chrome.windows.update(tab.windowId, { focused: true })
    } catch {
      /* window may be closing */
    }
  }
  return { tabId, url: tab?.url || '' }
}

export async function closeTab({ tabId }) {
  await chrome.tabs.remove(tabId)
  return { closed: tabId }
}

export async function navigate({ tabId, action, url }) {
  if (action === 'goto') {
    const target = normalizeUrl(url)
    const tab = await chrome.tabs.update(tabId, { url: target })
    return { tabId, url: tab?.url || target }
  }
  if (action === 'reload') {
    await chrome.tabs.reload(tabId)
    return { tabId, action }
  }
  if (action === 'back') {
    if (chrome.tabs.goBack) {
      await chrome.tabs.goBack(tabId)
      return { tabId, action }
    }
    throw new PilotError(ERR.UNSUPPORTED, 'this browser build has no tabs.goBack')
  }
  if (action === 'forward') {
    if (chrome.tabs.goForward) {
      await chrome.tabs.goForward(tabId)
      return { tabId, action }
    }
    throw new PilotError(ERR.UNSUPPORTED, 'this browser build has no tabs.goForward')
  }
  throw new PilotError(ERR.BAD_PARAMS, `unknown navigation action ${action}`)
}
