/**
 * K 线图表按需注册模块（幂等，不进入基础包）。
 * K 线体系依赖：CandlestickChart / DataZoom / Graphic / MarkPoint / MarkLine。
 */
import echarts from './echarts'
import { CandlestickChart } from 'echarts/charts'
import { DataZoomComponent, GraphicComponent, MarkLineComponent, MarkPointComponent } from 'echarts/components'

let registered = false

/** 幂等注册 K 线所需图表与组件 */
export function loadKlineCharts(): void {
  if (registered) return
  echarts.use([CandlestickChart, DataZoomComponent, GraphicComponent, MarkLineComponent, MarkPointComponent])
  registered = true
}
