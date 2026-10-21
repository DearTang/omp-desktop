/**
 * 统计展示的公共零件：项目会话统计（SessionStatsDialog）与上下文面板（ContextPanel）
 * 「按模型分布」两处共用同一套结构与样式。
 *
 * 此前两处各画一套：弹窗用「总计卡片 + 标签/数值两列」，上下文面板用「标题行 + 三列网格」，
 * 同一个「输入 / 输出 / 缓存读」既排版不同、字号也不同，看上去像两个产品的界面。
 * 把形状收进这两个组件后，两处只是数据范围不同（项目聚合 / 本会话），视觉完全一致。
 */

/** token 四分类的合计口径（与 Rust SessionUsage / UsageBucket 一致） */
export interface TokenBreakdown {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
}

/** 单个模型的分布分项 */
export interface ModelBreakdownEntry extends TokenBreakdown {
  model: string
  reasoning: number
  /** 该分项的计费口径总量（input + output + cacheRead + cacheWrite） */
  total: number
}

/** 占比行需要的最小形状：只要模型名与总量 */
export type ModelBreakdownRow = Pick<ModelBreakdownEntry, 'model' | 'total'>

/**
 * 多条分布分项 → 占比行，按总量降序取前 n 条。
 *
 * 百分比的分母是**入选行之和**而不是全部分项之和：这样「前 8 名」永远铺满 100%，
 * 尾部那些零头不会在分母里留一个永远看不见的坑。
 */
export function toModelRows(entries: ModelBreakdownEntry[], limit = 8): ModelBreakdownRow[] {
  const sorted = [...entries]
    .filter((entry) => entry.total > 0 || entry.input > 0 || entry.output > 0)
    .sort((a, b) => b.total - a.total)
    .slice(0, limit)
  return sorted.map((entry) => ({ model: entry.model, total: entry.total }))
}

/** 四分类求和（缺字段按 0 计，避免调用方每处都写一遍 ??） */
export function sumTokens(items: readonly TokenBreakdown[]): TokenBreakdown {
  return items.reduce<TokenBreakdown>(
    (acc, item) => ({
      input: acc.input + (item.input || 0),
      output: acc.output + (item.output || 0),
      cacheRead: acc.cacheRead + (item.cacheRead || 0),
      cacheWrite: acc.cacheWrite + (item.cacheWrite || 0),
    }),
    { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  )
}
