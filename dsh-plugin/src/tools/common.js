// Shared tool plumbing: text budgets, tab resolution, error shaping.
export const TEXT_LIMIT = 60000
export const CLIP = 8000

export function clip(text, max = CLIP) {
  const value = typeof text === 'string' ? text : String(text ?? '')
  if (value.length <= max) return value
  return `${value.slice(0, max)}\n…(trimmed ${value.length - max} chars)`
}

export function textBlocks(text) {
  return [{ type: 'text', text: clip(text, TEXT_LIMIT) }]
}

/**
 * Build a ToolDefinition. `execute` returns an object; its `text` field is what
 * the model reads, everything else stays as structured tool output.
 */
export function defineTool({ name, description, parameters, execute, render }) {
  return {
    name,
    description,
    parameters,
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: render ?? ((_args, value) => textBlocks(value?.text ?? JSON.stringify(value, null, 2)))
    },
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const input = args && typeof args === 'object' ? args : {}
      try {
        const result = await execute(input, exec)
        if (result && typeof result.text === 'string') return result
        return { text: JSON.stringify(result ?? null, null, 2), value: result ?? null }
      } catch (error) {
        // Keep the machine code visible to the model: "[NOT_FOUND] no element matches ..."
        if (error && error.code && !/^\[[A-Z_]+\]/.test(String(error.message || ''))) {
          const wrapped = new Error(`[${error.code}] ${error.message || ''}`)
          wrapped.code = error.code
          throw wrapped
        }
        throw error
      }
    }
  }
}

export function fail(code, message, details) {
  const error = new Error(`[${code}] ${message}`)
  error.code = code
  if (details !== undefined) error.details = details
  throw error
}

/** Map a thrown bridge/tool error onto one readable line for the model. */
export function describeError(error) {
  if (!error) return 'unknown error'
  const code = error.code ? `[${error.code}] ` : ''
  return `${code}${error.message || String(error)}`
}

export function requireTab(deps, args) {
  const tabId = Number.isInteger(args.tabId) ? args.tabId : deps.server.activeTabId
  if (!Number.isInteger(tabId)) {
    fail(
      'NO_TAB',
      'no browser tab is known yet. Call pilot_status, or pilot_tabs with action="list" to see open tabs.'
    )
  }
  return tabId
}

/**
 * Which pointer performs this call. Without an explicit `agent`, the calling agent's session id
 * decides: every DSH agent (main or subagent) gets one number, one label and one color.
 */
export function agentArgs(deps, args, exec) {
  const explicit = typeof args.agent === 'string' && args.agent.trim() ? args.agent.trim() : null
  if (explicit) return { agent: explicit }
  const entry = typeof deps.cursorFor === 'function' ? deps.cursorFor(exec?.agent?.id) : null
  if (!entry) return {}
  return { agent: entry.agent, color: entry.color, label: entry.label }
}

export function formatTabs(tabs, activeTabId) {
  if (!Array.isArray(tabs) || !tabs.length) return 'The browser reported no tabs.'
  const lines = tabs.map((tab) => {
    const flags = [tab.active ? 'active' : '', tab.tabId === activeTabId ? 'default' : '']
      .filter(Boolean)
      .join(',')
    return `${String(tab.tabId).padStart(6)}  ${flags.padEnd(14)}  ${clip(tab.title || '(no title)', 70)}  ${clip(tab.url, 120)}`
  })
  return ['  tabId  flags           title  url', ...lines].join('\n')
}

export function boxText(box) {
  if (!box) return ''
  return `@${Math.round(box.x)},${Math.round(box.y)} ${Math.round(box.width)}x${Math.round(box.height)}`
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, Math.min(60000, ms))))
}
