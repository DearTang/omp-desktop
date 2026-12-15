#!/usr/bin/env node
/**
 * 将遥测上报的前端压缩坐标（`assets/xxx.js:行[:列]`）按构建期私有归档的 SourceMap
 * （`.sourcemaps/<buildId>/{desktop,mobile}/assets/xxx.js.map`）反解为原始源码位置。
 *
 * 用法：
 *   node scripts/resolve-telemetry-location.mjs <buildId> <assets/...:line[:col]> [--target desktop|mobile]
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { basename, dirname, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)))
const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
const B64_MAP = new Map([...B64].map((ch, idx) => [ch, idx]))
const LOCATION_RE = /^(assets\/[A-Za-z0-9._/-]+):([1-9]\d{0,5})(?::([1-9]\d{0,5}))?$/
// 与前端 normalizeTelemetryAssetPath 的 hash 规则一致：assets/<name>-<8位hash>.<ext>.map
const HASHED_MAP_RE = /^(.+?)-[A-Za-z0-9_-]{8}(\.[A-Za-z0-9]+)\.map$/

function decodeVlqSegment(segment) {
  const values = []
  let i = 0
  while (i < segment.length) {
    let result = 0
    let shift = 0
    let cont = true
    while (cont) {
      if (i >= segment.length) throw new Error('SourceMap VLQ 编码截断')
      const digit = B64_MAP.get(segment[i++])
      if (digit === undefined) throw new Error('SourceMap VLQ 包含非法字符')
      if (shift >= 30) throw new Error('SourceMap VLQ 数值溢出')
      cont = (digit & 32) !== 0
      result += (digit & 31) << shift
      shift += 5
    }
    const neg = (result & 1) === 1
    const abs = result >>> 1
    values.push(neg ? -abs : abs)
  }
  return values
}

/**
 * 纯原生 SourceMap v3 定位：输入 1-based 生成行号与列号，返回最近的原始映射点（1-based）。
 */
export function lookupSourceMap(mapData, generatedLine, generatedColumn = 1) {
  if (!mapData || typeof mapData.mappings !== 'string' || !Array.isArray(mapData.sources)) {
    throw new Error('无效的 SourceMap JSON 结构')
  }
  const targetLine = generatedLine - 1
  const targetCol = Math.max(0, generatedColumn - 1)
  const lines = mapData.mappings.split(';')
  if (targetLine < 0 || targetLine >= lines.length) return null

  let sourceIdx = 0
  let origLine = 0
  let origCol = 0
  let nameIdx = 0

  for (let lineIdx = 0; lineIdx <= targetLine; lineIdx++) {
    const rawLine = lines[lineIdx]
    if (!rawLine) continue
    let genCol = 0
    let best = null
    for (const seg of rawLine.split(',')) {
      if (!seg) continue
      const fields = decodeVlqSegment(seg)
      genCol += fields[0]
      let mapped = null
      if (fields.length >= 4) {
        sourceIdx += fields[1]
        origLine += fields[2]
        origCol += fields[3]
        let name = null
        if (fields.length >= 5) {
          nameIdx += fields[4]
          name = mapData.names?.[nameIdx] ?? null
        }
        mapped = {
          generatedColumn: genCol,
          source: mapData.sources[sourceIdx] ?? null,
          line: origLine + 1,
          column: origCol + 1,
          name,
        }
      }
      if (lineIdx === targetLine && mapped) {
        if (genCol <= targetCol) {
          best = mapped
        } else {
          if (!best) best = mapped
          break
        }
      }
    }
    if (lineIdx === targetLine) return best
  }
  return null
}

/** 按 buildId 与遥测脱敏坐标查找本地归档 SourceMap 并还原原始源码位置。 */
export function resolveTelemetryLocation({ root = ROOT, buildId, location, target = 'desktop' }) {
  const cleanBuild = String(buildId ?? '').trim()
  if (!cleanBuild || cleanBuild === '.' || cleanBuild.includes('..') || /[\\/]/.test(cleanBuild)) {
    throw new Error(`非法 buildId：${buildId}`)
  }
  const match = LOCATION_RE.exec(String(location ?? '').trim())
  if (
    !match ||
    match[1].includes('..') ||
    match[1].includes('//') ||
    /(?:^|\/)\.(?:\/|$)/.test(match[1])
  ) {
    throw new Error(`非法前端坐标格式（需 assets/...:行[:列]）：${location}`)
  }
  if (target !== 'desktop' && target !== 'mobile') {
    throw new Error(`不支持的 target：${target}（仅允许 desktop 或 mobile）`)
  }
  const [, assetPath, rawLine, rawCol] = match
  const targetRoot = resolve(root, '.sourcemaps', cleanBuild, target)
  const mapPath = resolve(targetRoot, `${assetPath}.map`)
  if (!mapPath.startsWith(`${targetRoot}${sep}`)) {
    throw new Error(`非法的 SourceMap 归档路径：${location}`)
  }
  let resolvedMapPath = mapPath
  if (!existsSync(mapPath)) {
    // 遥测上报的 location 已剥离构建 hash（assets/index.js），归档 map 仍保留 hash 文件名。
    const dir = dirname(mapPath)
    const assetName = basename(assetPath)
    const dot = assetName.lastIndexOf('.')
    const stem = dot > 0 ? assetName.slice(0, dot) : assetName
    const ext = dot > 0 ? assetName.slice(dot) : ''
    const candidates = existsSync(dir)
      ? readdirSync(dir).filter((name) => {
          const match = HASHED_MAP_RE.exec(name)
          return match !== null && match[1] === stem && match[2] === ext
        })
      : []
    if (candidates.length > 1) {
      throw new Error(`存在多个候选归档 SourceMap（${candidates.join('、')}）：${mapPath}`)
    }
    if (candidates.length === 1) resolvedMapPath = resolve(dir, candidates[0])
  }
  if (!existsSync(resolvedMapPath)) {
    throw new Error(`未找到归档 SourceMap：${mapPath}`)
  }
  const mapData = JSON.parse(readFileSync(resolvedMapPath, 'utf8'))
  const hit = lookupSourceMap(mapData, Number(rawLine), rawCol ? Number(rawCol) : 1)
  if (!hit || !hit.source) return null
  const normalizedSource = hit.source.replace(/^(?:\.\.\/)+/, '')
  return {
    buildId: cleanBuild,
    target,
    generated: `${assetPath}:${rawLine}${rawCol ? `:${rawCol}` : ''}`,
    source: normalizedSource,
    line: hit.line,
    column: hit.column,
    name: hit.name,
    mapPath: resolvedMapPath,
  }
}

export function parseCliArgs(args) {
  let target = 'desktop'
  const positional = []
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === '--target') {
      const next = args[++i]
      if (!next || next.startsWith('-')) {
        throw new Error('参数 --target 缺少值（需 desktop 或 mobile）')
      }
      target = next
    } else if (arg.startsWith('--target=')) {
      target = arg.slice('--target='.length)
      if (!target) {
        throw new Error('参数 --target 缺少值（需 desktop 或 mobile）')
      }
    } else if (arg.startsWith('-')) {
      throw new Error(`不支持的参数：${arg}`)
    } else {
      positional.push(arg)
    }
  }
  if (positional.length !== 2) {
    throw new Error('用法：node scripts/resolve-telemetry-location.mjs <buildId> <assets/...:line[:col]> [--target desktop|mobile]')
  }
  return { buildId: positional[0], location: positional[1], target }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let parsed
  try {
    parsed = parseCliArgs(process.argv.slice(2))
  } catch (error) {
    console.error(error instanceof Error ? error.message : error)
    process.exit(2)
  }
  try {
    const resolved = resolveTelemetryLocation(parsed)
    if (!resolved) {
      console.error('未命中任何源码映射点')
      process.exit(1)
    }
    console.log(JSON.stringify(resolved, null, 2))
  } catch (error) {
    console.error(error instanceof Error ? error.message : error)
    process.exit(1)
  }
}
