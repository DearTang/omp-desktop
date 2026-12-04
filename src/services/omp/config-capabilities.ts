import type { OmpConfigEntry } from '@/api/omp/types'

const CAPABILITY_CONFIG = /(?:browser|computer|memory|compaction|compact|task|tools|providers|web[_-]?search)/i

/** 能力相关设置只按 omp 自带的 key / tab 判定，不复制配置结构。 */
export function isCapabilityConfigEntry(entry: OmpConfigEntry): boolean {
  return CAPABILITY_CONFIG.test(`${entry.key} ${entry.tab}`)
}

/** 搜索覆盖键名、当前值与 omp 分组名。 */
export function matchesConfigSearch(entry: OmpConfigEntry, rawKeyword: string): boolean {
  const keyword = rawKeyword.trim().toLowerCase()
  if (!keyword) return true
  return `${entry.key}\n${entry.value}\n${entry.tab}`.toLowerCase().includes(keyword)
}
