// 打包前把测试配置的版本同步为「Cargo 版本 + -test」。
// 之前 tauri.test.conf.json 写死 0.0.0-test，导致运行版本元数据与 Cargo 脱节，
// 真机验收脚本的版本核对全部失败。
import { readFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { atomicWrite, readVersionState } from './version-sync.mjs'

const SCRIPT_PATH = fileURLToPath(import.meta.url)
const ROOT = resolve(dirname(SCRIPT_PATH), '..')

function isDirectInvocation() {
  return Boolean(process.argv[1]) && resolve(process.argv[1]) === SCRIPT_PATH
}

export async function syncTestVersion(root = ROOT) {
  const state = await readVersionState(root)
  const configPath = join(root, 'src-tauri', 'tauri.test.conf.json')
  const config = JSON.parse(await readFile(configPath, 'utf8'))
  const previous = config.version ?? '(none)'
  const wanted = `${state.cargo}-test`
  if (previous === wanted) {
    console.log(`[sync-test-version] 已是 ${wanted}`)
    return { changed: false, previous, version: wanted }
  }
  config.version = wanted
  await atomicWrite(configPath, `${JSON.stringify(config, null, 2)}\n`)
  console.log(`[sync-test-version] ${previous} -> ${wanted}`)
  return { changed: true, previous, version: wanted }
}

if (isDirectInvocation()) {
  syncTestVersion().catch((error) => {
    console.error(`[sync-test-version] ${error.message}`)
    process.exitCode = 1
  })
}
