# Bridge protocol

Transport: WebSocket, JSON text frames, one extension connection per host process.
Endpoint: `ws://127.0.0.1:39411/pilot` (`host` / `port` from the plugin config). Optional `?token=`.
Upgrade rules: the host refuses non-loopback peers and any request whose `Origin` is not an extension origin
(`chrome-extension://`, `edge-extension://`, `moz-extension://`, `safari-web-extension://`). Requests without an
`Origin` header (local tooling, tests) are accepted; add `token` if you want a second gate.

`PROTOCOL_VERSION = 2`. Version mismatch is reported in `hello`/`welcome` but does not abort the socket.

## Frames

Server → client

```jsonc
{ "type": "welcome", "protocol": 2, "serverVersion": "1.0.0", "sessionId": "uuid" }
{ "type": "ping", "ts": 1730000000000 }
{ "type": "request", "id": "r12", "method": "input.pointer", "params": { }, "timeoutMs": 20000 }
```

Client → server

```jsonc
{ "type": "hello", "protocol": 2, "extVersion": "1.0.0",
  "browser": { "name": "Edge", "version": "157.0.0.0" },
  "capabilities": ["pointer", "drag", "type", "key", "select", "scroll", "read", "screenshot", "eval", "overlay"],
  "tabs": [{ "tabId": 7, "title": "…", "url": "…", "active": true, "windowId": 1 }],
  "overlay": { "mode": "auto", "banner": "DSH正在操作你的浏览器" } }

{ "type": "reply", "id": "r12", "ok": true, "result": { } }
{ "type": "reply", "id": "r12", "ok": false, "error": { "code": "NOT_FOUND", "message": "…", "details": { } } }
{ "type": "event", "event": "page.error", "tabId": 7, "payload": { } }
{ "type": "tabs", "tabs": [ … ] }
{ "type": "pong", "ts": 1730000000000 }
```

Timeouts: the server rejects an unanswered request after `timeoutMs` (default `requestTimeoutMs` = 20000);
the extension also self-replies `TIMEOUT` at `timeoutMs + 1000` so a stuck page handler cannot leak a pending promise.
`ping`/WS ping every 20s; a connection idle for 75s is closed.

Error codes: `NOT_CONNECTED`, `NO_TAB`, `BAD_PARAMS`, `NOT_FOUND`, `TIMEOUT`, `PAGE_ERROR`, `UNSUPPORTED`, `INTERNAL`.
The tool layer prefixes them for the model: `[NOT_FOUND] no element matches #x`.

## Methods (extension implements)

`tabs.list` → `{ tabs, activeTabId }`
`tabs.open { url, active }` → `{ tabId, url }`
`tabs.activate { tabId }` · `tabs.close { tabId }`
`tabs.navigate { tabId, action: "goto"|"back"|"forward"|"reload", url }`

`page.screenshot { tabId, format, quality, keepOverlay }` →
`{ dataUrl, format, width, height, devicePixelRatio, title, url, viewport }`
(activates the tab, suspends the overlay for the capture, restores both afterwards)

`page.eval { tabId, expression }` → `{ value, type, json }` — via `chrome.debugger` →
`Runtime.evaluate` with `allowUnsafeEvalBlockedByCSP: true`, attach/detach per call.

`overlay.configure { scope: "tab"|"all", tabId?, mode?, banner?, idleHideMs? }`
`page.snapshot`, `page.meta`, `page.wait`, `input.*`, `overlay.suspend|resume|state` are forwarded to the content script.

## Local HTTP surface

Same loopback listener as the socket, for scripts that must repeat a step sequence:

| endpoint | body | returns |
| --- | --- | --- |
| `GET /health` | – | the same status JSON as `pilot_status` |
| `POST /call` | `{ "method": "input.pointer", "params": {…}, "timeoutMs": 20000 }` | `{ ok, result }` or `{ ok: false, error }` |
| `POST /batch` | `{ "steps": [{ "method": "…", "params": {…} }], "intervalMs": 60, "stopOnError": true }` | `{ ok, results: [{ index, ok, method, ms, result?, error? }] }` |

When the plugin config sets `token`, send it as the `x-pilot-token` header (or `?token=`). Bodies are capped at 2 MiB
and `intervalMs` at 5000. Batch stops at the first failure unless `stopOnError: false`, so a partial run is visible
in the per-step results rather than silently continuing.

## Content-script methods

Handled by `extension/content/pilot.js` through `chrome.tabs.sendMessage(tabId, { type: "dsh-pilot:req", method, params })`,
answered with `{ ok, result }` or `{ ok: false, error: { code, message } }`. The worker injects `content/pilot.js`
on demand when the tab has no live instance (for example right after the extension reloads).

| method | params | result |
| --- | --- | --- |
| `page.meta` | – | `{ title, url, readyState, viewport:{width,height,dpr}, scroll:{x,y,maxX,maxY} }` |
| `page.snapshot` | `mode, selector, maxChars, includeHidden, limit` | `{ mode, page, text, truncated }` |
| `page.wait` | `selector, ms, visible` | `{ found, waitedMs }` |
| `input.pointer` | `action, x, y, toX, toY, selector, ref, button, steps, durationMs` | `{ action, point, target, moved, dropped?, navigated?, focus? }` |
| `input.type` | `text, selector, ref, clear, submit, delayMs` | `{ field, value, submitted }` |
| `input.key` | `key, modifiers[]` | `{ submitted }` |
| `input.select` | `selector, ref, value, label, index` | `{ value, label }` |
| `input.scroll` | `dy, dx, x, y, selector, gesture, times` | `{ scrolled:{dy,dx}, scroll:{y,maxY,scroller} }` |
| `input.fine` | `action: "path"\|"clicks"\|"text"\|"cursor"`, plus `agent` and the action's fields | see below |
| `overlay.configure` | `mode, banner, idleHideMs` | `{ mode, banner, idleHideMs, visible }` |
| `overlay.suspend` / `overlay.resume` | – | `{ suspended }` |
| `overlay.state` | – | settings + cursor position |
| `page.ping` | – | `{ installed: true, url }` |

Coordinates are viewport CSS pixels. `selector` / `ref` always win over `x,y`; refs are `data-dsh-ref` attributes
(`e1`, `e2`, …) assigned by `page.snapshot` and valid while that element stays in the DOM.

## `input.fine`

`agent` (default `"main"`) selects which virtual cursor performs the operation. Every agent id keeps its own arrow
position and color in the page. The Host derives it from the calling DSH agent's session id, so a subagent gets its own
number automatically: `#1` for the main agent, `#2` for the first subagent, and so on; the same call carries `color`
and `label` so the page can draw the arrow without a separate spawn step.

| `action` | params | result |
| --- | --- | --- |
| `path` | `points[{x,y,durationMs?,pauseMs?,jitter?}], jitter, stepMs, durationMs, pauseMs, approachMs, holdBeforeMs, holdAfterMs, clickOnRelease` | `{ agent, points, jitter, trail[], from, to, target }` |
| `clicks` | `count, intervalMs, jitter, button, x/y or selector/ref` | `{ agent, count, intervalMs, clicks[{index,x,y}], target, focus }` |
| `text` | `text, charDelayMs, clear, submit, x/y or selector/ref` | `{ agent, chars, typed[], value, field, submitted }` |
| `cursor` | `mode: "spawn"\|"list"\|"close", color, label, x, y` | spawn → `{ agent, color, label, x, y, total }`; list → `{ cursors[] }`; close → `{ closed, remaining[] }` |

`path` presses at `points[0]`, glides through each point with `easeInOut` plus a decaying sinusoidal sway, emits a
`pointermove`/`mousemove` sample every `stepMs`, honours per-point `durationMs` / `pauseMs` / `jitter`, then releases at
the last point. `text` decodes `\n \r \t \b \f \v \0 \xNN \uNNNN` and applies the real editing behaviour
(Backspace deletes a character, Tab moves focus, Enter submits a form or inserts a newline in a textarea).

## Gesture semantics

`click` fires `pointerover, pointerenter, mouseover, mouseenter, mousemove, pointerdown, mousedown, focus,
pointerup, mouseup, click`. `dblclick` repeats the press with `detail 1` then `detail 2` and finishes with `dblclick`.
`rightclick` uses button 2 and appends `contextmenu`. `drag` presses at the start point, sends `steps` interpolated
`pointermove`/`mousemove` events with `buttons: 1`, then releases at `to`.

Because those events are synthetic, `event.isTrusted` is `false`; selectors that require trusted input must go
through `pilot_eval`/`pilot_type` instead. `document.execCommand("insertText")` is tried first for typing, with a
native value-setter fallback plus `InputEvent` for controlled React inputs.
