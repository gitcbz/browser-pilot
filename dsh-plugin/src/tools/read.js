// Read-side tools: DOM snapshots, screenshots, and scripted evaluation.
import { defineTool, fail, requireTab } from './common.js'

export function readTool(deps) {
  return defineTool({
    name: 'pilot_read',
    description:
      'Read the page. mode="outline" (default) lists interactive elements with stable refs (e12) and viewport boxes ' +
      'you can feed to pilot_pointer/pilot_type; "text" returns the visible text; "forms" lists inputs with labels ' +
      'and values; "element" describes one selector/ref in detail; "html" returns markup. Prefer outline for acting ' +
      'and text for understanding.',
    parameters: {
      type: 'object',
      properties: {
        mode: {
          type: 'string',
          enum: ['outline', 'text', 'forms', 'element', 'html'],
          description: 'Snapshot kind (default outline).'
        },
        selector: { type: 'string', description: 'CSS selector or ref; required for mode="element", optional scope otherwise.' },
        maxChars: { type: 'number', description: 'Text budget for the body (default 12000).' },
        includeHidden: { type: 'boolean', description: 'Include invisible elements in the outline (default false).' },
        tabId: { type: 'number', description: 'Tab to read (default: active tab).' }
      },
      additionalProperties: false
    },
    async execute(args, exec) {
      const tabId = requireTab(deps, args)
      if (args.mode === 'element' && !args.selector) fail('BAD_PARAMS', 'mode="element" needs a selector or ref.')
      const result = await deps.request(
        'page.snapshot',
        {
          tabId,
          mode: args.mode ?? 'outline',
          selector: args.selector ?? '',
          maxChars: args.maxChars ?? 12000,
          includeHidden: Boolean(args.includeHidden)
        },
        { signal: exec?.signal, timeoutMs: 25000 }
      )
      const page = result?.page ?? {}
      const header = [
        `title: ${page.title ?? ''}`,
        `url: ${page.url ?? ''}`,
        `viewport: ${page.viewport?.width ?? '?'}x${page.viewport?.height ?? '?'}` +
          `  scroll: ${Math.round(page.scroll?.y ?? 0)}/${Math.round(page.scroll?.maxY ?? 0)}` +
          `  ready: ${page.readyState ?? '?'}` +
          (page.interactive != null ? `  interactive: ${page.interactive}` : '')
      ].join('\n')
      const body = String(result?.text ?? '')
      return {
        text: `${header}\n\n${body}`,
        page,
        mode: result?.mode ?? args.mode ?? 'outline',
        truncated: Boolean(result?.truncated)
      }
    }
  })
}

export function screenshotTool(deps) {
  return defineTool({
    name: 'pilot_screenshot',
    description:
      'Capture the visible viewport of the tab as a PNG/JPEG file and return its absolute path (open it with ' +
      'read_image to actually look at the page). The overlay is hidden for the capture. The result also reports the ' +
      'device pixel ratio: divide screenshot pixels by it to get the CSS coordinates pilot_pointer expects.',
    parameters: {
      type: 'object',
      properties: {
        format: { type: 'string', enum: ['png', 'jpeg'], description: 'Image format (default png).' },
        quality: { type: 'number', description: 'JPEG quality 1-100 (default 80).' },
        name: { type: 'string', description: 'Optional file name stem.' },
        keepOverlay: { type: 'boolean', description: 'Keep the edge glow in the capture (default false).' },
        tabId: { type: 'number', description: 'Tab to capture (default: active tab).' }
      },
      additionalProperties: false
    },
    async execute(args, exec) {
      const tabId = requireTab(deps, args)
      const shot = await deps.request(
        'page.screenshot',
        {
          tabId,
          format: args.format ?? 'png',
          quality: args.quality ?? 80,
          keepOverlay: Boolean(args.keepOverlay)
        },
        { signal: exec?.signal, timeoutMs: 30000 }
      )
      if (!shot?.dataUrl) fail('PAGE_ERROR', 'the extension returned no image data for this tab')
      const saved = deps.saveShot(shot, args.name)
      const ratio = shot.devicePixelRatio ?? 1
      return {
        text:
          `saved ${saved.path}\n` +
          `image: ${shot.width ?? '?'}x${shot.height ?? '?'} px  devicePixelRatio: ${ratio}\n` +
          `CSS coordinate = screenshot pixel / ${ratio}\n` +
          `page: ${shot.title ?? ''} ${shot.url ?? ''}`,
        path: saved.path,
        width: shot.width,
        height: shot.height,
        devicePixelRatio: ratio
      }
    }
  })
}

export function evalTool(deps) {
  return defineTool({
    name: 'pilot_eval',
    description:
      'Evaluate a JavaScript expression in the page (main world, via the DevTools protocol, so strict CSP pages ' +
      'still work) and return its JSON value. Use it for values a DOM snapshot cannot show: framework state, ' +
      'computed sizes, stored tokens. DevTools must not be open on that tab.',
    parameters: {
      type: 'object',
      properties: {
        expression: { type: 'string', description: 'Expression or statement block; the completion value is returned.' },
        tabId: { type: 'number', description: 'Tab to evaluate in (default: active tab).' }
      },
      required: ['expression'],
      additionalProperties: false
    },
    async execute(args, exec) {
      const tabId = requireTab(deps, args)
      const result = await deps.request(
        'page.eval',
        { tabId, expression: args.expression },
        { signal: exec?.signal, timeoutMs: 25000 }
      )
      if (result?.error) fail('PAGE_ERROR', String(result.error))
      return {
        text: `type: ${result?.type ?? 'undefined'}\nvalue: ${result?.json ?? JSON.stringify(result?.value ?? null, null, 2)}`,
        result: result?.value ?? null
      }
    }
  })
}

export function createReadTools(deps) {
  return [readTool(deps), screenshotTool(deps), evalTool(deps)]
}
