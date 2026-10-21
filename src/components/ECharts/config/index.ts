/** ECharts 全局配置 */
import { createChartPalette } from '@/styles/chart-palette'

/**
 * 色板元素读取时会从当前根节点的 --chart-* 解析为 rgb()。
 * 保留两个导出名以兼容现有调用方，主题与 accent hue 变化会由 adapter 实时解析。
 */
export const defaultColor = createChartPalette()
export const darkColor = createChartPalette()
