// Generates the extension icons (rounded dark tile, two colored waves, white arrow).
// Pure Node: no image library, no network.
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'

const OUT = path.resolve(import.meta.dirname, '../icons')
const SS = 4 // supersampling factor per axis

const PALETTE = [
  [34, 211, 238],
  [96, 165, 250],
  [167, 139, 250],
  [244, 114, 182],
  [251, 191, 36],
  [52, 211, 153]
]

function paletteAt(t) {
  const clamped = Math.min(0.9999, Math.max(0, t))
  const scaled = clamped * (PALETTE.length - 1)
  const index = Math.floor(scaled)
  const frac = scaled - index
  const a = PALETTE[index]
  const b = PALETTE[Math.min(PALETTE.length - 1, index + 1)]
  return [0, 1, 2].map((i) => a[i] + (b[i] - a[i]) * frac)
}

/** Signed distance to a rounded rectangle centred in the unit square. */
function roundedRectDistance(x, y, radius) {
  const dx = Math.abs(x - 0.5) - (0.5 - radius)
  const dy = Math.abs(y - 0.5) - (0.5 - radius)
  const outside = Math.hypot(Math.max(dx, 0), Math.max(dy, 0))
  return outside + Math.min(Math.max(dx, dy), 0) - radius
}

function distanceToSegment(px, py, ax, ay, bx, by) {
  const dx = bx - ax
  const dy = by - ay
  const lengthSq = dx * dx + dy * dy || 1e-9
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / lengthSq))
  return Math.hypot(px - (ax + dx * t), py - (ay + dy * t))
}

const ARROW = [
  [0.12, 0.07],
  [0.12, 0.76],
  [0.30, 0.585],
  [0.44, 0.92],
  [0.565, 0.855],
  [0.425, 0.545],
  [0.69, 0.52]
]

function insidePolygon(px, py, points) {
  let inside = false
  for (let i = 0, j = points.length - 1; i < points.length; j = i, i += 1) {
    const [xi, yi] = points[i]
    const [xj, yj] = points[j]
    const intersects = yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi || 1e-9) + xi
    if (intersects) inside = !inside
  }
  return inside
}

function arrowEdgeDistance(px, py) {
  let best = 1
  for (let i = 0; i < ARROW.length; i += 1) {
    const a = ARROW[i]
    const b = ARROW[(i + 1) % ARROW.length]
    best = Math.min(best, distanceToSegment(px, py, a[0], a[1], b[0], b[1]))
  }
  return best
}

function shade(x, y) {
  // x, y in 0..1
  const radius = 0.215
  const dist = roundedRectDistance(x, y, radius)
  if (dist > 0.004) return [0, 0, 0, 0]
  const edge = Math.min(1, Math.max(0, -dist / 0.02))

  // background: dark blue vertical gradient
  const top = [16, 26, 46]
  const bottom = [8, 14, 26]
  let rgb = [0, 1, 2].map((i) => top[i] + (bottom[i] - top[i]) * y)

  // two waves
  for (const wave of [
    { base: 0.285, amp: 0.045, phase: 0.4, weight: 1 },
    { base: 0.715, amp: 0.045, phase: 1.6, weight: 0.75 }
  ]) {
    const waveY = wave.base + Math.sin((x * 3.4 + wave.phase) * Math.PI * 2) * wave.amp
    const d = Math.abs(y - waveY)
    const thickness = 0.035
    if (d < thickness) {
      const alpha = (1 - d / thickness) * wave.weight
      const color = paletteAt(x)
      rgb = rgb.map((channel, i) => channel + (color[i] - channel) * alpha)
    }
  }

  // arrow: white fill with a dark outline
  if (insidePolygon(x, y, ARROW)) {
    const edgeDist = arrowEdgeDistance(x, y)
    rgb = edgeDist < 0.018 ? [11, 18, 32] : [246, 249, 255]
  } else {
    const edgeDist = arrowEdgeDistance(x, y)
    if (edgeDist < 0.018) rgb = rgb.map((channel) => channel * 0.55)
  }

  return [...rgb, 255 * Math.min(1, edge)]
}

function render(size) {
  const pixels = Buffer.alloc(size * size * 4)
  const scale = SS
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      let r = 0
      let g = 0
      let b = 0
      let a = 0
      for (let sy = 0; sy < scale; sy += 1) {
        for (let sx = 0; sx < scale; sx += 1) {
          const nx = (x + (sx + 0.5) / scale) / size
          const ny = (y + (sy + 0.5) / scale) / size
          const [pr, pg, pb, pa] = shade(nx, ny)
          const alpha = pa / 255
          r += pr * alpha
          g += pg * alpha
          b += pb * alpha
          a += alpha
        }
      }
      const total = scale * scale
      const alpha = a / total
      const offset = (y * size + x) * 4
      if (alpha <= 0.001) {
        pixels[offset + 3] = 0
        continue
      }
      pixels[offset] = Math.round(r / a)
      pixels[offset + 1] = Math.round(g / a)
      pixels[offset + 2] = Math.round(b / a)
      pixels[offset + 3] = Math.round(alpha * 255)
    }
  }
  return pixels
}

const CRC_TABLE = (() => {
  const table = new Int32Array(256)
  for (let n = 0; n < 256; n += 1) {
    let c = n
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[n] = c
  }
  return table
})()

function crc32(buffer) {
  let crc = -1
  for (const byte of buffer) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8)
  return (crc ^ -1) >>> 0
}

function chunk(type, data) {
  const length = Buffer.alloc(4)
  length.writeUInt32BE(data.length, 0)
  const typeBuffer = Buffer.from(type, 'ascii')
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuffer, data])), 0)
  return Buffer.concat([length, typeBuffer, data, crc])
}

function encodePng(size, rgba) {
  const raw = Buffer.alloc((size * 4 + 1) * size)
  for (let y = 0; y < size; y += 1) {
    raw[y * (size * 4 + 1)] = 0
    rgba.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4)
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(size, 0)
  ihdr.writeUInt32BE(size, 4)
  ihdr[8] = 8
  ihdr[9] = 6
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0))
  ])
}

fs.mkdirSync(OUT, { recursive: true })
for (const size of [16, 32, 48, 128]) {
  const png = encodePng(size, render(size))
  const file = path.join(OUT, `icon${size}.png`)
  fs.writeFileSync(file, png)
  console.log(`${file}  ${png.length} bytes`)
}
