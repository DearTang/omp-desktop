/**
 * K 线领域类型与前端指标纯计算（源自 Sequoia-X K 线体系，解耦 API 后沉淀为框架能力）。
 *
 * 后端已有指标（MA/BOLL/MACD/KDJ）时直接传 IndicatorData；
 * 未提供时组件内部用 calc* 系列按当前 K 线自算，保证口径一致。
 */

export interface KLineBar {
  date: string
  open: number
  high: number
  low: number
  close: number
  volume: number
  turnover?: number
}

export interface MaItem { date: string; ma5: number | null; ma10: number | null; ma20: number | null; ma60: number | null }
export interface BollItem { date: string; u: number | null; m: number | null; d: number | null }
export interface MacdItem { date: string; diff: number | null; dea: number | null; macd: number | null }
export interface KdjItem { date: string; k: number | null; d: number | null; j: number | null }
export interface RsiItem { date: string; rsi6: number | null; rsi12: number | null; rsi24: number | null }

export interface KLineIndicators {
  ma?: MaItem[]
  boll?: BollItem[]
  macd?: MacdItem[]
  kdj?: KdjItem[]
  rsi?: RsiItem[]
}

export interface KLineSignal {
  date: string
  type: 'buy' | 'sell'
  label?: string
  price?: number | null
}

export type SubIndicatorKey = 'macd' | 'kdj' | 'rsi'

/** 简单移动平均序列 */
export function calcSma(values: number[], period: number): (number | null)[] {
  const out: (number | null)[] = new Array(values.length).fill(null)
  let sum = 0
  for (let i = 0; i < values.length; i++) {
    sum += values[i]
    if (i >= period) sum -= values[i - period]
    if (i >= period - 1) out[i] = sum / period
  }
  return out
}

function toMaItems(bars: KLineBar[], closes: number[]): MaItem[] {
  const periods = [5, 10, 20, 60]
  const series = periods.map((p) => calcSma(closes, p))
  return bars.map((bar, i) => ({
    date: bar.date,
    ma5: series[0][i],
    ma10: series[1][i],
    ma20: series[2][i],
    ma60: series[3][i],
  }))
}

/** BOLL(20,2)：中轨 MA20，上下轨 ±2 倍标准差 */
export function calcBoll(bars: KLineBar[], period = 20, multiplier = 2): BollItem[] {
  const closes = bars.map((b) => b.close)
  const mid = calcSma(closes, period)
  return bars.map((bar, i) => {
    if (mid[i] == null) return { date: bar.date, u: null, m: null, d: null }
    const window = closes.slice(i - period + 1, i + 1)
    const mean = mid[i] as number
    const variance = window.reduce((sum, v) => sum + (v - mean) ** 2, 0) / period
    const sd = Math.sqrt(variance)
    return { date: bar.date, u: mean + multiplier * sd, m: mean, d: mean - multiplier * sd }
  })
}

/** MACD(12,26,9)：DIFF=EMA12-EMA26，DEA=EMA9(DIFF)，柱=(DIFF-DEA)×2 */
export function calcMacd(bars: KLineBar[], fast = 12, slow = 26, signal = 9): MacdItem[] {
  const closes = bars.map((b) => b.close)
  const ema = (period: number): number[] => {
    const k = 2 / (period + 1)
    const out: number[] = []
    let prev = closes[0] ?? 0
    closes.forEach((close, i) => {
      prev = i === 0 ? close : close * k + prev * (1 - k)
      out.push(prev)
    })
    return out
  }
  const emaFast = ema(fast)
  const emaSlow = ema(slow)
  const diff = closes.map((_, i) => emaFast[i] - emaSlow[i])
  const k = 2 / (signal + 1)
  const dea: number[] = []
  let prevDea = diff[0] ?? 0
  diff.forEach((value, i) => {
    prevDea = i === 0 ? value : value * k + prevDea * (1 - k)
    dea.push(prevDea)
  })
  return bars.map((bar, i) => ({
    date: bar.date,
    diff: +diff[i].toFixed(4),
    dea: +dea[i].toFixed(4),
    macd: +((diff[i] - dea[i]) * 2).toFixed(4),
  }))
}

/** KDJ(9,3,3)：RSV 递归 SMA 平滑（通达信口径） */
export function calcKdj(bars: KLineBar[], period = 9, kSmooth = 3, dSmooth = 3): KdjItem[] {
  let prevK = 50
  let prevD = 50
  return bars.map((bar, i) => {
    if (i < period - 1) {
      return { date: bar.date, k: null, d: null, j: null }
    }
    let highest = -Infinity
    let lowest = Infinity
    for (let j = i - period + 1; j <= i; j++) {
      highest = Math.max(highest, bars[j].high)
      lowest = Math.min(lowest, bars[j].low)
    }
    const rsv = highest === lowest ? 50 : ((bar.close - lowest) / (highest - lowest)) * 100
    const k = (2 / kSmooth) * rsv + (1 - 2 / kSmooth) * prevK
    const d = (2 / dSmooth) * k + (1 - 2 / dSmooth) * prevD
    const j = 3 * k - 2 * d
    prevK = k
    prevD = d
    return { date: bar.date, k: +k.toFixed(2), d: +d.toFixed(2), j: +j.toFixed(2) }
  })
}

/** RSI(6/12/24)：Wilder 平滑 */
export function calcRsi(bars: KLineBar[], periods: [number, number, number] = [6, 12, 24]): RsiItem[] {
  const changes = bars.map((bar, i) => (i === 0 ? 0 : bar.close - bars[i - 1].close))
  const rsiAt = (period: number): (number | null)[] => {
    const out: (number | null)[] = new Array(bars.length).fill(null)
    let avgGain = 0
    let avgLoss = 0
    for (let i = 1; i < bars.length; i++) {
      const gain = Math.max(changes[i], 0)
      const loss = Math.max(-changes[i], 0)
      if (i <= period) {
        avgGain += gain / period
        avgLoss += loss / period
        if (i === period) out[i] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss)
      } else {
        avgGain = (avgGain * (period - 1) + gain) / period
        avgLoss = (avgLoss * (period - 1) + loss) / period
        out[i] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss)
      }
    }
    return out
  }
  const [p1, p2, p3] = periods
  const s1 = rsiAt(p1)
  const s2 = rsiAt(p2)
  const s3 = rsiAt(p3)
  return bars.map((bar, i) => ({ date: bar.date, rsi6: s1[i], rsi12: s2[i], rsi24: s3[i] }))
}

/** 计算全套前端指标（后端未提供时使用） */
export function calcIndicators(bars: KLineBar[]): Required<Pick<KLineIndicators, 'ma' | 'boll' | 'macd' | 'kdj'>> & KLineIndicators {
  const closes = bars.map((b) => b.close)
  return {
    ma: toMaItems(bars, closes),
    boll: calcBoll(bars),
    macd: calcMacd(bars),
    kdj: calcKdj(bars),
  }
}

/**
 * 把按日期存储的指标序列对齐到 K 线日期轴（缺失补 null）。
 *
 * `length` 必须传类目轴的真实长度（bars.length）：`dateIndexMap` 是 Map，
 * K 线数据出现重复日期时它会去重，size 小于 bars.length —— 用 size 定长会得到
 * 比类目轴短的指标序列，ECharts 按下标对齐后整条曲线静默错位。
 * 不传时退回 size，保持旧调用方的行为。
 */
export function alignToKLine<T extends Record<string, unknown>>(
  dateIndexMap: Map<string, number>,
  rows: { date: string }[] & T[],
  fields: string[],
  length: number = dateIndexMap.size,
): Record<string, (number | null)[]> {
  const result: Record<string, (number | null)[]> = {}
  for (const field of fields) result[field] = new Array(length).fill(null)
  for (const row of rows as unknown as ({ date: string } & Record<string, unknown>)[]) {
    const index = dateIndexMap.get(row.date)
    if (index == null) continue
    for (const field of fields) {
      // 防御：写回时仍可能超出 length（调用方传了偏小的长度）
      if (index < length) result[field][index] = (row[field] as number | null) ?? null
    }
  }
  return result
}
