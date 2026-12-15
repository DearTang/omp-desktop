import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const ROOT = process.cwd()

// tauri.test.conf.json 写死 0.0.0-test 时，运行版本元数据（app.package_info().version）
// 与 Cargo 版本脱节，真机验收脚本的版本核对全部失败且无法记录结果。
describe('测试包版本来源', () => {
  const cargoVersion = /^version\s*=\s*"([^"]+)"/m.exec(
    readFileSync(resolve(ROOT, 'src-tauri/Cargo.toml'), 'utf8'),
  )?.[1]
  const testConf = JSON.parse(
    readFileSync(resolve(ROOT, 'src-tauri/tauri.test.conf.json'), 'utf8'),
  ) as { version?: string }

  it('测试配置版本等于 Cargo 版本加 -test', () => {
    expect(cargoVersion).toBeTruthy()
    expect(testConf.version).toBe(`${cargoVersion}-test`)
  })
})
