import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)))

function assertValidBuildId(buildId) {
  const clean = String(buildId ?? '').trim()
  if (!clean || clean === '.' || clean.includes('..') || /[\\/]/.test(clean)) {
    throw new Error(`非法 BUILD_ID：${buildId}`)
  }
  return clean
}

function removeLingeringSourcemaps(root) {
  for (const assetsDir of [resolve(root, 'dist', 'assets'), resolve(root, 'dist-mobile', 'assets')]) {
    if (!existsSync(assetsDir)) continue
    for (const file of readdirSync(assetsDir).filter((name) => name.endsWith('.map'))) {
      unlinkSync(join(assetsDir, file))
    }
  }
}

/** 把产物 assets 目录里的 .map 全部移出到仓库根私有归档 .sourcemaps/<buildId>/<target>/assets/，确保安装包零残留。 */
export function archiveSourcemaps({ root = ROOT, buildId }) {
  const cleanBuildId = assertValidBuildId(buildId)
  const archived = { desktop: 0, mobile: 0 }
  const targets = [
    ['desktop', resolve(root, 'dist', 'assets')],
    ['mobile', resolve(root, 'dist-mobile', 'assets')],
  ]
  for (const [label, assetsDir] of targets) {
    if (!existsSync(assetsDir)) continue
    const maps = readdirSync(assetsDir).filter((name) => name.endsWith('.map'))
    if (maps.length === 0) continue
    const destDir = resolve(root, '.sourcemaps', cleanBuildId, label, 'assets')
    mkdirSync(destDir, { recursive: true })
    for (const file of maps) {
      const from = join(assetsDir, file)
      const to = join(destDir, file)
      try {
        renameSync(from, to)
      } catch {
        copyFileSync(from, to)
        unlinkSync(from)
      }
      archived[label] += 1
    }
  }
  return archived
}

export function parseMode(args = process.argv.slice(2)) {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === '--mode') {
      const next = args[i + 1]
      if (next !== 'test') throw new Error(`不支持的构建模式：${next ?? '(空)'}（仅允许 test）`)
      return 'test'
    }
    if (arg === '--test') return 'test'
  }
  return undefined
}

/** 同一次发布的两端构建共享 BUILD_ID，Rust 与两个 Vite 配置都优先读取它。 */
export function buildWeb({ root = ROOT, env = process.env, exec = spawnSync, mode } = {}) {
  const version = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8')).version
  const fallbackBuildId = mode === 'test'
    ? `${version}-test-${Math.floor(Date.now() / 1000)}`
    : `${version}-${Math.floor(Date.now() / 1000)}`
  const buildId = assertValidBuildId(
    env.BUILD_ID?.trim() || env.GITHUB_SHA?.trim() || fallbackBuildId,
  )
  const sharedEnv = { ...env, BUILD_ID: buildId, OMP_SOURCEMAP: '1' }
  const command = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm'
  const modeArgs = mode === 'test' ? ['--mode', 'test'] : []

  try {
    for (const args of [
      ['exec', 'vite', 'build', ...modeArgs],
      ['exec', 'vite', 'build', '--config', 'vite.mobile.config.ts', ...modeArgs],
    ]) {
      const result = exec(command, args, {
        cwd: root,
        env: sharedEnv,
        stdio: 'inherit',
        shell: process.platform === 'win32',
      })
      if (result.error) throw result.error
      if (result.status !== 0) throw new Error(`构建失败：pnpm ${args.join(' ')}（退出码 ${result.status}）`)
    }
  } catch (error) {
    // 任意一端失败时立刻清掉已产出的 .map，避免半成品 SourceMap 残留在产物目录里。
    removeLingeringSourcemaps(root)
    throw error
  }

  const archived = archiveSourcemaps({ root, buildId })
  // Rust build.rs 直接读取 dist/version.json，正式包与 --mode test 包都与网页同源。
  console.log(
    `双端网页构建完成：${version}，BUILD_ID=${buildId}` +
      (archived.desktop + archived.mobile > 0
        ? `（已私有归档 SourceMap：desktop ${archived.desktop} / mobile ${archived.mobile}）`
        : ''),
  )
  return buildId
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    buildWeb({ mode: parseMode(process.argv.slice(2)) })
  } catch (error) {
    console.error(error instanceof Error ? error.message : error)
    process.exitCode = 1
  }
}
