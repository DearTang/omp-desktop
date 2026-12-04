import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)))

/** 同一次发布的两端构建共享 BUILD_ID，Rust 与两个 Vite 配置都优先读取它。 */
export function buildWeb({ root = ROOT, env = process.env, exec = spawnSync } = {}) {
  const version = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8')).version
  const buildId = env.BUILD_ID?.trim() || env.GITHUB_SHA?.trim() || `${version}-${Math.floor(Date.now() / 1000)}`
  const sharedEnv = { ...env, BUILD_ID: buildId }
  const command = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm'

  for (const args of [['exec', 'vite', 'build'], ['exec', 'vite', 'build', '--config', 'vite.mobile.config.ts']]) {
    const result = exec(command, args, {
      cwd: root,
      env: sharedEnv,
      stdio: 'inherit',
      shell: process.platform === 'win32',
    })
    if (result.error) throw result.error
    if (result.status !== 0) throw new Error(`构建失败：pnpm ${args.join(' ')}（退出码 ${result.status}）`)
  }

  // Rust build.rs 直接读取 dist/version.json，正式包与 --mode test 包都与网页同源。
  console.log(`双端网页构建完成：${version}，BUILD_ID=${buildId}`)
  return buildId
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    buildWeb()
  } catch (error) {
    console.error(error instanceof Error ? error.message : error)
    process.exitCode = 1
  }
}
