// Rasterize the virtual-cursor artwork without a browser.
//   node scripts/preview-arrow.mjs [outDir] [pathString] [color]
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'

const OUT = process.argv[2] ? path.resolve(process.argv[2]) : path.resolve(import.meta.dirname, '../test/artifacts')
const PATH_STRING =
  process.argv[3] ||
  'M3.24 0 L16.22 4.67 L22.05 7.33 L23.35 8.67 L23.35 9.33 L15.57 12 L12.97 14 L10.38 23.33 L7.78 23.33 L5.84 19.33 L5.84 17.33 L3.89 13.33 L3.24 10 L1.95 8.67 L1.3 4.67 L0 3.33 L0 0.67 L0.65 0 Z'
const COLOR = process.argv[4] || '#6366f1'

const points = [...PATH_STRING.matchAll(/([ML])\s*(-?[\d.]+)\s+(-?[\d.]+)/g)].map((match) => [
  Number(match[2]),
  Number(match[3])
])
const W = 24
const H = 24

function inside(px, py, poly) {
  let hit = false
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i, i += 1) {
    const [xi, yi] = poly[i]
    const [xj, yj] = poly[j]
    if (yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi || 1e-9) + xi) hit = !hit
  }
  return hit
}

function segDist(px, py, ax, ay, bx, by) {
  const dx = bx - ax
  const dy = by - ay
  const len = dx * dx + dy * dy || 1e-9
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len))
  return Math.hypot(px - (ax + dx * t), py - (ay + dy * t))
}

function edgeDist(px, py, poly) {
  let best = Infinity
  for (let i = 0; i < poly.length; i += 1) {
    const a = poly[i]
    const b = poly[(i + 1) % poly.length]
    best = Math.min(best, segDist(px, py, a[0], a[1], b[0], b[1]))
  }
  return best
}

function hexToRgb(hex) {
  const v = hex.replace('#', '')
  return [parseInt(v.slice(0, 2), 16), parseInt(v.slice(2, 4), 16), parseInt(v.slice(4, 6), 16)]
}

function mix(a, b, t) {
  return [0, 1, 2].map((i) => a[i] + (b[i] - a[i]) * t)
}

function shade(nx, ny) {
  const cx = 0.42 * W
  const cy = 0.5 * H
  const r = 0.78 * Math.max(W, H)
  const d = Math.hypot(nx * W - cx, ny * H - cy) / r
  const base = hexToRgb(COLOR)
  const dark = hexToRgb('#0b1220')
  const white = [255, 255, 255]
  let rgb
  if (d <= 0.24) rgb = mix(mix(base, white, 0.72), base, d / 0.24)
  else if (d <= 0.82) rgb = base
  else rgb = mix(base, mix(base, dark, 0.55), Math.min(1, (d - 0.82) / 0.18))

  const px = nx * W
  const py = ny * H
  const dist = edgeDist(px, py, points)
  if (dist < 0.5) return [255, 255, 255, 255]
  if (inside(px, py, points)) return [rgb[0], rgb[1], rgb[2], 255]
  return [0, 0, 0, 0]
}

const SS = 4

function render(size) {
  const pixels = Buffer.alloc(size * size * 4)
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      let r = 0
      let g = 0
      let b = 0
      let a = 0
      for (let sy = 0; sy < SS; sy += 1) {
        for (let sx = 0; sx < SS; sx += 1) {
          const nx = (x + (sx + 0.5) / SS) / size
          const ny = (y + (sy + 0.5) / SS) / size
          const [pr, pg, pb, pa] = shade(nx, ny)
          const alpha = pa / 255
          r += pr * alpha
          g += pg * alpha
          b += pb * alpha
          a += alpha
        }
      }
      const total = SS * SS
      const alpha = a / total
      const offset = (y * size + x) * 4
      if (alpha <= 0.002) continue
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
for (const size of [32, 96, 192]) {
  const file = path.join(OUT, `cursor-${size}.png`)
  const png = encodePng(size, render(size))
  fs.writeFileSync(file, png)
  console.log(`${file}  ${png.length} bytes`)
}
