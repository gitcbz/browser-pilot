// Tools that describe and steer the session itself: status, tabs, navigation, overlay, waiting.
import { defineTool, fail, formatTabs, requireTab, sleep } from './common.js'

const INSTALL_HINT = [
  '浏览器还没连上。安装步骤：',
  '1) Chrome/Edge 打开 chrome://extensions，开启「开发者模式」；',
  '2) 「加载已解压的扩展程序」选择 <browser-pilot>/extension 目录；',
  '3) 扩展会自动连接下面的 Bridge URL（端口改了就在扩展选项里同步改）。'
]

export function statusTool(deps) {
  return defineTool({
    name: 'pilot_status',
    description:
      'Connection and session state for the browser pilot: whether a browser is attached, which tabs are open, ' +
      'the overlay mode, and the exact Bridge URL the extension must dial. Call it first when any pilot tool fails.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    async execute() {
      const status = deps.server.status()
      const lines = []
      lines.push(`connected: ${status.connected ? 'yes' : 'no'}`)
      lines.push(`bridge: ${status.endpoint}${status.tokenRequired ? ' (token required)' : ''}`)
      if (status.connected) {
        const browser = status.browser ?? {}
        lines.push(
          `browser: ${[browser.name, browser.version].filter(Boolean).join(' ') || 'unknown'} ` +
            `(extension ${status.extensionVersion ?? '?'}, protocol ${status.protocol})`
        )
        const overlay = status.overlay ?? {}
        lines.push(
          `overlay: ${overlay.mode ?? 'auto'}` +
            (overlay.banner ? ` banner="${overlay.banner}"` : '') +
            (overlay.activeTabs ? ` visible in ${overlay.activeTabs} tab(s)` : '')
        )
        if (status.capabilities?.length) lines.push(`capabilities: ${status.capabilities.join(', ')}`)
        const cursors = typeof deps.cursors === 'function' ? deps.cursors() : []
        if (cursors.length) {
          lines.push(`agent pointers: ${cursors.map((item) => `${item.label} ${item.sessionId.slice(-6)}`).join('  ')}`)
        }
        lines.push('')
        lines.push(formatTabs(status.tabs, status.activeTabId))
      } else {
        lines.push('')
        lines.push(...INSTALL_HINT)
        if (status.lastError) lines.push(`last error: ${status.lastError}`)
      }
      if (deps.server.startError) lines.push(`server error: ${deps.server.startError}`)
      return { text: lines.join('\n'), status }
    }
  })
}

export function tabsTool(deps) {
  return defineTool({
    name: 'pilot_tabs',
    description:
      'List, open, focus or close browser tabs. action="list" shows tabId/title/url; pass a tabId to other pilot ' +
      'tools to act on a specific tab (the active tab is the default).',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'open', 'activate', 'close'], description: 'What to do with tabs.' },
        url: { type: 'string', description: 'URL for action="open"; a bare host gets https://.' },
        tabId: { type: 'number', description: 'Target tab for action="activate" or "close".' },
        active: { type: 'boolean', description: 'For action="open": focus the new tab (default true).' }
      },
      required: ['action'],
      additionalProperties: false
    },
    async execute(args, exec) {
      const action = args.action
      if (action === 'list') {
        const result = await deps.request('tabs.list', {}, { signal: exec?.signal })
        const tabs = Array.isArray(result?.tabs) ? result.tabs : []
        deps.server.tabs = tabs
        return {
          text: `${tabs.length} tab(s):\n${formatTabs(tabs, result?.activeTabId ?? deps.server.activeTabId)}`,
          tabs
        }
      }
      if (action === 'open') {
        const url = String(args.url ?? '').trim()
        if (!url) fail('BAD_PARAMS', 'action="open" needs a url.')
        const result = await deps.request(
          'tabs.open',
          { url, active: args.active !== false },
          { signal: exec?.signal, timeoutMs: 30000 }
        )
        if (Array.isArray(result?.tabs)) deps.server.tabs = result.tabs
        await sleep(400)
        const tabs = await deps.request('tabs.list', {}, { signal: exec?.signal }).catch(() => null)
        if (tabs?.tabs) deps.server.tabs = tabs.tabs
        return {
          text:
            `opened ${result?.url ?? url} in tab ${result?.tabId ?? '?'}\n` +
            formatTabs(deps.server.tabs, deps.server.activeTabId),
          tabId: result?.tabId ?? null
        }
      }
      const tabId = Number.isInteger(args.tabId) ? args.tabId : deps.server.activeTabId
      if (!Number.isInteger(tabId)) fail('NO_TAB', `action="${action}" needs a tabId; call action="list" first.`)
      const result = await deps.request(`tabs.${action}`, { tabId }, { signal: exec?.signal, timeoutMs: 30000 })
      await sleep(250)
      const list = await deps.request('tabs.list', {}, { signal: exec?.signal }).catch(() => null)
      if (list?.tabs) deps.server.tabs = list.tabs
      return {
        text: `${action} tab ${tabId} ok\n${formatTabs(deps.server.tabs, deps.server.activeTabId)}`,
        result
      }
    }
  })
}

export function navigateTool(deps) {
  return defineTool({
    name: 'pilot_navigate',
    description:
      'Move the current tab: goto a URL, back, forward, or reload. Waits briefly for the page to settle and reports ' +
      'the resulting title/url. Reading the page afterwards usually needs pilot_read again because refs are per page.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['goto', 'back', 'forward', 'reload'], description: 'Navigation kind.' },
        url: { type: 'string', description: 'Destination for action="goto".' },
        tabId: { type: 'number', description: 'Tab to navigate (default: active tab).' },
        waitMs: { type: 'number', description: 'Extra settle time after navigation (default 600).' }
      },
      required: ['action'],
      additionalProperties: false
    },
    async execute(args, exec) {
      const tabId = requireTab(deps, args)
      if (args.action === 'goto' && !String(args.url ?? '').trim()) {
        fail('BAD_PARAMS', 'action="goto" needs a url.')
      }
      const result = await deps.request(
        'tabs.navigate',
        { tabId, action: args.action, url: args.url ?? '' },
        { signal: exec?.signal, timeoutMs: 40000 }
      )
      await sleep(Number.isFinite(args.waitMs) ? args.waitMs : 600)
      let page = null
      try {
        page = await deps.request('page.meta', { tabId }, { signal: exec?.signal, timeoutMs: 8000 })
      } catch {
        page = null
      }
      const lines = [`${args.action} ok`]
      if (page) {
        lines.push(`title: ${page.title ?? ''}`)
        lines.push(`url: ${page.url ?? ''}`)
        if (page.readyState) lines.push(`readyState: ${page.readyState}`)
      } else if (result?.url) {
        lines.push(`url: ${result.url}`)
      }
      return { text: lines.join('\n'), page }
    }
  })
}

export function overlayTool(deps) {
  return defineTool({
    name: 'pilot_overlay',
    description:
      'Control the virtual-pointer frame in the page. mode="auto" (default) shows the flowing colored edge glow and the ' +
      '"DSH正在操作你的浏览器" banner only while an action runs; "on" keeps it visible; "off" hides it. ' +
      'scope="all" applies to every tab, scope="tab" (default) to one tab.',
    parameters: {
      type: 'object',
      properties: {
        mode: { type: 'string', enum: ['auto', 'on', 'off'], description: 'Overlay visibility policy.' },
        banner: { type: 'string', description: 'Replace the banner text (empty string restores the default).' },
        scope: { type: 'string', enum: ['tab', 'all'], description: 'Apply to one tab or all tabs.' },
        tabId: { type: 'number', description: 'Tab for scope="tab" (default: active tab).' }
      },
      required: ['mode'],
      additionalProperties: false
    },
    async execute(args, exec) {
      const scope = args.scope === 'all' ? 'all' : 'tab'
      const tabId = scope === 'tab' ? requireTab(deps, args) : null
      const result = await deps.request(
        'overlay.configure',
        { scope, tabId, mode: args.mode, banner: args.banner },
        { signal: exec?.signal }
      )
      return {
        text:
          `overlay mode=${args.mode} scope=${scope}` +
          (result?.tabs ? ` (${result.tabs} tab(s))` : '') +
          (args.banner !== undefined ? ` banner="${args.banner || 'default'}"` : ''),
        result
      }
    }
  })
}

export function waitTool(deps) {
  return defineTool({
    name: 'pilot_wait',
    description:
      'Wait for a CSS selector to appear (or simply wait ms). Useful after clicks that trigger navigation or ' +
      'async rendering, before calling pilot_read.',
    parameters: {
      type: 'object',
      properties: {
        selector: { type: 'string', description: 'CSS selector to wait for.' },
        ms: { type: 'number', description: 'Wait this long instead of / in addition to the selector (max 30000).' },
        visible: { type: 'boolean', description: 'Require the element to be visible (default true).' },
        tabId: { type: 'number', description: 'Tab to wait in (default: active tab).' }
      },
      additionalProperties: false
    },
    async execute(args, exec) {
      const tabId = requireTab(deps, args)
      if (!args.selector && !Number.isFinite(args.ms)) fail('BAD_PARAMS', 'give a selector, ms, or both.')
      const result = await deps.request(
        'page.wait',
        { tabId, selector: args.selector ?? '', ms: args.ms ?? 0, visible: args.visible !== false },
        { signal: exec?.signal, timeoutMs: Math.min(45000, Number(args.ms ?? 0) + 15000) }
      )
      return {
        text: result?.found === false ? 'selector did not appear before the timeout' : `waited ${result?.waitedMs ?? 0}ms`,
        result
      }
    }
  })
}

export function batchTool(deps) {
  return defineTool({
    name: 'pilot_batch',
    description:
      'Run several pilot steps in one call, in order, with per-step results. Use it only for a repeated or bulk ' +
      'sequence (filling many rows, clicking a long list, walking a paginated table) where single-step round trips ' +
      'would dominate; single interactions belong in their own tool call so you can look at each result.',
    parameters: {
      type: 'object',
      properties: {
        steps: {
          type: 'array',
          description: 'Steps to run in order.',
          items: {
            type: 'object',
            properties: {
              tool: { type: 'string', description: 'A pilot tool name, e.g. "pilot_type". Not pilot_batch.' },
              args: { type: 'object', description: 'Arguments for that tool.', additionalProperties: true }
            },
            required: ['tool'],
            additionalProperties: false
          }
        },
        intervalMs: { type: 'number', description: 'Pause between steps in ms (0-5000, default 60).' },
        stopOnError: { type: 'boolean', description: 'Stop at the first failing step (default true).' }
      },
      required: ['steps'],
      additionalProperties: false
    },
    async execute(args, exec) {
      const steps = Array.isArray(args.steps) ? args.steps : []
      if (!steps.length) fail('BAD_PARAMS', 'steps must be a non-empty array.')
      if (typeof deps.invoke !== 'function') fail('INTERNAL', 'the tool registry is not available in this profile.')
      const intervalMs = Math.max(0, Math.min(5000, Number.isFinite(args.intervalMs) ? args.intervalMs : 60))
      const stopOnError = args.stopOnError !== false
      const lines = []
      let okCount = 0
      for (let index = 0; index < steps.length; index += 1) {
        const step = steps[index] || {}
        const name = String(step.tool ?? '')
        if (!/^pilot_/.test(name) || name === 'pilot_batch') {
          fail('BAD_PARAMS', `step ${index} names an unusable tool: ${name || '(empty)'}`)
        }
        try {
          const value = await deps.invoke(name, step.args ?? {}, exec)
          okCount += 1
          const first = String(value?.text ?? '').split('\n')[0]
          lines.push(`${String(index + 1).padStart(3)}. ok   ${name}  ${first.slice(0, 120)}`)
        } catch (error) {
          lines.push(`${String(index + 1).padStart(3)}. FAIL ${name}  [${error.code || 'INTERNAL'}] ${error.message}`)
          if (stopOnError) break
        }
        if (intervalMs && index < steps.length - 1) await sleep(intervalMs)
      }
      return {
        text: `${okCount}/${steps.length} step(s) ok\n${lines.join('\n')}`,
        ok: okCount === steps.length,
        done: okCount
      }
    }
  })
}

export function createMetaTools(deps) {
  return [statusTool(deps), tabsTool(deps), navigateTool(deps), overlayTool(deps), waitTool(deps), batchTool(deps)]
}
