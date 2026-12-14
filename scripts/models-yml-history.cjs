// 对比 models.yml 各版本里各 provider 的 apiKey 是否存在（只打印长度）
const fs = require('fs')
const path = require('path')
const os = require('os')

const dir = process.argv[2] || path.join(os.homedir(), '.omp', 'agent')
const files = fs.readdirSync(dir).filter((f) => /^models\.yml/.test(f))

function parse(text) {
  const lines = text.split(/\r?\n/)
  let inProviders = false
  let current = null
  const out = {}
  for (const line of lines) {
    if (/^providers:\s*$/.test(line)) { inProviders = true; continue }
    if (!inProviders) continue
    if (/^\S/.test(line)) { inProviders = false; continue }
    const m2 = line.match(/^ {2}([^:\s][^:]*):\s*$/)
    if (m2) { current = m2[1].trim(); out[current] = { apiKeyLen: 0, hasBase: false }; continue }
    const m3 = line.match(/^ {4}(apiKey|baseUrl):\s*(.*)$/)
    if (m3 && current) {
      if (m3[1] === 'apiKey') out[current].apiKeyLen = (m3[2].trim() || '').length
      else out[current].hasBase = true
    }
  }
  return out
}

for (const f of files.sort()) {
  const p = path.join(dir, f)
  const st = fs.statSync(p)
  const providers = parse(fs.readFileSync(p, 'utf8'))
  const summary = Object.entries(providers)
    .map(([id, v]) => `${id}=${v.apiKeyLen}`)
    .join(' ')
  console.log(`${f}  (mtime ${st.mtime.toISOString().slice(0, 16)})`)
  console.log(`    ${summary}`)
}
