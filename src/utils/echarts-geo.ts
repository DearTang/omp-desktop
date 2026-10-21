/**
 * ECharts 监控扩展模块（按需异步加载，不进入基础包）。
 *
 * 基础包 utils/echarts.ts 只含 line/bar；本模块追加：
 * - PieChart（服务/来源占比环形图）
 * - GaugeChart（健康度/封禁仪表盘）
 * - EffectScatterChart + LinesChart + MapChart（地图涟漪点 + 攻击动线）
 * - GeoComponent / VisualMapComponent（地图与数值映射）
 *
 * 用法：渲染上述图表前 `await loadMonitorCharts()`（幂等，多次调用只注册一次），
 * 地图再配合 `loadMapGeo('world' | 'china')` 拉取 GeoJSON 并 registerMap。
 */
import echarts from './echarts'
import { GaugeChart, PieChart, EffectScatterChart, LinesChart, MapChart } from 'echarts/charts'
import { GeoComponent, VisualMapComponent } from 'echarts/components'

let registered = false

/** 幂等注册监控类图表组件 */
export function loadMonitorCharts(): void {
  if (registered) return
  echarts.use([PieChart, GaugeChart, EffectScatterChart, LinesChart, MapChart, GeoComponent, VisualMapComponent])
  registered = true
}

export type GeoName = 'world' | 'china'

const geoCache = new Map<GeoName, unknown>()

/** 拉取并注册地图 GeoJSON（public/geo/ 下，走 HTTP 缓存，不进 JS 包） */
export async function loadMapGeo(name: GeoName): Promise<void> {
  loadMonitorCharts()
  if (geoCache.has(name)) return
  const res = await fetch(`${import.meta.env.BASE_URL}geo/${name}.json`)
  if (!res.ok) throw new Error(`地图数据加载失败：${name} (${res.status})`)
  const geoJson = await res.json()
  echarts.registerMap(name, geoJson as Parameters<typeof echarts.registerMap>[1])
  geoCache.set(name, geoJson)
}
