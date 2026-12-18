/**
 * 使用统计的纯计算层：日期区间、多维度透视、Token 构成、连续天数、命名与配色。
 *
 * 约定：
 * - 后端只返回「日期 × 模型 × 供应商 × 项目」四元组聚合桶（`UsageBucket`），
 *   任意区间过滤与维度切换都在这里完成，组件只负责渲染；
 * - 日期一律是**本地时区**的 `YYYY-MM-DD` 字符串（后端已换算），比较与排序直接按字符串；
 * - 本模块不依赖 i18n / Pinia，便于单测覆盖。
 */
import type { UsageBucket } from '@/api/omp/types'
import { providerDisplayName } from '@/utils/provider-name'
import { createChartPalette } from '@/styles/chart-palette'

/** 一组 token 用量（`UsageBucket` 的可累加子集，含派生指标） */
export interface UsageTokens {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  reasoning: number
  total: number
  cost: number
  messages: number
}

/** 透视后的一行（模型 / 供应商 / 项目） */
export interface UsagePivotRow {
  /** 原始维度值（模型 id / 供应商 id / 项目路径）；折叠行见 `OTHER_KEY` */
  key: string
  /** 展示名 */
  label: string
  /** 次级说明（项目行放完整路径） */
  hint: string
  /** 该行的供应商 id；只有 `modelProvider` 维度有值，其余维度为空串 */
  provider: string
  tokens: UsageTokens
  /** 占区间总量的百分比（0-100） */
  percent: number
  /** 稳定配色（按排序位次分配） */
  color: string
}

/** `modelProvider` = 渠道 × 模型：同一个模型 id 走两个渠道时分开成行 */
export type UsageDimension = 'model' | 'modelProvider' | 'provider' | 'project'

/** 快捷区间：近 1 / 7 / 30 / 90 天、本月、全部 */
export type UsageQuickRange = '1' | '7' | '30' | '90' | 'month' | 'all'

/** 折叠「其余项」的哨兵 key（展示名由调用方给） */
export const OTHER_KEY = '__other__'

/** 模型 / 供应商 / 项目统一消费 --chart-*；adapter 负责转成 ECharts 可用的 rgb()。 */
export const USAGE_PALETTE = createChartPalette()

/** 稳定配色：索引越界的负数也能取到合法颜色 */
export function usageColor(index: number): string {
  const size = USAGE_PALETTE.length
  return USAGE_PALETTE[((index % size) + size) % size]
}

/* ---------- 日期工具（本地时区） ---------- */

/** `YYYY-MM-DD` → 本地零点 Date；非法输入返回 null */
export function parseDayKey(key: string): Date | null {
  const match = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(key.trim())
  if (!match) return null
  const date = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]))
  return Number.isNaN(date.getTime()) ? null : date
}

/** Date → `YYYY-MM-DD`（本地时区，禁止用 toISOString 的 UTC 日期） */
export function toDayKey(date: Date): string {
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${date.getFullYear()}-${month}-${day}`
}

/** 今天（本地） */
export function todayKey(): string {
  return toDayKey(new Date())
}

/** 闭区间内的全部日期 */
export function dayKeysBetween(from: string, to: string): string[] {
  const start = parseDayKey(from)
  const end = parseDayKey(to)
  if (!start || !end || start.getTime() > end.getTime()) return []
  const keys: string[] = []
  const cursor = new Date(start)
  while (cursor.getTime() <= end.getTime()) {
    keys.push(toDayKey(cursor))
    cursor.setDate(cursor.getDate() + 1)
  }
  return keys
}

/** 快捷区间 → [起始日, 结束日]（`all` 的起始日为空串，表示不设下界） */
export function quickRange(quick: UsageQuickRange): [string, string] {
  const today = new Date()
  today.setHours(0, 0, 0, 0)
  const end = toDayKey(today)
  if (quick === 'all') return ['', end]
  if (quick === 'month') {
    const start = new Date(today.getFullYear(), today.getMonth(), 1)
    return [toDayKey(start), end]
  }
  const days = Math.max(1, Number(quick))
  const start = new Date(today)
  start.setDate(start.getDate() - (days - 1))
  return [toDayKey(start), end]
}

/* ---------- 聚合 ---------- */

export function emptyUsageTokens(): UsageTokens {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, total: 0, cost: 0, messages: 0 }
}

export function addBucket(target: UsageTokens, bucket: UsageBucket): void {
  target.input += bucket.input
  target.output += bucket.output
  target.cacheRead += bucket.cacheRead
  target.cacheWrite += bucket.cacheWrite
  target.reasoning += bucket.reasoning
  target.total += bucket.total
  target.cost += bucket.cost
  target.messages += bucket.messages
}

export function sumBuckets(buckets: UsageBucket[]): UsageTokens {
  const totals = emptyUsageTokens()
  for (const bucket of buckets) addBucket(totals, bucket)
  return totals
}

/** 按日期区间过滤（`from` 为空串表示不设下界） */
export function filterByRange(buckets: UsageBucket[], from: string, to: string): UsageBucket[] {
  return buckets.filter((bucket) => (!from || bucket.date >= from) && (!to || bucket.date <= to))
}

/** 维度取值是否为「未知」（omp 缺失字段时写 unknown） */
function isUnknown(value: string): boolean {
  const trimmed = value.trim()
  return trimmed === '' || trimmed.toLowerCase() === 'unknown'
}

/** 项目路径 → 目录名（`F:\a\b` → `b`；根目录保留盘符） */
export function projectLabel(project: string): string {
  const trimmed = project.trim()
  if (isUnknown(trimmed)) return ''
  const cleaned = trimmed.replace(/[\\/]+$/, '')
  const parts = cleaned.split(/[\\/]/)
  return parts[parts.length - 1] || cleaned
}

/** 缓存命中率（%）：读缓存 token 占「读缓存 + 未命中输入」之比 */
export function cacheHitRate(tokens: UsageTokens): number {
  const base = tokens.cacheRead + tokens.input
  return base > 0 ? (tokens.cacheRead / base) * 100 : 0
}

/**
 * 透视到指定维度，按总量降序。
 * 未知取值统一落到 `unknownLabel`；项目行附完整路径作为 hint。
 * `modelProvider` 的每行带 `provider`：同一个模型 id 走两个渠道时各成一行，
 * 只按模型并成一行就没法说清用量记在哪个渠道名下。
 *
 * `labelOverrides`：供应商 id → 展示名（models.yml 里的 alias）。
 * 供应商维度统一走 `utils/provider-name.ts` 的口径：alias 优先，其次品牌名，
 * 最后原始 id——与模型选择器、设置页卡片完全一致。
 */
export function pivot(
  buckets: UsageBucket[],
  dimension: UsageDimension,
  unknownLabel = '',
  labelOverrides?: Record<string, string>,
): UsagePivotRow[] {
  const splitProvider = dimension === 'modelProvider'
  const groups = new Map<string, { key: string; provider: string; tokens: UsageTokens }>()
  const rawKeyOf = (bucket: UsageBucket): string => {
    if (dimension === 'provider') return bucket.provider
    if (dimension === 'project') return bucket.project
    return bucket.model
  }
  const labelOf = (key: string): string => {
    if (key === '') return unknownLabel
    if (dimension === 'provider') return providerDisplayName(key, labelOverrides)
    if (dimension === 'project') return projectLabel(key) || key
    return key
  }
  for (const bucket of buckets) {
    const raw = rawKeyOf(bucket)
    const key = isUnknown(raw) ? '' : raw
    const groupKey = splitProvider ? `${bucket.provider}\u0000${key}` : key
    let group = groups.get(groupKey)
    if (!group) {
      group = { key, provider: splitProvider ? bucket.provider : '', tokens: emptyUsageTokens() }
      groups.set(groupKey, group)
    }
    addBucket(group.tokens, bucket)
  }
  const total = [...groups.values()].reduce((sum, group) => sum + group.tokens.total, 0)
  return [...groups.values()]
    .map((group) => ({
      key: group.key,
      label: labelOf(group.key),
      hint: dimension === 'project' ? group.key : '',
      provider: group.provider,
      tokens: group.tokens,
      percent: total > 0 ? (group.tokens.total / total) * 100 : 0,
      color: '',
    }))
    .sort((a, b) => b.tokens.total - a.tokens.total)
    .map((row, index) => ({ ...row, color: usageColor(index) }))
}

/**
 * 把尾部小项折叠为「其他」一行（饼图最多 6 段，太碎不利于阅读）。
 * `limit` 为保留的明细行数。
 */
export function foldPivotRows(rows: UsagePivotRow[], limit: number, otherLabel: string): UsagePivotRow[] {
  if (rows.length <= limit + 1) return rows
  const head = rows.slice(0, limit)
  const rest = rows.slice(limit)
  const tokens = emptyUsageTokens()
  for (const row of rest) {
    tokens.input += row.tokens.input
    tokens.output += row.tokens.output
    tokens.cacheRead += row.tokens.cacheRead
    tokens.cacheWrite += row.tokens.cacheWrite
    tokens.reasoning += row.tokens.reasoning
    tokens.total += row.tokens.total
    tokens.cost += row.tokens.cost
    tokens.messages += row.tokens.messages
  }
  const percent = rest.reduce((sum, row) => sum + row.percent, 0)
  return [
    ...head,
    {
      key: OTHER_KEY,
      label: otherLabel,
      hint: '',
      provider: '',
      tokens,
      percent,
      color: usageColor(head.length),
    },
  ]
}

/** 区间内每日总量（与 `dates` 等长，缺失日补 0） */
export function dailyTotals(buckets: UsageBucket[], dates: string[]): number[] {
  const index = new Map(dates.map((date, position) => [date, position]))
  const values = new Array<number>(dates.length).fill(0)
  for (const bucket of buckets) {
    const position = index.get(bucket.date)
    if (position === undefined) continue
    values[position] += bucket.total
  }
  return values
}

/** 区间内「每日 × 模型」矩阵：模型按区间总量降序，超出 `limit` 的合并为 `OTHER_KEY` */
export function dailyModelSeries(
  buckets: UsageBucket[],
  dates: string[],
  limit = 8,
): { models: string[]; series: Array<{ model: string; data: number[] }> } {
  const index = new Map(dates.map((date, position) => [date, position]))
  const byModel = new Map<string, number[]>()
  for (const bucket of buckets) {
    const position = index.get(bucket.date)
    if (position === undefined) continue
    const name = isUnknown(bucket.model) ? '' : bucket.model
    let data = byModel.get(name)
    if (!data) {
      data = new Array<number>(dates.length).fill(0)
      byModel.set(name, data)
    }
    data[position] += bucket.total
  }
  const ranked = [...byModel.entries()]
    .map(([model, data]) => ({ model, data, sum: data.reduce((total, value) => total + value, 0) }))
    .sort((a, b) => b.sum - a.sum)
  const head = ranked.slice(0, limit)
  const tail = ranked.slice(limit)
  const series = head.map(({ model, data }) => ({ model, data }))
  if (tail.length > 0) {
    const data = new Array<number>(dates.length).fill(0)
    for (const item of tail) {
      item.data.forEach((value, position) => {
        data[position] += value
      })
    }
    series.push({ model: OTHER_KEY, data })
  }
  return { models: series.map((item) => item.model), series }
}

/** 有用量记录的日期集合（升序、去重） */
export function activeDates(buckets: UsageBucket[]): string[] {
  return [...new Set(buckets.map((bucket) => bucket.date).filter(Boolean))].sort()
}

/**
 * 可选年份（升序）：数据覆盖的首年到「今年」。
 *
 * 上界取今年而非数据末年——历史数据的最后一天总是过去某天，用末年会让用户
 * 看不到当年（可能刚开头）的网格。无数据时退化为只含今年。
 */
export function usageYears(buckets: UsageBucket[], firstDate = '', lastDate = ''): number[] {
  const dates = activeDates(buckets)
  const nowYear = new Date().getFullYear()
  const first = parseDayKey(firstDate || dates[0] || '')
  const last = parseDayKey(lastDate || dates[dates.length - 1] || '')
  const start = first?.getFullYear() ?? nowYear
  const end = Math.max(last?.getFullYear() ?? nowYear, nowYear)
  const years: number[] = []
  for (let year = start; year <= end; year++) years.push(year)
  return years.length > 0 ? years : [nowYear]
}

/** 某年的整年日期序列（1 月 1 日 → 12 月 31 日，含） */
export function yearDayKeys(year: number): string[] {
  return dayKeysBetween(`${year}-01-01`, `${year}-12-31`)
}

/**
 * 日期区间在「周一起算」的贡献网格里占几列（两侧补齐整周，与 MyContributionGrid 同规则）。
 * 热力图按列宽反推格子边长时要用它；非法区间返回 0。
 */
export function weekColumns(start: string, end: string): number {
  const first = parseDayKey(start)
  const last = parseDayKey(end)
  if (!first || !last || last < first) return 0
  const lead = (first.getDay() + 6) % 7
  const trail = 6 - ((last.getDay() + 6) % 7)
  const days = Math.round((last.getTime() - first.getTime()) / 86_400_000) + 1
  return (lead + days + trail) / 7
}

/** 单日最高 token（汇总卡「峰值」） */
export function peakDayTotal(buckets: UsageBucket[]): number {
  const perDay = new Map<string, number>()
  for (const bucket of buckets) {
    perDay.set(bucket.date, (perDay.get(bucket.date) ?? 0) + bucket.total)
  }
  let peak = 0
  for (const value of perDay.values()) peak = Math.max(peak, value)
  return peak
}

/** 连续天数：当前（今天或昨天起算）与历史最长 */
export function streaksOf(dates: string[]): { current: number; longest: number } {
  const epochs = [...new Set(dates)]
    .map((date) => parseDayKey(date))
    .filter((date): date is Date => date !== null)
    .map((date) => Math.round(date.getTime() / 86_400_000))
    .sort((a, b) => a - b)
  if (epochs.length === 0) return { current: 0, longest: 0 }

  let longest = 1
  let run = 1
  for (let i = 1; i < epochs.length; i++) {
    if (epochs[i] - epochs[i - 1] === 1) {
      run += 1
      longest = Math.max(longest, run)
    } else {
      run = 1
    }
  }

  const today = Math.round(parseDayKey(todayKey())!.getTime() / 86_400_000)
  const last = epochs[epochs.length - 1]
  let current = 0
  if (last === today || last === today - 1) {
    let expected = last
    for (let i = epochs.length - 1; i >= 0; i--) {
      if (epochs[i] !== expected) break
      current += 1
      expected -= 1
    }
  }
  return { current, longest }
}

/**
 * 毫秒 → 天/时/分（用于「最长聊天时长」，具体文案由组件按语言拼装）。
 */
export function durationParts(ms: number): { days: number; hours: number; minutes: number } {
  const minutes = Math.max(0, Math.floor(ms / 60_000))
  return {
    days: Math.floor(minutes / 1440),
    hours: Math.floor((minutes % 1440) / 60),
    minutes: minutes % 60,
  }
}

/**
 * 模型 id 的短名：omp 记的 model 常带供应商前缀（`anthropic/claude-sonnet-4-5`），
 * 侧栏「今日用量」只显示最后一段，供应商另起一行走 providerDisplayName。
 * 没有斜杠的原样返回；切出来是空串（尾部多余斜杠）也回原值，不显示成空白。
 */
export function modelShortName(model: string): string {
  const trimmed = model.trim()
  const short = trimmed.slice(trimmed.lastIndexOf('/') + 1)
  return short || trimmed
}
