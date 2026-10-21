/**
 * 推荐市场源的补齐逻辑：设置页「恢复推荐市场」按钮与启动时的默认种子共用，
 * 一处实现两处消费，避免按钮补的和启动补的口径漂移。
 */
import { addPluginMarketplace } from '@/api/omp/commands'
import { OMP_RECOMMENDED_MARKETPLACES } from '@/config/ompMarketplaces'

export interface MarketSeedResult {
  /** 缺失（需要补）的推荐源数量 */
  missing: number
  /** 实际补装成功的数量；单个源失败继续补其余 */
  added: number
}

/** 已知源按 sourceUri 去重后，把缺失的推荐源逐个 `omp plugin marketplace add` */
export async function addMissingRecommended(knownSources: string[]): Promise<MarketSeedResult> {
  const known = new Set(knownSources)
  const missing = OMP_RECOMMENDED_MARKETPLACES.filter((item) => !known.has(item.source))
  if (missing.length === 0) return { missing: 0, added: 0 }
  let added = 0
  for (const item of missing) {
    try {
      const result = await addPluginMarketplace(item.source)
      if (result.ok) added += 1
    } catch {
      // 单个源失败继续补其余
    }
  }
  return { missing: missing.length, added }
}

/** GUI 层禁用的市场名（localStorage）：禁用 = 界面隐藏 + 不参与更新检查；omp 侧源保留 */
export function disabledMarketNames(): string[] {
  try {
    const raw = localStorage.getItem('omp-disabled-marketplaces')
    if (!raw) return []
    const parsed: unknown = JSON.parse(raw)
    // 存储可能被旧版本/手改写成非数组：非数组一律当空，否则 new Set(非可迭代) 会抛
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : []
  } catch {
    return []
  }
}

export function setMarketDisabled(name: string, disabled: boolean): void {
  const current = new Set(disabledMarketNames())
  if (disabled) current.add(name)
  else current.delete(name)
  localStorage.setItem('omp-disabled-marketplaces', JSON.stringify([...current]))
}
