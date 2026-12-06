// Trace the reference cursor bitmap into a polygon for the overlay SVG.
//   node scripts/trace-cursor.mjs <file.png> [units]
// Prints a path in a `units x units` viewBox (default 24), preserving the reference aspect.
import fs from 'node:fs'
import zlib from 'node:zlib'

const file = process.argv[2]
const UNITS = Number(process.argv[3] || 24)
if (!file) {
  console.error('usage: node scripts/trace-cursor.mjs <file.png> [units]')
  process.exit(1)
}

const buffer = fs.readFileSync(file)
let pos = 8
let width = 0
let height = 0
let colorType = 0
let bitDepth = 0
const idat = []
while (pos < buffer.length) {
  const length = buffer.readUInt32BE(pos)
  const type = buffer.toString('ascii', pos + 4, pos + 8)
  const data = buffer.subarray(pos + 8, pos + 8 + length)
  if (type === 'IHDR') {
    width = data.readUInt32BE(0)
    height = data.readUInt32BE(4)
    bitDepth = data[8]
    colorType = data[9]
  } else if (type === 'IDAT') idat.push(data)
  else if (type === 'IEND') break
  pos += 12 + length
}
if (bitDepth !== 8 || (colorType !== 6 && colorType !== 2)) {
  console.error(`unsupported PNG: depth ${bitDepth} colorType ${colorType}`)
  process.exit(2)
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

const lum = (x, y) => {
  const i = (y * width + x) * channels
  return (pixels[i] + pixels[i + 1] + pixels[i + 2]) / 3
}

const rows = []
let minX = width
let maxX = -1
let minY = height
let maxY = -1
for (let y = 0; y < height; y += 1) {
  let first = -1
  let last = -1
  for (let x = 0; x < width; x += 1) {
    if (lum(x, y) < 75) {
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
const toX = (x) => ((x - minX) / bw) * UNITS
const toY = (y) => ((y - minY) / bh) * UNITS

function simplify(points, epsilon) {
  if (points.length < 3) return points
  const [first] = points
  const last = points[points.length - 1]
  let index = -1
  let maxDist = 0
  for (let i = 1; i < points.length - 1; i += 1) {
    const [px, py] = points[i]
    const dx = last[0] - first[0]
    const dy = last[1] - first[1]
    const len = Math.hypot(dx, dy) || 1e-9
    const dist = Math.abs(dy * px - dx * py + last[0] * first[1] - last[1] * first[0]) / len
    if (dist > maxDist) {
      maxDist = dist
      index = i
    }
  }
  if (maxDist <= epsilon || index < 0) return [first, last]
  const leftPart = simplify(points.slice(0, index + 1), epsilon)
  const rightPart = simplify(points.slice(index), epsilon)
  return [...leftPart.slice(0, -1), ...rightPart]
}

// Right boundary top -> bottom and left boundary bottom -> top, simplified separately so the
// ring keeps its orientation instead of collapsing into a self-intersecting blob.
const right = rows.map((row) => [toX(row.last), toY(row.y)])
const left = rows
  .slice()
  .reverse()
  .map((row) => [toX(row.first), toY(row.y)])
const points = [...simplify(right, 0.5), ...simplify(left, 0.5)]

const round = (value) => Number(value.toFixed(2))
const path = points.map((point, index) => `${index === 0 ? 'M' : 'L'}${round(point[0])} ${round(point[1])}`).join(' ')
console.log(`bbox ${bw}x${bh} from ${width}x${height}; ${points.length} points after simplify`)
console.log(`${path} Z`)
