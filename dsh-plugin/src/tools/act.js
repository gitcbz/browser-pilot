// Tools that drive the virtual pointer and keyboard inside the page.
import { agentArgs, defineTool, fail, requireTab } from './common.js'

function targetText(target) {
  if (!target) return '(nothing under the pointer)'
  const bits = [`${target.ref ?? '?'} <${target.tag}>`]
  if (target.role) bits.push(`role=${target.role}`)
  const label = target.name || target.text || target.placeholder || ''
  if (label) bits.push(JSON.stringify(String(label).slice(0, 60)))
  if (target.disabled) bits.push('disabled')
  if (target.href) bits.push(`href=${String(target.href).slice(0, 100)}`)
  return bits.join(' ')
}

export function pointerTool(deps) {
  return defineTool({
    name: 'pilot_pointer',
    description:
      'Move the virtual arrow and click like a person would. action="move" only hovers; "click"/"dblclick"/' +
      '"rightclick" press at x,y; "drag" pulls from x,y to toX,toY. Coordinates are viewport CSS pixels and can be ' +
      'replaced by selector or ref ("e12") from pilot_read. This never moves the real OS pointer.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['move', 'click', 'dblclick', 'rightclick', 'drag'], description: 'Gesture.' },
        x: { type: 'number', description: 'Viewport x in CSS pixels.' },
        y: { type: 'number', description: 'Viewport y in CSS pixels.' },
        toX: { type: 'number', description: 'Drag end x.' },
        toY: { type: 'number', description: 'Drag end y.' },
        selector: { type: 'string', description: 'CSS selector; its center becomes the point.' },
        ref: { type: 'string', description: 'Element ref from pilot_read, e.g. "e12".' },
        agent: { type: 'string', description: 'Override the pointer id. Omit it: the calling agent (main or subagent) already has its own numbered arrow.' },
        button: { type: 'string', enum: ['left', 'right', 'middle'], description: 'Mouse button (default left).' },
        steps: { type: 'number', description: 'Animation steps (default 14).' },
        durationMs: { type: 'number', description: 'Cursor travel time in ms (default 320).' },
        tabId: { type: 'number', description: 'Tab to act in (default: active tab).' }
      },
      required: ['action'],
      additionalProperties: false
    },
    async execute(args, exec) {
      const tabId = requireTab(deps, args)
      if (args.action === 'drag' && (!Number.isFinite(args.toX) || !Number.isFinite(args.toY))) {
        fail('BAD_PARAMS', 'action="drag" needs toX and toY.')
      }
      const hasPoint =
        Number.isFinite(args.x) && Number.isFinite(args.y) ? true : Boolean(args.selector || args.ref)
      if (!hasPoint && args.action !== 'drag') fail('BAD_PARAMS', 'give x/y, selector, or ref.')
      const result = await deps.request(
        'input.pointer',
        {
          tabId,
          action: args.action,
          x: args.x,
          y: args.y,
          toX: args.toX,
          toY: args.toY,
          selector: args.selector,
          ref: args.ref,
          ...agentArgs(deps, args, exec),
          button: args.button ?? 'left',
          steps: args.steps,
          durationMs: args.durationMs
        },
        { signal: exec?.signal, timeoutMs: 25000 }
      )
      const lines = [
        `${args.action} at ${Math.round(result?.point?.x ?? args.x ?? 0)},${Math.round(result?.point?.y ?? args.y ?? 0)}` +
          ` -> ${targetText(result?.target)}`
      ]
      if (result?.agent && result.agent !== 'main') lines.push(`cursor: ${result.agent}`)
      if (result?.moved) lines.push(`cursor moved from ${result.moved.from.x},${result.moved.from.y}`)
      if (result?.dropped) lines.push(`dropped at ${result.dropped.x},${result.dropped.y}`)
      if (result?.navigated) lines.push(`page navigated to ${result.navigated}`)
      if (result?.focus) lines.push(`focus: ${result.focus}`)
      return { text: lines.join('\n'), result }
    }
  })
}

export function typeTool(deps) {
  return defineTool({
    name: 'pilot_type',
    description:
      'Type text into the focused field, or into the element given by selector/ref (it is clicked and focused ' +
      'first). clear=true empties the field first; submit=true presses Enter and submits the surrounding form. ' +
      'Works with inputs, textareas and contenteditable elements.',
    parameters: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'Text to type.' },
        selector: { type: 'string', description: 'Field selector (optional if something is already focused).' },
        ref: { type: 'string', description: 'Field ref from pilot_read.' },
        agent: { type: 'string', description: 'Override the pointer id; omit it to use the calling agent own arrow.' },
        clear: { type: 'boolean', description: 'Clear the current value first (default false).' },
        submit: { type: 'boolean', description: 'Press Enter and submit the form afterwards (default false).' },
        delayMs: { type: 'number', description: 'Per-character delay for keystroke realism (default 0).' },
        tabId: { type: 'number', description: 'Tab to act in (default: active tab).' }
      },
      required: ['text'],
      additionalProperties: false
    },
    async execute(args, exec) {
      const tabId = requireTab(deps, args)
      const result = await deps.request(
        'input.type',
        {
          tabId,
          text: String(args.text ?? ''),
          selector: args.selector,
          ref: args.ref,
          ...agentArgs(deps, args, exec),
          clear: Boolean(args.clear),
          submit: Boolean(args.submit),
          delayMs: args.delayMs ?? 0
        },
        { signal: exec?.signal, timeoutMs: 40000 }
      )
      if (result?.error) fail('PAGE_ERROR', result.error)
      const lines = [
        `typed ${String(args.text ?? '').length} chars into ${result?.field ?? '(focused element)'}`,
        `value now: ${JSON.stringify(String(result?.value ?? '').slice(0, 200))}`
      ]
      if (result?.submitted) lines.push('pressed Enter and submitted the form')
      return { text: lines.join('\n'), result }
    }
  })
}

export function keyTool(deps) {
  return defineTool({
    name: 'pilot_key',
    description:
      'Press a single key on the focused element: Enter, Tab, Escape, Backspace, ArrowDown, PageDown, or one ' +
      'character. modifiers combine ctrl/shift/alt/meta, e.g. key="a" modifiers=["ctrl"] for select-all.',
    parameters: {
      type: 'object',
      properties: {
        key: { type: 'string', description: 'Key name or single character.' },
        modifiers: {
          type: 'array',
          items: { type: 'string', enum: ['ctrl', 'shift', 'alt', 'meta'] },
          description: 'Modifier keys to hold.'
        },
        tabId: { type: 'number', description: 'Tab to act in (default: active tab).' }
      },
      required: ['key'],
      additionalProperties: false
    },
    async execute(args, exec) {
      const tabId = requireTab(deps, args)
      const result = await deps.request(
        'input.key',
        { tabId, key: args.key, modifiers: args.modifiers ?? [] },
        { signal: exec?.signal, timeoutMs: 15000 }
      )
      return { text: `pressed ${(args.modifiers ?? []).join('+')}${(args.modifiers ?? []).length ? '+' : ''}${args.key}`, result }
    }
  })
}

export function selectTool(deps) {
  return defineTool({
    name: 'pilot_select',
    description:
      'Choose an option in a <select> by value, visible label or zero-based index. Opens nothing visual; returns ' +
      'the resulting selection. For custom dropdowns use pilot_pointer + pilot_read instead.',
    parameters: {
      type: 'object',
      properties: {
        selector: { type: 'string', description: 'Select element CSS selector.' },
        ref: { type: 'string', description: 'Select ref from pilot_read.' },
        value: { type: 'string', description: 'Option value.' },
        label: { type: 'string', description: 'Option visible text.' },
        index: { type: 'number', description: 'Option index.' },
        tabId: { type: 'number', description: 'Tab to act in (default: active tab).' }
      },
      additionalProperties: false
    },
    async execute(args, exec) {
      const tabId = requireTab(deps, args)
      if (!args.selector && !args.ref) fail('BAD_PARAMS', 'give selector or ref of the <select> element.')
      if (args.value === undefined && args.label === undefined && args.index === undefined) {
        fail('BAD_PARAMS', 'give value, label or index.')
      }
      const result = await deps.request(
        'input.select',
        { tabId, selector: args.selector, ref: args.ref, value: args.value, label: args.label, index: args.index },
        { signal: exec?.signal, timeoutMs: 15000 }
      )
      return {
        text: `selected ${JSON.stringify(result?.label ?? '')} (value ${JSON.stringify(result?.value ?? '')})`,
        result
      }
    }
  })
}

export function scrollTool(deps) {
  return defineTool({
    name: 'pilot_scroll',
    description:
      'Swipe/scroll the page: positive dy scrolls down, negative up. gesture="swipe" animates the virtual cursor ' +
      'like a finger drag while the page scrolls; "wheel" just wheels at x,y (default viewport center). ' +
      'selector scrolls that element into view first.',
    parameters: {
      type: 'object',
      properties: {
        dy: { type: 'number', description: 'Vertical delta in px (positive = down).' },
        dx: { type: 'number', description: 'Horizontal delta in px (positive = right).' },
        x: { type: 'number', description: 'Wheel/gesture origin x.' },
        y: { type: 'number', description: 'Wheel/gesture origin y.' },
        selector: { type: 'string', description: 'Scroll this element into view first.' },
        gesture: { type: 'string', enum: ['wheel', 'swipe'], description: 'wheel (default) or swipe.' },
        times: { type: 'number', description: 'Repeat the delta N times (default 1).' },
        tabId: { type: 'number', description: 'Tab to act in (default: active tab).' }
      },
      additionalProperties: false
    },
    async execute(args, exec) {
      const tabId = requireTab(deps, args)
      const dy = Number.isFinite(args.dy) ? args.dy : 0
      const dx = Number.isFinite(args.dx) ? args.dx : 0
      if (!dy && !dx && !args.selector) fail('BAD_PARAMS', 'give dy/dx or a selector to scroll into view.')
      const result = await deps.request(
        'input.scroll',
        {
          tabId,
          dy,
          dx,
          x: args.x,
          y: args.y,
          selector: args.selector,
          gesture: args.gesture ?? 'wheel',
          times: args.times ?? 1
        },
        { signal: exec?.signal, timeoutMs: 30000 }
      )
      return {
        text:
          `scrolled ${Math.round(result?.scrolled?.dy ?? dy)}px vertical, ` +
          `${Math.round(result?.scrolled?.dx ?? dx)}px horizontal; ` +
          `page y=${Math.round(result?.scroll?.y ?? 0)}/${Math.round(result?.scroll?.maxY ?? 0)}`,
        result
      }
    }
  })
}

export function createActTools(deps) {
  return [pointerTool(deps), typeTool(deps), keyTool(deps), selectTool(deps), scrollTool(deps)]
}
