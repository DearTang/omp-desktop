import { i18n } from '@/languages'

/**
 * 通用格式化工具。
 *
 * 包含：日期/日期时间（本地时区）、近 N 天范围、耗时、百分比、千分位、金额、
 * 文件大小、相对时间。全部页面统一从本模块取格式化函数，禁止在组件内各自实现。
 *
 * 注意：日期一律用本地时区计算，禁止 toISOString().slice(0, 10) ——
 * 那是 UTC 日期，东八区早上 8 点前会把"今天"算成"昨天"。
 */

/** 两位补零 */
function pad2(n: number): string {
  return String(n).padStart(2, '0')
}

/** 日期格式化为 YYYY-MM-DD（本地时区）。null/undefined 返回空串。 */
export function formatDate(input: Date | string | number | null | undefined): string {
  if (input === null || input === undefined || input === '') return ''
  const d = new Date(input)
  if (Number.isNaN(d.getTime())) return ''
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
}

/** 日期时间格式化为 YYYY-MM-DD HH:mm:ss（本地时区）。 */
export function formatDateTime(input: Date | string | number | null | undefined): string {
  if (input === null || input === undefined || input === '') return ''
  const d = new Date(input)
  if (Number.isNaN(d.getTime())) return ''
  return `${formatDate(d)} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`
}

/**
 * 近 N 天日期范围（含今天），用于筛选区默认日期：[N 天前, 今天]。
 * 返回本地时区的 YYYY-MM-DD 字符串组。
 */
export function lastNDaysRange(days: number): [string, string] {
  const end = new Date()
  const start = new Date()
  start.setDate(start.getDate() - days)
  return [formatDate(start), formatDate(end)]
}

/** 秒耗时格式化：<60s 显示 x.xs，否则显示 x.xmin。null 显示 '-'。 */
export function formatCost(seconds: number | null | undefined): string {
  if (seconds == null) return '-'
  return seconds < 60 ? `${seconds.toFixed(1)}s` : `${(seconds / 60).toFixed(1)}min`
}

/** 百分比格式化：0.1234 → "12.34%"。null/undefined 显示 '-'。 */
export function formatPercent(value: number | null | undefined, digits = 2): string {
  if (value == null || Number.isNaN(value)) return '-'
  return `${(value * 100).toFixed(digits)}%`
}

/** 千分位数字：1234567.8 → "1,234,567.8"。null/undefined/NaN 显示 '-'。 */
export function formatNumber(value: number | string | null | undefined, digits?: number): string {
  if (value === null || value === undefined || value === '') return '-'
  const n = typeof value === 'string' ? Number(value) : value
  if (Number.isNaN(n)) return '-'
  const fixed = digits !== undefined ? n.toFixed(digits) : String(n)
  const [int, dec] = fixed.split('.')
  const grouped = int.replace(/\B(?=(\d{3})+(?!\d))/g, ',')
  return dec ? `${grouped}.${dec}` : grouped
}

/** Token 单位阶梯（由大到小）。数组下标即「比 K 大的第几级」 */
const TOKEN_UNITS: Array<[number, string]> = [
  [1_000_000_000, 'B'],
  [1_000_000, 'M'],
  [1_000, 'K'],
]

/**
 * Token 数量按标准单位格式化（不分语言）：12345 → "12.3K"，131072 → "131K"，
 * 1000000 → "1M"，2.5e9 → "2.5B"。≥100 时不带小数，避免 "131.1K" 这类噪声。
 */
export function formatTokenCount(value: number | null | undefined): string {
  if (value === null || value === undefined || Number.isNaN(value)) return '-'
  const abs = Math.abs(value)
  let index = TOKEN_UNITS.findIndex(([divisor]) => abs >= divisor)
  if (index < 0) return String(Math.round(value))

  let [divisor, suffix] = TOKEN_UNITS[index]
  let num = value / divisor
  let text = Math.abs(num) >= 100 ? num.toFixed(0) : num.toFixed(1)
  // toFixed(0) 会把 ±999.6 进位成 "1000"/"-1000"，于是 999_600 显示成 "1000K"——
  // 比原值还大，读起来像凭空多了一倍。命中就升一级单位（→ "1M"）。
  if (Math.abs(Number(text)) >= 1000 && index > 0) {
    index -= 1
    ;[divisor, suffix] = TOKEN_UNITS[index]
    num = value / divisor
    text = Math.abs(num) >= 100 ? num.toFixed(0) : num.toFixed(1)
  }
  return `${text.replace(/\.0$/, '')}${suffix}`
}

/** 金额格式化：千分位 + 前后缀。1234567.8 → "¥1,234,567.80"。 */
export function formatMoney(
  value: number | string | null | undefined,
  options: { prefix?: string; suffix?: string; digits?: number } = {},
): string {
  const { prefix = '', suffix = '', digits = 2 } = options
  const n = formatNumber(value, digits)
  return n === '-' ? n : `${prefix}${n}${suffix}`
}

/** 文件大小格式化：1536 → "1.5 KB"。 */
export function formatFileSize(bytes: number | null | undefined, digits = 1): string {
  if (bytes == null || Number.isNaN(bytes)) return '-'
  if (bytes < 1024) return `${bytes} B`
  const units = ['KB', 'MB', 'GB', 'TB']
  let v = bytes
  let i = -1
  do {
    v /= 1024
    i++
  } while (v >= 1024 && i < units.length - 1)
  return `${v.toFixed(digits)} ${units[i]}`
}

/** 相对时间：距现在的人性化描述（"3 分钟前"、"2 天前"）。 */
export function formatRelativeTime(input: Date | string | number | null | undefined): string {
  if (input === null || input === undefined || input === '') return '-'
  const d = new Date(input)
  if (Number.isNaN(d.getTime())) return ''
  const diffMs = Date.now() - d.getTime()
  const future = diffMs < 0
  const abs = Math.abs(diffMs)

  const minute = 60 * 1000
  const hour = 60 * minute
  const day = 24 * hour

  if (abs < minute) return i18n.global.t('date.just')
  const roundUnit = (value: number) => future ? Math.ceil(value) : Math.floor(value)
  if (abs < hour) {
    return i18n.global.t(future ? 'date.minutesLater' : 'date.minutesAgo', { n: roundUnit(abs / minute) })
  }
  if (abs < day) {
    return i18n.global.t(future ? 'date.hoursLater' : 'date.hoursAgo', { n: roundUnit(abs / hour) })
  }
  if (abs < 30 * day) {
    return i18n.global.t(future ? 'date.daysLater' : 'date.daysAgo', { n: roundUnit(abs / day) })
  }
  return formatDate(d)
}
