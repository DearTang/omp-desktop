/**
 * 插件市场筛选与推荐市场目录：
 * - 筛选纯函数（分类 / 关键字 / 组合 / 边界）；
 * - 推荐市场源的目录完整性（omp 无热度榜，市场源是「发现热门插件」的入口）。
 */
import { describe, expect, it } from 'vitest'
import { collectMarketplaceCategories, filterMarketplacePlugins } from '@/utils/plugin-filter'
import { OMP_RECOMMENDED_MARKETPLACES } from '@/config/ompMarketplaces'
import type { MarketplacePluginEntry } from '@/api/omp/types'

function entry(partial: Partial<MarketplacePluginEntry>): MarketplacePluginEntry {
  return {
    id: 'demo@mkt',
    name: 'demo',
    marketplace: 'mkt',
    description: '',
    version: '',
    category: '',
    author: '',
    homepage: '',
    sourceKind: 'path',
    installed: false,
    ...partial,
  }
}

const ENTRIES: MarketplacePluginEntry[] = [
  entry({
    id: 'agent-sdk-dev@mkt',
    name: 'agent-sdk-dev',
    description: 'Development kit for the Claude Agent SDK',
    category: 'development',
    author: 'Anthropic',
  }),
  entry({
    id: 'api-security@mkt',
    name: 'api-security',
    description: 'Audit OpenAPI specs and fix risks',
    category: 'security',
    author: '42Crunch',
  }),
  entry({
    id: 'adobe-for-creativity@mkt',
    name: 'adobe-for-creativity',
    description: 'Creative AI tools',
    category: 'design',
    author: 'Adobe',
  }),
  entry({ id: 'plugin-lite@mkt', name: 'plugin-lite', description: 'No category plugin' }),
]

describe('插件市场筛选', () => {
  it('无关键字无分类时原样返回', () => {
    expect(filterMarketplacePlugins(ENTRIES)).toHaveLength(ENTRIES.length)
    expect(filterMarketplacePlugins(ENTRIES, { keyword: '   ', category: '' })).toHaveLength(ENTRIES.length)
  })

  it('关键字匹配名称 / 描述 / 作者，大小写不敏感且忽略首尾空格', () => {
    expect(filterMarketplacePlugins(ENTRIES, { keyword: 'ADOBE' }).map((item) => item.name)).toEqual([
      'adobe-for-creativity',
    ])
    expect(filterMarketplacePlugins(ENTRIES, { keyword: 'openapi' }).map((item) => item.name)).toEqual([
      'api-security',
    ])
    expect(filterMarketplacePlugins(ENTRIES, { keyword: '  42crunch  ' }).map((item) => item.name)).toEqual([
      'api-security',
    ])
  })

  it('关键字命中多条时返回全部匹配项', () => {
    const names = filterMarketplacePlugins(ENTRIES, { keyword: 'plugin' }).map((item) => item.name)
    expect(names).toEqual(['plugin-lite'])
  })

  it('分类与关键字可叠加，分类为空表示全部分类', () => {
    expect(filterMarketplacePlugins(ENTRIES, { category: 'security' }).map((item) => item.name)).toEqual([
      'api-security',
    ])
    expect(filterMarketplacePlugins(ENTRIES, { category: 'security', keyword: 'adobe' })).toEqual([])
    expect(filterMarketplacePlugins(ENTRIES, { keyword: 'a' }).length).toBeGreaterThan(1)
  })

  it('分类汇总去重并排序，忽略空分类', () => {
    expect(collectMarketplaceCategories(ENTRIES)).toEqual(['design', 'development', 'security'])
    expect(collectMarketplaceCategories([])).toEqual([])
  })
})

describe('推荐市场目录', () => {
  it('source / label 非空且 source 不重复', () => {
    const sources = OMP_RECOMMENDED_MARKETPLACES.map((item) => item.source)
    expect(sources.every((source) => source.trim().length > 0)).toBe(true)
    expect(new Set(sources).size).toBe(sources.length)
    expect(OMP_RECOMMENDED_MARKETPLACES.every((item) => item.label.trim().length > 0)).toBe(true)
  })

  it('source 形如 owner/repo、URL 或本地路径（omp plugin marketplace add 的合法入参）', () => {
    for (const item of OMP_RECOMMENDED_MARKETPLACES) {
      expect(item.source).toMatch(/^([\w.-]+\/[\w.-]+|https?:\/\/\S+|[.~/\\].+)$/)
      expect(item.source.startsWith('-')).toBe(false)
    }
  })

  it('noteKey 指向已定义的 i18n 词条', () => {
    for (const item of OMP_RECOMMENDED_MARKETPLACES) {
      expect(item.noteKey).toMatch(/^omp\.plugin/)
    }
  })
})
