/**
 * 命令 / 钩子 / 工具列表筛选（纯函数）。
 *
 * 三者共用同一份筛选语义：来源（user / project）+ 关键字（名称 / 描述 / 目标工具），
 * 抽出来便于测试与复用（ResourceListPanel 只负责渲染与事件）。
 */
import type { ResourceEntry } from '@/api/omp/types'

export interface ResourceFilterOptions {
  /** 关键字：匹配名称 / 描述 / 目标工具，大小写不敏感 */
  keyword?: string
  /** 来源：user / project；空字符串或未传 = 全部 */
  source?: string
}

/** 按来源 + 关键字筛选资源条目 */
export function filterResources(entries: ResourceEntry[], options: ResourceFilterOptions = {}): ResourceEntry[] {
  const query = (options.keyword ?? '').trim().toLowerCase()
  const source = options.source ?? ''
  return entries.filter((entry) => {
    if (source && entry.source !== source) return false
    if (!query) return true
    return (
      entry.name.toLowerCase().includes(query) ||
      entry.description.toLowerCase().includes(query) ||
      entry.tool.toLowerCase().includes(query)
    )
  })
}
