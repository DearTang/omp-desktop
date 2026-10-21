/**
 * 生成最小可用的 Windows ICO（32x32 BGRA，未压缩 BMP 帧）：
 * 品牌色圆角方块 + 白色折线，与侧栏 logo 同款。`node scripts/make-icon.cjs`
 */
const fs = require('fs')
const path = require('path')

const SIZE = 32

function insideRoundedRect(x, y, size, radius) {
  if (x < radius && y < radius) return (x - radius) ** 2 + (y - radius) ** 2 <= radius ** 2
  if (x >= size - radius && y < radius) return (x - (size - 1 - radius)) ** 2 + (y - radius) ** 2 <= radius ** 2
  if (x < radius && y >= size - radius) return (x - radius) ** 2 + (y - (size - 1 - radius)) ** 2 <= radius ** 2
  if (x >= size - radius && y >= size - radius) {
    return (x - (size - 1 - radius)) ** 2 + (y - (size - 1 - radius)) ** 2 <= radius ** 2
  }
  return true
}

// 像素自底向上存 BGRA
const pixels = Buffer.alloc(SIZE * SIZE * 4)
const accent = [0xf0, 0x9d, 0x40, 0xff] // #409DF0 → BGRA
for (let y = 0; y < SIZE; y += 1) {
  for (let x = 0; x < SIZE; x += 1) {
    const offset = ((SIZE - 1 - y) * SIZE + x) * 4
    const filled = insideRoundedRect(x, y, SIZE, 7)
    // 折线：从左下到右上的 W 形路径近似
    const points = [
      [7, 21],
      [12, 13],
      [16, 17],
      [21, 9],
      [25, 9],
    ]
    let onLine = false
    for (let p = 0; p < points.length - 1; p += 1) {
      const [x1, y1] = points[p]
      const [x2, y2] = points[p + 1]
      for (let t = 0; t <= 1; t += 0.02) {
        const lx = Math.round(x1 + (x2 - x1) * t)
        const ly = Math.round(y1 + (y2 - y1) * t)
        if (Math.abs(x - lx) <= 1 && Math.abs(y - ly) <= 1) onLine = true
      }
    }
    if (!filled) {
      pixels[offset + 3] = 0
    } else if (onLine) {
      pixels.set([0xff, 0xff, 0xff, 0xff], offset)
    } else {
      pixels.set(accent, offset)
    }
  }
}

// AND mask（1bpp，全 0 = 使用 alpha）
const maskRow = Math.ceil(SIZE / 32) * 4
const andMask = Buffer.alloc(maskRow * SIZE)

const bmpHeader = Buffer.alloc(40)
bmpHeader.writeUInt32LE(40, 0)
bmpHeader.writeInt32LE(SIZE, 4)
bmpHeader.writeInt32LE(SIZE * 2, 8)
bmpHeader.writeUInt16LE(1, 12)
bmpHeader.writeUInt16LE(32, 14)
bmpHeader.writeUInt32LE(0, 20)
bmpHeader.writeUInt32LE(pixels.length + andMask.length, 24)

const image = Buffer.concat([bmpHeader, pixels, andMask])

const header = Buffer.alloc(6)
header.writeUInt16LE(0, 0)
header.writeUInt16LE(1, 2)
header.writeUInt16LE(1, 4)

const entry = Buffer.alloc(16)
entry[0] = SIZE
entry[1] = SIZE
entry[2] = 0
entry[3] = 0
entry.writeUInt16LE(1, 4)
entry.writeUInt16LE(32, 6)
entry.writeUInt32LE(image.length, 8)
entry.writeUInt32LE(22, 12)

const outPath = path.join(__dirname, '..', 'src-tauri', 'icons', 'icon.ico')
fs.mkdirSync(path.dirname(outPath), { recursive: true })
fs.writeFileSync(outPath, Buffer.concat([header, entry, image]))
console.log('written', outPath)
