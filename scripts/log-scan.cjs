// 聚合最近 3 天的应用日志错误，按「去掉时间戳/数字后的模式」计数
const fs = require('fs')
const path = require('path')

if (!process.argv[2] && !process.env.LOCALAPPDATA) {
  console.error('缺少日志目录：请传入目录参数，或仅在 Windows 设置 LOCALAPPDATA 后运行。')
  process.exit(1)
}
const dir = process.argv[2] || path.join(process.env.LOCALAPPDATA, 'com.argustang.ompdesktop', 'logs')
const since = Date.now() - 3 * 24 * 3600 * 1000

function files() {
  return fs.readdirSync(dir).filter((f) => f.endsWith('.log'))
}

function parse(line) {
  // [2026-10-23 17:53:40.339][pid:52128][ERROR] ...
  const m = line.match(/^\[(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d+)\]\[pid:(\d+)\]\[(\w+)\]\s*(.*)$/)
  if (!m) return null
  return { ts: m[1], pid: m[2], level: m[3], rest: m[4] }
}

const buckets = new Map()
const byDay = new Map()
const rawLines = []

for (const f of files()) {
  const p = path.join(dir, f)
  const st = fs.statSync(p)
  const txt = fs.readFileSync(p, 'utf8')
  for (const line of txt.split(/\r?\n/)) {
    if (!line.trim()) continue
    const rec = parse(line)
    if (!rec) continue
    const t = new Date(rec.ts.replace(' ', 'T')).getTime()
    if (t < since) continue
    const day = rec.ts.slice(0, 10)
    const key = rec.level + '|' + normalize(rec.rest)
    buckets.set(key, (buckets.get(key) || 0) + 1)
    byDay.set(day, (byDay.get(day) || 0) + 1)
    rawLines.push({ file: f, ...rec })
  }
}

function normalize(rest) {
  return rest
    .replace(/\d{2}:\d{2}:\d{2}\.\d+/g, '<t>')
    .replace(/\bpid[:=]?\d+/gi, 'pid:<n>')
    .replace(/\d+/g, '<n>')
    .slice(0, 220)
}

const sorted = [...buckets.entries()].sort((a, b) => b[1] - a[1])
console.log('=== 按天行数 ===')
for (const [d, c] of [...byDay.entries()].sort()) console.log(d, c)
console.log('\n=== 错误模式 TOP 30（共 ' + buckets.size + ' 种） ===')
for (const [k, c] of sorted.slice(0, 30)) console.log(c + '\t' + k)
console.log('\n=== 最近 20 行原始 ===')
for (const l of rawLines.slice(-20)) console.log(l.file + ' | ' + l.level + ' | ' + l.rest.slice(0, 200))
