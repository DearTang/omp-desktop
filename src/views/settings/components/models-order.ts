/**
 * 模型管理里「供应商列表顺序」的纯逻辑（面板与单测共用）。
 *
 * 顺序 = 用户排好的结果（持久化 providerOrder，由拖动重排写入）+ 之后新出现的条目：
 * 新条目追加到末尾，这样 omp 目录里新增/改名供应商不会打乱用户已排好的位置。
 * 自定义与内置都可能撞 id（models.yml 里的供应商同样出现在 omp 目录），
 * 所以键必须带来源前缀，见 `providerKey`。
 */
import { providerKey } from '@/stores/modules/omp-settings'

export interface OrderedProvider {
  key: string
}

export { providerKey }

/**
 * 按持久化顺序重排；顺序表里没提到的条目按原相对顺序追加到末尾。
 * 顺序表里已失效的键（供应商被删）直接跳过。
 */
export function orderProviders<T extends OrderedProvider>(entries: T[], order: string[]): T[] {
  const byKey = new Map(entries.map((entry) => [entry.key, entry]))
  const ordered: T[] = []
  for (const key of order) {
    const entry = byKey.get(key)
    if (!entry) continue
    ordered.push(entry)
    byKey.delete(key)
  }
  return [...ordered, ...byKey.values()]
}

/**
 * 拖动重排后把「可见项的新顺序」合并回**含隐藏项**的完整顺序（隐藏项留在原位）。
 *
 * 为什么需要这一步：拖动只发生在渲染出来的（可见）卡片之间，但持久化的
 * `providerOrder` 是含隐藏项的完整列表。直接拿可见项的新顺序覆盖，会把隐藏项的
 * 位置丢掉——之后「恢复全部」时顺序就乱了。
 *
 * @param all 含隐藏项的全量顺序
 * @param visibleOrder 可见项拖动后的新键顺序（长度须等于可见项数）
 * @param isVisible 判断某项当前是否可见
 */
export function mergeVisibleOrder<T extends OrderedProvider>(
  all: T[],
  visibleOrder: string[],
  isVisible: (entry: T) => boolean,
): string[] {
  const queue = [...visibleOrder]
  return all.map((entry) => (isVisible(entry) ? (queue.shift() ?? entry.key) : entry.key))
}

/**
 * 持久化顺序键 → 供应商 id 序数（会话模型选择器的分组序与模型管理页保持一致）。
 *
 * 键形如 `custom:<id>` / `omp:<id>`（见 providerKey）；同一供应商 id 在两个来源
 * 都可能出现（models.yml 的供应商同样在内置目录里），取其**首次出现**的位置——
 * 用户在面板里看到的自定义卡片与内置卡片谁在前，选择器就照谁排。
 * 顺序表没提到的 id 不在返回 Map 里（消费方追加到已登记条目之后）。
 */
export function providerIdOrder(order: string[]): Map<string, number> {
  const rank = new Map<string, number>()
  for (const key of order) {
    const sep = key.indexOf(':')
    if (sep <= 0) continue
    const id = key.slice(sep + 1)
    if (!id || rank.has(id)) continue
    rank.set(id, rank.size)
  }
  return rank
}
