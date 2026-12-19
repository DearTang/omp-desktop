/**
 * 设置字段元数据表的一致性测试。
 *
 * 三条红线：
 * 1. 源码里每个字段行（field-label）都必须在元数据表中有条目 —— 否则搜索搜不到它；
 * 2. 元数据表里每条 labelKey 都必须在源码里有对应渲染点 —— 否则是孤儿条目；
 * 3. 每条字段的 labelKey / descKey 在中英语言包里都必须存在 —— 否则搜索结果会显示原始 key。
 */
import { describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'

import table from '@/config/settings-fields.json'
import zh from '@/languages/modules/zh'
import en from '@/languages/modules/en'

const ROOT = join(import.meta.dirname, '..')
const SETTINGS_DIR = join(ROOT, 'src/views/settings')

function walk(dir: string): string[] {
  const out: string[] = []
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    if (statSync(p).isDirectory()) out.push(...walk(p))
    else if (name.endsWith('.vue')) out.push(p)
  }
  return out
}

function loadDict(file: string): Record<string, unknown> {
  const raw = readFileSync(file, 'utf8')
  const body = raw.replace(/export default/, 'return')
  return new Function(body)() as Record<string, unknown>
}

function lookup(dict: Record<string, unknown>, key: string): string | undefined {
  let node: unknown = dict
  for (const part of key.split('.')) {
    if (node == null || typeof node !== 'object') return undefined
    node = (node as Record<string, unknown>)[part]
  }
  return typeof node === 'string' ? node : undefined
}

/** 源码里所有 field-label 渲染点用到的 i18n key */
function sourceLabelKeys(): Map<string, string[]> {
  const found = new Map<string, string[]>()
  for (const file of walk(SETTINGS_DIR)) {
    const lines = readFileSync(file, 'utf8').split(/\r?\n/)
    for (let i = 0; i < lines.length; i += 1) {
      if (!lines[i].includes('class="field-label"')) continue
      const inline = lines[i].match(/class="field-label"[^>]*>\s*\{\{\s*t\('([^']+)'/)
      let key = inline?.[1]
      if (!key) {
        for (let j = i + 1; j < Math.min(i + 4, lines.length); j += 1) {
          const m = lines[j].match(/t\('([^']+)'/)
          if (m) {
            key = m[1]
            break
          }
        }
      }
      if (!key) continue
      const list = found.get(key) ?? []
      list.push(`${file.replace(/\\/g, '/').split('/').pop()}:${i + 1}`)
      found.set(key, list)
    }
  }
  return found
}

/** 源码里所有「标题锚点」用到的 i18n key：面板标题、分区标题、导航项 */
function sourceAnchorKeys(): Set<string> {
  const found = new Set<string>()
  for (const file of walk(SETTINGS_DIR)) {
    const src = readFileSync(file, 'utf8')
    for (const re of [
      /class="(?:cap-title|plugin-title|block-title)"[^>]*>\s*\{\{\s*t\('([^']+)'/g,
      /:title="t\('([^']+)'/g,
      // allSections 里的 { key, label: t('…') } —— 行内写法，label 不在行首
      /label:\s*t\('([^']+)'/g,
    ]) {
      for (const m of src.matchAll(re)) found.add(m[1])
    }
  }
  // 快捷键条目的 labelKey 来自 config/shortcuts.ts 的定义表（v-for 渲染）
  const shortcuts = readFileSync(join(ROOT, 'src/config/shortcuts.ts'), 'utf8')
  for (const m of shortcuts.matchAll(/labelKey:\s*'([^']+)'/g)) found.add(m[1])
  return found
}

const sourceKeys = sourceLabelKeys()
const anchorKeys = sourceAnchorKeys()
const tableKeys = new Set(table.fields.map((f) => f.labelKey))

describe('设置字段元数据表', () => {
  it('源码里每个字段渲染点都在元数据表中有条目', () => {
    const missing = [...sourceKeys.keys()].filter((key) => !tableKeys.has(key))
    expect(
      missing,
      `以下字段在源码里渲染但未登记到 settings-fields.json，字段级搜索搜不到它们：\n${missing.join('\n')}`,
    ).toEqual([])
  })

  it('元数据表没有孤儿条目（每条 labelKey 都在源码里出现）', () => {
    const orphans = table.fields
      .filter((f) => {
        if (f.kind === 'field') return !sourceKeys.has(f.labelKey)
        // panel / dynamic：label 渲染在面板标题或 v-for 定义表里
        return !anchorKeys.has(f.labelKey)
      })
      .map((f) => `${f.id} (${f.labelKey})`)
    expect(
      orphans,
      `以下条目在元数据表里但源码已无对应渲染点，请删除或改回真实 key：\n${orphans.join('\n')}`,
    ).toEqual([])
  })

  it('面板型条目（kind=panel）的 label 不与字段行重复', () => {
    const dup = table.fields
      .filter((f) => f.kind === 'panel' && sourceKeys.has(f.labelKey))
      .map((f) => f.id)
    expect(dup, `这些条目是面板型却渲染在 field-label 上，应改成 kind=field：${dup.join(', ')}`).toEqual([])
  })

  it('字段 id 唯一', () => {
    const ids = table.fields.map((f) => f.id)
    expect(new Set(ids).size).toBe(ids.length)
  })

  it('每条字段的 page 都存在，且与 domain 一致', () => {
    const pageIds = new Set(table.pages.map((p) => p.id))
    for (const field of table.fields) {
      expect(pageIds.has(field.page), `${field.id} 指向不存在的子页 ${field.page}`).toBe(true)
      const page = table.pages.find((p) => p.id === field.page)
      expect(page?.domain, `${field.id} 的 domain 与其子页不一致`).toBe(field.domain)
    }
  })

  it('每条字段的 labelKey / descKey 在中英语言包里都存在', () => {
    const zhDict = loadDict(join(ROOT, 'src/languages/modules/zh.ts'))
    const enDict = loadDict(join(ROOT, 'src/languages/modules/en.ts'))
    const problems: string[] = []
    for (const field of table.fields) {
      if (!lookup(zhDict, field.labelKey)) problems.push(`${field.id}: zh 缺 ${field.labelKey}`)
      if (!lookup(enDict, field.labelKey)) problems.push(`${field.id}: en 缺 ${field.labelKey}`)
      if (field.descKey) {
        if (!lookup(zhDict, field.descKey)) problems.push(`${field.id}: zh 缺 ${field.descKey}`)
        if (!lookup(enDict, field.descKey)) problems.push(`${field.id}: en 缺 ${field.descKey}`)
      }
    }
    expect(problems, problems.join('\n')).toEqual([])
  })

  it('域与子页的 labelKey 在中英语言包里都存在', () => {
    const zhDict = loadDict(join(ROOT, 'src/languages/modules/zh.ts'))
    const enDict = loadDict(join(ROOT, 'src/languages/modules/en.ts'))
    const problems: string[] = []
    for (const item of [...table.domains, ...table.pages]) {
      if (!lookup(zhDict, item.labelKey)) problems.push(`${item.id}: zh 缺 ${item.labelKey}`)
      if (!lookup(enDict, item.labelKey)) problems.push(`${item.id}: en 缺 ${item.labelKey}`)
    }
    expect(problems, problems.join('\n')).toEqual([])
  })

  it('每个子页至少有一个字段（空页说明归属写错了）', () => {
    const empty = table.pages
      .filter((p) => !table.fields.some((f) => f.page === p.id))
      .map((p) => p.id)
    expect(empty, `以下子页没有任何字段：\n${empty.join('\n')}`).toEqual([])
  })

  it('双源字段标出了真值来源', () => {
    for (const field of table.fields) {
      if (field.storage === 'localStorage' && field.dualSource) {
        expect(field.dualSource).toBeTruthy()
      }
    }
    // 计划里点名的 9 处双源必须都在表里标出
    const dual = new Set(table.fields.filter((f) => f.dualSource).map((f) => f.dualSource))
    for (const expected of [
      'config.yml retry.*',
      'config.yml compaction.modelThresholds',
      'config.yml memory.backend',
      'config.yml approvalMode',
    ]) {
      expect(dual.has(expected), `缺少双源标注：${expected}`).toBe(true)
    }
  })

  it('元数据表与生成脚本输出同步（--check 模式）', () => {
    // 归属表改了但忘了重新生成 JSON 时在这里失败。
    expect(() =>
      execFileSync(process.execPath, [join(ROOT, 'scripts/gen-settings-fields.mjs'), '--check'], {
        cwd: ROOT,
        stdio: 'pipe',
      }),
    ).not.toThrow()
  })

  it('语言包自身的键集一致（zh / en 对齐）', () => {
    function flatten(node: unknown, prefix = '', out = new Set<string>()): Set<string> {
      if (typeof node === 'string') {
        out.add(prefix)
        return out
      }
      if (node && typeof node === 'object') {
        for (const [k, v] of Object.entries(node)) flatten(v, prefix ? `${prefix}.${k}` : k, out)
      }
      return out
    }
    const zhKeys = flatten(zh)
    const enKeys = flatten(en)
    const onlyZh = [...zhKeys].filter((k) => !enKeys.has(k))
    const onlyEn = [...enKeys].filter((k) => !zhKeys.has(k))
    expect(onlyZh, `zh 多出：${onlyZh.join(', ')}`).toEqual([])
    expect(onlyEn, `en 多出：${onlyEn.join(', ')}`).toEqual([])
  })
})
