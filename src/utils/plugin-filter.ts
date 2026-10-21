/**
 * 插件市场筛选（纯函数）：
 * 市场数据来自各市场目录清单，条目数量可观（官方目录上百条），
 * 分类与关键字筛选是纯客户端逻辑，抽出来便于测试与复用。
 */
import type { MarketplacePluginEntry } from '@/api/omp/types'

export interface MarketplaceFilterOptions {
  /** 关键字：匹配名称 / 描述 / 作者，大小写不敏感 */
  keyword?: string
  /** 分类；空字符串或未传 = 全部分类 */
  category?: string
}

/** 大小写不敏感包含；非字符串（后端可能给 null）一律当作不匹配 */
function containsKeyword(value: unknown, query: string): boolean {
  return typeof value === 'string' && value.toLowerCase().includes(query)
}

/** 按分类 + 关键字筛选市场插件 */
export function filterMarketplacePlugins(
  entries: MarketplacePluginEntry[],
  options: MarketplaceFilterOptions = {},
): MarketplacePluginEntry[] {
  const query = (options.keyword ?? '').trim().toLowerCase()
  const category = options.category ?? ''
  return entries.filter((entry) => {
    if (category && entry.category !== category) return false
    if (!query) return true
    // description / author 由市场目录提供，缺失时是 null：
    // 直接 .toLowerCase() 会整个面板抛 TypeError，筛选框一打字就白屏
    return (
      containsKeyword(entry.name, query) ||
      containsKeyword(entry.description, query) ||
      containsKeyword(entry.author, query)
    )
  })
}

/** 汇总市场条目里出现过的分类（去重 + 排序），供筛选下拉使用 */
export function collectMarketplaceCategories(entries: MarketplacePluginEntry[]): string[] {
  const set = new Set<string>()
  for (const entry of entries) {
    if (entry.category) set.add(entry.category)
  }
  return [...set].sort()
}
