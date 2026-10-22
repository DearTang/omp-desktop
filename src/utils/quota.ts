/**
 * 配额纯函数层：选档 / 排序 / 格式化 / 耗尽判定。
 *
 * 单独成模块的原因：悬浮球、悬浮面板、托盘（Rust 侧另有一份同口径实现）、
 * 自动切换引擎都要用到同一套「哪一档最紧张」「余额怎么写」的规则。
 * 规则一旦散进各组件，就会出现「面板说 70% 是黄、球说 70% 是绿」这种对不上的现象。
 */
import type { QuotaMetric, QuotaSnapshot, QuotaWindow } from '@/api/omp/types'

/** 时间窗排序权重：5 小时最紧（它决定你接下来 5 小时能不能干活），月排最后 */
const WINDOW_ORDER: Record<QuotaWindow, number> = {
  fiveHour: 0,
  week: 1,
  month: 2,
  none: 3,
}

/** 颜色阈值：与 cc-switch 托盘一致（<70 绿 / 70–89 橙 / ≥90 红） */
export const QUOTA_WARN_PERCENT = 70
export const QUOTA_DANGER_PERCENT = 90

/**
 * 展示口径：讲「已用量」还是「剩余量」（对齐 zcode-assistant 的同名开关）。
 * 悬浮面板 / 悬浮球 / 托盘共用同一设置值，避免三处各讲各的。
 */
export type QuotaDisplayMode = 'used' | 'remaining'

/** 重置额度按钮的解锁门槛（已用占比）：低于它说明额度还够用，重置纯属浪费次数 */
export const QUOTA_RESET_MIN_PERCENT = 90

/** 数值兜底：非有限值一律当「没有」，避免 NaN 渗进文案变成「NaN%」 */
function finite(value: number | null | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

/**
 * 按供应商 baseUrl 预选查询模板（对齐 cc-switch 按 Coding Plan 域名自动识别的做法）。
 * 只影响**新配置**的初值：识别得出内置适配器站点就预选对应模板，
 * 中转 / 陌生域名回落 generic-http；解析不了当没给。
 */
export function suggestQuotaPreset(baseUrl: string): string {
  const raw = baseUrl.trim()
  if (!raw) return 'generic-http'
  let host: string
  try {
    host = new URL(raw.includes('://') ? raw : `https://${raw}`).hostname.toLowerCase()
  } catch {
    return 'generic-http'
  }
  // MiniMax 双区（api.minimaxi.com / api.minimax.cn / api.minimax.io）：
  // 整段主机名匹配，api.minimax.cn.example.com 这类伪造后缀不认
  if (/^api\.minimax[a-z]*\.(com|cn|io)$/.test(host)) return 'minimax-coding-plan'
  // StepFun（阶跃星辰）：国内 api.stepfun.com / 国际 api.stepfun.ai
  if (host === 'api.stepfun.com' || host === 'api.stepfun.ai') return 'step-plan'
  // 智谱国内（bigmodel.cn 及子域）与国际站（api.z.ai）
  if (host === 'api.z.ai' || host.endsWith('bigmodel.cn')) return 'zhipu-coding-plan'
  return 'generic-http'
}

/**
 * 查询模板 → 默认端点根地址（与 Rust 适配器的 default_root 同一张表，反向查）。
 *
 * 用途是**失败快照也要能识别供应商**：悬浮面板的重置券 / 积分区（连带「去登录」
 * 入口）按快照 baseUrl 的域名判定归属，查询失败时源里 baseUrl 常为空，
 * 不补上默认域名的话整个区块不渲染——用户看到配额报错却没有登录入口。
 */
export function defaultBaseUrlForPreset(preset: string, international = false): string {
  if (preset === 'zhipu-coding-plan') return international ? 'https://api.z.ai' : 'https://bigmodel.cn'
  if (preset === 'minimax-coding-plan') return international ? 'https://api.minimax.io' : 'https://api.minimaxi.com'
  if (preset === 'step-plan') return international ? 'https://api.stepfun.ai' : 'https://api.stepfun.com'
  return ''
}

/**
 * 可重置额度是否该放行（纯函数，供面板与测试共用）。
 *
 * 三个条件缺一不可：还有可重置次数、能取到该档已用占比、占比达到门槛。
 * **取不到占比时一律不放行**：宁可让按钮灰着（悬停给出原因），也不要因为
 * 「数据缺失」被当成「额度用满了」而白扣一次稀缺的重置次数。
 */
export function canResetWindow(available: number, percent: number | null | undefined): boolean {
  const left = finite(available) ?? 0
  if (left <= 0) return false
  const used = finite(percent)
  if (used == null) return false
  return used >= QUOTA_RESET_MIN_PERCENT
}

/** 一档的已用占比（0–100）。协议里 usedPercent 已是唯一真源，这里只做旧数据兜底。 */
export function metricPercent(metric: QuotaMetric | null | undefined): number | null {
  if (!metric) return null
  const direct = finite(metric.usedPercent)
  if (direct != null) return Math.max(0, Math.min(100, direct))
  const used = finite(metric.used)
  const total = finite(metric.total)
  if (used == null || total == null || total <= 0) return null
  return Math.max(0, Math.min(100, (used / total) * 100))
}

/** 档位名：优先供应商自带 label，否则按时间窗推导（中文硬编码只在这一处，界面其余走 i18n） */
export function windowLabel(window: QuotaWindow): string {
  switch (window) {
    case 'fiveHour':
      return '每5小时'
    case 'week':
      return '每周'
    case 'month':
      return '每月'
    default:
      return '额度'
  }
}

export function metricLabel(metric: QuotaMetric): string {
  return metric.label.trim() || windowLabel(metric.window)
}

/** 按「时间窗 → 有无占比」排序：占比档永远排在余额档前面 */
export function sortMetrics(metrics: QuotaMetric[]): QuotaMetric[] {
  return [...metrics].sort((a, b) => {
    const window = WINDOW_ORDER[a.window] - WINDOW_ORDER[b.window]
    if (window !== 0) return window
    const pa = metricPercent(a) == null ? 1 : 0
    const pb = metricPercent(b) == null ? 1 : 0
    return pa - pb
  })
}

/**
 * 悬浮球要显示的那一档：优先「有时间窗且有占比」里时间窗最靠前的一档。
 * 绝对量类（余额 / 积分）没有比值，画不成环，明确不参与。
 */
export function primaryMetric(snapshot: QuotaSnapshot | null | undefined): QuotaMetric | null {
  if (!snapshot) return null
  const windowed = sortMetrics(snapshot.metrics).filter(
    (metric) => metric.window !== 'none' && metricPercent(metric) != null,
  )
  return windowed[0] ?? null
}

/** 悬浮球双环：前两档有占比的窗口档（不足两档就少一档，不补位） */
export function ringMetrics(snapshot: QuotaSnapshot | null | undefined): QuotaMetric[] {
  if (!snapshot) return []
  return sortMetrics(snapshot.metrics)
    .filter((metric) => metricPercent(metric) != null)
    .slice(0, 2)
}

/** 最紧张的一档：占比最高者；都没有占比时退化为「第一个有剩余量的」 */
export function tightestMetric(snapshot: QuotaSnapshot | null | undefined): QuotaMetric | null {
  if (!snapshot) return null
  const withPercent = sortMetrics(snapshot.metrics).filter((metric) => metricPercent(metric) != null)
  if (withPercent.length > 0) {
    return withPercent.reduce((worst, metric) =>
      (metricPercent(metric) ?? 0) > (metricPercent(worst) ?? 0) ? metric : worst,
    )
  }
  return snapshot.metrics.find((metric) => finite(metric.remaining) != null) ?? null
}

/** 是否耗尽：占比打满，或余额类剩余为 0 */
export function metricDrained(metric: QuotaMetric | null | undefined): boolean {
  if (!metric) return false
  const percent = metricPercent(metric)
  if (percent != null) return percent >= 100
  return finite(metric.remaining) === 0
}

/** 快照里是否有任何一档耗尽（自动切换的触发判据） */
export function snapshotDrained(snapshot: QuotaSnapshot | null | undefined): boolean {
  return snapshot?.metrics.some(metricDrained) ?? false
}

/** 数值展示：整数不带小数，超过 1000 用千分位；金额保留两位 */
export function formatQuotaNumber(value: number): string {
  if (!Number.isFinite(value)) return '—'
  if (Number.isInteger(value)) return value.toLocaleString('en-US')
  return value.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
}

/**
 * 一档的值文案。`mode` 决定讲「已用」还是「剩余」（与 zcode-assistant 同款开关）：
 * - used：`已用 37%`（次数类额外补 `（37/100 次）`）
 * - remaining：占比档换算成剩余百分比 `剩余 63%`；有绝对量时优先给绝对量 `剩余 12.50 USD`
 * - 两者都取不到 → `—`
 *
 * 缺省 used：面板/托盘/球三处必须同口径，调用方一律显式传当前设置值。
 */
export function metricValueText(
  metric: QuotaMetric | null | undefined,
  mode: QuotaDisplayMode = 'used',
): string {
  if (!metric) return '—'
  const percent = metricPercent(metric)
  const used = finite(metric.used)
  const total = finite(metric.total)
  const remaining = finite(metric.remaining)

  if (mode === 'remaining') {
    // 有绝对剩余量就先讲它（余额/次数类这是最直观的口径）
    if (remaining != null) {
      return metric.unit
        ? `剩余 ${formatQuotaNumber(remaining)} ${metric.unit}`
        : `剩余 ${formatQuotaNumber(remaining)}`
    }
    if (percent != null) {
      const left = 100 - percent
      // 次数类补绝对量：`剩余 63%（63/100 次）`
      if (used != null && total != null && total > 0 && metric.kind === 'count') {
        return `剩余 ${Math.round(left)}%（${formatQuotaNumber(total - used)}/${formatQuotaNumber(total)} ${metric.unit}）`
      }
      return `剩余 ${Math.round(left)}%`
    }
    return '—'
  }

  if (percent != null) {
    const head = `已用 ${Math.round(percent)}%`
    if (used != null && total != null && total > 0 && metric.kind === 'count') {
      return `${head}（${formatQuotaNumber(used)}/${formatQuotaNumber(total)} ${metric.unit}）`
    }
    return head
  }
  if (remaining != null) {
    return metric.unit
      ? `剩余 ${formatQuotaNumber(remaining)} ${metric.unit}`
      : `剩余 ${formatQuotaNumber(remaining)}`
  }
  if (used != null) {
    return `已用 ${formatQuotaNumber(used)}${metric.unit ? ` ${metric.unit}` : ''}`
  }
  return '—'
}

/** 用量档配色阈值（CSS 变量名，与 tokens.scss 对齐） */
export function usageTone(percent: number | null): 'accent' | 'warning' | 'danger' | 'idle' {
  if (percent == null) return 'idle'
  if (percent >= QUOTA_DANGER_PERCENT) return 'danger'
  if (percent >= QUOTA_WARN_PERCENT) return 'warning'
  return 'accent'
}

/** 快照展示名：`供应商 · 套餐`，缺套餐就只留供应商 */
export function snapshotTitle(snapshot: QuotaSnapshot): string {
  const name = snapshot.providerName.trim() || snapshot.providerId
  const plan = snapshot.planName.trim()
  return plan ? `${name} · ${plan}` : name
}
