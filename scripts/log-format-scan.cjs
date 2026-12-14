// 定位非标准格式日志行的来源文件与编码
const fs = require('fs')
const path = require('path')

if (!process.argv[2] && !process.env.LOCALAPPDATA) {
  console.error('缺少日志目录：请传入目录参数，或仅在 Windows 设置 LOCALAPPDATA 后运行。')
  process.exit(1)
}
const dir = process.argv[2] || path.join(process.env.LOCALAPPDATA, 'com.argustang.ompdesktop', 'logs')
const since = Date.now() - 3 * 24 * 3600 * 1000

// 标准格式（tauri-plugin-log）：[YYYY-MM-DD HH:MM:SS.mmm][pid:N][LEVEL] ...
const STD = /^\[\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d+\]\[pid:\d+\]\[(DEBUG|INFO|WARN|ERROR)\]/
// omp CLI 格式：[YYYY-MM-DD HH:MM:SS][LEVEL][module] ...
const CLI = /^\[\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\]\[(DEBUG|INFO|WARN|ERROR)\]/

const stats = new Map()

for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.log'))) {
  const buf = fs.readFileSync(path.join(dir, f))
  const txt = buf.toString('utf8')
  let std = 0, cli = 0, other = 0, sample = null
  const cliSamples = []
  for (const line of txt.split(/\r?\n/)) {
    if (!line.trim()) continue
    if (STD.test(line)) { std++; continue }
    if (CLI.test(line)) { cli++; if (cliSamples.length < 3) cliSamples.push(line.slice(0, 120)); continue }
    other++
    if (!sample) sample = line.slice(0, 160)
  }
  // 乱码检测：UTF-8 解码后出现典型 GBK 误解特征
  const mojibake = (txt.match(/\u00e[0-9a-f]{2}|\u9382\u4f5c/g) || []).length
  const key = f
  stats.set(key, { std, cli, other, mojibake, sample, cliSamples })
}

console.log('文件'.padEnd(42), 'std'.padStart(6), 'cli'.padStart(6), 'other'.padStart(6), 'mojibake'.padStart(9))
for (const [f, s] of stats) {
  console.log(f.padEnd(42), String(s.std).padStart(6), String(s.cli).padStart(6), String(s.other).padStart(6), String(s.mojibake).padStart(9))
}

console.log('\n=== 非标准格式样本 ===')
for (const [f, s] of stats) {
  if (s.other > 0) console.log(f, '=>', s.sample)
}
console.log('\n=== CLI 格式样本 ===')
for (const [f, s] of stats) {
  if (s.cliSamples.length) console.log(f, '=>', s.cliSamples[0])
}
