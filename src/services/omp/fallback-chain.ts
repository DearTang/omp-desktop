/**
 * 自动降级的候选链（纯函数，无 store / 会话依赖）。
 *
 * 两种模式：
 * - `preference`：模型选择偏好的排序 ∩ 当前会话可用模型（与选择器「常用模型」同口径）；
 * - `custom`：用户配置的有序链，逐条过滤；命中该模型的不可用时间段时跳过，继续向下。
 *
 * 放在独立文件里是为了让「哪些模型可降级」可以脱离 Pinia 与会话单测。
 */
import type { FallbackChainEntry, FallbackWindow } from '@/stores/modules/omp-settings'
import { selectorMatches } from './auto-switch'

/** 模型选择偏好的一条统计（settings.modelChoiceStats 的值） */
export interface ModelChoiceStat {
  count: number
  lastAt: number
}

/**
 * 偏好模式的候选链：模型选择偏好的排序 ∩ 当前会话可用模型。
 *
 * - 排序与选择器顶部「常用模型」一致：选择次数降序、最近使用作平手；
 * - 过滤当前模型与本次链条已试过的模型（`selectorMatches` 兼容裸 id / `provider/id`）；
 * - `available` 由调用方先按禁用供应商过滤，这里只认清单里真实存在的条目，
 *   偏好里被删 / 改名的旧 selector 自然跳过。
 */
export function rankFallbackCandidates(
  stats: Readonly<Record<string, ModelChoiceStat>> | undefined,
  available: ReadonlyArray<{ id: string; provider?: string }>,
  current: string,
  tried: readonly string[] = [],
): string[] {
  const usable = available.map((model) => (model.provider ? `${model.provider}/${model.id}` : model.id))
  const blocked = [...tried, current].filter(Boolean)
  const seen = new Set<string>()
  const out: string[] = []
  const entries = Object.entries(stats ?? {}).sort((a, b) => b[1].count - a[1].count || b[1].lastAt - a[1].lastAt)
  for (const [selector] of entries) {
    const matched = usable.find((item) => selectorMatches(item, selector))
    if (!matched || seen.has(matched)) continue
    if (blocked.some((item) => selectorMatches(item, matched))) continue
    seen.add(matched)
    out.push(matched)
  }
  return out
}

/** `HH:mm` → 当天分钟数；非法返回 null */
function minutesOf(value: string): number | null {
  const match = /^(\d{1,2}):(\d{2})$/.exec(value.trim())
  if (!match) return null
  const hours = Number(match[1])
  const minutes = Number(match[2])
  if (hours > 23 || minutes > 59) return null
  return hours * 60 + minutes
}

/** 周几区间 → 展开后的集合（含跨周，如周五→周一 = [5, 6, 0, 1]）；非法返回 null */
export function expandWeekdayRange(from: number, to: number): number[] | null {
  if (!Number.isInteger(from) || !Number.isInteger(to) || from < 0 || from > 6 || to < 0 || to > 6) return null
  const out: number[] = []
  let day = from
  for (let i = 0; i < 7; i += 1) {
    out.push(day)
    if (day === to) return out
    day = (day + 1) % 7
  }
  return out
}

/**
 * 当前时刻是否落在一条不可用时间段内（本地时区）。
 *
 * - 左闭右开：`22:00–23:00` 在 23:00 整点已不算命中；
 * - `start > end` 表示跨午夜（`23:00–02:00` 命中 23:00–23:59 与 00:00–01:59）；
 *   凌晨命中按「窗口起始那天」判星期，否则周日 22:00–02:00 会在周一凌晨失效；
 * - `days` 缺省或空 = 每天，兼容没有星期字段的旧配置；
 * - 起止相同或格式非法一律视为「不命中」，避免配置笔误把模型永久跳过。
 */
export function isTimeInWindow(now: Date, window: FallbackWindow): boolean {
  const start = minutesOf(window.start)
  const end = minutesOf(window.end)
  if (start === null || end === null || start === end) return false
  const current = now.getHours() * 60 + now.getMinutes()
  const overnight = start > end
  const day = overnight && current < end ? (now.getDay() + 6) % 7 : now.getDay()
  if (window.days?.length && !window.days.includes(day)) return false
  return overnight ? current >= start || current < end : current >= start && current < end
}

/** 该自定义链条目当前是否处于不可用时间段（任一条命中即跳过） */
export function isModelUnavailableNow(entry: FallbackChainEntry, now: Date = new Date()): boolean {
  return (entry.windows ?? []).some((window) => isTimeInWindow(now, window))
}

/**
 * 降级候选（统一入口）。
 *
 * `available` 必须已按禁用供应商过滤；`tried` 含本次链条已试过的模型与降级起点。
 * 自定义模式返回空数组时调用方应提示「没有可用的降级模型」，不要回落到偏好模式。
 */
export function fallbackCandidates(input: {
  mode: 'preference' | 'custom'
  chain?: readonly FallbackChainEntry[]
  stats?: Readonly<Record<string, ModelChoiceStat>>
  available: ReadonlyArray<{ id: string; provider?: string }>
  current: string
  tried?: readonly string[]
  now?: Date
}): string[] {
  const tried = input.tried ?? []
  if (input.mode !== 'custom') {
    return rankFallbackCandidates(input.stats, input.available, input.current, tried)
  }

  const usable = input.available.map((model) => (model.provider ? `${model.provider}/${model.id}` : model.id))
  const blocked = [...tried, input.current].filter(Boolean)
  const now = input.now ?? new Date()
  const seen = new Set<string>()
  const out: string[] = []
  for (const entry of input.chain ?? []) {
    const matched = usable.find((item) => selectorMatches(item, entry.selector))
    if (!matched || seen.has(matched)) continue
    if (blocked.some((item) => selectorMatches(item, matched))) continue
    if (isModelUnavailableNow(entry, now)) continue
    seen.add(matched)
    out.push(matched)
  }
  return out
}
