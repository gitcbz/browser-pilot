// Fine-grained operations: multi-point human-like drags, repeated clicks, per-character typing,
// and one virtual cursor per agent.
import { agentArgs, defineTool, fail, requireTab } from './common.js'

function pointText(points) {
  return points.map((point) => `${Math.round(point.x)},${Math.round(point.y)}`).join(' -> ')
}

export function fineTool(deps) {
  return defineTool({
    name: 'pilot_fine',
    description:
      'Precise, human-like input in one call. action="path" drags through a list of coordinates with easing, ' +
      'random jitter and per-segment delay; "clicks" presses the same target N times at a set speed; "text" types ' +
      'character by character and understands control characters (\\n \\t \\b \\u001b); "cursor" creates, lists, ' +
      'moves or removes the arrow of one agent so several agents can work the page at once.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['path', 'clicks', 'text', 'cursor'], description: 'Which fine operation to run.' },
        agent: {
          type: 'string',
          description:
            'Override the pointer id. Omit it: every DSH agent (main or subagent) already gets its own numbered arrow, so parallel agents do not fight over one cursor.'
        },
        tabId: { type: 'number', description: 'Tab to act in (default: active tab).' },

        points: {
          type: 'array',
          description: 'action="path": drag path in viewport CSS pixels. Press happens at the first point, release at the last.',
          items: {
            type: 'object',
            properties: {
              x: { type: 'number' },
              y: { type: 'number' },
              durationMs: { type: 'number', description: 'Travel time into this point (default 200).' },
              pauseMs: { type: 'number', description: 'Pause after arriving at this point.' },
              jitter: { type: 'number', description: 'Per-point jitter override in px.' }
            },
            required: ['x', 'y'],
            additionalProperties: false
          }
        },
        jitter: {
          type: 'number',
          description: 'action="path"/"clicks": random offset in px (0-60) that simulates an unsteady hand. 0 is a straight line.'
        },
        stepMs: { type: 'number', description: 'action="path": interval between emitted move samples (default 12).' },
        durationMs: { type: 'number', description: 'action="path": default travel time per segment (default 200).' },
        pauseMs: { type: 'number', description: 'action="path": default pause between segments.' },
        approachMs: { type: 'number', description: 'Time to fly to the first point before pressing (default 260).' },
        holdBeforeMs: { type: 'number', description: 'action="path": hold the button before moving.' },
        holdAfterMs: { type: 'number', description: 'action="path": hold the button at the last point before release.' },
        clickOnRelease: { type: 'boolean', description: 'action="path": emit a click after the drop (default true).' },

        count: { type: 'number', description: 'action="clicks": how many presses (1-200, default 3).' },
        intervalMs: { type: 'number', description: 'action="clicks": delay between presses in ms (default 120).' },
        button: { type: 'string', enum: ['left', 'right', 'middle'], description: 'action="clicks": mouse button.' },

        text: {
          type: 'string',
          description:
            'action="text": text to type. Escapes become control keys: \\n → Enter, \\t → Tab, \\b → Backspace, \\u001b → Escape, \\u007f → Delete.'
        },
        charDelayMs: { type: 'number', description: 'action="text": delay per character in ms (default 45).' },
        clear: { type: 'boolean', description: 'action="text": empty the field first.' },
        submit: { type: 'boolean', description: 'action="text": submit the surrounding form afterwards.' },

        mode: {
          type: 'string',
          enum: ['spawn', 'list', 'close'],
          description: 'action="cursor": spawn/update the arrow for `agent`, list every cursor, or remove one.'
        },
        color: { type: 'string', description: 'action="cursor" spawn: hex color such as "#10b981".' },
        label: { type: 'string', description: 'action="cursor" spawn: short badge text shown next to the arrow.' },
        x: { type: 'number', description: 'Viewport x for "clicks"/"cursor" spawn.' },
        y: { type: 'number', description: 'Viewport y for "clicks"/"cursor" spawn.' },
        selector: { type: 'string', description: 'CSS selector target for "clicks"/"text".' },
        ref: { type: 'string', description: 'Element ref from pilot_read for "clicks"/"text".' }
      },
      required: ['action'],
      additionalProperties: false
    },
    async execute(args, exec) {
      const tabId = requireTab(deps, args)
      const action = args.action
      const pointer = agentArgs(deps, args, exec)
      const agent = pointer.agent || args.agent || 'main'
      if (!['path', 'clicks', 'text', 'cursor'].includes(action)) {
        fail('BAD_PARAMS', `unknown action ${action}`)
      }
      if (action === 'path' && (!Array.isArray(args.points) || args.points.length < 2)) {
        fail('BAD_PARAMS', 'action="path" needs at least two points.')
      }
      if (action === 'clicks' && !(Number.isFinite(args.x) && Number.isFinite(args.y)) && !args.selector && !args.ref) {
        fail('BAD_PARAMS', 'action="clicks" needs x/y, selector or ref.')
      }
      if (action === 'text' && typeof args.text !== 'string') {
        fail('BAD_PARAMS', 'action="text" needs text.')
      }

      const params = {
        tabId,
        action,
        agent,
        points: args.points,
        jitter: args.jitter,
        stepMs: args.stepMs,
        durationMs: args.durationMs,
        pauseMs: args.pauseMs,
        approachMs: args.approachMs,
        holdBeforeMs: args.holdBeforeMs,
        holdAfterMs: args.holdAfterMs,
        clickOnRelease: args.clickOnRelease,
        count: args.count,
        intervalMs: args.intervalMs,
        button: args.button,
        text: args.text,
        charDelayMs: args.charDelayMs,
        clear: args.clear,
        submit: args.submit,
        mode: args.mode,
        // Explicit color/label (action="cursor") win over the automatic per-agent style.
        color: args.color ?? pointer.color,
        label: args.label ?? pointer.label,
        x: args.x,
        y: args.y,
        selector: args.selector,
        ref: args.ref
      }

      const timeout = action === 'path' ? 60000 : action === 'text' ? 60000 : 30000
      const result = await deps.request('input.fine', params, { signal: exec?.signal, timeoutMs: timeout })
      return { text: describe(action, agent, result), agent, action, result }
    }
  })
}

function describe(action, agent, result) {
  if (action === 'path') {
    const points = Array.isArray(result?.trail) ? result.trail : []
    return [
      `path drag with cursor "${agent}": ${result?.points ?? points.length} point(s), jitter ${result?.jitter ?? 0}px`,
      `trail: ${pointText(points)}`,
      `target: ${result?.target?.tag ? `<${result.target.tag}> ${JSON.stringify(result.target.name || '')}` : '(element under the start point)'}`
    ].join('\n')
  }
  if (action === 'clicks') {
    const shots = Array.isArray(result?.clicks) ? result.clicks : []
    const spread = shots.length > 1 ? `${shots[0].x},${shots[0].y} → ${shots[shots.length - 1].x},${shots[shots.length - 1].y}` : ''
    return [
      `${result?.count ?? shots.length} click(s) with cursor "${agent}" at ${result?.intervalMs ?? 0}ms interval`,
      spread ? `aim spread: ${spread}` : '',
      `target: ${result?.target?.tag ? `<${result.target.tag}> ${JSON.stringify(result.target.name || '')}` : '?'}` +
        (result?.focus ? `  focus: ${result.focus}` : '')
    ]
      .filter(Boolean)
      .join('\n')
  }
  if (action === 'text') {
    const typed = Array.isArray(result?.typed) ? result.typed : []
    return [
      `typed ${typed.length} character(s) into ${result?.field ?? 'the focused element'} with cursor "${agent}"`,
      `keys: ${typed.map((item) => (item === '\n' ? '\\n' : item === '\t' ? '\\t' : item)).join('')}`,
      `value now: ${JSON.stringify(String(result?.value ?? '').slice(0, 200))}`,
      result?.submitted ? 'submitted the form' : ''
    ]
      .filter(Boolean)
      .join('\n')
  }
  if (action === 'cursor') {
    if (result?.cursors) {
      const rows = result.cursors.map(
        (item) => `${item.agent.padEnd(10)} ${item.color}  @${item.x},${item.y}  ${item.label || ''}`
      )
      return `${result.cursors.length} cursor(s):\n${rows.join('\n')}`
    }
    if (result?.closed) return `closed cursor "${result.closed}"; remaining: ${result.remaining.join(', ') || '(none)'}`
    return `cursor "${result?.agent ?? agent}" at ${result?.x ?? '?'},${result?.y ?? '?'} color ${result?.color ?? ''} (${result?.total ?? '?'} total)`
  }
  return JSON.stringify(result, null, 2)
}

export function createFineTools(deps) {
  return [fineTool(deps)]
}
