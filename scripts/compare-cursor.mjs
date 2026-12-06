// Compare two cursor silhouettes numerically: render-side extents vs reference extents.
//   node scripts/compare-cursor.mjs <reference.png> <candidate.png>
// Prints the per-row left/right edge deviation in normalised bbox units.
import fs from 'node:fs'
import zlib from 'node:zlib'

function decode(file) {
  const buffer = fs.readFileSync(file)
  let pos = 8
  let width = 0
  let height = 0
  let colorType = 0
  const idat = []
  while (pos < buffer.length) {
    const length = buffer.readUInt32BE(pos)
    const type = buffer.toString('ascii', pos + 4, pos + 8)
    const data = buffer.subarray(pos + 8, pos + 8 + length)
    if (type === 'IHDR') {
      width = data.readUInt32BE(0)
      height = data.readUInt32BE(4)
      colorType = data[9]
    } else if (type === 'IDAT') idat.push(data)
    else if (type === 'IEND') break
    pos += 12 + length
  }
  const channels = colorType === 6 ? 4 : 3
  const raw = zlib.inflateSync(Buffer.concat(idat))
  const stride = width * channels
  const pixels = Buffer.alloc(width * height * channels)
  let prev = Buffer.alloc(stride)
  for (let y = 0; y < height; y += 1) {
    const filter = raw[y * (stride + 1)]
    const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1))
    const out = Buffer.alloc(stride)
    for (let x = 0; x < stride; x += 1) {
      const a = x >= channels ? out[x - channels] : 0
      const b = prev[x]
      const c = x >= channels ? prev[x - channels] : 0
      let value = line[x]
      if (filter === 1) value += a
      else if (filter === 2) value += b
      else if (filter === 3) value += Math.floor((a + b) / 2)
      else if (filter === 4) {
        const p = a + b - c
        const pa = Math.abs(p - a)
        const pb = Math.abs(p - b)
        const pc = Math.abs(p - c)
        value += pa <= pb && pa <= pc ? a : pb <= pc ? b : c
      }
      out[x] = value & 0xff
    }
    out.copy(pixels, y * stride)
    prev = out
  }
  return { width, height, channels, pixels }
}

function extents(img, threshold) {
  const { width, height, channels, pixels } = img
  const rows = []
  let minX = width
  let maxX = -1
  let minY = height
  let maxY = -1
  for (let y = 0; y < height; y += 1) {
    let first = -1
    let last = -1
    for (let x = 0; x < width; x += 1) {
      const i = (y * width + x) * channels
      const lum = (pixels[i] + pixels[i + 1] + pixels[i + 2]) / 3
      const alpha = channels === 4 ? pixels[i + 3] : 255
      if (alpha > 60 && lum < threshold) {
        if (first < 0) first = x
        last = x
      }
    }
    if (first >= 0) {
      rows.push({ y, first, last })
      minX = Math.min(minX, first)
      maxX = Math.max(maxX, last)
      minY = Math.min(minY, y)
      maxY = Math.max(maxY, y)
    }
  }
  const bw = maxX - minX + 1
  const bh = maxY - minY + 1
  return {
    rows: rows.map((row) => ({
      ny: (row.y - minY) / bh,
      left: (row.first - minX) / bw,
      right: (row.last - minX) / bw
    })),
    aspect: bw / bh
  }
}

const reference = extents(decode(process.argv[2]), Number(process.argv[4] || 75))
const candidate = extents(decode(process.argv[3]), Number(process.argv[5] || 200))

console.log(`reference rows ${reference.rows.length}  aspect ${reference.aspect.toFixed(3)}`)
console.log(`candidate rows ${candidate.rows.length}  aspect ${candidate.aspect.toFixed(3)}`)
let worst = 0
let sum = 0
let count = 0
for (let i = 0; i < 10; i += 1) {
  const t = i / 9
  const near = (list) => list.reduce((best, row) => (Math.abs(row.ny - t) < Math.abs(best.ny - t) ? row : best), list[0])
  const a = near(reference.rows)
  const b = near(candidate.rows)
  const dl = b.left - a.left
  const dr = b.right - a.right
  const dev = Math.max(Math.abs(dl), Math.abs(dr))
  worst = Math.max(worst, dev)
  sum += dev
  count += 1
  console.log(
    `y=${t.toFixed(2)}  ref ${a.left.toFixed(2)}..${a.right.toFixed(2)}  ` +
      `got ${b.left.toFixed(2)}..${b.right.toFixed(2)}  dev ${dev.toFixed(3)}`
  )
}
console.log(`mean dev ${(sum / count).toFixed(3)}  worst ${worst.toFixed(3)}`)
console.log(worst <= 0.08 ? 'MATCH (worst <= 0.08)' : 'DEVIATION TOO LARGE')
