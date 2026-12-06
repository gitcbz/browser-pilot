import { normalizeConfig } from './protocol.js'

const CONFIG_KEY = 'pilot.config'
const ERROR_KEY = 'pilot.lastError'

export async function getConfig() {
  const stored = await chrome.storage.local.get(CONFIG_KEY)
  return normalizeConfig(stored?.[CONFIG_KEY])
}

export async function saveConfig(patch) {
  const current = await getConfig()
  const next = normalizeConfig({ ...current, ...(patch || {}) })
  await chrome.storage.local.set({ [CONFIG_KEY]: next })
  return next
}

export async function resetConfig() {
  await chrome.storage.local.remove(CONFIG_KEY)
  return getConfig()
}

export async function setLastError(message) {
  await chrome.storage.local.set({ [ERROR_KEY]: String(message || '') })
}

export async function getLastError() {
  const stored = await chrome.storage.local.get(ERROR_KEY)
  return stored?.[ERROR_KEY] || ''
}
