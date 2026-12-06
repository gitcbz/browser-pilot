// Decode a PNG (8-bit RGB/RGBA, non-interlaced) and print a dark-pixel mask so the cursor
// silhouette can be measured instead of guessed.
//   node scripts/read-mask.mjs <file.png>
import fs from 'node:fs'
import zlib from 'node:zlib'

const file = process.argv[2]
if (!file) {
  console.error('usage: node scripts/read-mask.mjs <file.png>')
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
  } else if (type === 'IDAT') {
    idat.push(data)
  } else if (type === 'IEND') break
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

const at = (x, y) => {
  const i = (y * width + x) * channels
  return [pixels[i], pixels[i + 1], pixels[i + 2], channels === 4 ? pixels[i + 3] : 255]
}

// Dark mask = clearly darker than the page around it; also report alpha coverage.
let minX = width
let maxX = -1
let minY = height
let maxY = -1
const rows = []
for (let y = 0; y < height; y += 1) {
  let row = ''
  let first = -1
  let last = -1
  for (let x = 0; x < width; x += 1) {
    const [r, g, b, a] = at(x, y)
    const lum = (r + g + b) / 3
    const dark = a > 60 && lum < 110
    row += dark ? '#' : a > 60 && lum < 200 ? '+' : '.'
    if (dark) {
      if (first < 0) first = x
      last = x
      minX = Math.min(minX, x)
      maxX = Math.max(maxX, x)
      minY = Math.min(minY, y)
      maxY = Math.max(maxY, y)
    }
  }
  rows.push({ y, first, last, row })
}

console.log(`${file}  ${width}x${height}  channels=${channels}`)
console.log(`dark bbox: x ${minX}..${maxX}  y ${minY}..${maxY}  (${maxX - minX + 1}x${maxY - minY + 1})`)
for (const row of rows) console.log(`${String(row.y).padStart(3)} ${row.row}`)
console.log('row extents (normalised to bbox):')
for (const row of rows) {
  if (row.first < 0) continue
  const nx1 = ((row.first - minX) / (maxX - minX + 1)).toFixed(2)
  const nx2 = ((row.last - minX) / (maxX - minX + 1)).toFixed(2)
  const ny = ((row.y - minY) / (maxY - minY + 1)).toFixed(2)
  console.log(`  y=${ny}  x ${nx1} .. ${nx2}`)
}
