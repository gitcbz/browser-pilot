// Repeat a pilot step sequence over many rows — the only case where a script beats tool calls.
//
//   node scripts/repeat-template.mjs plan.json
//
// plan.json:
// {
//   "endpoint": "http://127.0.0.1:39411",
//   "token": "",
//   "tabId": 123,
//   "intervalMs": 80,
//   "steps": [
//     { "method": "input.type", "params": { "tabId": "{{tabId}}", "selector": "#name", "text": "{{name}}", "clear": true } },
//     { "method": "input.pointer", "params": { "tabId": "{{tabId}}", "action": "click", "selector": "#add" } },
//     { "method": "page.wait", "params": { "tabId": "{{tabId}}", "ms": 120 } }
//   ],
//   "rows": [ { "name": "张三" }, { "name": "李四" } ]
// }
//
// Placeholders: {{key}} reads the current row, {{tabId}} reads the plan. Each row runs the steps in
// order and stops the whole run at the first failure. Numbers stay numbers, "true"/"false" become booleans.
import fs from 'node:fs'

const planPath = process.argv[2]
if (!planPath) {
  console.error('usage: node scripts/repeat-template.mjs plan.json')
  process.exit(1)
}

const plan = JSON.parse(fs.readFileSync(planPath, 'utf8'))
const endpoint = plan.endpoint || 'http://127.0.0.1:39411'
const rows = Array.isArray(plan.rows) && plan.rows.length ? plan.rows : [{}]
const intervalMs = Number(plan.intervalMs) || 0

function resolve(value, row) {
  if (typeof value === 'string') {
    if (value === '{{tabId}}') return plan.tabId
    const exact = /^\{\{(\w+)\}\}$/.exec(value)
    if (exact) {
      const raw = row[exact[1]]
      if (typeof raw === 'number' || typeof raw === 'boolean') return raw
      if (raw === 'true') return true
      if (raw === 'false') return false
      if (/^-?\d+(\.\d+)?$/.test(raw ?? '')) return Number(raw)
      return raw
    }
    return value.replace(/\{\{(\w+)\}\}/g, (_match, key) => String(row[key] ?? ''))
  }
  if (Array.isArray(value)) return value.map((item) => resolve(item, row))
  if (value && typeof value === 'object') {
    const out = {}
    for (const [key, item] of Object.entries(value)) out[key] = resolve(item, row)
    return out
  }
  return value
}

async function call(path, body) {
  const headers = { 'content-type': 'application/json' }
  if (plan.token) headers['x-pilot-token'] = plan.token
  const response = await fetch(`${endpoint}${path}`, { method: 'POST', headers, body: JSON.stringify(body) })
  const text = await response.text()
  let json
  try {
    json = JSON.parse(text)
  } catch {
    throw new Error(`HTTP ${response.status}: ${text.slice(0, 300)}`)
  }
  if (!response.ok) throw new Error(`HTTP ${response.status}: ${json?.error?.message || text.slice(0, 300)}`)
  return json
}

const health = await fetch(`${endpoint}/health`).then((r) => r.json())
if (!health.connected) {
  console.error('no browser is connected; run pilot_status / load the extension first')
  process.exit(2)
}

let done = 0
for (const [index, row] of rows.entries()) {
  const steps = plan.steps.map((step) => ({
    method: step.method,
    params: resolve(step.params || {}, row),
    timeoutMs: step.timeoutMs
  }))
  const result = await call('/batch', { steps, intervalMs, stopOnError: true })
  for (const item of result.results) {
    const label = `row ${index + 1}/${rows.length} step ${item.index + 1}/${steps.length} ${item.method}`
    if (item.ok) console.log(`ok   ${label}  ${item.ms}ms`)
    else console.log(`FAIL ${label}  [${item.error?.code}] ${item.error?.message}`)
  }
  if (!result.ok) {
    console.error(`stopped at row ${index + 1}`)
    process.exit(1)
  }
  done += 1
}

console.log(`finished ${done}/${rows.length} row(s)`)
