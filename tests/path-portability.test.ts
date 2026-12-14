import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { relative, resolve } from 'node:path'
import { execFileSync } from 'node:child_process'
import { describe, expect, it } from 'vitest'

const SCAN_ROOTS = ['src', 'tests', 'scripts', 'src-tauri/src']
const SOURCE_EXTENSIONS = /\.(?:[cm]?[jt]sx?|vue|rs|sh|ps1)$/i

function sourceFiles(): string[] {
  // 只扫 Git 索引（已跟踪或已暂存）；未 add 的临时探针不属于待提交内容。
  return execFileSync('git', ['ls-files', '-z', '--', ...SCAN_ROOTS], { encoding: 'utf8' })
    .split('\0')
    .filter(Boolean)
    .map((file) => resolve(file))
    .filter((file) => SOURCE_EXTENSIONS.test(file))
}

function normalizePath(value: string): string {
  return value.replace(/\\/g, '/').replace(/\/+/g, '/').replace(/\/$/, '').toLowerCase()
}

function machineRoots(): string[] {
  const candidates = [
    process.cwd(),
    homedir(),
    process.env.CARGO_HOME,
    process.env.CARGO_TARGET_DIR,
  ]
  return [...new Set(candidates.filter((value): value is string => Boolean(value)).map(normalizePath))]
    .filter((value) => value.length > 3)
}

/** 返回文本里命中的机器根；仅当根后是路径分隔符、字符串边界或定界符时才命中。 */
export function matchedRoot(text: string, roots: string[]): string | undefined {
  const normalized = normalizePath(text)
  return roots.find((root) => {
    let at = normalized.indexOf(root)
    while (at >= 0) {
      const next = normalized[at + root.length]
      if (next === undefined || next === '/' || /[\s"'`)]/.test(next)) return true
      at = normalized.indexOf(root, at + 1)
    }
    return false
  })
}

describe('路径可移植性守卫', () => {
  it('识别大小写、正反斜杠与字符串边界，不误伤同前缀目录', () => {
    const root = 'd:/dev/private-repo'
    expect(matchedRoot('let p = "D:\\Dev\\Private-Repo\\src"', [root])).toBe(root)
    expect(matchedRoot('let p = "d:/dev/private-repo/src"', [root])).toBe(root)
    expect(matchedRoot('let p = "D:/Dev/Private-Repo"', [root])).toBe(root)
    expect(matchedRoot('let p = "D:/Dev/Private-Repo-other/src"', [root])).toBeUndefined()
    expect(matchedRoot('let p = "D:/Dev/Private-Repo-other"', [root])).toBeUndefined()
  })

  it('扫描范围覆盖源码、测试与诊断脚本', () => {
    expect(sourceFiles().length).toBeGreaterThan(200)
  })

  it('源码、测试与脚本不写死当前机器根路径', () => {
    const roots = machineRoots()
    expect(roots.length).toBeGreaterThan(0)
    const hits: string[] = []
    for (const file of sourceFiles()) {
      const lines = readFileSync(file, 'utf8').split(/\r?\n/)
      lines.forEach((line, index) => {
        const root = matchedRoot(line, roots)
        if (root) hits.push(`${relative(process.cwd(), file)}:${index + 1}  命中 ${root}`)
      })
    }
    expect(hits.join('\n')).toBe('')
  })
})
