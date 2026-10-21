/**
 * K 线 option builder（纯函数，无 Vue 依赖）。
 * 主图 K 线 + 叠加 MA/BOLL + 成交量 + 动态下附图（MACD/KDJ/RSI）多 grid，
 * 共享 dataZoom 与 axisPointer link；A 股语义色（红涨绿跌）。
 */
import type { KLineBar, KLineIndicators, KLineSignal, SubIndicatorKey } from './kline'
import { alignToKLine, calcBoll, calcIndicators, calcKdj, calcMacd, calcRsi, calcSma } from './kline'

export const KLINE_UP_COLOR = '#ef5350'
export const KLINE_DOWN_COLOR = '#26a69a'

export interface KLineOptionInput {
  data: KLineBar[]
  indicators?: KLineIndicators
  signals?: KLineSignal[]
  subIndicators?: SubIndicatorKey[]
  showMa?: boolean
  showBoll?: boolean
  showVolumeProfile?: boolean
  /** 主题：暗色为默认；浅色下坐标/提示框换用高对比配色 */
  dark?: boolean
}

/** 简单对象类型（ECharts option 片段），避免依赖 echarts 类型包导出 */
type Dict = Record<string, unknown>

export function buildKLineOption(input: KLineOptionInput): Dict | null {
  const dark = input.dark ?? true
  const TEXT = dark ? '#8b949e' : '#57606a'
  const GRID_LINE = dark ? 'rgba(139,148,158,0.12)' : 'rgba(87,96,106,0.16)'
  const AXIS_LINE = dark ? '#30363d' : '#d0d7de'
  const TOOLTIP_BG = dark ? 'rgba(15,23,42,0.92)' : 'rgba(255,255,255,0.96)'
  const TOOLTIP_TEXT = dark ? '#e2e8f0' : '#1f2328'
  const POINTER_LABEL_BG = dark ? '#334155' : '#d0d7de'
  const bars = input.data
  if (!bars.length) return null
  const dates = bars.map((bar) => bar.date)
  const ohlc = bars.map((bar) => [bar.open, bar.close, bar.low, bar.high])
  const volumes = bars.map((bar) => bar.volume)
  const vpRight = input.showVolumeProfile ? '18%' : '3%'
  const active = input.subIndicators ?? []
  const dateIndexMap = new Map(dates.map((date, index) => [date, index]))

  const resolved = input.indicators ?? calcIndicators(bars)
  const showMacd = active.includes('macd')
  const showKdj = active.includes('kdj')
  const showRsi = active.includes('rsi')

  const longMa = (period: number) => calcSma(bars.map((bar) => bar.close), period)
  const maSeries: { name: string; color: string; data: (number | null)[] }[] = []
  if (input.showMa) {
    const rows = resolved.ma?.length ? resolved.ma : null
    const aligned = rows
      ? alignToKLine(dateIndexMap, rows as unknown as ({ date: string } & Dict)[], ['ma5', 'ma10', 'ma20', 'ma60'], bars.length)
      : null
    const defs = [
      { name: 'MA5', color: '#e6a23c', data: aligned?.ma5 ?? longMa(5) },
      { name: 'MA10', color: '#409eff', data: aligned?.ma10 ?? longMa(10) },
      { name: 'MA20', color: '#9b59b6', data: aligned?.ma20 ?? longMa(20) },
      { name: 'MA60', color: '#2dd4bf', data: aligned?.ma60 ?? longMa(60) },
    ] as const
    maSeries.push(...defs.map((def) => ({ ...def, data: [...def.data] })))
  }

  let boll: Record<string, (number | null)[]> | null = null
  if (input.showBoll) {
    const rows = resolved.boll?.length ? resolved.boll : calcBoll(bars)
    boll = alignToKLine(dateIndexMap, rows as unknown as ({ date: string } & Dict)[], ['u', 'm', 'd'], bars.length)
  }

  let macd: Record<string, (number | null)[]> | null = null
  if (showMacd) {
    const rows = resolved.macd?.length ? resolved.macd : calcMacd(bars)
    macd = alignToKLine(dateIndexMap, rows as unknown as ({ date: string } & Dict)[], ['diff', 'dea', 'macd'], bars.length)
  }

  let kdj: Record<string, (number | null)[]> | null = null
  if (showKdj) {
    const rows = resolved.kdj?.length ? resolved.kdj : calcKdj(bars)
    kdj = alignToKLine(dateIndexMap, rows as unknown as ({ date: string } & Dict)[], ['k', 'd', 'j'], bars.length)
  }

  let rsi: Record<string, (number | null)[]> | null = null
  if (showRsi) {
    const rows = resolved.rsi?.length ? resolved.rsi : calcRsi(bars)
    rsi = alignToKLine(dateIndexMap, rows as unknown as ({ date: string } & Dict)[], ['rsi6', 'rsi12', 'rsi24'], bars.length)
  }

  const panes: { key: SubIndicatorKey; title: string }[] = []
  if (showMacd) panes.push({ key: 'macd', title: 'MACD(12,26,9)' })
  if (showKdj) panes.push({ key: 'kdj', title: 'KDJ(9,3,3)' })
  if (showRsi) panes.push({ key: 'rsi', title: 'RSI(6,12,24)' })
  const subCount = panes.length

  // 主图价格范围（含 MA/BOLL）+ 5% 呼吸空间
  let priceMin = Infinity
  let priceMax = -Infinity
  for (const bar of bars) {
    priceMin = Math.min(priceMin, bar.low)
    priceMax = Math.max(priceMax, bar.high)
  }
  const extendRange = (series?: (number | null)[]) => {
    if (!series) return
    for (const value of series) {
      if (value == null) continue
      priceMin = Math.min(priceMin, value)
      priceMax = Math.max(priceMax, value)
    }
  }
  maSeries.forEach((item) => extendRange(item.data))
  if (boll) {
    extendRange(boll.u)
    extendRange(boll.d)
  }
  const pad = (priceMax - priceMin) * 0.05 || 1

  // 动态 grid：主图 → 成交量 → N 个下附图
  const topPct = 2
  const sliderPct = 7
  const gapPct = 2.4
  const subHeight = subCount > 0 ? (100 - topPct - sliderPct - gapPct * (subCount + 2)) * 0.16 : 0
  const subArea = subCount > 0 ? subCount * subHeight + (subCount + 1) * gapPct : gapPct
  const mainArea = 100 - topPct - sliderPct - subArea
  const mainPct = mainArea * 0.74
  const volPct = mainArea - mainPct - gapPct
  const volTop = topPct + mainPct + gapPct
  const subTop = volTop + volPct + gapPct

  const grids: Dict[] = [
    { left: '7%', right: vpRight, top: `${topPct}%`, height: `${mainPct}%` },
    { left: '7%', right: vpRight, top: `${volTop.toFixed(2)}%`, height: `${volPct.toFixed(2)}%` },
  ]
  panes.forEach((_, index) => {
    grids.push({
      left: '7%',
      right: vpRight,
      top: `${(subTop + index * (subHeight + gapPct)).toFixed(2)}%`,
      height: `${subHeight.toFixed(2)}%`,
    })
  })

  const graphic: Dict[] = []
  const step = subHeight + gapPct
  for (let i = 1; i <= subCount; i++) {
    const lineTop = i === subCount ? subTop + subCount * subHeight + gapPct * 0.5 : subTop + i * step - gapPct / 2
    graphic.push({
      type: 'line',
      shape: { x1: 0, y1: 0, x2: 2000, y2: 0 },
      position: ['7%', `${lineTop.toFixed(2)}%`],
      style: { stroke: 'rgba(139,148,158,0.2)', lineWidth: 1, lineDash: [4, 2] },
      silent: true,
    })
  }
  graphic.push({ type: 'text', left: '7.6%', top: `${(volTop + 0.4).toFixed(2)}%`, style: { text: '成交量', fill: TEXT, fontSize: 11, fontWeight: 600 }, silent: true })
  panes.forEach((pane, index) => {
    graphic.push({
      type: 'text',
      left: '7.6%',
      top: `${(subTop + index * step + 0.4).toFixed(2)}%`,
      style: { text: pane.title, fill: TEXT, fontSize: 11, fontWeight: 600 },
      silent: true,
    })
  })

  const xAxis: Dict[] = []
  const yAxis: Dict[] = []
  const categoryBase = { type: 'category', data: dates, boundaryGap: true }
  xAxis.push({ ...categoryBase, gridIndex: 0, axisLabel: { show: false }, axisLine: { lineStyle: { color: AXIS_LINE } }, splitLine: { show: false } })
  yAxis.push({ type: 'value', scale: true, gridIndex: 0, min: priceMin - pad, max: priceMax + pad, axisLabel: { color: TEXT, fontSize: 10, formatter: (value: number) => value.toFixed(2) }, splitLine: { lineStyle: { color: GRID_LINE } } })
  xAxis.push({ ...categoryBase, gridIndex: 1, axisLabel: { show: false }, axisLine: { show: false }, splitLine: { show: false } })
  yAxis.push({ type: 'value', scale: true, gridIndex: 1, splitNumber: 2, axisLabel: { color: TEXT, fontSize: 10 }, splitLine: { lineStyle: { color: GRID_LINE } } })
  panes.forEach((_, index) => {
    const gridIndex = index + 2
    xAxis.push({ ...categoryBase, gridIndex, axisLabel: index === subCount - 1 ? { color: TEXT, fontSize: 10 } : { show: false }, axisLine: { lineStyle: { color: AXIS_LINE } }, splitLine: { show: false } })
    yAxis.push({ type: 'value', scale: true, gridIndex, splitNumber: 3, axisLabel: { color: TEXT, fontSize: 10, formatter: (value: number) => value.toFixed(2) }, splitLine: { lineStyle: { color: GRID_LINE } } })
  })

  const series: Dict[] = [
    {
      name: 'K线',
      type: 'candlestick',
      xAxisIndex: 0,
      yAxisIndex: 0,
      data: ohlc,
      itemStyle: { color: KLINE_UP_COLOR, color0: KLINE_DOWN_COLOR, borderColor: KLINE_UP_COLOR, borderColor0: KLINE_DOWN_COLOR },
    },
    {
      name: '成交量',
      type: 'bar',
      xAxisIndex: 1,
      yAxisIndex: 1,
      data: bars.map((bar) => ({ value: bar.volume, itemStyle: { color: bar.close >= bar.open ? KLINE_UP_COLOR : KLINE_DOWN_COLOR } })),
    },
  ]

  for (const item of maSeries) {
    series.push({ name: item.name, type: 'line', xAxisIndex: 0, yAxisIndex: 0, data: item.data, symbol: 'none', lineStyle: { width: 1, color: item.color }, itemStyle: { color: item.color }, emphasis: { disabled: true } })
  }

  if (boll) {
    const defs = [
      { name: 'BOLL上轨', data: boll.u, width: 1, dash: true },
      { name: 'BOLL中轨', data: boll.m, width: 1.6, dash: false },
      { name: 'BOLL下轨', data: boll.d, width: 1, dash: true },
    ] as const
    for (const def of defs) {
      series.push({ name: def.name, type: 'line', xAxisIndex: 0, yAxisIndex: 0, data: def.data, symbol: 'none', lineStyle: { width: def.width, color: '#409eff', type: def.dash ? 'dashed' : 'solid' }, itemStyle: { color: '#409eff' }, emphasis: { disabled: true } })
    }
  }

  if (input.signals?.length) {
    const toMarkPoints = (list: KLineSignal[], position: 'low' | 'high') => list.flatMap((signal) => {
      const index = dateIndexMap.get(signal.date)
      const bar = index != null ? bars[index] : null
      if (!bar) return []
      return [{
        coord: [index, bar[position]],
        symbol: position === 'low' ? 'path://M0,-900 L-450,100 L450,100 Z' : 'path://M0,900 L-450,-100 L450,-100 Z',
        symbolSize: [13, 15],
        itemStyle: { color: position === 'low' ? '#fbbf24' : '#94a3b8' },
      }]
    })
    series[0].markPoint = {
      symbolKeepAspect: true,
      label: { show: false },
      data: [...toMarkPoints(input.signals.filter((s) => s.type === 'buy'), 'low'), ...toMarkPoints(input.signals.filter((s) => s.type === 'sell'), 'high')],
    }
  }

  const paneGridIndex = (key: SubIndicatorKey) => panes.findIndex((pane) => pane.key === key) + 2
  if (macd) {
    const gridIndex = paneGridIndex('macd')
    series.push(
      { name: 'DIFF', type: 'line', xAxisIndex: gridIndex, yAxisIndex: gridIndex, data: macd.diff, symbol: 'none', lineStyle: { width: 1, color: '#e6a23c' }, itemStyle: { color: '#e6a23c' }, emphasis: { disabled: true } },
      { name: 'DEA', type: 'line', xAxisIndex: gridIndex, yAxisIndex: gridIndex, data: macd.dea, symbol: 'none', lineStyle: { width: 1, color: '#409eff' }, itemStyle: { color: '#409eff' }, emphasis: { disabled: true } },
      { name: 'MACD', type: 'bar', xAxisIndex: gridIndex, yAxisIndex: gridIndex, data: macd.macd.map((value) => ({ value, itemStyle: { color: (value ?? 0) >= 0 ? KLINE_UP_COLOR : KLINE_DOWN_COLOR } })) },
    )
  }
  if (kdj) {
    const gridIndex = paneGridIndex('kdj')
    const defs = [
      { name: 'K', data: kdj.k, color: '#409eff' },
      { name: 'D', data: kdj.d, color: '#e6a23c' },
      { name: 'J', data: kdj.j, color: '#9b59b6' },
    ] as const
    for (const def of defs) {
      series.push({ name: def.name, type: 'line', xAxisIndex: gridIndex, yAxisIndex: gridIndex, data: def.data, symbol: 'none', lineStyle: { width: 1, color: def.color }, itemStyle: { color: def.color }, emphasis: { disabled: true } })
    }
  }
  if (rsi) {
    const gridIndex = paneGridIndex('rsi')
    const defs = [
      { name: 'RSI6', data: rsi.rsi6, color: '#e6a23c' },
      { name: 'RSI12', data: rsi.rsi12, color: '#409eff' },
      { name: 'RSI24', data: rsi.rsi24, color: '#9b59b6' },
    ] as const
    for (const def of defs) {
      series.push({ name: def.name, type: 'line', xAxisIndex: gridIndex, yAxisIndex: gridIndex, data: def.data, symbol: 'none', lineStyle: { width: 1, color: def.color }, itemStyle: { color: def.color }, emphasis: { disabled: true } })
    }
  }

  const allX = xAxis.map((_, index) => index)
  return {
    animation: false,
    backgroundColor: 'transparent',
    axisPointer: { link: [{ xAxisIndex: 'all' }], label: { backgroundColor: POINTER_LABEL_BG } },
    tooltip: {
      trigger: 'axis',
      axisPointer: { type: 'cross' },
      backgroundColor: TOOLTIP_BG,
      borderColor: AXIS_LINE,
      textStyle: { color: TOOLTIP_TEXT, fontSize: 12 },
      formatter: (params: unknown) => {
        const list = params as { seriesName?: string; value?: unknown; dataIndex?: number; marker?: string }[]
        const candle = list.find((item) => item.seriesName === 'K线')
        if (!candle || !Array.isArray(candle.value)) return ''
        const [open, close, low, high] = candle.value as number[]
        const date = dates[candle.dataIndex ?? 0]
        const change = open ? (((close - open) / open) * 100).toFixed(2) : '0.00'
        const rows = [`<strong>${date}</strong>　涨跌 ${change}%`, `开 ${open.toFixed(2)}　收 ${close.toFixed(2)}`, `低 ${low.toFixed(2)}　高 ${high.toFixed(2)}`]
        for (const item of list) {
          if (item.seriesName === 'K线' || item.seriesName === '成交量') continue
          if (typeof item.value === 'number') rows.push(`${item.marker ?? ''}${item.seriesName} ${item.value.toFixed(2)}`)
        }
        return rows.join('<br/>')
      },
    },
    grid: grids,
    xAxis,
    yAxis,
    dataZoom: [
      { type: 'inside', xAxisIndex: allX, start: 60, end: 100 },
      { type: 'slider', xAxisIndex: allX, start: 60, end: 100, bottom: 0, height: 18, textStyle: { color: TEXT }, borderColor: AXIS_LINE },
    ],
    graphic,
    series,
  }
}
