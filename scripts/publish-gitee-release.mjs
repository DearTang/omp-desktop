#!/usr/bin/env node
/**
 * 为 OMP Desktop 创建 Gitee release 并附上构建好的发布产物。
 *
 * 两端渠道产物不同（同一个版本号、不同安装方式），按扩展名区分：
 *   Windows → NSIS 安装器 *-setup.exe（pnpm tauri:build）
 *   Linux   → deb 包 *.deb（pnpm tauri:build:linux）
 * 不再硬钉 NSIS：Linux 上没有 makensis，构建不出 *-setup.exe，硬校验会让
 * Linux 发版根本走不到上传那一步。
 *
 * 用法：
 *   node scripts/publish-gitee-release.mjs <version> <notes-file> [installer-path] [--desktop-only]
 *
 *   --desktop-only  显式允许本次只发桌面端；否则缺少 dist-mobile 构建产物时拒绝发布
 *   version         不带 "v" 前缀的版本号，如 "1.10.0"（tag 为 v1.10.0）
 *   notes-file      Markdown 文件，内容作为 release 正文
 *   installer-path  可选；推荐显式传入本次构建的 *-setup.exe 或 *.deb。省略时在
 *                   bundle/nsis 与 bundle/deb 两个目录里找唯一精确匹配版本的文件
 *                   （兼容旧调用）。
 *
 * 发布前会同时校验产物文件名、dist/version.json 的 semver/buildId/buildTime，
 * 以及产物是否晚于该构建元数据。网络请求发生前完成全部本地校验。
 *
 * Token 解析（取第一个非空者）：
 *   1. $GITEE_TOKEN 环境变量
 *   2. 仓库根 .gitee-token 文件（旧约定）
 *   3. 仓库根 .gitee-token.json 的 access_token 字段
 *
 * 任何路径都不得把 token 值打印或写进报错——包括 JSON.parse 自己的 message
 * （它会内嵌源文件出错位置前后约十个字符的窗口，正好落在 access_token 上）。
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash, createPrivateKey, createPublicKey, sign as signEd25519 } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { readFile, readdir, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { parseManifest, verifyManifestSignature } from '../deploy/remote-relay/web-signature.mjs'
import { uploadSourcemaps } from './upload-sourcemaps.mjs'

const SCRIPT_PATH = fileURLToPath(import.meta.url)
const ROOT = resolve(dirname(SCRIPT_PATH), '..')
const OWNER = 'argustang'
const REPO = 'omp-desktop'
const API = `https://gitee.com/api/v5/repos/${OWNER}/${REPO}`
const MAX_ATTEMPTS = 4
const SEMVER_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/

export function normalizeVersion(rawVersion) {
  const version = String(rawVersion ?? '').trim().replace(/^v/i, '')
  if (!version) throw new Error('发布版本号不能为空')
  if (!SEMVER_PATTERN.test(version)) throw new Error(`发布版本号不是有效 semver：${version}`)
  return version
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** 发布产物的两种渠道形态：Windows NSIS 安装器与 Linux deb 包。
 *
 * 两端产物本来就不一样（同一个版本号、不同安装方式），按扩展名区分渠道，
 * 不再硬钉 NSIS——Linux 上没有 makensis，构建不出 *-setup.exe。 */
const ASSET_CHANNELS = [
  { suffix: '-setup.exe', label: 'Windows NSIS 安装器' },
  { suffix: '.deb', label: 'Linux deb 包' },
]

/** 文件名命中的渠道；都不命中返回 null。 */
function assetChannel(fileName) {
  const lower = fileName.toLowerCase()
  return ASSET_CHANNELS.find((channel) => lower.endsWith(channel.suffix)) ?? null
}

function hasExactInstallerVersion(fileName, version) {
  if (!assetChannel(fileName)) return false
  const token = new RegExp(`(?<![0-9A-Za-z])v?${escapeRegExp(version)}(?![0-9A-Za-z])`, 'i')
  return token.test(fileName)
}

export function assertVersionedInstallerName(fileName, version) {
  if (!assetChannel(fileName)) {
    throw new Error(
      `安装包 ${fileName} 不是受支持的发布产物：Windows 需 *-setup.exe，Linux 需 *.deb`,
    )
  }
  if (!hasExactInstallerVersion(fileName, version)) {
    throw new Error(`安装包 ${fileName} 不包含精确版本号 ${version}`)
  }
  return fileName
}

/** NSIS 安装器体积下限：Tauri 桌面端正常在数 MB 量级，低于 1 MiB 一定是构建被截断 */
const MIN_INSTALLER_BYTES = 1024 * 1024

export function assertInstallerSize(fileName, size) {
  if (size < MIN_INSTALLER_BYTES) {
    throw new Error(
      `安装器 ${fileName} 体积异常（${size} 字节）：构建被中断、磁盘写满或被安全软件隔离，` +
        '它会通过全部本地预检并被当成正式安装包发布。请删除该文件后重新构建。',
    )
  }
  return size
}

async function validateInstaller(installerPath, version) {
  const absolutePath = resolve(installerPath)
  let stats
  try {
    stats = await stat(absolutePath)
  } catch (error) {
    if (error?.code === 'ENOENT') throw new Error(`指定的安装器路径不存在：${absolutePath}`)
    throw new Error(`无法读取指定的安装器路径 ${absolutePath}：${error.message}`)
  }
  if (!stats.isFile()) throw new Error(`指定的安装器路径不是文件：${absolutePath}`)
  assertVersionedInstallerName(basename(absolutePath), version)
  // 文件名版本号 + mtime 都对，但 0 字节/被截断的产物同样能过那两关
  assertInstallerSize(basename(absolutePath), stats.size)
  return { path: absolutePath, stats }
}

export function resolveCargoTargetDir() {
  const envTarget = process.env.CARGO_TARGET_DIR?.trim()
  if (envTarget) return resolve(envTarget)
  const metadata = JSON.parse(
    execFileSync(
      'cargo',
      [
        'metadata',
        '--manifest-path',
        join(ROOT, 'src-tauri', 'Cargo.toml'),
        '--no-deps',
        '--format-version',
        '1',
      ],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    ),
  )
  if (!metadata.target_directory) throw new Error('cargo metadata 未返回 target_directory')
  return resolve(metadata.target_directory)
}

export async function resolveAsset({ version, assetPath, nsisDir, debDir }) {
  if (assetPath) {
    const installer = await validateInstaller(assetPath, version)
    return installer.path
  }

  // 两个渠道目录都可以传：本机构建了哪端的产物就传哪端。目录不存在不是错误
  // ——Windows 机器没有 bundle/deb、Linux 机器没有 bundle/nsis 都是正常的，
  // 两侧都找不到候选才报错。
  const searchDirs = [
    ['nsis', nsisDir],
    ['deb', debDir],
  ].filter(([, dir]) => Boolean(dir))
  if (!searchDirs.length) {
    throw new Error('省略安装包路径时必须提供 NSIS 或 deb 目录')
  }

  const candidates = []
  const missingDirs = []
  for (const [, dir] of searchDirs) {
    const absoluteDir = resolve(dir)
    let dirStats
    try {
      dirStats = await stat(absoluteDir)
    } catch (error) {
      if (error?.code === 'ENOENT') {
        missingDirs.push(absoluteDir)
        continue
      }
      throw new Error(`无法读取安装包目录 ${absoluteDir}：${error.message}`)
    }
    if (!dirStats.isDirectory()) throw new Error(`安装包路径不是目录：${absoluteDir}`)

    const entries = await readdir(absoluteDir, { withFileTypes: true })
    for (const entry of entries) {
      if (entry.isFile() && hasExactInstallerVersion(entry.name, version)) {
        candidates.push(join(absoluteDir, entry.name))
      }
    }
  }

  if (!candidates.length) {
    if (missingDirs.length === searchDirs.length) {
      throw new Error(
        `未找到安装包目录：${missingDirs.join('、')}。请先运行 pnpm tauri:build（Windows）或 pnpm tauri:build:linux（Linux）。`,
      )
    }
    const searched = searchDirs.map(([, dir]) => resolve(dir)).join('、')
    throw new Error(
      `${searched} 中没有文件名精确包含版本 ${version} 的发布产物（*-setup.exe / *.deb）`,
    )
  }
  if (candidates.length > 1) {
    throw new Error(
      `找到多个版本 ${version} 的安装包：${candidates.map((path) => basename(path)).join(', ')}。请显式传入安装包路径。`,
    )
  }

  const installer = await validateInstaller(candidates[0], version)
  return installer.path
}

export async function validateBuildMetadata({ root, version, installerPath }) {
  const metadataPath = join(root, 'dist', 'version.json')
  let metadataText
  let metadataStats
  try {
    ;[metadataText, metadataStats] = await Promise.all([
      readFile(metadataPath, 'utf8'),
      stat(metadataPath),
    ])
  } catch (error) {
    if (error?.code === 'ENOENT') {
      throw new Error(`发布前缺少 dist/version.json；请先运行 pnpm build`)
    }
    throw new Error(`无法读取 dist/version.json：${error.message}`)
  }

  let metadata
  try {
    metadata = JSON.parse(metadataText)
  } catch (error) {
    throw new Error(`dist/version.json 不是有效 JSON：${error.message}`)
  }

  for (const field of ['buildId', 'semver', 'buildTime']) {
    if (typeof metadata[field] !== 'string' || !metadata[field].trim()) {
      throw new Error(`dist/version.json 缺少有效的 ${field}`)
    }
  }
  if (metadata.semver !== version) {
    throw new Error(
      `dist/version.json semver ${metadata.semver} 与发布版本 ${version} 不一致；请重新构建前端`,
    )
  }
  if (!Number.isFinite(Date.parse(metadata.buildTime))) {
    throw new Error(`dist/version.json buildTime 不是有效时间：${metadata.buildTime}`)
  }

  const installer = await validateInstaller(installerPath, version)
  if (installer.stats.mtimeMs < metadataStats.mtimeMs) {
    throw new Error(
      `安装器 ${basename(installer.path)} 早于 dist/version.json，疑似旧构建产物；请重新构建安装器`,
    )
  }

  return {
    buildId: metadata.buildId,
    semver: metadata.semver,
    buildTime: metadata.buildTime,
  }
}

function resolveToken() {
  if (process.env.GITEE_TOKEN?.trim()) return process.env.GITEE_TOKEN.trim()
  const tokenFile = join(ROOT, '.gitee-token')
  // 取第一个**非空**者：空的旧约定文件不能短路掉有效的 .gitee-token.json
  if (existsSync(tokenFile)) {
    const legacy = readFileSync(tokenFile, 'utf8').trim()
    if (legacy) return legacy
  }
  const jsonTokenFile = join(ROOT, '.gitee-token.json')
  if (existsSync(jsonTokenFile)) {
    try {
      const raw = readFileSync(jsonTokenFile, 'utf8').replace(/^\uFEFF/, '')
      const parsed = JSON.parse(raw)
      return typeof parsed?.access_token === 'string' ? parsed.access_token.trim() : ''
    } catch {
      // 绝不带 error.message：Node 20+ 的 JSON.parse 报错会内嵌源文件出错位置
      // 前后约十个字符的窗口，那正是 access_token 所在之处。只说格式问题。
      throw new Error('解析 .gitee-token.json 失败：文件不是合法 JSON，请检查格式')
    }
  }
  return ''
}

async function fetchWithRetry(url, init, label) {
  let lastError
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    try {
      return await fetch(url, init)
    } catch (error) {
      lastError = error
      if (attempt < MAX_ATTEMPTS) {
        const waitMs = 2000 * attempt
        console.error(`  [${label}] 网络错误(${attempt}/${MAX_ATTEMPTS})，${waitMs}ms 后重试: ${error.message || error}`)
        await sleep(waitMs)
      }
    }
  }
  throw lastError
}

/** 按 tag 查已存在的 release（创建重试后的兜底；查不到返回 null，不抛）。
 *  GET 也走 Authorization 头而不是 URL 查询参数：带 token 的 URL 会进系统代理
 *  与各类网络日志，请求头不会。 */
async function findReleaseByTag(token, tag) {
  try {
    const response = await fetchWithRetry(
      `${API}/releases/tags/${encodeURIComponent(tag)}`,
      { method: 'GET', headers: { Authorization: `token ${token}` } },
      'find-release',
    )
    if (!response.ok) return null
    const body = await response.json().catch(() => ({}))
    return body?.id ? body : null
  } catch (error) {
    console.error(`  [find-release] 查询既有 release 失败，按新建处理: ${error.message || error}`)
    return null
  }
}

/**
 * 查同名附件。
 *
 * 只比字节数是不够的：不同版本的安装器长度可能完全相同，此时会把**内容不同**
 * 的新包误判成"已存在"而跳过上传，release 里留下的还是上一次的旧二进制。
 * Gitee 的附件元数据不带摘要，所以这里不猜——同名即视为需要覆盖，
 * 让上传失败时由用户显式决定（AGENTS.md 也明确要求不要自动删改既有 release）。
 */
async function listAttachments(token, releaseId) {
  try {
    const response = await fetchWithRetry(
      `${API}/releases/${releaseId}/attach_files`,
      { method: 'GET', headers: { Authorization: `token ${token}` } },
      'list-attach',
    )
    if (!response.ok) return null
    const list = await response.json().catch(() => [])
    return Array.isArray(list) ? list : null
  } catch (error) {
    console.error(`  [list-attach] 列出附件失败，继续尝试上传: ${error.message || error}`)
    return null
  }
}

async function findAttachment(token, releaseId, fileName) {
  const list = await listAttachments(token, releaseId)
  return list?.find((item) => item?.name === fileName) ?? null
}

/** 删除同名附件。清单/签名的内容长度固定，不能靠「同名同体积」判断内容未变。 */
async function deleteAttachment(token, releaseId, attachment) {
  const response = await fetchWithRetry(
    `${API}/releases/${releaseId}/attach_files/${attachment.id}`,
    { method: 'DELETE', headers: { Authorization: `token ${token}` } },
    'delete-attach',
  )
  // 404 表示另一并发发布已删掉它，后到的上传继续即可。
  if (!response.ok && response.status !== 404) {
    const body = await response.text().catch(() => '')
    throw new Error(`删除旧附件 ${attachment.name} 失败：HTTP ${response.status} ${body}`)
  }
}

function usage() {
  return 'usage: node scripts/publish-gitee-release.mjs <version> <notes-file> [installer-path] [--desktop-only]'
}

/**
 * 上传一个附件到 release。
 *
 * 抽成函数是因为现在有**两个**资产：安装包（-setup.exe / .deb）与网页包
 * （remote-web-<version>.tar.gz）。两者的上传语义完全一致（同名同体积即
 * 跳过、网络错误先查再判），复制一遍必然漂移。
 */
export async function uploadAttachment(token, releaseId, filePath, { replace = false } = {}) {
  const name = basename(filePath)
  const fileBuffer = await readFile(filePath)
  console.log(`=== 上传资产 ${name}（${fileBuffer.length} 字节）===`)

  // 附件上传的响应也可能在网络层丢失（POST 实际已成功）。重复 POST 会在同
  // 一个 release 下挂多份同名安装包，所以「同名且体积一致」判定为上一次
  // 成功——体积不同说明是另一个构建，不能跳过（跳过了就把旧二进制留在
  // release 里还报告"完成"；Gitee 附件不支持覆盖，那种情况只能人工处理）。
  //
  // replace 只给清单/签名：它们的文本长度固定，内容变了体积也可能一致，
  // 必须显式删除旧附件再上传，不能复用「同名同体积」判定。
  let existing = await findAttachment(token, releaseId, name)
  if (existing && replace) {
    await deleteAttachment(token, releaseId, existing)
    existing = null
  }
  if (existing && Number(existing.size) === fileBuffer.length) {
    console.log(`附件 ${name} 已存在且体积一致（${existing.size} 字节），跳过上传`)
    return
  }
  if (existing) {
    console.error(
      `  [upload] release 下已存在同名附件 ${name}（${existing.size} 字节，` +
        `本地 ${fileBuffer.length} 字节），继续上传；若 Gitee 拒绝覆盖请手动处理`,
    )
  }

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    const form = new FormData()
    form.append('access_token', token)
    form.append('file', new Blob([fileBuffer]), name)
    try {
      const response = await fetch(`${API}/releases/${releaseId}/attach_files`, {
        method: 'POST',
        body: form,
      })
      const result = await response.json().catch(() => ({}))
      if (!response.ok) {
        throw new Error(`上传资产失败：${JSON.stringify(result)}`)
      }
      console.log(`${name} 上传完成`)
      return
    } catch (error) {
      // 网络错误 ≠ 上传失败：POST 可能已在服务端成功。直接重试会在同一
      // release 下挂出第二份同名附件——只有同名且体积一致才能确认上一发到达。
      // 同名小体积附件是旧构建的残包，不能据此跳过上传并留下错误产物。
      const confirmed = await findAttachment(token, releaseId, name)
      if (confirmed && Number(confirmed.size) === fileBuffer.length) {
        console.log(`  [upload] 响应丢失但附件已到达服务器（${confirmed.size} 字节），视为上传成功`)
        return
      }
      if (attempt === MAX_ATTEMPTS) throw error
      const waitMs = 2000 * attempt
      console.error(`  [upload] 网络错误(${attempt}/${MAX_ATTEMPTS})，${waitMs}ms 后重试: ${error.message || error}`)
      await sleep(waitMs)
    }
  }
}

/**
 * 计算发布产物的 sha256sum 清单（与 `sha256sum` 同格式：`<64 位十六进制>  <文件名>`）。
 *
 * 客户端（`src-tauri/src/update_sign.rs`）按「清单签名通过 + 文件名对应哈希一致」
 * 两关校验安装包；清单里少一个文件，对应平台就无法自动更新。
 */
export function buildChecksumEntries(files) {
  return files.map((file) => [
    createHash('sha256').update(readFileSync(file)).digest('hex'),
    basename(file),
  ])
}

function formatChecksumEntries(entries) {
  return entries.map(([hash, name]) => `${hash}  ${name}`).join('\n') + '\n'
}

export function buildChecksums(files) {
  return formatChecksumEntries(buildChecksumEntries(files))
}

/**
 * 合并同一 release 的历史清单。
 *
 * 同一版本的两端产物可能分两次补传；第二次只带本平台文件时，不能把另一平台
 * 的条目从清单里删掉，否则先发的那一端再也匹配不到摘要。旧清单必须先验签，
 * 否则会把被篡改的条目重新签成官方内容。
 */
export function mergeChecksumEntries(existingManifest, files, existingNames = null) {
  const current = buildChecksumEntries(files)
  if (!existingManifest) return current
  const names = new Set(current.map(([, name]) => name))
  const previous = parseManifest(existingManifest)
    .filter(([, name]) => !names.has(name) && (!existingNames || existingNames.has(name)))
  return [...current, ...previous].sort((left, right) => left[1].localeCompare(right[1]))
}

/** 从私钥导出与客户端内置格式相同的 32 字节 ed25519 公钥。 */
export function signingPublicKeyB64(privateKeyPem) {
  const der = createPublicKey(createPrivateKey(privateKeyPem)).export({ type: 'spki', format: 'der' })
  return Buffer.from(der).subarray(-32).toString('base64')
}

/** 用 ed25519 私钥对清单原文签名，返回 base64（签名对象是清单字节，不是文件哈希）。 */
export function signChecksums(manifestText, privateKeyPemOrKey) {
  const key =
    typeof privateKeyPemOrKey === 'string' ? createPrivateKey(privateKeyPemOrKey) : privateKeyPemOrKey
  return signEd25519(null, Buffer.from(manifestText, 'utf8'), key).toString('base64')
}

/**
 * 签名私钥来源：`$OMP_UPDATE_SIGNING_KEY`（PEM 内容）> `$OMP_UPDATE_SIGNING_KEY_FILE`
 * > `~/.omp-update-key.pem`。都没有时返回 null——发布继续，但客户端会拒绝自动更新，
 * 所以调用方要打印显眼警告。
 *
 * 私钥只存在于发布机，不进仓库、不进 CI 日志。
 */
export function resolveSigningKey() {
  const inline = process.env.OMP_UPDATE_SIGNING_KEY?.trim()
  if (inline) return inline
  const filePath =
    process.env.OMP_UPDATE_SIGNING_KEY_FILE?.trim() || join(homedir(), '.omp-update-key.pem')
  if (!existsSync(filePath)) return null
  return readFileSync(filePath, 'utf8')
}

/** 读取同一 release 上的历史清单/签名；取不到返回 null。 */
async function fetchReleaseAssetText(token, releaseId, name) {
  const attachment = await findAttachment(token, releaseId, name)
  const url = attachment?.browser_download_url
  if (!url) return null
  try {
    const host = new URL(url).hostname.toLowerCase()
    const allowed = host === 'gitee.com' || host.endsWith('.gitee.com') || host.endsWith('.giteeusercontent.com')
    if (!allowed) {
      console.warn(`[publish] 拒绝从非 Gitee 主机读取 ${name}: ${host}`)
      return null
    }
    // release 附件是公开下载地址，不要把发布 token 发给下载域名（重定向时尤其危险）。
    const response = await fetchWithRetry(url, {}, 'fetch-release-asset')
    if (!response.ok) return null
    const text = await response.text()
    return text.length <= 1024 * 1024 ? text : null
  } catch (error) {
    console.error(`  [fetch-release-asset] 读取 ${name} 失败: ${error.message || error}`)
    return null
  }
}

/** 生成并上传 `SHA256SUMS` 与 `SHA256SUMS.sig`；无私钥时跳过并告警。 */
export async function publishChecksums(token, releaseId, files) {
  const keyPem = resolveSigningKey()
  if (!keyPem) {
    console.warn(
      '[publish] 未找到更新签名私钥（$OMP_UPDATE_SIGNING_KEY / $OMP_UPDATE_SIGNING_KEY_FILE / ~/.omp-update-key.pem）',
    )
    console.warn('[publish] 本次不生成 SHA256SUMS：已装客户端会拒绝自动更新（手动下载安装包不受影响）')
    return false
  }

  const publicKeyB64 = signingPublicKeyB64(keyPem)
  const pinnedPath = join(ROOT, 'src-tauri', 'update_pubkey.txt')
  const pinnedKey = existsSync(pinnedPath) ? readFileSync(pinnedPath, 'utf8').trim() : ''
  if (publicKeyB64 !== pinnedKey) {
    throw new Error(
      '更新签名私钥与 src-tauri/update_pubkey.txt 不匹配：签发后客户端会拒绝整个 release',
    )
  }

  const existingManifest = await fetchReleaseAssetText(token, releaseId, 'SHA256SUMS')
  const existingSignature = await fetchReleaseAssetText(token, releaseId, 'SHA256SUMS.sig')
  let entries = buildChecksumEntries(files)
  if (existingManifest && existingSignature) {
    if (verifyManifestSignature(existingManifest, existingSignature, publicKeyB64)) {
      const attachments = await listAttachments(token, releaseId)
      entries = mergeChecksumEntries(
        existingManifest,
        files,
        attachments ? new Set(attachments.map((item) => item.name)) : null,
      )
    } else {
      console.warn('[publish] 既有 SHA256SUMS 签名无效，按本次文件重建清单')
    }
  }

  const manifest = formatChecksumEntries(entries)
  const dir = dirname(files[0])
  const manifestPath = join(dir, 'SHA256SUMS')
  const signaturePath = join(dir, 'SHA256SUMS.sig')
  await writeFile(manifestPath, manifest, 'utf8')
  await writeFile(signaturePath, `${signChecksums(manifest, keyPem)}\n`, 'utf8')
  await uploadAttachment(token, releaseId, manifestPath, { replace: true })
  await uploadAttachment(token, releaseId, signaturePath, { replace: true })
  return true
}

/**
 * `--force-local` 只在 msys/GNU tar 上存在：它用来阻止把 `F:...` 解析成 rsh 主机。
 * Windows 自带的 bsdtar 不认这个开关（直接报 "Option --force-local is not
 * supported"），而它本来也不解析主机段，不需要。按版本串判断品种。
 */
function tarForceLocalArgs() {
  const probe = spawnSync('tar', ['--version'], { encoding: 'utf8' })
  const banner = `${probe.stdout ?? ''}${probe.stderr ?? ''}`
  return /bsdtar|libarchive/i.test(banner) ? [] : ['--force-local']
}

/**
 * 打包远程端网页产物为 release 附件。
 *
 * relay 的「检查更新 / 下载 / 激活」拉的就是这个包，所以两件事必须在这里
 * 做扎实：**版本标识要在包里**（`version.json`），且 semver 与本次发布版本
 * 一致——否则 relay 无法判断「暂存的是哪一版」，激活时也没有校验依据。
 *
 * 用 tar.gz 而不是 zip：relay 跑在 Linux（systemd + journalctl），GNU tar
 * 对 .tar.gz 是 100% 支持；而 Windows 自带的 bsdtar 写 zip 读 zip 都行，
 * 但 GNU tar 解 zip 取决于编译选项，不可靠。
 *
 * 返回包路径；`dist-mobile` 不存在时默认拒绝，只有显式 `desktopOnly` 才返回 null。
 * 桌面 dist 与手机产物必须来自同一次构建，relay 才与桌面端声明的版本一致。
 */
export async function buildWebBundle(
  version,
  {
    distDir = join(ROOT, 'dist-mobile'),
    desktopDistDir = join(ROOT, 'dist'),
    desktopOnly = false,
    exec = execFileSync,
  } = {},
) {
  let dirStats
  try {
    dirStats = await stat(distDir)
  } catch (error) {
    if (error?.code === 'ENOENT') {
      if (desktopOnly) return null
      throw new Error(`发布 ${version} 缺少网页产物目录 ${distDir}；请构建 dist-mobile，或显式传入 --desktop-only`)
    }
    throw new Error(`无法读取网页产物目录 ${distDir}：${error.message}`)
  }
  if (!dirStats.isDirectory()) throw new Error(`网页产物路径不是目录：${distDir}`)

  // 版本标识是 relay 识别与校验的唯一依据，缺它就是缺了激活的判据
  const versionFile = join(distDir, 'version.json')
  if (!existsSync(versionFile)) {
    throw new Error(
      `${distDir} 缺少 version.json——请先执行 pnpm build:mobile（该文件由 vite.mobile.config.ts 的 versionPlugin 生成）`,
    )
  }
  const webMeta = JSON.parse(await readFile(versionFile, 'utf8'))
  if (webMeta?.semver !== version) {
    throw new Error(
      `网页产物版本 ${webMeta?.semver ?? '未知'} 与发布版本 ${version} 不一致——请重新构建 dist-mobile`,
    )
  }
  const desktopMeta = JSON.parse(await readFile(join(desktopDistDir, 'version.json'), 'utf8'))
  if (!desktopMeta || webMeta.semver !== desktopMeta.semver) {
    throw new Error(
      `网页产物 semver ${webMeta.semver} 与桌面 dist/version.json 的 ${desktopMeta?.semver ?? '未知'} 不一致——请重新构建两端产物`,
    )
  }
  if (webMeta.buildId !== desktopMeta.buildId) {
    throw new Error(
      `网页产物 buildId ${webMeta.buildId ?? '未知'} 与桌面 dist/version.json 的 ${desktopMeta.buildId ?? '未知'} 不一致——请重新构建两端产物`,
    )
  }

  const bundleName = `remote-web-${version}.tar.gz`
  const bundlePath = join(resolve(distDir, '..'), bundleName)
  // -C 切到产物目录再打包：包内不带 dist-mobile/ 前缀，relay 解出来即站点根
  //
  // 两个路径都要转成正斜杠。msys 的 GNU tar 还会把 `F:...` 当成 rsh 语法的
  // 「远程主机 F」，报 "Cannot connect to F: resolve failed"，那才需要
  // `--force-local`；Windows 自带的 bsdtar 不认这个开关（"Option --force-local
  // is not supported"），而它本来也不解析主机段。所以开关按 tar 品种决定。
  // （2026-11-05 v1.80.0 实测：PATH 上的 tar 是 system32 的 bsdtar。）
  const posix = (value) => value.replace(/\\/g, '/')
  exec('tar', [...tarForceLocalArgs(), '-czf', posix(bundlePath), '-C', posix(distDir), '.'])
  console.log(`网页包已生成：${bundlePath}（版本 ${version}）`)
  return bundlePath
}

/**
 * 跑一个外部命令，失败时把命令与 exit code 说清楚。
 *
 * 不拼 stderr：Windows 上 tar 的 stderr 是 GBK，原样进 Error 会乱码，
 * 而真正有用的信息（哪条命令、退出码）已经够了——排查时用户能自己复跑。
 */
function exec(command, args) {
  const run = spawnSync(command, args, { encoding: 'utf8' })
  if (run.status !== 0) {
    throw new Error(`${command} ${args.join(' ')} 失败（exit ${run.status}）`)
  }
  return run
}

async function main(argv = process.argv.slice(2)) {
  const unknownOptions = argv.filter((option) => option.startsWith('-') && option !== '--desktop-only')
  if (unknownOptions.length) throw new Error(`未知参数：${unknownOptions.join('、')}\n${usage()}`)
  const [rawVersion, notesFile, installerPath, ...extra] = argv.filter((option) => option !== '--desktop-only')
  if (!rawVersion || !notesFile || extra.length) throw new Error(usage())
  const desktopOnly = argv.includes('--desktop-only')

  const version = normalizeVersion(rawVersion)
  const notes = await readFile(resolve(notesFile), 'utf8')
  // 两端渠道目录都传：构建了哪端的产物就走哪端，另一侧目录不存在会自动跳过
  const bundleDir = join(resolveCargoTargetDir(), 'release', 'bundle')
  const asset = await resolveAsset({
    version,
    assetPath: installerPath,
    nsisDir: join(bundleDir, 'nsis'),
    debDir: join(bundleDir, 'deb'),
  })
  const metadata = await validateBuildMetadata({ root: ROOT, version, installerPath: asset })
  // 上传安装器之前先完成网页包校验，避免同源性失败时已创建 release 或上传附件。
  const webBundle = await buildWebBundle(version, { desktopOnly })
  // 发布闸门：没有把该 buildId 的 SourceMap 归档送到 OmniDo 之前，不创建 release。
  await uploadSourcemaps({ root: ROOT, buildId: metadata.buildId, includeMobile: Boolean(webBundle) })

  console.log(`本地发布预检通过：${version}，buildId=${metadata.buildId}`)
  console.log(`发布资产：${asset}`)

  const token = resolveToken()
  if (!token) {
    throw new Error(
      '未找到 Gitee token。设置 $GITEE_TOKEN，或在仓库根创建 .gitee-token / .gitee-token.json。',
    )
  }

  const tag = `v${version}`
  console.log(`=== 创建 Gitee release ${tag} ===`)
  const createResponse = await fetchWithRetry(
    `${API}/releases`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json;charset=UTF-8' },
      body: JSON.stringify({
        access_token: token,
        tag_name: tag,
        name: tag,
        body: notes,
        target_commitish: 'main',
        prerelease: false,
      }),
    },
    'create-release',
  )
  let release = await createResponse.json().catch(() => ({}))
  if (!createResponse.ok || !release.id) {
    // 重试不是幂等的：请求可能已经到达服务端、只是响应没回来，
    // 再 POST 同名 tag 会被 Gitee 以「已存在」拒掉。此时 release 其实已建好，
    // 直接失败会让人以为要删掉重建（AGENTS.md 明确禁止删 tag 重建）。先按 tag 查一次。
    const existing = await findReleaseByTag(token, tag)
    if (existing?.id) {
      console.log(`  release 已存在（id=${existing.id}），复用它继续上传附件`)
      release = existing
    } else {
      throw new Error(`创建 release 失败：${JSON.stringify(release)}`)
    }
  }

  const releaseId = release.id
  console.log(`release id = ${releaseId}`)

  await uploadAttachment(token, releaseId, asset)
  const publishedFiles = [asset]

  // 网页包（远程控制端产物）：relay 的版本管理从 release 拉它。
  if (webBundle) {
    await uploadAttachment(token, releaseId, webBundle)
    publishedFiles.push(webBundle)
  } else {
    console.log('已显式指定 --desktop-only，跳过网页包上传（远程端版本不变）')
  }

  // 清单与签名最后传：先传产物再传凭据，中途失败时不会出现「清单指向不存在的包」。
  await publishChecksums(token, releaseId, publishedFiles)

  console.log(`=== 完成: https://gitee.com/${OWNER}/${REPO}/releases/tag/${tag} ===`)
}

function isDirectInvocation() {
  return Boolean(process.argv[1]) && resolve(process.argv[1]) === SCRIPT_PATH
}

/**
 * Node 的 fetch **不读** HTTP(S)_PROXY 环境变量（curl 读，所以 curl 能通、脚本却
 * `fetch failed` / UND_ERR_CONNECT_TIMEOUT）。本机在企业代理后面时，必须用
 * `node --use-env-proxy scripts/publish-gitee-release.mjs ...` 运行，
 * 否则连接直接超时且报错信息不含代理线索，极易误判成 Gitee 挂了。
 * 这里在真正发请求前自检：检测到代理已配置但未启用时，给出可执行的修复命令。
 */
function assertProxyUsable() {
  const proxy =
    process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy
  if (!proxy) return
  // --use-env-proxy 会把 enableEnvProxy 打开；node 24 起该选项生效后
  // fetch 内部即走代理，此时不再需要提示
  const enabled = process.execArgv.some((arg) => arg.includes('use-env-proxy'))
  if (enabled) return
  console.warn(
    `[publish] 检测到代理 ${proxy} 但未启用 —— Node 的 fetch 默认不走代理，` +
      '直连 Gitee 会超时。请改用：node --use-env-proxy scripts/publish-gitee-release.mjs ...',
  )
}

if (isDirectInvocation()) {
  assertProxyUsable()
  main().catch((error) => {
    console.error('发布异常:', error.message || error)
    process.exitCode = 1
  })
}
