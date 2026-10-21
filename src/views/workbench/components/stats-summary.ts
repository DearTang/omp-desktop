/**
 * 会话用量的**指标口径**（唯一定义处）。
 *
 * 项目会话统计弹窗（跨会话聚合）与上下文面板（本会话）要展示同一批指标 ——
 * 此前两边各算各的、还各缺一半：弹窗有费用与消息数却没有缓存命中率，
 * 面板有缓存命中率与用时却没有费用与场次。用户看到同一个概念在两处口径不同、
 * 甚至只有一处有，就没法互相印证。
 *
 * 这里把「总计 / 缓存命中率 / 回合数 / 场次 / 费用 / 用时」的算法集中一份，
 * 两处都从这里取，展示件共用 UsageSummaryRows。
 *
 * 缓存命中率口径：读缓存 token ÷（读缓存 + 未命中输入）。与
 * transcript.ts 的 `cacheHitRateOf` 同式 —— 那是引擎上报值，本模块是本地算的，
 * 两条路径必须一致，故公式与注释一并在此处再写一遍。
 */
import type { TokenBreakdown } from './stats-breakdown'

/** 统一的指标集合：两处展示的字段完全相同，只是数据来源不同 */
export interface UsageSummary {
  /** 计费口径总量（input + output + cacheRead + cacheWrite） */
  total: number
  /** 缓存命中率 0-100；分母为 0 时为 null（显示 '—'，不谎报 0%） */
  cacheHitRate: number | null
  /** assistant 回合数 */
  turns: number
  /** 会话场次（项目口径：该项目下的会话个数） */
  sessions: number
  /** 费用合计；无成本数据时为 null */
  cost: number | null
  /** 各轮「回答完成 − 提问」之和（ms）；项目口径为各会话之和 */
  durationMs: number
}

/** 缓存命中率（%）：读缓存 token 占「读缓存 + 未命中输入」之比 */
export function cacheHitRateOf(tokens: TokenBreakdown): number | null {
  const denom = tokens.cacheRead + tokens.input
  if (denom <= 0) return null
  return (tokens.cacheRead / denom) * 100
}

/** 总量口径：优先用上游给的 total，缺失时按四分类求和 */
export function totalOf(tokens: TokenBreakdown, reported?: number): number {
  if (typeof reported === 'number' && reported > 0) return reported
  return tokens.input + tokens.output + tokens.cacheRead + tokens.cacheWrite
}

/** 空指标集：两边数据都缺时用它，保证展示件渲染形状不变 */
export function emptySummary(): UsageSummary {
  return { total: 0, cacheHitRate: null, turns: 0, sessions: 0, cost: null, durationMs: 0 }
}