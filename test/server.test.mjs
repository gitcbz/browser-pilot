// Unit tests for the bridge protocol and the tool surface. No browser needed:
// a fake extension speaks the same JSON frames over a real WebSocket.
import test from 'node:test'
import assert from 'node:assert/strict'
import { PilotServer } from '../dsh-plugin/src/server.js'
import { createTools } from '../dsh-plugin/src/tools/index.js'

const PORT = 39555

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitFor(predicate, timeoutMs = 4000) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return true
    await sleep(20)
  }
  throw new Error('timed out waiting for condition')
}

function makeDeps(server) {
  return {
    server,
    config: { banner: 'DSH正在操作你的浏览器' },
    request: (method, params, options) => server.request(method, params, options),
    saveShot: () => ({ path: 'unused.png' })
  }
}

async function connectFake(port, tabs = [{ tabId: 7, title: 'Fixture', url: 'http://127.0.0.1:39700/', active: true }]) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/pilot`)
  await new Promise((resolve, reject) => {
    ws.onopen = resolve
    ws.onerror = (event) => reject(new Error(`ws error ${event?.message ?? ''}`))
  })
  /** @type {Map<string, (payload: object) => void>} */
  const handlers = new Map()
  ws.onmessage = (event) => {
    const frame = JSON.parse(event.data)
    if (frame.type === 'request') {
      const handler = handlers.get(frame.method)
      if (handler) {
        Promise.resolve()
          .then(() => handler(frame.params))
          .then((result) => ws.send(JSON.stringify({ type: 'reply', id: frame.id, ok: true, result })))
          .catch((error) =>
            ws.send(
              JSON.stringify({
                type: 'reply',
                id: frame.id,
                ok: false,
                error: { code: error.code || 'INTERNAL', message: error.message }
              })
            )
          )
      } else {
        ws.send(
          JSON.stringify({ type: 'reply', id: frame.id, ok: false, error: { code: 'UNSUPPORTED', message: 'nope' } })
        )
      }
    }
  }
  ws.send(
    JSON.stringify({
      type: 'hello',
      protocol: 2,
      extVersion: 'test',
      browser: { name: 'FakeChrome', version: '999' },
      capabilities: ['pointer'],
      tabs,
      overlay: { mode: 'auto', banner: 'DSH正在操作你的浏览器' }
    })
  )
  return { ws, handlers }
}

test('handshake, request/reply, error mapping and disconnect', async (t) => {
  const server = new PilotServer({ port: PORT })
  await server.start()
  t.after(async () => {
    await server.close()
  })

  const { ws, handlers } = await connectFake(PORT)
  await waitFor(() => server.connected)

  assert.equal(server.activeTabId, 7)
  assert.equal(server.hello.browser.name, 'FakeChrome')
  assert.match(server.endpoint, /\/pilot$/)

  handlers.set('page.meta', (params) => ({ title: 'Fixture', url: 'http://x/', tabId: params.tabId }))
  const meta = await server.request('page.meta', { tabId: 7 })
  assert.equal(meta.title, 'Fixture')

  handlers.set('input.pointer', () => {
    const error = new Error('no such element')
    error.code = 'NOT_FOUND'
    throw error
  })
  await assert.rejects(server.request('input.pointer', {}), (error) => {
    assert.equal(error.code, 'NOT_FOUND')
    assert.match(error.message, /no such element/)
    return true
  })

  handlers.set('page.hang', () => new Promise(() => {}))
  await assert.rejects(server.request('page.hang', {}, { timeoutMs: 120 }), (error) => {
    assert.equal(error.code, 'TIMEOUT')
    return true
  })

  ws.close()
  await waitFor(() => !server.connected)
  await assert.rejects(server.request('page.meta', {}), (error) => {
    assert.equal(error.code, 'NOT_CONNECTED')
    return true
  })
})

test('refuses websocket upgrades from a web page origin', async () => {
  const server = new PilotServer({ port: PORT + 1 })
  await server.start()
  try {
    const status = await new Promise((resolve) => {
      const socket = new WebSocket(`ws://127.0.0.1:${PORT + 1}/pilot`, { headers: { Origin: 'https://evil.example' } })
      socket.onopen = () => resolve(101)
      socket.onerror = () => resolve(403)
    })
    assert.equal(status, 403)
  } finally {
    await server.close()
  }
})

test('tool surface is complete and self-describing', async (t) => {
  const server = new PilotServer({ port: PORT + 2 })
  await server.start()
  t.after(async () => {
    await server.close()
  })
  const deps = makeDeps(server)
  const tools = createTools(deps)
  const names = tools.map((tool) => tool.name).sort()
  assert.deepEqual(names, [
    'end_pilot',
    'pilot_batch',
    'pilot_eval',
    'pilot_fine',
    'pilot_key',
    'pilot_navigate',
    'pilot_overlay',
    'pilot_pointer',
    'pilot_read',
    'pilot_screenshot',
    'pilot_scroll',
    'pilot_select',
    'pilot_status',
    'pilot_tabs',
    'pilot_type',
    'pilot_wait',
    'start_pilot'
  ])
  for (const tool of tools) {
    assert.equal(typeof tool.description, 'string')
    assert.ok(tool.description.length > 40, `${tool.name} needs a useful description`)
    assert.equal(tool.parameters?.type, 'object', `${tool.name} parameters must be an object schema`)
    assert.equal(typeof tool.output?.render, 'function')
    assert.equal(typeof tool.execute, 'function')
  }

  const status = await tools.find((tool) => tool.name === 'pilot_status').execute({}, {})
  assert.match(status.text, /connected: no/)
  assert.match(status.text, /bridge: ws:\/\/127\.0\.0\.1:39557\/pilot/)

  const read = tools.find((tool) => tool.name === 'pilot_read')
  await assert.rejects(read.execute({}, {}), (error) => {
    assert.equal(error.code, 'NO_TAB')
    return true
  })
})

test('pilot_batch replays tools in order and stops on failure', async (t) => {
  const server = new PilotServer({ port: PORT + 4 })
  await server.start()
  t.after(async () => {
    await server.close()
  })
  const deps = makeDeps(server)
  const calls = []
  deps.invoke = async (name, args) => {
    calls.push({ name, args })
    if (args.explode) {
      const error = new Error('step failed on purpose')
      error.code = 'PAGE_ERROR'
      throw error
    }
    return { text: `${name} ok` }
  }
  const batch = createTools(deps).find((tool) => tool.name === 'pilot_batch')

  const result = await batch.execute(
    {
      steps: [
        { tool: 'pilot_type', args: { text: 'a' } },
        { tool: 'pilot_pointer', args: { action: 'click' } }
      ],
      intervalMs: 0
    },
    {}
  )
  assert.equal(calls.length, 2)
  assert.match(result.text, /2\/2 step\(s\) ok/)
  assert.equal(result.ok, true)

  calls.length = 0
  const stopped = await batch.execute(
    {
      steps: [
        { tool: 'pilot_type', args: { explode: true } },
        { tool: 'pilot_pointer', args: {} }
      ],
      intervalMs: 0
    },
    {}
  )
  assert.equal(calls.length, 1, 'stopOnError must skip the remaining steps')
  assert.match(stopped.text, /FAIL pilot_type/)
  assert.equal(stopped.ok, false)

  await assert.rejects(batch.execute({ steps: [{ tool: 'pilot_batch', args: {} }] }, {}), (error) => {
    assert.equal(error.code, 'BAD_PARAMS')
    return true
  })
})

test('tool text is rendered through output.render', async (t) => {
  const server = new PilotServer({ port: PORT + 3 })
  await server.start()
  t.after(async () => {
    await server.close()
  })
  const { handlers } = await connectFake(PORT + 3)
  await waitFor(() => server.connected)
  handlers.set('tabs.list', () => ({
    tabs: [
      { tabId: 3, title: 'One', url: 'https://one.example', active: true },
      { tabId: 4, title: 'Two', url: 'https://two.example', active: false }
    ],
    activeTabId: 3
  }))
  const tabsTool = createTools(makeDeps(server)).find((tool) => tool.name === 'pilot_tabs')
  const result = await tabsTool.execute({ action: 'list' }, {})
  const blocks = tabsTool.output.render({ action: 'list' }, result)
  assert.equal(blocks[0].type, 'text')
  assert.match(blocks[0].text, /2 tab\(s\)/)
  assert.match(blocks[0].text, /https:\/\/two\.example/)
})
