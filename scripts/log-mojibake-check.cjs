// 检查乱码行的时间分布 + 确认哪些问题在当前版本仍复现
const fs = require('fs')
const path = require('path')

if (!process.argv[2] && !process.env.LOCALAPPDATA) {
  console.error('缺少日志目录：请传入目录参数，或仅在 Windows 设置 LOCALAPPDATA 后运行。')
  process.exit(1)
}
const dir = process.argv[2] || path.join(process.env.LOCALAPPDATA, 'com.argustang.ompdesktop', 'logs')
const files = fs.readdirSync(dir).filter((f) => f.endsWith('.log'))

// 乱码特征：UTF-8 里出现 GBK 误解的汉字组合
const MOJI = /[\u9382\u4f5c\u4f60\u4e0d\u8fd9\u4e2a\u4e86\u6211\u4ed6\u5979\u8bf4\u5c31\u90a3]/g

console.log('=== 乱码行按文件统计（找 UTF-8/GBK 混写）===')
for (const f of files) {
  const buf = fs.readFileSync(path.join(dir, f))
  const txt = buf.toString('latin1') // 按字节看，避免 UTF-8 解码吞掉证据
  // 找典型 GBK 解码痕迹：单个高位字节后跟中文
  const lines = txt.split(/\r?\n/)
  let bad = 0
  const samples = []
  for (const line of lines) {
    if (/[\u00c0-\u00ff]{2,}/.test(line) && /[\u00e4-\u00e9]/.test(line)) {
      bad++
      if (samples.length < 2) samples.push(line.slice(0, 130))
    }
  }
  if (bad > 0) console.log(`${f}: ${bad} 行可疑  例: ${samples[0] || ''}`)
}

console.log('\n=== 当前版本（10-24 之后）是否仍有问题 ===')
const recent = files.filter((f) => /2026-10-2[45]|app\.log|app-error\.log/.test(f))
for (const f of recent) {
  const txt = fs.readFileSync(path.join(dir, f), 'utf8')
  const counts = {}
  const pats = {
    'i18n SyntaxError': /SyntaxError: 10/g,
    'quota 请先填写 API Key': /请先填写 API Key/g,
    '配额请求失败': /配额请求失败/g,
    '未处理 Promise': /未处理的 Promise 拒绝/g,
    '429 Too Many': /Too Many Requests/g,
    'structuredClone': /structuredClone/g,
    'startsWith undefined': /reading 'startsWith'/g,
    'Model not found': /Model not found/g,
    '会话已关闭': /会话已关闭/g,
  }
  for (const [k, re] of Object.entries(pats)) {
    const m = txt.match(re)
    if (m) counts[k] = m.length
  }
  if (Object.keys(counts).length) console.log(f, JSON.stringify(counts))
}
