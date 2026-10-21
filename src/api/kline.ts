/**
 * K 线 mock 数据源：几何随机游走生成日 K，供演示页与测试使用。
 * 真实业务替换为 api 模块（GET /stocks/{symbol}/kline + indicators）。
 */

import { calcIndicators, type KLineBar, type KLineIndicators, type KLineSignal } from '@/utils/kline'

export interface KLineSeriesRequest {
  symbol: string
  days?: number
  basePrice?: number
  seed?: number
}

/** 伪随机（mulberry32）：同 seed 生成稳定序列，页面刷新后图形不变 */
function rng(seed: number) {
  let a = seed >>> 0
  return () => {
    a |= 0
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

export function getMockKLine({ symbol, days = 180, basePrice = 22.5, seed }: KLineSeriesRequest): Promise<KLineBar[]> {
  const hash = [...symbol].reduce((acc, ch) => (acc * 31 + ch.charCodeAt(0)) >>> 0, 7)
  const random = rng((seed ?? hash) >>> 0)
  const bars: KLineBar[] = []
  let price = basePrice
  const start = new Date()
  start.setDate(start.getDate() - days)
  for (let i = 0; i < days; i++) {
    const day = new Date(start)
    day.setDate(start.getDate() + i)
    const weekday = day.getDay()
    if (weekday === 0 || weekday === 6) continue
    const drift = (random() - 0.48) * basePrice * 0.03
    const open = price
    const close = Math.max(1, open + drift)
    const high = Math.max(open, close) * (1 + random() * 0.012)
    const low = Math.min(open, close) * (1 - random() * 0.012)
    const volume = Math.round((0.6 + random() * 0.8) * 8_600_000)
    bars.push({
      date: day.toISOString().slice(0, 10),
      open: +open.toFixed(2),
      high: +high.toFixed(2),
      low: +low.toFixed(2),
      close: +close.toFixed(2),
      volume,
      turnover: Math.round(volume * close),
    })
    price = close
  }
  return Promise.resolve(bars)
}

export function getMockIndicators(bars: KLineBar[]): Promise<KLineIndicators> {
  // 框架演示直接用前端计算；真实项目可换成 GET /stocks/{symbol}/indicators
  return Promise.resolve(calcIndicators(bars))
}

export function getMockSignals(bars: KLineBar[]): Promise<KLineSignal[]> {
  const signals: KLineSignal[] = []
  bars.forEach((bar, i) => {
    if (i < 30) return
    const prev = bars[i - 1]
    if (bar.close > prev.close * 1.045) signals.push({ date: bar.date, type: 'buy', label: '放量突破', price: bar.low })
    if (bar.close < prev.close * 0.955) signals.push({ date: bar.date, type: 'sell', label: '破位回落', price: bar.high })
  })
  return Promise.resolve(signals)
}
