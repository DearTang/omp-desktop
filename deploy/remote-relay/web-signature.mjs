/**
 * 网页包上线前的来源校验：release 附带的 `SHA256SUMS` + ed25519 签名。
 *
 * 为什么需要：stage 只对账包名与包内 version.json。发布账号被接管后，往同一个
 * release 传一个同名的恶意包就能过——而网页包会被推给全部手机，再经命令代理
 * 控制所有桌面，威胁与安装包同级。桌面端的自动更新早就防这一手
 * （`src-tauri/src/update_sign.rs`），这里是同一条规则的中继侧。
 *
 * 规则与公钥都与桌面端一致：
 *   - 公钥是 `update-pubkey.txt`（base64 的 32 字节 raw ed25519），内容与
 *     `src-tauri/update_pubkey.txt` 相同，由测试钉住；私钥只存在于发布机。
 *   - 校验顺序固定「先验签名，再比哈希」：签名无效时清单本身不可信。
 *   - fail-closed：缺清单、缺签名、签名不对、哈希不符，一律拒绝。
 */
import { createHash, createPublicKey, verify } from 'node:crypto'
import { readFileSync } from 'node:fs'

/** SubjectPublicKeyInfo 的 DER 头（Ed25519）：Node 的 verify 要 SPKI 形态的公钥。 */
const SPKI_PREFIX_ED25519 = Buffer.from('302a300506032b6570032100', 'hex')

/** base64 的 32 字节 raw ed25519 公钥 → Node 可用的 KeyObject；长度不对直接抛错。 */
export function decodePublicKey(publicKeyB64) {
  const raw = Buffer.from(String(publicKeyB64).trim(), 'base64')
  if (raw.length !== 32) throw new Error(`发布公钥应为 32 字节，实际 ${raw.length}`)
  return createPublicKey({ key: Buffer.concat([SPKI_PREFIX_ED25519, raw]), format: 'der', type: 'spki' })
}

/** 读仓库里的发布公钥，并顺手校验形态：坏公钥宁可启动时就暴露。 */
export function loadUpdatePublicKey(path = new URL('./update-pubkey.txt', import.meta.url)) {
  const publicKeyB64 = readFileSync(path, 'utf8').trim()
  decodePublicKey(publicKeyB64)
  return publicKeyB64
}

/** 校验清单签名。`signatureB64` 是对**清单原始字节**的签名；坏签名只返回 false。 */
export function verifyManifestSignature(manifest, signatureB64, publicKeyB64) {
  const signature = Buffer.from(String(signatureB64).trim(), 'base64')
  return (
    signature.length === 64 && verify(null, Buffer.from(manifest, 'utf8'), decodePublicKey(publicKeyB64), signature)
  )
}

/**
 * 解析 `sha256sum` 格式：`<64 位十六进制><空白><文件名>`，忽略空行与 `#` 注释。
 *
 * 不能按空白切成两段：文件名里允许空格。二进制模式的条目文件名带 `*` 前缀，
 * 一并剥掉——两条口径都与桌面端 parse_manifest 相同。
 * @returns {Array<[hash, name]>}
 */
export function parseManifest(manifest) {
  const entries = []
  for (const line of String(manifest).split(/\r?\n/)) {
    const match = /^\s*([0-9a-fA-F]{64})\s+\*?(.+?)\s*$/.exec(line)
    if (match) entries.push([match[1].toLowerCase(), match[2]])
  }
  return entries
}

/**
 * 校验网页包。
 *
 * @param {Buffer} bundle 包的字节
 * @param {string} assetName 清单里登记的文件名（remote-web-<version>.tar.gz）
 * @returns {{ ok: true, hash: string } | { ok: false, reason: string }}
 */
export function verifyWebBundle({ bundle, assetName, manifest, signatureB64, publicKeyB64 }) {
  if (!manifest) return { ok: false, reason: 'release 上没有 SHA256SUMS' }
  if (!signatureB64) return { ok: false, reason: 'release 上没有 SHA256SUMS.sig' }
  if (!verifyManifestSignature(manifest, signatureB64, publicKeyB64)) {
    return { ok: false, reason: 'SHA256SUMS 签名无效' }
  }
  // 先按文件名精确找；托管方可能改写过附件名，找不到再按「唯一的 .tar.gz 条目」
  // 兜底——口径同桌面端 verify_asset_hash。零个或多个候选都不猜。
  const entries = parseManifest(manifest)
  const named = entries.find(([, name]) => name === assetName)
  const tarballs = entries.filter(([, name]) => name.endsWith('.tar.gz'))
  const expected = named?.[0] ?? (tarballs.length === 1 ? tarballs[0][0] : undefined)
  if (!expected) return { ok: false, reason: `SHA256SUMS 里没有 ${assetName}` }
  const actual = createHash('sha256').update(bundle).digest('hex')
  if (actual !== expected) return { ok: false, reason: '网页包哈希与 SHA256SUMS 不符' }
  return { ok: true, hash: actual }
}
