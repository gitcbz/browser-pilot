// DSH Browser Pilot — page agent.
//
// Owns three things inside a page:
//  1. the virtual arrow cursor (a DOM overlay, never the OS pointer),
//  2. the wavy colored frame + "DSH正在操作你的浏览器" banner shown while the agent works,
//  3. DOM-level gestures: move / click / double-click / drag / type / key / select / scroll,
//     plus page snapshots for the model.
//
// Everything here is plain DOM. Synthetic events are untrusted by definition; sites that
// inspect event.isTrusted will ignore them, which is the price of not touching the real mouse.
(() => {
  if (window.__dshPilotInstalled) return
  window.__dshPilotInstalled = true

  // Traced from the reference cursor: wide blade, short tail, tip at the top-left of the box.
  const ARROW_PATH='M1 1 Q1.4 .3 3.2 1 L16.1 5.5 Q23 8.5 23 9.6 Q23 10.8 16 12.6 Q13.5 13.3 12.9 15.2 L10.3 22.6 Q9.5 24 8.4 22.1 Q5.8 15.6 4.2 11.4 L1 3.7 Q.4 2 1 1 Z'
  const ARROW_WIDTH = 24
  const ARROW_HEIGHT = 24

  const REF_ATTR = 'data-dsh-ref'
  const DEFAULT_BANNER = 'DSH正在操作你的浏览器'
  const MAX_REFS = 4000

  const settings = { mode: 'auto', banner: DEFAULT_BANNER, idleHideMs: 3500 }
  // Every agent gets its own arrow: id -> { x, y, color, label }.
  const CURSOR_COLORS = ['#6366f1', '#ec4899', '#f59e0b', '#10b981', '#06b6d4', '#8b5cf6', '#ef4444', '#84cc16']
  const cursors = new Map()

  function cursorState(id = 'main') {
    const key = String(id || 'main')
    let state = cursors.get(key)
    if (!state) {
      state = {
        id: key,
        x: Math.round(window.innerWidth / 2),
        y: Math.round(window.innerHeight / 2),
        color: key === 'main' ? CURSOR_COLORS[0] : CURSOR_COLORS[cursors.size % CURSOR_COLORS.length],
        label: key === 'main' ? '' : key
      }
      cursors.set(key, state)
    }
    return state
  }
  const refs = new Map()
  let refSeq = 0
  let overlay = null
  let hideTimer = 0
  let pinned=false
  let pinRevision=0
  const prefersReduced = window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches ?? false

  // ---------------------------------------------------------------- small helpers

  const clamp = (value, lo, hi) => Math.max(lo, Math.min(hi, value))
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  const randomBetween = (min, max) => min + Math.random() * (max - min)
  const easeInOut = (t) => (t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2)

  function withAlpha(color, alpha) {
    const hex = String(color || '').replace('#', '')
    if (hex.length !== 6) return `rgba(99, 102, 241, ${alpha})`
    const r = parseInt(hex.slice(0, 2), 16)
    const g = parseInt(hex.slice(2, 4), 16)
    const b = parseInt(hex.slice(4, 6), 16)
    return `rgba(${r}, ${g}, ${b}, ${alpha})`
  }

  /** Blend two hex colors; t=0 returns a, t=1 returns b. */
  function mixHex(a, b, t) {
    const pa = String(a || '#000000').replace('#', '')
    const pb = String(b || '#000000').replace('#', '')
    if (pa.length !== 6 || pb.length !== 6) return a
    const channel = (index) => {
      const va = parseInt(pa.slice(index, index + 2), 16)
      const vb = parseInt(pb.slice(index, index + 2), 16)
      return Math.round(va + (vb - va) * t)
        .toString(16)
        .padStart(2, '0')
    }
    return `#${channel(0)}${channel(2)}${channel(4)}`
  }

  function pageError(code, message) {
    const error = new Error(message)
    error.code = code
    return error
  }

  function pageMeta() {
    const doc = document.documentElement
    return {
      title: document.title || '',
      url: location.href,
      readyState: document.readyState,
      viewport: { width: window.innerWidth, height: window.innerHeight, dpr: window.devicePixelRatio || 1 },
      scroll: {
        x: Math.round(window.scrollX),
        y: Math.round(window.scrollY),
        maxY: Math.max(0, Math.round((doc?.scrollHeight ?? 0) - window.innerHeight)),
        maxX: Math.max(0, Math.round((doc?.scrollWidth ?? 0) - window.innerWidth))
      },
      isTopFrame: window.top === window.self
    }
  }

  function isVisible(el) {
    if (!(el instanceof Element)) return false
    const rect = el.getBoundingClientRect()
    if (rect.width < 2 || rect.height < 2) return false
    const style = getComputedStyle(el)
    if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) < 0.05) return false
    return true
  }

  function accessibleName(el) {
    if (!el?.getAttribute) return ''
    const aria = el.getAttribute('aria-label')
    if (aria?.trim()) return aria.trim()
    const labelledBy = el.getAttribute('aria-labelledby')
    if (labelledBy) {
      const text = labelledBy
        .split(/\s+/)
        .map((id) => document.getElementById(id)?.innerText || '')
        .join(' ')
        .trim()
      if (text) return text
    }
    if (el.id) {
      try {
        const label = document.querySelector(`label[for="${CSS.escape(el.id)}"]`)
        if (label?.innerText?.trim()) return label.innerText.trim()
      } catch {
        /* invalid id selector */
      }
    }
    const wrapping = el.closest?.('label')
    if (wrapping?.innerText?.trim()) return wrapping.innerText.trim()
    if (el.tagName === 'IMG' || el.tagName === 'AREA') return (el.getAttribute('alt') || '').trim()
    const text = (el.innerText || el.textContent || '').trim()
    if (text) return text.replace(/\s+/g, ' ').slice(0, 120)
    return (el.getAttribute('placeholder') || el.getAttribute('title') || el.getAttribute('value') || '').trim()
  }

  function describeElement(el) {
    if (!el) return null
    const rect = el.getBoundingClientRect()
    const tag = el.tagName ? el.tagName.toLowerCase() : '#text'
    let href = null
    const rawHref = el.getAttribute?.('href')
    if (rawHref) {
      try {
        href = new URL(rawHref, location.href).href
      } catch {
        href = rawHref
      }
    }
    return {
      ref: el.getAttribute?.(REF_ATTR) || null,
      tag,
      role: el.getAttribute?.('role') || null,
      name: accessibleName(el).slice(0, 120),
      text: (el.innerText || el.value || '').trim().replace(/\s+/g, ' ').slice(0, 100),
      placeholder: el.getAttribute?.('placeholder') || null,
      href,
      disabled: Boolean(el.disabled),
      box: {
        x: Math.round(rect.left),
        y: Math.round(rect.top),
        width: Math.round(rect.width),
        height: Math.round(rect.height)
      }
    }
  }

  function elementFor({ selector, ref } = {}) {
    const wanted = ref || selector
    if (!wanted) return null
    const key = String(wanted).replace(/^@/, '')
    if (refs.has(key) && refs.get(key)?.isConnected) return refs.get(key)
    if (/^e\d+$/.test(key)) return null
    try {
      return document.querySelector(key)
    } catch {
      return null
    }
  }

  async function resolvePoint(params = {}) {
    const el = elementFor(params)
    if (el) {
      let rect = el.getBoundingClientRect()
      const offscreen =
        rect.top < 0 || rect.left < 0 || rect.bottom > window.innerHeight || rect.right > window.innerWidth
      if (offscreen) {
        el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' })
        await sleep(90)
        rect = el.getBoundingClientRect()
      }
      return {
        x: clamp(rect.left + rect.width / 2, 1, window.innerWidth - 1),
        y: clamp(rect.top + rect.height / 2, 1, window.innerHeight - 1),
        el,
        target: describeElement(el)
      }
    }
    if (Number.isFinite(params.x) && Number.isFinite(params.y)) {
      const x = clamp(params.x, 0, window.innerWidth - 1)
      const y = clamp(params.y, 0, window.innerHeight - 1)
      const hit = document.elementFromPoint(x, y)
      const target = hit && hit !== document.documentElement ? hit : document.body
      return { x, y, el: target, target: describeElement(target) }
    }
    if (params.selector || params.ref) {
      throw pageError('NOT_FOUND', `no element matches ${params.selector || params.ref}`)
    }
    const state = cursorState(params.agent)
    const hit = document.elementFromPoint(state.x, state.y)
    const target = hit && hit !== document.documentElement ? hit : document.body
    return { x: state.x, y: state.y, el: target, target: describeElement(target) }
  }

  // ---------------------------------------------------------------- the overlay

  const TEMPLATE = `
<style>
  :host { all: initial; }
  .wrap {
    position: fixed; inset: 0; pointer-events: none; opacity: 0;
    transition: opacity .26s ease;
    font: 500 13px/1.4 -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei", sans-serif;
    color: #f8fafc;
  }
  .wrap[data-state="active"] { opacity: 1 }
  /* Light that lives on the frame and dissolves inward: four edge strips, each filled with a
     travelling color ramp and masked by a linear fade from the border towards the page. */
  .glow { position: absolute; inset: 0; overflow: hidden; }
  .edge { position: absolute; opacity: .42; filter: blur(9px) saturate(1.65); }
  .edge-x { left: 0; right: 0; height: 66px;
    background-image: linear-gradient(90deg,
      #22d3ee, #6366f1 18%, #a855f7 34%, #ec4899 50%, #f59e0b 66%, #34d399 84%, #22d3ee);
    background-size: 260% 100%;
    animation: flow-x 9s linear infinite; }
  .edge-y { top: 0; bottom: 0; width: 66px;
    background-image: linear-gradient(180deg,
      #34d399, #22d3ee 18%, #6366f1 34%, #a855f7 50%, #ec4899 66%, #f59e0b 84%, #34d399);
    background-size: 100% 260%;
    animation: flow-y 12s linear infinite; }
  .edge.top { top: 0;
    -webkit-mask: linear-gradient(to bottom, rgba(0,0,0,.95), rgba(0,0,0,.35) 42%, rgba(0,0,0,0));
    mask: linear-gradient(to bottom, rgba(0,0,0,.95), rgba(0,0,0,.35) 42%, rgba(0,0,0,0)); }
  .edge.bottom { bottom: 0;
    -webkit-mask: linear-gradient(to top, rgba(0,0,0,.95), rgba(0,0,0,.35) 42%, rgba(0,0,0,0));
    mask: linear-gradient(to top, rgba(0,0,0,.95), rgba(0,0,0,.35) 42%, rgba(0,0,0,0)); }
  .edge.left { left: 0;
    -webkit-mask: linear-gradient(to right, rgba(0,0,0,.95), rgba(0,0,0,.35) 42%, rgba(0,0,0,0));
    mask: linear-gradient(to right, rgba(0,0,0,.95), rgba(0,0,0,.35) 42%, rgba(0,0,0,0)); }
  .edge.right { right: 0;
    -webkit-mask: linear-gradient(to left, rgba(0,0,0,.95), rgba(0,0,0,.35) 42%, rgba(0,0,0,0));
    mask: linear-gradient(to left, rgba(0,0,0,.95), rgba(0,0,0,.35) 42%, rgba(0,0,0,0)); }
  @keyframes flow-x { from { background-position: 0% 0 } to { background-position: 260% 0 } }
  @keyframes flow-y { from { background-position: 0 0% } to { background-position: 0 260% } }
  /* One hairline of the same light keeps the frame readable on busy pages. */
  .rim {
    position: absolute; inset: 0; box-sizing: border-box; border-radius: 3px; padding: 1.4px;
    background: conic-gradient(from var(--glow-angle, 0deg),
      #22d3ee, #6366f1 16%, #a855f7 32%, #ec4899 48%, #f59e0b 64%, #34d399 80%, #22d3ee 100%);
    -webkit-mask: linear-gradient(#000 0 0) content-box, linear-gradient(#000 0 0);
    -webkit-mask-composite: xor;
    mask: linear-gradient(#000 0 0) content-box, linear-gradient(#000 0 0);
    mask-composite: exclude;
    opacity: .3; filter: blur(.4px);
    animation: glow-spin 16s linear infinite;
  }
  @property --glow-angle { syntax: '<angle>'; inherits: false; initial-value: 0deg; }
  @keyframes glow-spin { to { --glow-angle: 360deg } }

  .banner {
    position: absolute; top: 14px; left: 50%; display: flex; align-items: center; gap: 9px;
    min-width: 248px; justify-content: center; padding: 9px 17px 10px 13px; border-radius: 999px;
    white-space: nowrap; overflow: hidden; isolation: isolate;
    background: linear-gradient(105deg, rgba(14,165,233,.94), rgba(99,102,241,.94) 45%, rgba(236,72,153,.94));
    box-shadow: 0 14px 42px rgba(56, 189, 248, .34), 0 3px 12px rgba(15, 23, 42, .42),
                inset 0 0 0 1px rgba(255, 255, 255, .34), inset 0 -1px 0 rgba(15, 23, 42, .2);
    backdrop-filter: blur(16px) saturate(1.35);
    transform: translate(-50%, -190%); transition: transform .38s cubic-bezier(.2, .9, .2, 1.08);
    text-shadow: 0 1px 2px rgba(2, 6, 23, .4); font-weight: 650; letter-spacing: .15px;
  }
  .banner::after { content: ""; position: absolute; inset: 0; z-index: -1; opacity: .42;
    background: linear-gradient(110deg, transparent 18%, rgba(255,255,255,.7) 47%, transparent 72%);
    transform: translateX(-120%); animation: banner-shimmer 3.8s ease-in-out infinite;
  }
  .wrap[data-state="active"] .banner { transform: translate(-50%, 0) }
  @keyframes banner-shimmer { 0%, 38% { transform: translateX(-120%) } 72%, 100% { transform: translateX(120%) } }
  .brand { display: inline-flex; align-items: center; justify-content: center; width: 23px; height: 23px;
    border-radius: 8px; background: rgba(255,255,255,.2); border: 1px solid rgba(255,255,255,.34);
    font-size: 10px; letter-spacing: .6px; font-weight: 800; }
  .activity { margin-left: 3px; padding-left: 9px; border-left: 1px solid rgba(255,255,255,.32);
    font-size: 11px; opacity: .82; font-weight: 500; }
  .live-badge { position: absolute; top: 16px; right: 18px; display: flex; gap: 6px; align-items: center;
    padding: 5px 9px; border-radius: 999px; color: rgba(255,255,255,.9); font-size: 10px; letter-spacing: .55px;
    background: rgba(15,23,42,.28); border: 1px solid rgba(255,255,255,.2); backdrop-filter: blur(10px);
    opacity: 0; transform: translateY(-10px); transition: opacity .3s ease, transform .3s ease; }
  .wrap[data-state="active"] .live-badge { opacity: 1; transform: translateY(0) }
  .live-badge i { width: 6px; height: 6px; border-radius: 50%; background: #86efac; box-shadow: 0 0 10px #86efac; }
  .dot {
    width: 7px; height: 7px; flex: 0 0 auto; border-radius: 50%; background: #fff;
    box-shadow: 0 0 0 0 rgba(255, 255, 255, .9); animation: dot-pulse 1.5s ease-out infinite;
  }
  @keyframes dot-pulse {
    0% { box-shadow: 0 0 0 0 rgba(255, 255, 255, .85) }
    70% { box-shadow: 0 0 0 7px rgba(255, 255, 255, 0) }
    100% { box-shadow: 0 0 0 0 rgba(255, 255, 255, 0) }
  }

  .cursors, .ripples { position: absolute; inset: 0; }
  .cursors { pointer-events: none; }
  .ripples { pointer-events: none; }
  .cursor {
    position: absolute; left: 0; top: 0; width: 24px; height: 24px;
    transform: translate3d(0, 0, 0); will-change: transform;
    filter: drop-shadow(0 5px 12px rgba(2, 6, 23, .5));
    transition: opacity .25s ease;
  }
  .cursor svg { display: block; width: 24px; height: 24px; overflow: visible; }
  .cursor .core-glow { opacity: .55; filter: blur(1.6px); }
  .cursor.press svg { animation: press .24s ease; }
  @keyframes press {
    0% { transform: scale(1) } 38% { transform: scale(.8) } 100% { transform: scale(1) }
  }
  .cursor .halo {
    position: absolute; left: -9px; top: -9px; width: 40px; height: 40px; border-radius: 50%;
    background: radial-gradient(circle, var(--halo, rgba(129, 140, 248, .35)), transparent 68%);
    opacity: .9;
  }
  .cursor .tag {
    position: absolute; left: 16px; top: -16px; padding: 1px 7px; border-radius: 999px;
    font-size: 10px; font-weight: 700; letter-spacing: .3px; color: #fff; white-space: nowrap;
    box-shadow: 0 3px 10px rgba(2, 6, 23, .35);
  }

  .ripple {
    position: absolute; width: 46px; height: 46px; margin: -23px 0 0 -23px;
    border-radius: 50%; border: 2px solid rgba(165, 180, 252, .95); opacity: 0;
    box-shadow: 0 0 20px rgba(167, 139, 250, .85), inset 0 0 12px rgba(96, 165, 250, .55);
  }
  .ripple.go { animation: ripple .55s ease-out; }
  @keyframes ripple {
    from { opacity: .95; transform: scale(.22) }
    to { opacity: 0; transform: scale(1.4) }
  }
  @media (prefers-reduced-motion: reduce) {
    .edge, .rim, .banner, .dot, .cursor { animation: none !important; }
  }
</style>
<div class="wrap" data-state="hidden">
  <div class="glow">
    <i class="edge edge-x top"></i>
    <i class="edge edge-x bottom"></i>
    <i class="edge edge-y left"></i>
    <i class="edge edge-y right"></i>
    <i class="rim"></i>
  </div>
  <div class="banner"><span class="brand">DSH</span><span class="dot"></span><span class="label"></span><span class="activity">操作中</span></div>
  <div class="live-badge"><i></i><span>LIVE</span></div>
  <div class="cursors"></div>
  <div class="ripples"></div>
</div>`

  class Overlay {
    constructor() {
      const parent = document.documentElement || document.body
      this.host = document.createElement('dsh-pilot-overlay')
      this.host.setAttribute('data-dsh-pilot', '')
      this.host.style.cssText =
        'all:initial;position:fixed;inset:0;z-index:2147483647;pointer-events:none;display:block;'
      this.root = this.host.attachShadow({ mode: 'open' })
      this.root.innerHTML = TEMPLATE
      parent.appendChild(this.host)
      this.wrap = this.root.querySelector('.wrap')
      this.cursorLayer = this.root.querySelector('.cursors')
      this.rippleLayer = this.root.querySelector('.ripples')
      this.cursorEls = new Map()
      this.labelEl = this.root.querySelector('.banner .label')
      this.activityEl = this.root.querySelector('.banner .activity')
      this.setBanner(settings.banner)
      // Arrows appear on demand: the host sends the subagent index with each call.
      this.suspended = false
    }

    setBanner(text) {
      this.labelEl.textContent = text || DEFAULT_BANNER
    }

    setActivity(text) {
      if (this.activityEl) this.activityEl.textContent = text || '操作中'
    }

    show() {
      if (this.suspended) return
      this.wrap.dataset.state = 'active'
    }

    hide() {
      this.wrap.dataset.state = 'hidden'
    }

    suspend() {
      if(pinned) return
      this.suspended = true
      this.host.style.display = 'none'
    }

    resume() {
      this.suspended = false
      this.host.style.display = 'block'
      if (pinned || settings.mode === 'on') this.show()
      else if (Date.now() - lastActionAt < settings.idleHideMs) this.show()
    }

    /**
     * Build the arrow: the reference silhouette (dark body, light edge) with a colored glow
     * burning inside it, so each agent's pointer is identifiable at a glance.
     */
    buildArrow(id, color) {
      const ns = 'http://www.w3.org/2000/svg'
      const svg = document.createElementNS(ns, 'svg')
      svg.setAttribute('viewBox', '0 0 ' + ARROW_WIDTH + ' ' + ARROW_HEIGHT)
      const defs = document.createElementNS(ns, 'defs')
      const gradient = document.createElementNS(ns, 'radialGradient')
      const gradientId = `dsh-core-${id.replace(/[^\w-]/g, '')}`
      gradient.setAttribute('id', gradientId)
      // Centred on the arrow body, not the tip: the colour has to fill the whole blade.
      gradient.setAttribute('cx', '0.42')
      gradient.setAttribute('cy', '0.5')
      gradient.setAttribute('r', '0.78')
      const stops = [
        [0, mixHex(color, '#ffffff', 0.32), 1],
        [0.24, color, 0.98],
        [0.56, mixHex(color, '#0b1220', .48), 1],
        [0.82, '#0b1220', 1],
        [1, '#0b1220', 0.95]
      ]
      for (const [offset, stopColor, opacity] of stops) {
        const stop = document.createElementNS(ns, 'stop')
        stop.setAttribute('offset', String(offset))
        stop.setAttribute('stop-color', stopColor)
        stop.setAttribute('stop-opacity', String(opacity))
        gradient.appendChild(stop)
      }
      defs.appendChild(gradient)
      svg.appendChild(defs)

      // A blurred copy of the same silhouette carries the colour glow inside the body.
      const glow = document.createElementNS(ns, 'path')
      glow.setAttribute('class', 'core-glow')
      glow.setAttribute('d', ARROW_PATH)
      glow.setAttribute('fill', '#0c1020')
      svg.appendChild(glow)

      const path = document.createElementNS(ns, 'path')
      path.setAttribute('d', ARROW_PATH)
      path.setAttribute('fill', `url(#${gradientId})`)
      path.setAttribute('stroke', 'rgba(255,255,255,0.92)')
      path.setAttribute('stroke-width', '.65')
      path.setAttribute('stroke-linejoin', 'round')
      svg.appendChild(path)
      return svg
    }

    /** Create or refresh one agent's arrow. Each arrow carries its own color and label. */
    ensureCursor(id, state = cursorState(id)) {
      let el = this.cursorEls.get(id)
      if (el && el.isConnected) {
        const tag = el.querySelector('.tag')
        if (tag) {
          tag.textContent = state.label || ''
          tag.style.background = state.color
          tag.style.display = state.label ? 'block' : 'none'
        }
        if (el.dataset.color !== state.color) {
          el.dataset.color = state.color
          el.style.setProperty('--c', state.color)
          el.style.setProperty('--halo', withAlpha(state.color, 0.36))
          const old = el.querySelector('svg')
          if (old) old.replaceWith(this.buildArrow(id, state.color))
        }
        return el
      }
      el = document.createElement('div')
      el.className = 'cursor'
      el.dataset.agent = id
      el.dataset.color = state.color
      el.style.setProperty('--c', state.color)
      el.style.setProperty('--halo', withAlpha(state.color, 0.36))

      const halo = document.createElement('span')
      halo.className = 'halo'

      const tag = document.createElement('span')
      tag.className = 'tag'
      tag.textContent = state.label || ''
      tag.style.background = state.color
      tag.style.display = state.label ? 'block' : 'none'

      el.append(halo, this.buildArrow(id, state.color), tag)
      this.cursorLayer.appendChild(el)
      this.cursorEls.set(id, el)
      return el
    }

    /** Adopt a color/label sent by the host (subagent index) before drawing the arrow. */
    styleCursor(id, params = {}) {
      const state = cursorState(id)
      if (typeof params.color === 'string' && /^#[0-9a-fA-F]{6}$/.test(params.color)) state.color = params.color
      if (params.label !== undefined) state.label = String(params.label || '').slice(0, 24)
      return state
    }

    place(id, x, y) {
      const state = cursorState(id)
      const el = this.ensureCursor(id, state)
      el.style.transform = `translate3d(${Math.round(x) - 1}px, ${Math.round(y) - 1}px, 0)`
    }

    press(id) {
      const el = this.ensureCursor(id)
      el.classList.remove('press')
      // reflow so the animation restarts on rapid clicks
      void el.offsetWidth
      el.classList.add('press')
      setTimeout(() => el.classList.remove('press'), 260)
    }

    ripple(id, x, y) {
      const state = cursorState(id)
      const el = document.createElement('div')
      el.className = 'ripple'
      el.style.left = `${Math.round(x)}px`
      el.style.top = `${Math.round(y)}px`
      el.style.borderColor = withAlpha(state.color, 0.95)
      el.style.boxShadow = `0 0 20px ${withAlpha(state.color, 0.8)}, inset 0 0 12px ${withAlpha(state.color, 0.5)}`
      this.rippleLayer.appendChild(el)
      void el.offsetWidth
      el.classList.add('go')
      setTimeout(() => el.remove(), 700)
    }

    removeCursor(id) {
      const el = this.cursorEls.get(id)
      if (el) el.remove()
      this.cursorEls.delete(id)
    }

    destroy() {
      this.host.remove()
    }
  }

  function ensureOverlay() {
    if (!overlay || !overlay.host.isConnected) overlay = new Overlay()
    return overlay
  }

  let lastActionAt = Date.now()

  function activate(activity) {
    lastActionAt = Date.now()
    const view = ensureOverlay()
    if (activity) view.setActivity(activity)
    if (pinned || settings.mode !== 'off') view.show()
    clearTimeout(hideTimer)
    hideTimer = setTimeout(() => {
      if (!pinned && settings.mode !== 'on') overlay?.hide()
    }, clamp(settings.idleHideMs, 300, 60000))
  }

  async function moveCursorTo(agent, x, y, { durationMs = 320 } = {}) {
    const view = ensureOverlay()
    const state = cursorState(agent)
    const from = { x: state.x, y: state.y }
    const distance = Math.hypot(x - from.x, y - from.y)
    // requestAnimationFrame is frozen in a hidden or minimised tab, so animate on timers and
    // never animate at all when the page is not visible: the action must still complete.
    const visible = document.visibilityState !== 'hidden'
    const duration = prefersReduced || !visible ? 0 : clamp(distance < 3 ? 0 : durationMs, 0, 2000)
    if (!duration) {
      state.x = x
      state.y = y
      view.place(agent, x, y)
      return
    }
    const started = Date.now()
    await new Promise((resolve) => {
      const step = () => {
        const t = Math.min(1, (Date.now() - started) / duration)
        const eased = easeInOut(t)
        state.x = from.x + (x - from.x) * eased
        state.y = from.y + (y - from.y) * eased
        view.place(agent, state.x, state.y)
        if (t < 1) setTimeout(step, 16)
        else resolve()
      }
      step()
    })
    state.x = x
    state.y = y
    view.place(agent, x, y)
  }

  // ---------------------------------------------------------------- DOM events

  const MODIFIERS = ['ctrlKey', 'shiftKey', 'altKey', 'metaKey']

  function modifierState(modifiers = []) {
    return {
      ctrlKey: modifiers.includes('ctrl'),
      shiftKey: modifiers.includes('shift'),
      altKey: modifiers.includes('alt'),
      metaKey: modifiers.includes('meta')
    }
  }

  function fireMouse(el, type, x, y, { button = 0, buttons = 0, detail = 1, modifiers = [] } = {}) {
    const base = {
      bubbles: true,
      cancelable: true,
      composed: true,
      view: window,
      clientX: x,
      clientY: y,
      screenX: x + window.screenX,
      screenY: y + window.screenY,
      button,
      buttons,
      detail,
      ...modifierState(modifiers)
    }
    let event
    if (type.startsWith('pointer')) {
      event = new PointerEvent(type, {
        ...base,
        pointerId: 1,
        pointerType: 'mouse',
        isPrimary: true,
        width: 1,
        height: 1,
        pressure: type === 'pointerdown' ? 0.5 : 0
      })
    } else if (type === 'wheel') {
      event = new WheelEvent('wheel', base)
    } else {
      event = new MouseEvent(type, base)
    }
    el.dispatchEvent(event)
    return event
  }

  function firePointerEnter(el, x, y) {
    // non-bubbling enter events keep hover-only UIs honest
    for (const type of ['pointerover', 'pointerenter', 'mouseover', 'mouseenter']) {
      const event = new (type.startsWith('pointer') ? PointerEvent : MouseEvent)(type, {
        bubbles: type.endsWith('over'),
        cancelable: type === 'mouseover' || type === 'pointerover',
        composed: true,
        view: window,
        clientX: x,
        clientY: y,
        pointerId: 1,
        pointerType: 'mouse',
        isPrimary: true
      })
      el.dispatchEvent(event)
    }
  }

  function focusElement(el) {
    if (!(el instanceof HTMLElement)) return
    try {
      el.focus({ preventScroll: true })
    } catch {
      /* some elements refuse focus */
    }
  }

  async function press(el, x, y, { button = 'left', detail = 1, modifiers = [], agent = 'main' } = {}) {
    const buttonIndex = button === 'right' ? 2 : button === 'middle' ? 1 : 0
    const buttonsDown = button === 'right' ? 2 : button === 'middle' ? 4 : 1
    firePointerEnter(el, x, y)
    fireMouse(el, 'mousemove', x, y, { button: buttonIndex, buttons: 0, detail, modifiers })
    fireMouse(el, 'pointerdown', x, y, { button: buttonIndex, buttons: buttonsDown, detail, modifiers })
    fireMouse(el, 'mousedown', x, y, { button: buttonIndex, buttons: buttonsDown, detail, modifiers })
    const view = ensureOverlay()
    view.press(agent)
    if (button === 'left') focusElement(el)
    await sleep(18)
    fireMouse(el, 'pointerup', x, y, { button: buttonIndex, buttons: 0, detail, modifiers })
    fireMouse(el, 'mouseup', x, y, { button: buttonIndex, buttons: 0, detail, modifiers })
    fireMouse(el, 'click', x, y, { button: buttonIndex, buttons: 0, detail, modifiers })
    if (button === 'right') fireMouse(el, 'contextmenu', x, y, { button: buttonIndex, buttons: 0, detail, modifiers })
    view.ripple(agent, x, y)
  }

  function elementAt(x, y) {
    const hit = document.elementFromPoint(x, y)
    return hit && hit !== document.documentElement ? hit : document.body
  }

  async function pointerAction(params) {
    const action = params.action
    const agent = params.agent || 'main'
    ensureOverlay().styleCursor(agent, params)
    const state = cursorState(agent)
    const point = await resolvePoint(params)
    activate()
    const from = { x: state.x, y: state.y }
    await moveCursorTo(agent, point.x, point.y, { durationMs: params.durationMs ?? 320 })
    let target = elementAt(point.x, point.y)
    if (!target) target = point.el || document.body
    const before = location.href
    const result = {
      action,
      agent,
      point: { x: Math.round(point.x), y: Math.round(point.y) },
      target: describeElement(target),
      moved: { from: { x: Math.round(from.x), y: Math.round(from.y) } }
    }

    if (action === 'move') {
      firePointerEnter(target, point.x, point.y)
      fireMouse(target, 'mousemove', point.x, point.y)
      return result
    }

    if (action === 'drag') {
      const toX = clamp(Number(params.toX) || 0, 0, window.innerWidth - 1)
      const toY = clamp(Number(params.toY) || 0, 0, window.innerHeight - 1)
      firePointerEnter(target, point.x, point.y)
      fireMouse(target, 'pointerdown', point.x, point.y, { buttons: 1, detail: 1 })
      fireMouse(target, 'mousedown', point.x, point.y, { buttons: 1, detail: 1 })
      // A hidden tab throttles timers, so a long drag would outlast the tool timeout.
      const steps = document.visibilityState === 'hidden' ? 2 : clamp(Number(params.steps) || 14, 4, 60)
      for (let i = 1; i <= steps; i += 1) {
        const x = point.x + ((toX - point.x) * i) / steps
        const y = point.y + ((toY - point.y) * i) / steps
        state.x = x
        state.y = y
        ensureOverlay().place(agent, x, y)
        fireMouse(target, 'pointermove', x, y, { buttons: 1 })
        fireMouse(target, 'mousemove', x, y, { buttons: 1 })
        await sleep(12)
      }
      fireMouse(target, 'pointerup', toX, toY, { buttons: 0 })
      fireMouse(target, 'mouseup', toX, toY, { buttons: 0 })
      fireMouse(target, 'click', toX, toY, { buttons: 0 })
      ensureOverlay().ripple(agent, toX, toY)
      result.dropped = { x: Math.round(toX), y: Math.round(toY) }
    } else if (action === 'dblclick') {
      await press(target, point.x, point.y, { detail: 1, agent })
      await sleep(60)
      await press(target, point.x, point.y, { detail: 2, agent })
      fireMouse(target, 'dblclick', point.x, point.y, { detail: 2 })
    } else if (action === 'rightclick') {
      await press(target, point.x, point.y, { button: 'right', agent })
    } else {
      await press(target, point.x, point.y, { agent })
    }

    await sleep(60)
    if (location.href !== before) result.navigated = location.href
    const active = document.activeElement
    if (active && active !== document.body) {
      result.focus = `${active.tagName?.toLowerCase() || ''}${active.id ? `#${active.id}` : ''}`
    }
    return result
  }

  // ---------------------------------------------------------------- keyboard & typing

  const KEY_CODES = {
    Enter: { code: 'Enter', keyCode: 13, text: '\r' },
    Tab: { code: 'Tab', keyCode: 9 },
    Escape: { code: 'Escape', keyCode: 27 },
    Backspace: { code: 'Backspace', keyCode: 8 },
    Delete: { code: 'Delete', keyCode: 46 },
    ArrowUp: { code: 'ArrowUp', keyCode: 38 },
    ArrowDown: { code: 'ArrowDown', keyCode: 40 },
    ArrowLeft: { code: 'ArrowLeft', keyCode: 37 },
    ArrowRight: { code: 'ArrowRight', keyCode: 39 },
    Home: { code: 'Home', keyCode: 36 },
    End: { code: 'End', keyCode: 35 },
    PageUp: { code: 'PageUp', keyCode: 33 },
    PageDown: { code: 'PageDown', keyCode: 34 },
    ' ': { code: 'Space', keyCode: 32, text: ' ' }
  }

  function fireKey(el, type, keyName, modifiers) {
    const known = KEY_CODES[keyName]
    const printable = keyName.length === 1
    const code = known?.code ?? (printable ? `Key${keyName.toUpperCase()}` : keyName)
    const keyCode = known?.keyCode ?? (printable ? keyName.toUpperCase().charCodeAt(0) : 0)
    const event = new KeyboardEvent(type, {
      key: keyName,
      code,
      keyCode,
      which: keyCode,
      bubbles: true,
      cancelable: true,
      composed: true,
      view: window,
      ...modifierState(modifiers)
    })
    // keyCode/which are legacy read-only on the constructor path in some builds
    try {
      Object.defineProperty(event, 'keyCode', { value: keyCode })
      Object.defineProperty(event, 'which', { value: keyCode })
    } catch {
      /* ignore */
    }
    el.dispatchEvent(event)
    return event
  }

  function pressKey(keyName, modifiers = [], targetEl) {
    const el =
      targetEl ||
      (document.activeElement && document.activeElement !== document.body ? document.activeElement : document.body)
    const normalized = keyName === 'Space' ? ' ' : keyName
    const down = fireKey(el, 'keydown', normalized, modifiers)
    const printable = normalized.length === 1
    if (printable && !down.defaultPrevented) {
      fireKey(el, 'keypress', normalized, modifiers)
      insertTextInto(el, normalized)
    }
    fireKey(el, 'keyup', normalized, modifiers)
    if (normalized === 'Enter') {
      const form = el.form || el.closest?.('form')
      if (form && typeof form.requestSubmit === 'function' && !down.defaultPrevented) {
        try {
          form.requestSubmit()
          return { submitted: true }
        } catch {
          /* invalid form */
        }
      }
    }
    return { submitted: false }
  }

  function fieldValue(el) {
    if (!el) return ''
    if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement) {
      return el.value ?? ''
    }
    if (el.isContentEditable) return el.innerText ?? ''
    return el.textContent ?? ''
  }

  function insertTextInto(el, text) {
    if (!text) return false
    if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
      if (el.readOnly || el.disabled) throw pageError('PAGE_ERROR', 'the field is read-only or disabled')
    }
    let changed = false
    try {
      changed = document.execCommand('insertText', false, text)
    } catch {
      changed = false
    }
    if (changed && fieldValue(el).includes(text)) return true

    if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
      const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set
      const next = `${el.value ?? ''}${text}`
      if (setter) setter.call(el, next)
      else el.value = next
      el.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, data: text, inputType: 'insertText' }))
      return true
    }

    if (el.isContentEditable) {
      el.focus({ preventScroll: true })
      const selection = window.getSelection()
      if (selection && selection.rangeCount === 0) {
        const range = document.createRange()
        range.selectNodeContents(el)
        range.collapse(false)
        selection.addRange(range)
      }
      if (selection && selection.rangeCount) {
        const range = selection.getRangeAt(0)
        range.deleteContents()
        const node = document.createTextNode(text)
        range.insertNode(node)
        range.setStartAfter(node)
        range.collapse(true)
        selection.removeAllRanges()
        selection.addRange(range)
      } else {
        el.textContent = `${el.textContent ?? ''}${text}`
      }
      el.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, data: text, inputType: 'insertText' }))
      return true
    }
    return false
  }

  function clearField(el) {
    if (!el) return
    if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
      if (el.readOnly || el.disabled) return
      el.focus({ preventScroll: true })
      el.select?.()
      let cleared = false
      try {
        cleared = document.execCommand('delete')
      } catch {
        cleared = false
      }
      if (!cleared || el.value) {
        const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
        const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set
        if (setter) setter.call(el, '')
        else el.value = ''
        el.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, data: '', inputType: 'deleteContentBackward' }))
      }
      return
    }
    if (el.isContentEditable) {
      el.focus({ preventScroll: true })
      el.textContent = ''
      el.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, inputType: 'deleteContentBackward' }))
    }
  }

  async function typeAction(params) {
    const text = String(params.text ?? '')
    const agent = params.agent || 'main'
    ensureOverlay().styleCursor(agent, params)
    let el = elementFor(params)
    if (el) {
      const point = await resolvePoint(params)
      activate()
      await moveCursorTo(agent, point.x, point.y, { durationMs: 260 })
      await press(el, point.x, point.y, { detail: 1, agent })
      focusElement(el)
    } else {
      el = document.activeElement
      if (!el || el === document.body) {
        throw pageError('BAD_PARAMS', 'no field is focused; pass a selector or ref from pilot_read')
      }
      activate()
    }
    if (params.clear) clearField(el)
    const delay = clamp(Number(params.delayMs) || 0, 0, 400)
    if (delay > 0) {
      for (const char of text) {
        fireKey(el, 'keydown', char, [])
        fireKey(el, 'keypress', char, [])
        insertTextInto(el, char)
        fireKey(el, 'keyup', char, [])
        await sleep(delay)
      }
    } else {
      insertTextInto(el, text)
    }
    el.dispatchEvent(new Event('change', { bubbles: true }))
    let submitted = false
    if (params.submit) {
      const form = el.form || el.closest?.('form')
      focusElement(el)
      if (form && typeof form.requestSubmit === 'function') {
        try {
          form.requestSubmit()
          submitted = true
        } catch {
          submitted = false
        }
      }
      if (!submitted) submitted = pressKey('Enter', [], el).submitted
    }
    return {
      field: el.id ? `${el.tagName?.toLowerCase()}#${el.id}` : el.tagName?.toLowerCase() || 'element',
      value: fieldValue(el),
      submitted
    }
  }

  function selectAction(params) {
    const el = elementFor(params)
    if (!el) throw pageError('NOT_FOUND', `no <select> matches ${params.selector || params.ref}`)
    if (!(el instanceof HTMLSelectElement)) throw pageError('BAD_PARAMS', 'the target is not a <select> element')
    const options = Array.from(el.options)
    let option = null
    if (params.value !== undefined) option = options.find((item) => item.value === String(params.value))
    if (!option && params.label !== undefined) {
      const wanted = String(params.label).trim()
      option = options.find((item) => (item.label || item.text).trim() === wanted)
    }
    if (!option && params.index !== undefined) option = options[clamp(Number(params.index) || 0, 0, options.length - 1)]
    if (!option) {
      throw pageError(
        'NOT_FOUND',
        `no option matched; available: ${options
          .slice(0, 12)
          .map((item) => `${item.value}=${item.label.trim()}`)
          .join(', ')}`
      )
    }
    el.focus({ preventScroll: true })
    el.value = option.value
    el.dispatchEvent(new Event('input', { bubbles: true }))
    el.dispatchEvent(new Event('change', { bubbles: true }))
    return { value: option.value, label: option.label || option.text }
  }

  function scrollableAncestor(el) {
    let node = el
    while (node && node !== document.body && node !== document.documentElement) {
      const style = getComputedStyle(node)
      const canScroll = /(auto|scroll|overlay)/.test(`${style.overflowY}${style.overflowX}`)
      if (canScroll && node.scrollHeight > node.clientHeight + 2) return node
      node = node.parentElement
    }
    return null
  }

  async function scrollAction(params) {
    activate()
    const agent = params.agent || 'main'
    ensureOverlay().styleCursor(agent, params)
    const state = cursorState(agent)
    let dy = Number(params.dy) || 0
    let dx = Number(params.dx) || 0
    const times = clamp(Number(params.times) || 1, 1, 20)
    dy *= times
    dx *= times

    if (params.selector) {
      const el = elementFor(params)
      if (!el) throw pageError('NOT_FOUND', `no element matches ${params.selector}`)
      el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' })
      await sleep(120)
      const rect = el.getBoundingClientRect()
      const x = clamp(rect.left + rect.width / 2, 1, window.innerWidth - 1)
      const y = clamp(rect.top + rect.height / 2, 1, window.innerHeight - 1)
      await moveCursorTo(agent, x, y, { durationMs: 260 })
    }

    const originX = Number.isFinite(params.x) ? clamp(params.x, 0, window.innerWidth - 1) : state.x
    const originY = Number.isFinite(params.y) ? clamp(params.y, 0, window.innerHeight - 1) : state.y
    const hit = elementAt(originX, originY)
    const scroller = scrollableAncestor(hit) || document.scrollingElement || document.documentElement
    const before = { x: window.scrollX, y: window.scrollY }
    const beforeTop = scroller.scrollTop

    const steps =
      document.visibilityState === 'hidden'
        ? 2
        : clamp(Math.ceil(Math.max(Math.abs(dy), Math.abs(dx)) / 90), 3, 18)
    const startX = state.x
    const startY = state.y
    for (let i = 1; i <= steps; i += 1) {
      const stepDy = (dy * i) / steps - (dy * (i - 1)) / steps
      const stepDx = (dx * i) / steps - (dx * (i - 1)) / steps
      hit.dispatchEvent(
        new WheelEvent('wheel', {
          bubbles: true,
          cancelable: true,
          composed: true,
          view: window,
          deltaX: stepDx,
          deltaY: stepDy,
          deltaMode: 0,
          clientX: originX,
          clientY: originY
        })
      )
      scroller.scrollTop += stepDy
      scroller.scrollLeft += stepDx
      if (params.gesture === 'swipe') {
        const t = i / steps
        ensureOverlay().place(agent, startX, startY - (dy * 0.35 * t) / Math.max(1, times))
      }
      await sleep(16)
    }
    if (params.gesture === 'swipe') ensureOverlay().place(agent, state.x, state.y)
    await sleep(60)

    const doc = document.documentElement
    const scrollerMoved = Math.round(scroller.scrollTop - beforeTop)
    const pageMoved = { x: Math.round(window.scrollX - before.x), y: Math.round(window.scrollY - before.y) }
    return {
      scrolled: {
        dy: scrollerMoved || pageMoved.y,
        dx: Math.round(scroller.scrollLeft) || pageMoved.x
      },
      scroll: {
        y: Math.round(window.scrollY),
        maxY: Math.max(0, Math.round((doc?.scrollHeight ?? 0) - window.innerHeight)),
        scroller: scroller === document.scrollingElement ? 'page' : scroller.tagName?.toLowerCase() || 'element'
      }
    }
  }

  // ---------------------------------------------------------------- snapshots

  const INTERACTIVE_SELECTOR = [
    'a[href]',
    'button',
    'input:not([type="hidden"])',
    'select',
    'textarea',
    'summary',
    '[role="button"]',
    '[role="link"]',
    '[role="checkbox"]',
    '[role="radio"]',
    '[role="switch"]',
    '[role="tab"]',
    '[role="menuitem"]',
    '[role="option"]',
    '[role="combobox"]',
    '[role="textbox"]',
    '[contenteditable=""]',
    '[contenteditable="true"]',
    '[tabindex]:not([tabindex="-1"])',
    '[onclick]'
  ].join(',')

  function registerRef(el) {
    const existing = el.getAttribute(REF_ATTR)
    if (existing && refs.get(existing) === el) return existing
    refSeq += 1
    const ref = `e${refSeq}`
    el.setAttribute(REF_ATTR, ref)
    refs.set(ref, el)
    if (refs.size > MAX_REFS) {
      const oldest = refs.keys().next().value
      refs.delete(oldest)
    }
    return ref
  }

  function fieldFlags(el) {
    const bits = []
    if (el instanceof HTMLInputElement) {
      if (el.type === 'checkbox' || el.type === 'radio') bits.push(el.checked ? 'checked' : 'unchecked')
      if (el.type) bits.push(`type=${el.type}`)
    }
    if (el.disabled) bits.push('disabled')
    if (el.required) bits.push('required')
    const value = el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement
      ? el.value
      : ''
    if (value && !(el instanceof HTMLInputElement && (el.type === 'checkbox' || el.type === 'radio'))) {
      bits.push(`value="${String(value).slice(0, 60)}"`)
    }
    if (el instanceof HTMLInputElement && el.placeholder) bits.push(`placeholder="${el.placeholder.slice(0, 40)}"`)
    return bits
  }

  function buildOutline({ maxChars = 12000, includeHidden = false, limit = 300, scope } = {}) {
    const root = scope ? elementFor(scope) || document.body : document.body
    const nodes = Array.from(root.querySelectorAll(INTERACTIVE_SELECTOR))
    const lines = []
    let visibleCount = 0
    for (const el of nodes) {
      if (!isVisible(el)) {
        if (!includeHidden) continue
      } else {
        visibleCount += 1
      }
      const ref = registerRef(el)
      const rect = el.getBoundingClientRect()
      const offscreen =
        rect.bottom < 0 || rect.top > window.innerHeight || rect.right < 0 || rect.left > window.innerWidth
      const tag = el.tagName.toLowerCase()
      const role = el.getAttribute('role')
      const name = accessibleName(el).replace(/\s+/g, ' ').slice(0, 70)
      const flags = fieldFlags(el)
      const parts = [
        `${ref.padEnd(5)} ${tag}${role ? `[${role}]` : ''}`.padEnd(24),
        `"${name}"`.padEnd(28),
        `@${Math.round(rect.left)},${Math.round(rect.top)} ${Math.round(rect.width)}x${Math.round(rect.height)}`
      ]
      if (flags.length) parts.push(flags.join(' '))
      if (offscreen) parts.push('offscreen')
      lines.push(parts.join('  '))
      if (lines.length >= limit) break
    }
    const headings = Array.from(root.querySelectorAll('h1,h2,h3'))
      .filter(isVisible)
      .slice(0, 12)
      .map((el) => `${el.tagName.toLowerCase()}: ${(el.innerText || '').trim().replace(/\s+/g, ' ').slice(0, 80)}`)

    const body = []
    if (headings.length) {
      body.push('headings:')
      body.push(...headings.map((line) => `  ${line}`))
      body.push('')
    }
    body.push(`interactive (${lines.length} shown, ${visibleCount} visible):`)
    body.push(...(lines.length ? lines : ['  (none)']))
    const text = body.join('\n')
    return { text: text.length > maxChars ? `${text.slice(0, maxChars)}\n…(truncated)` : text, count: lines.length }
  }

  function buildForms({ maxChars = 12000 } = {}) {
    const fields = Array.from(
      document.querySelectorAll('input:not([type="hidden"]),textarea,select,[contenteditable=""],[contenteditable="true"]')
    ).filter(isVisible)
    const lines = []
    for (const el of fields) {
      const ref = registerRef(el)
      const tag = el.tagName.toLowerCase()
      const type = el.getAttribute('type') || (el instanceof HTMLSelectElement ? 'select' : tag)
      const label = accessibleName(el).replace(/\s+/g, ' ').slice(0, 60)
      const value = fieldValue(el)
      const extra = []
      if (el.required) extra.push('required')
      if (el.disabled) extra.push('disabled')
      if (el.readOnly) extra.push('readonly')
      if (el instanceof HTMLInputElement && (el.type === 'checkbox' || el.type === 'radio')) {
        extra.push(el.checked ? 'checked' : 'unchecked')
      }
      if (el instanceof HTMLSelectElement) {
        const opts = Array.from(el.options).slice(0, 12).map((option) => `${option.value}=${option.label.trim()}`)
        extra.push(`options[${opts.join(' | ')}]`)
      }
      lines.push(
        `${ref.padEnd(5)} ${type.padEnd(10)} ${(label || '(no label)').padEnd(24)} ` +
          `value=${JSON.stringify(String(value).slice(0, 60))}${extra.length ? `  ${extra.join(' ')}` : ''}`
      )
    }
    if (!lines.length) lines.push('(no visible form fields)')
    const text = lines.join('\n')
    return { text: text.length > maxChars ? `${text.slice(0, maxChars)}\n…(truncated)` : text, count: lines.length }
  }

  function snapshot(params = {}) {
    const mode = params.mode || 'outline'
    const maxChars = clamp(Number(params.maxChars) || 12000, 400, 60000)
    const meta = pageMeta()
    if (mode === 'text') {
      const root = params.selector ? elementFor(params) : document.body
      const raw = (root?.innerText || '').replace(/\n{3,}/g, '\n\n').trim()
      return { mode, page: meta, text: raw.length > maxChars ? `${raw.slice(0, maxChars)}\n…(truncated)` : raw, truncated: raw.length > maxChars }
    }
    if (mode === 'html') {
      const root = params.selector ? elementFor(params) : document.documentElement
      const raw = root?.outerHTML || ''
      return { mode, page: meta, text: raw.slice(0, maxChars), truncated: raw.length > maxChars }
    }
    if (mode === 'forms') {
      const forms = buildForms({ maxChars })
      return { mode, page: meta, text: forms.text, truncated: forms.text.length >= maxChars }
    }
    if (mode === 'element') {
      const el = elementFor(params)
      if (!el) throw pageError('NOT_FOUND', `no element matches ${params.selector || params.ref}`)
      const rect = el.getBoundingClientRect()
      const style = getComputedStyle(el)
      const attrs = Array.from(el.attributes)
        .filter((attr) => attr.name !== REF_ATTR)
        .slice(0, 20)
        .map((attr) => `${attr.name}="${String(attr.value).slice(0, 80)}"`)
      const lines = [
        `tag: ${el.tagName.toLowerCase()}`,
        `ref: ${registerRef(el)}`,
        `role: ${el.getAttribute('role') || '(none)'}`,
        `name: ${accessibleName(el).slice(0, 120)}`,
        `text: ${(el.innerText || '').trim().slice(0, 300)}`,
        `value: ${JSON.stringify(fieldValue(el).slice(0, 200))}`,
        `box: ${Math.round(rect.left)},${Math.round(rect.top)} ${Math.round(rect.width)}x${Math.round(rect.height)}`,
        `style: display=${style.display} visibility=${style.visibility} position=${style.position} color=${style.color} background=${style.backgroundColor}`,
        `attributes: ${attrs.join(' ') || '(none)'}`,
        `html: ${(el.outerHTML || '').slice(0, 1500)}`
      ]
      return { mode, page: meta, text: lines.join('\n') }
    }
    const outline = buildOutline({
      maxChars,
      includeHidden: Boolean(params.includeHidden),
      limit: clamp(Number(params.limit) || 300, 1, 1000),
      scope: params.selector
    })
    return { mode: 'outline', page: { ...meta, interactive: outline.count }, text: outline.text }
  }

  // ---------------------------------------------------------------- waiting

  async function waitAction(params = {}) {
    const started = Date.now()
    const limit = clamp(Number(params.ms) || 0, 0, 30000) || 8000
    const selector = String(params.selector || '').trim()
    let found = !selector
    if (selector) {
      while (Date.now() - started < limit) {
        const el = document.querySelector(selector)
        if (el && (!params.visible || isVisible(el))) {
          found = true
          break
        }
        await sleep(100)
      }
    }
    const elapsed = Date.now() - started
    if (elapsed < limit && Number(params.ms)) await sleep(limit - elapsed)
    return { found, waitedMs: Date.now() - started, selector }
  }

  // ---------------------------------------------------------------- overlay API

  function setPilotPin(active)
  {
      pinRevision++
      pinned=active
      clearTimeout(hideTimer)
      const view=ensureOverlay()
      view.setBanner(active?'DSH正在操作…':settings.banner)
      if(active||settings.mode==='on') view.resume()
      else view.hide()
      return {active}
  }

  function configureOverlay(params = {}) {
    if (params.mode && ['auto', 'on', 'off'].includes(params.mode)) settings.mode = params.mode
    if (params.banner !== undefined) settings.banner = String(params.banner || '').trim() || DEFAULT_BANNER
    if (Number.isFinite(params.idleHideMs)) settings.idleHideMs = clamp(params.idleHideMs, 300, 60000)
    const view = ensureOverlay()
    view.setBanner(pinned?'DSH正在操作…':settings.banner)
    if (pinned || settings.mode === 'on') view.show()
    else if (settings.mode === 'off') view.hide()
    return { mode: settings.mode, banner: settings.banner, idleHideMs: settings.idleHideMs, visible: settings.mode === 'on' }
  }

  // ---------------------------------------------------------------- fine-grained operations

  /** Parse C-style escapes so text can carry control characters: \n \r \t \b \u001b \u0008 ... */
  function decodeText(raw) {
    const source = String(raw ?? '')
    let out = ''
    const simple = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f', v: '\v', 0: '\0', '\\': '\\' }
    for (let i = 0; i < source.length; i += 1) {
      const ch = source[i]
      if (ch !== '\\' || i + 1 >= source.length) {
        out += ch
        continue
      }
      const next = source[i + 1]
      if (next in simple) {
        out += simple[next]
        i += 1
        continue
      }
      const hex4 = source.slice(i + 2, i + 6)
      if (next === 'u' && /^[0-9a-fA-F]{4}$/.test(hex4)) {
        out += String.fromCharCode(parseInt(hex4, 16))
        i += 5
        continue
      }
      const hex2 = source.slice(i + 2, i + 4)
      if (next === 'x' && /^[0-9a-fA-F]{2}$/.test(hex2)) {
        out += String.fromCharCode(parseInt(hex2, 16))
        i += 3
        continue
      }
      out += next
      i += 1
    }
    return out
  }

  function normalizePoints(raw) {
    const list = Array.isArray(raw) ? raw : []
    return list.map((item, index) => {
      const x = Number(item?.x)
      const y = Number(item?.y)
      if (!Number.isFinite(x) || !Number.isFinite(y)) {
        throw pageError('BAD_PARAMS', `points[${index}] needs numeric x and y`)
      }
      return {
        x: clamp(x, 0, window.innerWidth - 1),
        y: clamp(y, 0, window.innerHeight - 1),
        durationMs: Number.isFinite(item?.durationMs) ? clamp(Number(item.durationMs), 0, 4000) : null,
        pauseMs: Number.isFinite(item?.pauseMs) ? clamp(Number(item.pauseMs), 0, 5000) : null,
        jitter: Number.isFinite(item?.jitter) ? clamp(Number(item.jitter), 0, 60) : null
      }
    })
  }

  /** Move one agent's arrow with an eased glide plus a little lateral sway. */
  async function glide(agent, to, { durationMs = 260, jitter = 0, stepMs = 16 } = {}) {
    const view = ensureOverlay()
    const state = cursorState(agent)
    const from = { x: state.x, y: state.y }
    const visible = document.visibilityState !== 'hidden'
    const distance = Math.hypot(to.x - from.x, to.y - from.y)
    const duration = prefersReduced || !visible ? 0 : clamp(distance < 2 ? 0 : durationMs, 0, 4000)
    if (!duration) {
      state.x = to.x
      state.y = to.y
      view.place(agent, to.x, to.y)
      return
    }
    const sway = {
      x: randomBetween(-1, 1) * Math.min(8, jitter),
      y: randomBetween(-1, 1) * Math.min(8, jitter)
    }
    const started = Date.now()
    await new Promise((resolve) => {
      const step = () => {
        const t = Math.min(1, (Date.now() - started) / duration)
        const k = easeInOut(t)
        const wobble = Math.sin(t * Math.PI * 2) * (1 - t)
        state.x = from.x + (to.x - from.x) * k + sway.x * wobble
        state.y = from.y + (to.y - from.y) * k + sway.y * wobble
        view.place(agent, state.x, state.y)
        if (t < 1) setTimeout(step, stepMs)
        else resolve()
      }
      step()
    })
    state.x = to.x
    state.y = to.y
    view.place(agent, to.x, to.y)
  }

  /** One drag segment: interpolate with jitter and emit a move event for every sample. */
  async function dragSegment(agent, el, from, to, { durationMs = 180, jitter = 0, stepMs = 12 } = {}) {
    const state = cursorState(agent)
    const view = ensureOverlay()
    const visible = document.visibilityState !== 'hidden'
    const duration = prefersReduced || !visible ? 0 : clamp(durationMs, 0, 4000)
    const samples = duration ? Math.max(2, Math.round(duration / stepMs)) : 1
    const sway = {
      x: randomBetween(-1, 1) * Math.min(10, jitter),
      y: randomBetween(-1, 1) * Math.min(10, jitter)
    }
    const started = Date.now()
    for (let i = 1; i <= samples; i += 1) {
      const t = i / samples
      const k = easeInOut(t)
      const wobble = Math.sin(t * Math.PI * 2) * (1 - t)
      const x = from.x + (to.x - from.x) * k + sway.x * wobble
      const y = from.y + (to.y - from.y) * k + sway.y * wobble
      state.x = x
      state.y = y
      view.place(agent, x, y)
      fireMouse(el, 'pointermove', x, y, { buttons: 1 })
      fireMouse(el, 'mousemove', x, y, { buttons: 1 })
      const due = started + (duration * i) / samples
      const wait = due - Date.now()
      if (wait > 1) await sleep(wait)
    }
    state.x = to.x
    state.y = to.y
    view.place(agent, to.x, to.y)
  }

  /** points.length >= 2: press at points[0], glide through each point, release at the last. */
  async function pathDragAction(params) {
    const agent = params.agent || 'main'
    ensureOverlay().styleCursor(agent, params)
    const points = normalizePoints(params.points)
    if (points.length < 2) throw pageError('BAD_PARAMS', 'path needs at least two points')
    const jitter = clamp(Number(params.jitter) || 0, 0, 60)
    const stepMs = clamp(Number(params.stepMs) || 12, 4, 60)
    const defaultDuration = clamp(Number(params.durationMs) || 200, 0, 4000)
    const defaultPause = clamp(Number(params.pauseMs) || 0, 0, 5000)

    activate('精细化拖动')
    await glide(agent, points[0], { durationMs: params.approachMs ?? 260 })
    const start = points[0]
    const target = elementAt(start.x, start.y)
    firePointerEnter(target, start.x, start.y)
    fireMouse(target, 'pointermove', start.x, start.y, { buttons: 0 })
    fireMouse(target, 'pointerdown', start.x, start.y, { buttons: 1 })
    fireMouse(target, 'mousedown', start.x, start.y, { buttons: 1 })
    ensureOverlay().press(agent)
    if (params.holdBeforeMs) await sleep(clamp(Number(params.holdBeforeMs), 0, 5000))

    const trail = [{ x: Math.round(start.x), y: Math.round(start.y) }]
    let current = { x: start.x, y: start.y }
    for (let i = 1; i < points.length; i += 1) {
      const next = points[i]
      await dragSegment(agent, target, current, next, {
        durationMs: next.durationMs ?? defaultDuration,
        jitter: next.jitter ?? jitter,
        stepMs
      })
      trail.push({ x: Math.round(next.x), y: Math.round(next.y) })
      current = next
      const pause = next.pauseMs ?? defaultPause
      if (pause && i < points.length - 1) await sleep(pause)
    }

    const end = points[points.length - 1]
    if (params.holdAfterMs) await sleep(clamp(Number(params.holdAfterMs), 0, 5000))
    fireMouse(target, 'pointerup', end.x, end.y, { buttons: 0 })
    fireMouse(target, 'mouseup', end.x, end.y, { buttons: 0 })
    if (params.clickOnRelease !== false) fireMouse(target, 'click', end.x, end.y, { buttons: 0 })
    ensureOverlay().ripple(agent, end.x, end.y)

    return {
      agent,
      points: points.length,
      jitter,
      trail,
      from: trail[0],
      to: trail[trail.length - 1],
      target: describeElement(target)
    }
  }

  /** Press the same target `count` times, with a fixed interval and optional aim jitter. */
  async function multiClickAction(params) {
    const agent = params.agent || 'main'
    ensureOverlay().styleCursor(agent, params)
    const count = clamp(Math.round(Number(params.count) || 3), 1, 200)
    const intervalMs = clamp(Number(params.intervalMs) ?? 120, 0, 5000)
    const jitter = clamp(Number(params.jitter) || 0, 0, 40)
    const point = await resolvePoint(params)
    activate('连续点击')
    await glide(agent, point, { durationMs: params.approachMs ?? 240 })

    const shots = []
    for (let i = 0; i < count; i += 1) {
      const x = clamp(point.x + (jitter ? randomBetween(-jitter, jitter) : 0), 0, window.innerWidth - 1)
      const y = clamp(point.y + (jitter ? randomBetween(-jitter, jitter) : 0), 0, window.innerHeight - 1)
      const el = elementAt(x, y)
      await press(el, x, y, { button: params.button || 'left', agent })
      shots.push({ index: i + 1, x: Math.round(x), y: Math.round(y) })
      if (i < count - 1 && intervalMs) await sleep(intervalMs)
    }
    const active = document.activeElement
    return {
      agent,
      count,
      intervalMs,
      clicks: shots,
      target: describeElement(elementAt(point.x, point.y)),
      focus: active && active !== document.body ? `${active.tagName?.toLowerCase() || ''}${active.id ? `#${active.id}` : ''}` : null,
      // eslint-disable-next-line no-undef
      detail: shots.length
    }
  }

  /** Write a value through the native setter so frameworks see it, and restore the caret. */
  function setFieldValue(el, value, caret) {
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
    const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set
    if (setter) setter.call(el, value)
    else el.value = value
    try {
      el.setSelectionRange(caret, caret)
    } catch {
      /* input types without selection support */
    }
  }

  /** Synthetic keydown has no default action, so Backspace/Delete must remove a character here. */
  function deleteBackward(el) {
    if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
      const value = el.value ?? ''
      const start = el.selectionStart ?? value.length
      const end = el.selectionEnd ?? start
      if (start === 0 && end === 0) return false
      const from = start === end ? Math.max(0, start - 1) : start
      setFieldValue(el, value.slice(0, from) + value.slice(end), from)
      el.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, inputType: 'deleteContentBackward' }))
      return true
    }
    if (el.isContentEditable) {
      el.focus({ preventScroll: true })
      try {
        return document.execCommand('delete')
      } catch {
        return false
      }
    }
    return false
  }

  function deleteForward(el) {
    if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
      const value = el.value ?? ''
      const start = el.selectionStart ?? value.length
      const end = el.selectionEnd ?? start
      if (start >= value.length && end >= value.length) return false
      const to = start === end ? Math.min(value.length, end + 1) : end
      setFieldValue(el, value.slice(0, start) + value.slice(to), start)
      el.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, inputType: 'deleteContentForward' }))
      return true
    }
    return false
  }

  /** Tab moves focus for real users; emulate the same order so typed text lands in the next field. */
  function focusNext(el) {
    const focusables = Array.from(
      document.querySelectorAll(
        'a[href],button,input:not([type="hidden"]),select,textarea,[tabindex]:not([tabindex="-1"]),[contenteditable="true"]'
      )
    ).filter((node) => !node.disabled && node.getClientRects().length > 0)
    const index = focusables.indexOf(el)
    const next = focusables[index + 1] ?? focusables[0] ?? null
    if (next) focusElement(next)
    return next
  }

  /** Type character by character, honouring control characters and per-key delay. */
  async function typeCharsAction(params) {
    const agent = params.agent || 'main'
    ensureOverlay().styleCursor(agent, params)
    const chars = Array.from(decodeText(params.text))
    const delayMs = clamp(Number(params.charDelayMs) ?? 45, 0, 1000)
    const control = { '\n': 'Enter', '\r': 'Enter', '\t': 'Tab', '\b': 'Backspace', '\u007f': 'Delete', '\u001b': 'Escape' }

    let el = elementFor(params)
    let focused = false
    if (el) {
      const point = await resolvePoint(params)
      activate('逐字输入')
      await glide(agent, point, { durationMs: 240 })
      await press(el, point.x, point.y, { agent })
      focusElement(el)
      focused = true
    } else {
      el = document.activeElement
      if (!el || el === document.body) {
        throw pageError('BAD_PARAMS', 'no field is focused; pass a selector or ref from pilot_read')
      }
      activate('逐字输入')
      focused = true
    }
    if (params.clear) clearField(el)

    const typed = []
    let current = el
    for (const ch of chars) {
      const keyName = control[ch]
      if (keyName) {
        pressKey(keyName, [], current)
        if (keyName === 'Backspace') deleteBackward(current)
        else if (keyName === 'Delete') deleteForward(current)
        else if (keyName === 'Enter' && current instanceof HTMLTextAreaElement) insertTextInto(current, '\n')
        else if (keyName === 'Tab') current = focusNext(current) || current
        typed.push({ key: keyName })
      } else {
        fireKey(current, 'keydown', ch, [])
        fireKey(current, 'keypress', ch, [])
        insertTextInto(current, ch)
        fireKey(current, 'keyup', ch, [])
        typed.push({ char: ch })
      }
      if (delayMs) await sleep(delayMs)
    }
    el.dispatchEvent(new Event('change', { bubbles: true }))
    if (current !== el) current.dispatchEvent(new Event('change', { bubbles: true }))

    let submitted = false
    if (params.submit) {
      const form = el.form || el.closest?.('form')
      if (form && typeof form.requestSubmit === 'function') {
        try {
          form.requestSubmit()
          submitted = true
        } catch {
          submitted = false
        }
      }
      if (!submitted) submitted = pressKey('Enter', [], el).submitted
    }
    return {
      agent,
      focused,
      chars: chars.length,
      typed: typed.map((item) => item.key ?? item.char),
      value: fieldValue(el),
      field: el.id ? `${el.tagName?.toLowerCase()}#${el.id}` : el.tagName?.toLowerCase() || 'element',
      submitted
    }
  }

  /** Create, list, move or remove agent cursors. */
  function cursorAction(params) {
    const agent = String(params.agent || 'main')
    const view = ensureOverlay()
    if (params.mode === 'list') {
      return {
        cursors: [...cursors.values()].map((item) => ({
          agent: item.id,
          x: Math.round(item.x),
          y: Math.round(item.y),
          color: item.color,
          label: item.label
        }))
      }
    }
    if (params.mode === 'close') {
      if (agent === 'main') throw pageError('BAD_PARAMS', 'the main cursor cannot be closed')
      view.removeCursor(agent)
      cursors.delete(agent)
      return { closed: agent, remaining: [...cursors.keys()] }
    }
    const state = cursorState(agent)
    if (typeof params.color === 'string' && /^#[0-9a-fA-F]{6}$/.test(params.color)) state.color = params.color
    if (params.label !== undefined) state.label = String(params.label || '').slice(0, 24)
    if (Number.isFinite(params.x) || Number.isFinite(params.y)) {
      state.x = clamp(Number.isFinite(params.x) ? params.x : state.x, 0, window.innerWidth - 1)
      state.y = clamp(Number.isFinite(params.y) ? params.y : state.y, 0, window.innerHeight - 1)
    }
    activate('多光标')
    view.ensureCursor(agent, state)
    view.place(agent, state.x, state.y)
    return {
      agent,
      color: state.color,
      label: state.label,
      x: Math.round(state.x),
      y: Math.round(state.y),
      total: cursors.size
    }
  }

  async function fineAction(params) {
    switch (params.action) {
      case 'path':
        return pathDragAction(params)
      case 'clicks':
        return multiClickAction(params)
      case 'text':
        return typeCharsAction(params)
      case 'cursor':
        return cursorAction(params)
      default:
        throw pageError('BAD_PARAMS', `unknown fine action ${params.action}`)
    }
  }

  // ---------------------------------------------------------------- dispatch

  async function handle(method, params) {
    switch (method) {
      case 'page.ping':
        return { installed: true, url: location.href }
      case 'page.meta':
        return pageMeta()
      case 'page.snapshot':
        return snapshot(params)
      case 'page.wait':
        return waitAction(params)
      case 'input.pointer':
        activate(params.action === 'drag' ? '拖动中' : params.action === 'move' || params.action === 'hover' ? '移动指针' : '点击中')
        return pointerAction(params)
      case 'input.type':
        activate('输入中')
        return typeAction(params)
      case 'input.key':
        activate('按键中')
        return pressKey(String(params.key ?? ''), Array.isArray(params.modifiers) ? params.modifiers : [])
      case 'input.select':
        activate('选择中')
        return selectAction(params)
      case 'input.scroll':
        activate(params.gesture === 'swipe' ? '滑动中' : '滚动中')
        return scrollAction(params)
      case 'input.fine':
        return fineAction(params)
      case 'overlay.pin':
        return setPilotPin(params.active===true)
      case 'overlay.configure':
        return configureOverlay(params)
      case 'overlay.suspend':
        ensureOverlay().suspend()
        return { suspended: true }
      case 'overlay.resume':
        ensureOverlay().resume()
        return { suspended: false }
      case 'overlay.state':
        return {
          ...settings,
          hasOverlay: Boolean(overlay),
          cursor: { x: Math.round(cursorState('main').x), y: Math.round(cursorState('main').y) },
          cursors: [...cursors.values()].map((item) => ({
            agent: item.id,
            x: Math.round(item.x),
            y: Math.round(item.y),
            color: item.color,
            label: item.label
          }))
        }
      default:
        throw pageError('UNSUPPORTED', `unknown page method ${method}`)
    }
  }

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!message || message.type !== 'dsh-pilot:req') return false
    Promise.resolve()
      .then(() => handle(message.method, message.params || {}))
      .then((result) => {
        try {
          sendResponse({ ok: true, result: result ?? {} })
        } catch {
          /* extension context went away */
        }
      })
      .catch((error) => {
        try {
          sendResponse({
            ok: false,
            error: { code: error?.code || 'INTERNAL', message: String(error?.message || error) }
          })
        } catch {
          /* extension context went away */
        }
      })
    return true
  })

  function restorePilotPin()
  {
      const revision=pinRevision
      chrome.runtime.sendMessage({type:'pilot:pin-state'}).then(state=>
      {
          if(state&&revision===pinRevision&&(state.active||pinned)) setPilotPin(state.active===true)
      }).catch(()=>{})
  }
  restorePilotPin()
  window.addEventListener('pageshow',event=>{if(event.persisted) restorePilotPin()})

  // Restore the persisted overlay policy early so mode="on" survives a reload.
  try {
    chrome.storage?.local?.get?.('pilot.config')?.then?.((stored) => {
      const config = stored?.['pilot.config']
      if (!config) return
      if (['auto', 'on', 'off'].includes(config.overlayMode)) settings.mode = config.overlayMode
      if (config.banner) {
        settings.banner = config.banner
        if (overlay && !pinned) overlay.setBanner(settings.banner)
      }
      if (settings.mode === 'on') ensureOverlay().show()
    })
  } catch {
    /* storage is optional */
  }
})()

