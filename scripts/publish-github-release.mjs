/**
 * 把同一版本的发布产物镜像到 GitHub Release。
 *
 * 与 `publish-gitee-release.mjs` 同一套本地预检（版本号精确匹配安装器、两端
 * buildId 一致、网页包版本一致），复用它的产物解析、网页打包与校验清单签名，
 * 只把「上传到哪个平台」换成 GitHub API。
 *
 * 用法：
 *   node scripts/publish-github-release.mjs <版本> <notes文件> [产物路径] [--desktop-only]
 *
 * 令牌：$GITHUB_TOKEN → .github-token.json（纯文本或 access_token 字段）→ .github-token。
 * 只判存在，不打印、不落盘。幂等：release 已存在则复用，附件「同名且体积一致」跳过。
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'

import {
  buildChecksumEntries,
  buildWebBundle,
  normalizeVersion,
  resolveAsset,
  resolveCargoTargetDir,
  resolveSigningKey,
  signChecksums,
  signingPublicKeyB64,
  validateBuildMetadata,
} from './publish-gitee-release.mjs'
import { parseManifest, verifyManifestSignature } from '../deploy/remote-relay/web-signature.mjs'
import { uploadSourcemaps } from './upload-sourcemaps.mjs'

const ROOT = resolve(import.meta.dirname, '..')
const SCRIPT_PATH = resolve(import.meta.filename)
const API = 'https://api.github.com'
const UPLOAD_API = 'https://uploads.github.com'
const RELEASE_NOTES_URL = 'https://github.com'

function usage() {
  return '用法：node scripts/publish-github-release.mjs <版本> <notes文件> [产物路径] [--desktop-only]'
}

/**
 * GitHub 服务端会把附件名里的空白换成 `.`（实测 `OMP Desktop_2.9.0_x64-setup.exe`
 * 变成 `OMP.Desktop_2.9.0_x64-setup.exe`）。上传时就按同一规则取名，校验清单里
 * 也用这个名字——否则清单条目与附件名对不上，下载方按名字校验必然失败。
 */
export function ghAssetName(filePath) {
  return basename(filePath).replace(/\s+/g, '.')
}

/** 从远端 URL 解析 owner/repo；支持 https / ssh / git@ 三种写法。 */
export function parseGithubRemote(url) {
  const m = /github\.com[:/]+([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/i.exec(
    String(url ?? '').trim(),
  )
  return m ? { owner: m[1], repo: m[2] } : null
}

/** 细粒度令牌用 Bearer；经典令牌用 token 方案（两者服务端都认，按前缀选文档写法）。 */
export function authScheme(token) {
  return String(token ?? '').startsWith('github_pat_') ? 'Bearer' : 'token'
}

export function readGithubToken() {
  for (const key of ['GITHUB_TOKEN', 'GH_TOKEN']) {
    const value = process.env[key]?.trim()
    if (value) return value
  }
  const jsonPath = join(ROOT, '.github-token.json')
  if (existsSync(jsonPath)) {
    const raw = readFileSync(jsonPath, 'utf8').replace(/^\uFEFF/, '').trim()
    if (raw) {
      if (raw.startsWith('{')) {
        try {
          const parsed = JSON.parse(raw)
          const value = parsed?.access_token || parsed?.token || parsed?.github_token
          if (typeof value === 'string' && value.trim()) return value.trim()
        } catch {
          // 绝不带 error.message：JSON.parse 报错会内嵌源文件出错位置的窗口
          throw new Error('解析 .github-token.json 失败：文件不是合法 JSON，请检查格式')
        }
      } else {
        return raw
      }
    }
  }
  const plainPath = join(ROOT, '.github-token')
  if (existsSync(plainPath)) {
    const value = readFileSync(plainPath, 'utf8').trim()
    if (value) return value
  }
  return ''
}

function resolveGithubRepo() {
  const remote = spawnSync('git', ['remote', 'get-url', 'github'], {
    cwd: ROOT,
    encoding: 'utf8',
  })
  if (remote.status !== 0) {
    throw new Error('仓库没有 github 远端；先 git remote add github <https://github.com/owner/repo.git>')
  }
  const parsed = parseGithubRemote(remote.stdout)
  if (!parsed) throw new Error(`无法从 github 远端解析 owner/repo：${remote.stdout.trim()}`)
  return parsed
}

function headersFor(token, extra = {}) {
  return {
    Authorization: `${authScheme(token)} ${token}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'omp-desktop-release',
    ...extra,
  }
}

const sleep = (ms) => new Promise((done) => setTimeout(done, ms))

async function ghFetch(url, { token, method = 'GET', body, headers = {}, label = 'github' } = {}) {
  let lastError
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const response = await fetch(url, { method, headers: headersFor(token, headers), body })
      // 404 / 422 是确定性答案，重试没有意义
      if (response.ok || [404, 422].includes(response.status)) return response
      lastError = new Error(`${label} HTTP ${response.status}`)
    } catch (error) {
      lastError = error
    }
    if (attempt < 3) await sleep(attempt * 1000)
  }
  throw new Error(`${label} 失败：${lastError?.message ?? lastError}`)
}

async function readJson(response) {
  try {
    return await response.json()
  } catch {
    return {}
  }
}

async function findRelease(token, owner, repo, tag) {
  const response = await ghFetch(`${API}/repos/${owner}/${repo}/releases/tags/${encodeURIComponent(tag)}`, {
    token,
    label: 'find-release',
  })
  if (response.status === 404) return null
  return readJson(response)
}

async function ensureRelease({ token, owner, repo, tag, notes }) {
  const existing = await findRelease(token, owner, repo, tag)
  if (existing?.id) {
    console.log(`  GitHub release 已存在（id=${existing.id}），复用并补齐附件`)
    return existing
  }
  const created = await ghFetch(`${API}/repos/${owner}/${repo}/releases`, {
    token,
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ tag_name: tag, name: tag, body: notes, target_commitish: 'main' }),
    label: 'create-release',
  })
  let release = await readJson(created)
  if (!created.ok || !release.id) {
    // 重试不是幂等的：请求可能已建成 release 而响应丢了，先按 tag 再查一次
    const again = await findRelease(token, owner, repo, tag)
    if (again?.id) return again
    throw new Error(`创建 GitHub release 失败：${JSON.stringify(release).slice(0, 500)}`)
  }
  return release
}

async function listAssets(token, owner, repo, releaseId) {
  const collected = []
  for (let page = 1; page <= 5; page++) {
    const response = await ghFetch(
      `${API}/repos/${owner}/${repo}/releases/${releaseId}/assets?per_page=100&page=${page}`,
      { token, label: 'list-assets' },
    )
    const rows = await readJson(response)
    if (!Array.isArray(rows) || rows.length === 0) break
    collected.push(...rows)
    if (rows.length < 100) break
  }
  return collected
}

/** 附件同名且体积一致即视为已上传；名字相同体积不同必须覆盖。 */
export function shouldSkipAsset(assets, name, size) {
  return (assets ?? []).some((asset) => asset?.name === name && Number(asset?.size) === Number(size))
}

async function deleteAsset(token, owner, repo, assetId) {
  const response = await ghFetch(`${API}/repos/${owner}/${repo}/releases/assets/${assetId}`, {
    token,
    method: 'DELETE',
    label: 'delete-asset',
  })
  if (!response.ok && response.status !== 404) throw new Error(`删除旧附件失败：HTTP ${response.status}`)
}

/** 上传单个附件；同名体积不同时先删再传（GitHub 不支持覆盖上传）。 */
async function uploadAsset({ token, owner, repo, releaseId, filePath, replace = false }) {
  const name = ghAssetName(filePath)
  const size = statSync(filePath).size
  const assets = await listAssets(token, owner, repo, releaseId)
  const same = assets.find((asset) => asset?.name === name)
  if (same && Number(same.size) === size && !replace) {
    console.log(`  附件已存在（同名同体积），跳过：${name}`)
    return
  }
  if (same) await deleteAsset(token, owner, repo, same.id)
  const response = await ghFetch(
    `${UPLOAD_API}/repos/${owner}/${repo}/releases/${releaseId}/assets?name=${encodeURIComponent(name)}`,
    {
      token,
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: readFileSync(filePath),
      label: `upload-${name}`,
    },
  )
  if (!response.ok) {
    const detail = await readJson(response)
    throw new Error(`上传附件 ${name} 失败：HTTP ${response.status} ${JSON.stringify(detail).slice(0, 300)}`)
  }
  console.log(`  已上传：${name}（${size} 字节）`)
}

/**
 * 生成并上传 `SHA256SUMS` 与 `SHA256SUMS.sig`。
 * 已存在且验签通过的清单会合并保留（两端产物分两次补传时不丢另一端的条目）。
 */
async function publishChecksums({ token, owner, repo, releaseId, files }) {
  const keyPem = resolveSigningKey()
  if (!keyPem) {
    console.warn('[publish-github] 未找到更新签名私钥，跳过 SHA256SUMS（GitHub 侧只挂产物）')
    return false
  }
  const publicKeyB64 = signingPublicKeyB64(keyPem)
  const pinnedPath = join(ROOT, 'src-tauri', 'update_pubkey.txt')
  const pinnedKey = existsSync(pinnedPath) ? readFileSync(pinnedPath, 'utf8').trim() : ''
  if (publicKeyB64 !== pinnedKey) {
    throw new Error('更新签名私钥与 src-tauri/update_pubkey.txt 不匹配：客户端会拒绝整份清单')
  }

  const assets = await listAssets(token, owner, repo, releaseId)
  const existingManifest = await fetchAssetText(assets, 'SHA256SUMS', token)
  const existingSignature = await fetchAssetText(assets, 'SHA256SUMS.sig', token)
  let entries = buildChecksumEntries(files).map(([hash, name]) => [hash, ghAssetName(name)])
  if (existingManifest && existingSignature && verifyManifestSignature(existingManifest, existingSignature, publicKeyB64)) {
    // 同一版本的两端产物可能分两次补传：保留既有清单里、仍挂在 release 上的其它条目
    const current = new Set(entries.map(([, name]) => name))
    const attached = new Set(assets.map((asset) => asset.name))
    const previous = parseManifest(existingManifest).filter(
      ([, name]) => !current.has(name) && attached.has(name),
    )
    entries = [...entries, ...previous].sort((left, right) => left[1].localeCompare(right[1]))
  }

  const manifest = entries.map(([hash, name]) => `${hash}  ${name}`).join('\n') + '\n'
  const dir = mkdtempSync(join(tmpdir(), 'gh-release-'))
  try {
    const manifestPath = join(dir, 'SHA256SUMS')
    const signaturePath = join(dir, 'SHA256SUMS.sig')
    writeFileSync(manifestPath, manifest, 'utf8')
    writeFileSync(signaturePath, `${signChecksums(manifest, keyPem)}\n`, 'utf8')
    // 清单最后传：中途失败时不会出现「清单指向不存在的包」
    await uploadAsset({ token, owner, repo, releaseId, filePath: manifestPath, replace: true })
    await uploadAsset({ token, owner, repo, releaseId, filePath: signaturePath, replace: true })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
  return true
}

/**
 * 读既有附件文本。
 *
 * 走 API 资产端点（`Accept: application/octet-stream` 会 302 到
 * objects.githubusercontent.com），不用 `browser_download_url`：后者在 github.com
 * 域名下，企业网络里常被整体阻断（本机实测 github.com 超时、api 与 objects 正常），
 * 结果是「复跑发布」在读取旧清单这一步就失败。读不到按「没有旧清单」处理，
 * 由本次文件重建，不阻断发布。
 */
async function fetchAssetText(assets, name, token) {
  const asset = assets.find((item) => item?.name === name)
  if (!asset?.url) return null
  try {
    const response = await fetch(asset.url, {
      headers: headersFor(token, { Accept: 'application/octet-stream' }),
    })
    if (!response.ok) return null
    const text = await response.text()
    return text.length <= 1024 * 1024 ? text : null
  } catch (error) {
    console.warn(`[publish-github] 读取既有 ${name} 失败（按无旧清单处理）：${error?.message ?? error}`)
    return null
  }
}

async function main(argv = process.argv.slice(2)) {
  const unknown = argv.filter((option) => option.startsWith('-') && option !== '--desktop-only')
  if (unknown.length) throw new Error(`未知参数：${unknown.join('、')}\n${usage()}`)
  const [rawVersion, notesFile, installerPath, ...extra] = argv.filter((option) => option !== '--desktop-only')
  if (!rawVersion || !notesFile || extra.length) throw new Error(usage())
  const desktopOnly = argv.includes('--desktop-only')

  const version = normalizeVersion(rawVersion)
  const notes = readFileSync(resolve(notesFile), 'utf8')
  const bundleDir = join(resolveCargoTargetDir(), 'release', 'bundle')
  const asset = await resolveAsset({
    version,
    assetPath: installerPath,
    nsisDir: join(bundleDir, 'nsis'),
    debDir: join(bundleDir, 'deb'),
  })
  const metadata = await validateBuildMetadata({ root: ROOT, version, installerPath: asset })
  const webBundle = await buildWebBundle(version, { desktopOnly })
  // 发布闸门：没有把该 buildId 的 SourceMap 归档送到 OmniDo 之前，不创建 release。
  await uploadSourcemaps({ root: ROOT, buildId: metadata.buildId, includeMobile: Boolean(webBundle) })
  console.log(`本地发布预检通过：${version}，buildId=${metadata.buildId}`)

  const token = readGithubToken()
  if (!token) {
    throw new Error('未找到 GitHub token。设置 $GITHUB_TOKEN，或在仓库根创建 .github-token.json / .github-token。')
  }
  const { owner, repo } = resolveGithubRepo()
  const tag = `v${version}`
  console.log(`=== 创建 GitHub release ${tag}（${owner}/${repo}）===`)
  const release = await ensureRelease({ token, owner, repo, tag, notes })
  console.log(`release id = ${release.id}`)

  await uploadAsset({ token, owner, repo, releaseId: release.id, filePath: asset })
  const published = [asset]
  if (webBundle) {
    await uploadAsset({ token, owner, repo, releaseId: release.id, filePath: webBundle })
    published.push(webBundle)
  } else {
    console.log('已显式指定 --desktop-only，跳过网页包上传')
  }
  await publishChecksums({ token, owner, repo, releaseId: release.id, files: published })

  console.log(`=== 完成: ${RELEASE_NOTES_URL}/${owner}/${repo}/releases/tag/${tag} ===`)
}

function isDirectInvocation() {
  return Boolean(process.argv[1]) && resolve(process.argv[1]) === SCRIPT_PATH
}

if (isDirectInvocation()) {
  main().catch((error) => {
    console.error(`[publish-github] 失败：${error?.message ?? error}`)
    process.exit(1)
  })
}
