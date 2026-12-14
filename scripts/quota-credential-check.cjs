// 验证 models.yml 里各 provider 是否有 apiKey（不打印明文 Key，只打印长度）
const fs = require('fs')
const path = require('path')
const os = require('os')

const file = process.argv[2] || path.join(os.homedir(), '.omp', 'agent', 'models.yml')
const text = fs.readFileSync(file, 'utf8')

// 极简 YAML 缩进解析：只取 providers 下每个二级键的 apiKey/baseUrl
const lines = text.split(/\r?\n/)
let inProviders = false
let current = null
const providers = {}

for (const line of lines) {
  if (/^providers:\s*$/.test(line)) { inProviders = true; continue }
  if (!inProviders) continue
  if (/^\S/.test(line)) { inProviders = false; continue }
  const m2 = line.match(/^ {2}([^:\s][^:]*):\s*$/)
  if (m2) { current = m2[1].trim(); providers[current] = {}; continue }
  const m3 = line.match(/^ {4}(apiKey|baseUrl|auth|api):\s*(.*)$/)
  if (m3 && current) providers[current][m3[1]] = m3[2].trim()
}

console.log('providers 解析结果：')
for (const [id, v] of Object.entries(providers)) {
  const keyLen = (v.apiKey || '').length
  console.log(`  ${id}: apiKey 长度=${keyLen} ${keyLen === 0 ? '  ← 空！' : ''} baseUrl=${(v.baseUrl || '(无)').slice(0, 40)}`)
}

// 模拟 provider_credential 的判定：find(item.id == provider_id)
const quotaSourcesFile = process.argv[3] || path.join(process.env.APPDATA || os.homedir(), 'com.argustang.ompdesktop', 'quota-sources.json')
const quotaSources = JSON.parse(fs.readFileSync(quotaSourcesFile, 'utf8'))
console.log('\n配额源 → 凭据解析（模拟 provider_credential）：')
for (const src of quotaSources) {
  if (!src.enabled) { console.log(`  ${src.providerId}: 已停用`); continue }
  const usesProviderKey = !['custom', 'accountToken'].includes(src.credential)
  if (!usesProviderKey) { console.log(`  ${src.providerId}: 凭据=${src.credential}（不走 providerKey）`); continue }
  const hit = Object.keys(providers).find((id) => id === src.providerId)
  const keyLen = hit ? (providers[hit].apiKey || '').length : 0
  console.log(`  ${src.providerId}: credential=${src.credential} 匹配=${hit || '未匹配'} apiKey长度=${keyLen} ${keyLen === 0 ? ' ← 会报「请先填写 API Key」' : ''}`)
}
