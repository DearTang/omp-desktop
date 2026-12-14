import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { parseConfigFileTextToJson } from 'typescript'
import { describe, expect, it } from 'vitest'

const ROOT = process.cwd()
const read = (file: string) => readFileSync(resolve(ROOT, file), 'utf8')
const readJson = <T>(file: string): T => JSON.parse(read(file)) as T

/**
 * tsconfig 系列是 JSONC（允许注释——tsconfig.node.json 一直带注释），
 * 裸 JSON.parse 会在遇到 `//` 时直接抛 SyntaxError。走 TypeScript 自己的
 * 解析器，和 tsc 读同一份配置，判据与实际生效的编译面一致。
 */
const readTsconfig = <T>(file: string): T => {
  const parsed = parseConfigFileTextToJson(file, read(file))
  if (parsed.error) throw new Error(`${file} 解析失败：${parsed.error.messageText}`)
  return parsed.config as T
}

interface PackageManifest {
  scripts: Record<string, string>
  engines?: { node?: string }
  packageManager?: string
}

describe('engineering gate contract', () => {
  it('separates read-only version check from version sync and wires both gates', () => {
    const pkg = readJson<PackageManifest>('package.json')

    expect(pkg.scripts['version:check']).toBe('node scripts/version-sync.mjs --check')
    expect(pkg.scripts['version:sync']).toBe('node scripts/version-sync.mjs --sync')
    expect(pkg.scripts.check).toBe(
      'pnpm version:check && pnpm build && pnpm build:mobile && pnpm test:typecheck && pnpm test && pnpm test:rust && pnpm check:bundle',
    )
    expect(pkg.scripts.check).toContain('pnpm test:typecheck')
    expect(pkg.scripts.check).toContain('pnpm test:rust')
    expect(pkg.scripts.check).toContain('pnpm check:bundle')
  })

  it('exposes separate frontend, script, type, and Rust test commands', () => {
    const { scripts } = readJson<PackageManifest>('package.json')

    expect(scripts['test:frontend']).toBe('vitest run')
    expect(scripts['test:scripts']).toBe(
      'node --test scripts/version-sync.test.mjs scripts/publish-gitee-release.test.mjs scripts/publish-github-release.test.mjs scripts/build-web.test.mjs scripts/manual-qa.test.mjs',
    )
    expect(scripts.test).toBe('pnpm test:frontend && pnpm test:scripts')
    expect(scripts['test:typecheck']).toBe('vue-tsc -b --force')
    expect(scripts.typecheck).toBe('pnpm test:typecheck')
    expect(scripts['test:rust']).toBe('cargo test --manifest-path src-tauri/Cargo.toml')
  })

  it('declares the runtime contract required by the installed toolchain', () => {
    const pkg = readJson<PackageManifest>('package.json')

    expect(pkg.engines?.node).toBe('^22.12.0 || ^24.0.0 || >=26.0.0')
    expect(pkg.packageManager).toBe('pnpm@12.5.1')
  })

  it('adds the test infrastructure contract to the root TypeScript build', () => {
    const rootConfig = readTsconfig<{ references?: Array<{ path: string }> }>('tsconfig.json')
    const testConfig = readTsconfig<{ include?: string[] }>('tsconfig.test.json')

    expect(rootConfig.references).toContainEqual({ path: './tsconfig.test.json' })
    // 全量测试文件都要被类型检查（2026-09 审计前只有本文件被检查，110 个测试
    // 文件的类型错误完全不设防）；src/**/*.d.ts 补 __APP_* 宏等全局声明，
    // types 里的 pinia-plugin-persistedstate 提供 persist 选项的模块增强
    expect(testConfig.include).toEqual([
      'tests/**/*.test.ts',
      'tests/browser/**/*.spec.ts',
      'vitest.config.ts',
      'playwright.config.ts',
      'src/**/*.d.ts',
    ])
  })

  it('does not keep ineffective generated component declarations', () => {
    const viteConfig = read('vite.config.ts')
    const declarations = read('src/components.d.ts')

    expect(viteConfig).toMatch(/Components\(\{[\s\S]*?dts: false,[\s\S]*?\}\)/)
    expect(declarations).toContain('Intentionally empty')
    expect(declarations).not.toContain('@ts-nocheck')
    expect(declarations).not.toContain('GlobalComponents')
  })
})
