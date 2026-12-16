#!/usr/bin/env node
/**
 * 把构建期私有归档的 SourceMap（`.sourcemaps/<buildId>/{desktop,mobile}/assets/*.map`）
 * 上传到 OmniDo analytics 插件的私有归档（带 token 的 /collect/sourcemaps）。
 *
 * 必须配置：
 *   OMNIDO_SOURCEMAP_URL    上传端点，例如 https://<域名>/api/gateway/analytics/collect/sourcemaps
 *   OMNIDO_SOURCEMAP_TOKEN  与插件密钥 sourcemap_token 一致的写令牌
 *
 * 未配置或任一文件上传失败都以非零退出码结束（发布闸门，不静默跳过）。
 *
 * 用法：
 *   node scripts/upload-sourcemaps.mjs [--build-id <id>] [--desktop-only]
 */
import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { basename, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)))
const TARGETS = ['desktop', 'mobile']
const MAX_MAP_BYTES = 12 * 1024 * 1024

/** 从 dist/version.json 与 dist-mobile/version.json 读出一致的 buildId；不一致拒绝上传。 */
export function readFrontendBuildId(root = ROOT) {
  const ids = []
  for (const dir of ['dist', 'dist-mobile']) {
    const metaPath = resolve(root, dir, 'version.json')
    if (!existsSync(metaPath)) continue
    let meta
    try {
      meta = JSON.parse(readFileSync(metaPath, 'utf8'))
    } catch {
      throw new Error(`${dir}/version.json 不是合法 JSON，无法确定 buildId`)
    }
    const id = typeof meta.buildId === 'string' ? meta.buildId.trim() : ''
    if (!id) throw new Error(`${dir}/version.json 缺少 buildId`)
    ids.push({ dir, id })
  }
  if (ids.length === 0) throw new Error('未找到 dist/version.json 或 dist-mobile/version.json，请先构建')
  if (ids.some((item) => item.id !== ids[0].id)) {
    throw new Error(`双端构建的 buildId 不一致：${ids.map((item) => `${item.dir}=${item.id}`).join('，')}`)
  }
  return ids[0].id
}

export function validateBuildId(raw) {
  const id = String(raw ?? '').trim()
  if (
    !id ||
    id.length > 128 ||
    id === '.' ||
    id.startsWith('.') ||
    id.includes('..') ||
    !/^[A-Za-z0-9._-]+$/.test(id)
  ) {
    throw new Error(`非法 buildId：${raw}`)
  }
  return id
}

/** 列出归档里待上传的 map：`{ target, asset, path, size }`。 */
export function collectSourcemapFiles({ root = ROOT, buildId, includeMobile = true }) {
  const cleanBuild = validateBuildId(buildId)
  const files = []
  const targets = includeMobile ? TARGETS : ['desktop']
  for (const target of targets) {
    const dir = resolve(root, '.sourcemaps', cleanBuild, target, 'assets')
    if (!existsSync(dir)) continue
    for (const name of readdirSync(dir).filter((entry) => entry.endsWith('.js.map')).sort()) {
      const path = resolve(dir, name)
      const size = readFileSync(path).length
      files.push({ target, asset: name, path, size })
    }
  }
  return files
}

/**
 * 读取配置：优先当前进程环境变量；Windows 下回退到用户级环境变量（HKCU\Environment）。
 * 已打开的终端 / 宿主进程不会自动继承 setx 写入的新环境，回退避免发布闸门误报缺令牌。
 */
export function persistentEnvVar(name, { platform = process.platform, run = spawnSync } = {}) {
  const value = process.env[name]?.trim()
  if (value) return value
  if (platform !== 'win32') return undefined
  const result = run('reg', ['query', 'HKCU\\Environment', '/v', name], { encoding: 'utf8' })
  if (result.status !== 0 || typeof result.stdout !== 'string') return undefined
  const line = result.stdout.split(/\r?\n/).find((row) => row.includes(name) && row.includes('REG_SZ'))
  const marker = line?.indexOf('REG_SZ')
  if (!line || marker === undefined || marker < 0) return undefined
  const persisted = line.slice(marker + 'REG_SZ'.length).trim()
  return persisted || undefined
}

function endpoint(envReader = persistentEnvVar) {
  const url = envReader('OMNIDO_SOURCEMAP_URL')
  if (!url) {
    throw new Error(
      '缺少 OMNIDO_SOURCEMAP_URL（例如 https://<域名>/api/gateway/analytics/collect/sourcemaps）；发布闸门要求先完成 SourceMap 归档上传',
    )
  }
  return url
}

function uploadToken(envReader = persistentEnvVar) {
  const token = envReader('OMNIDO_SOURCEMAP_TOKEN')
  if (!token) {
    throw new Error(
      '缺少 OMNIDO_SOURCEMAP_TOKEN（在 OmniDo analytics 插件「应用管理 → SourceMap 上传令牌」查看/重新生成）',
    )
  }
  return token
}

/** 按目标把文件分批：每批 JSON 体控制在 12 MiB 内（端点上限 16 MiB，保留转义余量）。 */
export function batchSourcemapFiles(files, target, maxBytes = 12 * 1024 * 1024) {
  const batches = []
  let current = []
  let currentBytes = 0
  for (const file of files) {
    const map = readFileSync(file.path, 'utf8')
    const item = { asset: basename(file.asset), map }
    const itemBytes = Buffer.byteLength(JSON.stringify(item)) + 1
    if (itemBytes > maxBytes) {
      throw new Error(`单个 SourceMap 过大（${itemBytes} 字节）：${file.asset}`)
    }
    if (current.length > 0 && (currentBytes + itemBytes > maxBytes || current.length >= 200)) {
      batches.push({ target, files: current })
      current = []
      currentBytes = 0
    }
    current.push(item)
    currentBytes += itemBytes
  }
  if (current.length > 0) batches.push({ target, files: current })
  return batches
}

/** 真正执行上传；任一步失败抛错，供发布脚本阻断后续 release 步骤。 */
export async function uploadSourcemaps({
  root = ROOT,
  buildId,
  includeMobile = true,
  fetchImpl = globalThis.fetch,
  retries = 3,
  envReader,
} = {}) {
  const cleanBuild = validateBuildId(buildId ?? readFrontendBuildId(root))
  const files = collectSourcemapFiles({ root, buildId: cleanBuild, includeMobile })
  const requiredTargets = includeMobile ? ['desktop', 'mobile'] : ['desktop']
  const presentTargets = new Set(files.map((file) => file.target))
  const missing = requiredTargets.filter((target) => !presentTargets.has(target))
  if (missing.length > 0) {
    throw new Error(`缺少 ${cleanBuild} 的 SourceMap 归档（target: ${missing.join(',')}）；请确认已通过 build-web 构建`)
  }
  const url = endpoint(envReader)
  const token = uploadToken(envReader)
  for (const file of files) {
    if (file.size > MAX_MAP_BYTES) {
      throw new Error(`SourceMap 过大（${file.size} 字节，上限 ${MAX_MAP_BYTES}）：${file.asset}`)
    }
  }
  const byTarget = new Map()
  for (const file of files) {
    if (!byTarget.has(file.target)) byTarget.set(file.target, [])
    byTarget.get(file.target).push(file)
  }
  const batches = []
  for (const [target, group] of byTarget.entries()) batches.push(...batchSourcemapFiles(group, target))
  let uploaded = 0
  for (const batch of batches) {
    const body = JSON.stringify({ token, buildId: cleanBuild, target: batch.target, files: batch.files })
    let lastError = ''
    let ok = false
    for (let attempt = 1; attempt <= retries; attempt++) {
      try {
        const response = await fetchImpl(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body,
        })
        const text = await response.text().catch(() => '')
        let json = {}
        try {
          json = JSON.parse(text)
        } catch {
          // 非 JSON 响应按失败处理
        }
        if (response.ok && (json.success === true || json.ok === true)) {
          ok = true
          break
        }
        lastError = `HTTP ${response.status} ${json.message ?? json.error ?? text.slice(0, 120)}`
        // 4xx（除 429）重试无意义
        if (response.status >= 400 && response.status < 500 && response.status !== 429) break
      } catch (error) {
        lastError = error instanceof Error ? error.message : String(error)
      }
      if (attempt < retries) await sleep(attempt * 500)
    }
    if (!ok) {
      throw new Error(`上传 SourceMap 失败（${batch.target}，${batch.files.length} 个文件）：${lastError}`)
    }
    uploaded += batch.files.length
  }
  console.log(`SourceMap 归档上传完成：buildId=${cleanBuild}，${uploaded} 个文件，${batches.length} 个批次`)
  return { buildId: cleanBuild, uploaded, batches: batches.length }
}

export function parseCliArgs(args = process.argv.slice(2)) {
  let buildId
  let includeMobile = true
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === '--build-id') {
      buildId = args[++i]
      if (!buildId) throw new Error('参数 --build-id 缺少值')
    } else if (arg === '--desktop-only') {
      includeMobile = false
    } else if (arg.startsWith('-')) {
      throw new Error(`不支持的参数：${arg}`)
    } else {
      throw new Error(`未知参数：${arg}`)
    }
  }
  return { buildId, includeMobile }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const { buildId, includeMobile } = parseCliArgs()
    await uploadSourcemaps({ buildId, includeMobile })
  } catch (error) {
    console.error(error instanceof Error ? error.message : error)
    process.exitCode = 1
  }
}
