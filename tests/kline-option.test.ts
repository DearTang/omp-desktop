import { describe, expect, it } from 'vitest'
import { SVGRenderer } from 'echarts/renderers'
import echarts from '../src/utils/echarts'
import { loadKlineCharts } from '../src/utils/echarts-kline'
import { loadMonitorCharts } from '../src/utils/echarts-geo'
import { buildKLineOption } from '../src/utils/kline-option'
import { getMockKLine, getMockSignals } from '../src/api/kline'

// SSR 需要无 DOM 渲染器；基础包默认只有 CanvasRenderer
echarts.use(SVGRenderer)

/** SSR 渲染冒烟：真实 ECharts 实例 setOption 不抛错（覆盖多 grid/索引错配类问题） */
describe('K 线 option SSR 冒烟', () => {
  it('主图+成交量+MACD/KDJ 下附图 + 右副图预留可渲染', async () => {
    loadKlineCharts()
    loadMonitorCharts()
    const bars = await getMockKLine({ symbol: '300520', days: 120 })
    const signals = await getMockSignals(bars)
    const option = buildKLineOption({
      data: bars,
      signals,
      subIndicators: ['macd', 'kdj'],
      showMa: true,
      showBoll: true,
      showVolumeProfile: true,
    })
    expect(option).toBeTruthy()
    const chart = echarts.init(null, undefined, { renderer: 'svg', ssr: true, width: 900, height: 600 })
    expect(() => chart.setOption(option as never, true)).not.toThrow()
    const html = chart.renderToSVGString()
    expect(html).toContain('path')
    chart.dispose()
  })

  it('仅主图+成交量（无下附图）可渲染', async () => {
    const bars = await getMockKLine({ symbol: '000001', days: 60 })
    const option = buildKLineOption({ data: bars, subIndicators: [] })
    const chart = echarts.init(null, undefined, { renderer: 'svg', ssr: true, width: 600, height: 400 })
    expect(() => chart.setOption(option as never, true)).not.toThrow()
    chart.dispose()
  })

  it('浅色主题使用浅色十字光标标签', async () => {
    const bars = await getMockKLine({ symbol: '000001', days: 60 })
    const option = buildKLineOption({ data: bars, dark: false }) as Record<string, unknown>
    const pointer = option.axisPointer as { label: { backgroundColor: string } }
    expect(pointer.label.backgroundColor).toBe('#d0d7de')
  })
})
