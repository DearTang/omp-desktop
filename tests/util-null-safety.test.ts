import { describe, expect, it } from 'vitest'
import { alignToKLine } from '@/utils/kline'
import { filterMarketplacePlugins } from '@/utils/plugin-filter'
import type { MarketplacePluginEntry } from '@/api/omp/types'

/**
 * 两处「数据来自外部、字段可能缺失」的边界。
 *
 * 共同点是：缺失值在类型上被声明为 string，实际后端会给 null，
 * 一旦直接 .toLowerCase() / 按 size 定长，症状分别是整面板抛错与静默错位。
 */
describe('alignToKLine 的长度口径', () => {
  const dateIndexMap = new Map([
    ['2026-01-02', 0],
    ['2026-01-03', 1],
  ])

  it('长度按显式入参，重复日期导致 Map 去重时不会比类目轴短', () => {
    // K 线 3 根但只有 2 个不同日期 → dateIndexMap.size = 2
    expect(dateIndexMap.size).toBe(2)
    const rows = [
      { date: '2026-01-02', ma5: 10 },
      { date: '2026-01-03', ma5: 11 },
    ]
    const short = alignToKLine(dateIndexMap, rows, ['ma5'])
    const full = alignToKLine(dateIndexMap, rows, ['ma5'], 3)
    expect(short.ma5).toHaveLength(2)
    // 传了真实长度就补齐到类目轴长度，不会静默错位
    expect(full.ma5).toHaveLength(3)
    expect(full.ma5[0]).toBe(10)
    expect(full.ma5[1]).toBe(11)
    expect(full.ma5[2]).toBeNull()
  })

  it('缺字段补 null，已知日期按 index 落位', () => {
    const result = alignToKLine(dateIndexMap, [{ date: '2026-01-03', ma5: 11 }], ['ma5', 'ma10'], 2)
    expect(result.ma5).toEqual([null, 11])
    expect(result.ma10).toEqual([null, null])
  })

  it('入参长度偏小时不越界写', () => {
    const result = alignToKLine(dateIndexMap, [{ date: '2026-01-03', ma5: 11 }], ['ma5'], 1)
    expect(result.ma5).toHaveLength(1)
  })
})

describe('filterMarketplacePlugins 的空值防御', () => {
  const base: MarketplacePluginEntry = {
    name: 'omp-desktop',
    description: '桌面端',
    author: 'argustang',
    category: 'tools',
    source: 'gitee',
  } as unknown as MarketplacePluginEntry

  it('description / author 为 null 时不抛错', () => {
    const entries = [{ ...base, description: null, author: null }] as unknown as MarketplacePluginEntry[]
    expect(() => filterMarketplacePlugins(entries, { keyword: '桌面' })).not.toThrow()
    // null 字段只当不匹配，命中的那条仍应返回
    expect(filterMarketplacePlugins(entries, { keyword: 'omp' })).toHaveLength(1)
    expect(filterMarketplacePlugins(entries, { keyword: 'zzz' })).toHaveLength(0)
  })

  it('分类筛选优先于关键字', () => {
    // description/author 都不含关键字，只靠 name 命中，避免被 base 的 author 误伤
    const entries = [
      { ...base, name: 'alpha', description: null, author: null, category: 'tools' },
      { ...base, name: 'beta', description: null, author: null, category: 'theme' },
    ] as unknown as MarketplacePluginEntry[]
    expect(filterMarketplacePlugins(entries, { keyword: 'alpha', category: 'theme' })).toHaveLength(0)
    expect(filterMarketplacePlugins(entries, { keyword: 'alpha', category: 'tools' })).toHaveLength(1)
  })
})
