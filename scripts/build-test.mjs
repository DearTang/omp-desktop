import { spawnSync } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readVersionState } from './version-sync.mjs'

const SCRIPT_PATH = fileURLToPath(import.meta.url)
const ROOT = resolve(dirname(SCRIPT_PATH), '..')

export function parseArgs(args = process.argv.slice(2)) {
  let configPath
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]
    if (arg === '--config') {
      const value = args[index + 1]
      if (!value || value.startsWith('--')) throw new Error('参数 --config 缺少路径')
      configPath = value
      index += 1
    } else {
      throw new Error(`不支持的参数：${arg}`)
    }
  }
  return { configPath }
}

export async function resolveTestConfig({ root = ROOT, configPath, read = readFile }) {
  const base = JSON.parse(await read(join(root, 'src-tauri/tauri.test.conf.json'), 'utf8'))
  if (!configPath) return { ...base, version: `${(await readVersionState(root)).cargo}-test` }
  const override = JSON.parse(await read(configPath, 'utf8'))
  if (typeof override.version !== 'string' || !override.version.trim()) {
    throw new Error('--config 覆盖文件必须包含有效 version')
  }
  return { ...base, ...override, version: override.version }
}

export async function buildTest({
  root = ROOT,
  args = process.argv.slice(2),
  run = spawnSync,
  read = readFile,
  write = writeFile,
} = {}) {
  const { configPath } = parseArgs(args)
  const config = await resolveTestConfig({ root, configPath, read })
  const tempDir = await mkdtemp(join(tmpdir(), 'ompdesktop-test-build-'))
  const mergedPath = join(tempDir, 'tauri.test.json')
  try {
    await write(mergedPath, `${JSON.stringify(config, null, 2)}\n`)
    const pnpm = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm'
    const build = run(pnpm, ['exec', 'tauri', 'build', '--bundles', 'nsis', '--config', mergedPath], {
      cwd: root,
      stdio: 'inherit',
      shell: process.platform === 'win32',
    })
    if (build.error) throw build.error
    if (build.status !== 0) throw new Error(`测试包构建失败（退出码 ${build.status}）`)
    const upload = run(process.execPath, [join(root, 'scripts/upload-sourcemaps.mjs')], {
      cwd: root,
      stdio: 'inherit',
    })
    if (upload.error) throw upload.error
    if (upload.status !== 0) throw new Error(`SourceMap 上传失败（退出码 ${upload.status}）`)
    return config.version
  } finally {
    await rm(tempDir, { recursive: true, force: true })
  }
}

if (process.argv[1] && resolve(process.argv[1]) === SCRIPT_PATH) {
  buildTest().catch((error) => {
    console.error(error instanceof Error ? error.message : error)
    process.exitCode = 1
  })
}
