import { readFileSync, readdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import zh from '@/languages/modules/zh'
import en from '@/languages/modules/en'

/**
 * 语言包完整性（可执行的强约束）。
 *
 * 取代原先的 `src/languages/type.ts`（I18nMessageSchema）。那份手抄的 TS 接口
 * 从设计上就不起作用：`languages/index.ts` 用 `DeepMessageRecord` 收窄后传给
 * createI18n，`t()` 接受任意字符串——实测 `t('不存在的键')` 编译通过，
 * 而写一个真类型错误会被正常报出（即该文件对键名零约束）。结果是它一边被文档
 * 要求「新增词条必须同步」，一边静默漂移了 176 个键，没有任何东西会失败。
 *
 * 这里换成两条真正会失败的断言：中英键集必须完全一致，且源码里用到的
 * `t('xxx')` / `t(\`xxx\`)` 静态键必须在语言包里存在。
 */

const ROOT = process.cwd()

/** 拍平成 `a.b.c` → 叶子值 */
function flatten(value: unknown, prefix = ''): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    const path = prefix ? `${prefix}.${key}` : key
    if (child && typeof child === 'object') Object.assign(out, flatten(child, path))
    else out[path] = String(child)
  }
  return out
}

const ZH = flatten(zh)
const EN = flatten(en)

/** 递归列出 src 下的源码文件（测试与脚本不在其内） */
function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = resolve(dir, entry.name)
    if (entry.isDirectory()) return sourceFiles(full)
    return /\.(ts|vue)$/.test(entry.name) ? [full] : []
  })
}

describe('语言包完整性', () => {
  it('中英键集完全一致', () => {
    const onlyZh = Object.keys(ZH).filter((key) => !(key in EN)).sort()
    const onlyEn = Object.keys(EN).filter((key) => !(key in ZH)).sort()
    expect({ onlyZh, onlyEn }).toEqual({ onlyZh: [], onlyEn: [] })
  })

  it('没有空词条（空白值渲染成看不见的界面）', () => {
    // unitItems 在英文里是空串：数字后缀本来就不该有词，允许显式例外
    const ALLOW_EMPTY = new Set(['omp.unitItems'])
    const empty = Object.entries({ ...ZH, ...EN })
      .filter(([key, value]) => !value.trim() && !ALLOW_EMPTY.has(key))
      .map(([key]) => key)
    expect(empty).toEqual([])
  })

  it('源码里静态引用的词条都存在于语言包', () => {
    const missing: string[] = []
    for (const file of sourceFiles(resolve(ROOT, 'src'))) {
      const source = readFileSync(file, 'utf8')
      // 两种字面量形态都要抓：`t('a.b')` 与 `t(cond ? 'a.b' : 'c.d')`。
      // 后者曾让 expandAllBlocks / collapseAllBlocks 逃过本守卫——三元里的
      // 键名运行时才解析，漏进语言包时同样只在界面上显示成裸键名。
      for (const match of source.matchAll(/\bt\(\s*([^)]*)\)/g)) {
        for (const lit of match[1].matchAll(/['"]([A-Za-z0-9_.]+)['"]/g)) {
          const key = lit[1]
          if (!key.includes('.')) continue
          if (!(key in ZH)) missing.push(`${key} @ ${file.replace(`${ROOT}\\`, '').replace(/\//g, '\\')}`)
        }
      }
    }
    expect([...new Set(missing)]).toEqual([])
  })

  it('状态词用形容词形态（Enabled / Disabled），不是动词原形', () => {
    // `common.enabled` / `common.disabled` 被复用成句子里的一段：
    //   - AutoRetryPanel 的配置项值列（独立成词）
    //   - pluginFeatureToggled 的 `{state}`：'Capability "{name}" {state}'
    // 动词原形（Enable / Disable）填进那句话读作「能力 X 已 Enable」，句子不成立。
    expect(EN['common.enabled']).toBe('Enabled')
    expect(EN['common.disabled']).toBe('Disabled')
    // 中文侧是形容词，模板用「已{state}」衔接
    expect(ZH['common.enabled']).toBe('启用')
    expect(ZH['common.disabled']).toBe('禁用')
    expect(EN['omp.pluginFeatureToggled']).toContain('{state}')
    expect(ZH['omp.pluginFeatureToggled']).toContain('{state}')
  })
})
