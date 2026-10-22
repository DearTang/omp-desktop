import { shallowRef } from 'vue'

/** ECharts 消费的色板顺序；名称与 tokens.scss 的 --chart-* 一一对应。 */
export const CHART_PALETTE_TOKENS = [
  '--chart-1',
  '--chart-2',
  '--chart-3',
  '--chart-4',
  '--chart-5',
  '--chart-6',
  '--chart-7',
  '--chart-8',
] as const

/** 仅在样式表尚未就绪的测试/预览环境兜底；正常运行仍以 CSS token 为准。 */
const FALLBACK_COLORS = [
  'rgb(45, 155, 145)',
  'rgb(54, 158, 94)',
  'rgb(176, 139, 28)',
  'rgb(194, 62, 55)',
  'rgb(139, 83, 177)',
  'rgb(48, 133, 183)',
  'rgb(184, 100, 54)',
  'rgb(47, 145, 124)',
] as const

/** 语义色（合计线这类「不属于数据系列」的线条）在无样式表环境（测试 / 预览）的兜底中性灰 */
const FALLBACK_TEXT_COLOR = 'rgb(140, 140, 140)'

const themeRevision = shallowRef(0)
const colorCache = new Map<string, string>()

if (typeof document !== 'undefined' && typeof MutationObserver !== 'undefined') {
  const root = document.documentElement
  const chartThemeObserver = new MutationObserver(() => {
    themeRevision.value += 1
  })
  chartThemeObserver.observe(root, {
    attributes: true,
    attributeFilter: ['class', 'style', 'data-accent-hue'],
  })
}

function cssColorToRgb(value: string, fallback: string): string {
  if (typeof document === 'undefined') return fallback

  // Canvas 会把 Chromium 支持的 OKLCH 等现代颜色语法归一为像素值；
  // ECharts/zrender 只稳定消费 rgb()/rgba()，不能直接传 var() 或 oklch()。
  const canvas = document.createElement('canvas')
  canvas.width = 1
  canvas.height = 1
  let context: CanvasRenderingContext2D | null = null
  try {
    context = canvas.getContext('2d', { willReadFrequently: true })
  } catch {
    context = null
  }
  if (context) {
    context.clearRect(0, 0, 1, 1)
    context.fillStyle = value
    context.fillRect(0, 0, 1, 1)
    const [red, green, blue] = context.getImageData(0, 0, 1, 1).data
    if (red || green || blue) return `rgb(${red}, ${green}, ${blue})`
  }

  // 无 Canvas 实现的环境再尝试 CSSOM；返回值仍不是 rgb() 时使用安全兜底。
  const probe = document.createElement('span')
  probe.style.color = value
  probe.style.position = 'fixed'
  probe.style.opacity = '0'
  probe.style.pointerEvents = 'none'
  const parent = document.body ?? document.documentElement
  if (!parent) return fallback
  parent.append(probe)
  const resolved = window.getComputedStyle(probe).color.trim()
  probe.remove()
  return resolved.startsWith('rgb') ? resolved : fallback
}

function resolveChartToken(index: number): string {
  // Vue computed / 模板读取色板时建立依赖；主题 class 或 accent hue 改动会触发重算。
  void themeRevision.value
  const fallback = FALLBACK_COLORS[index]
  if (typeof window === 'undefined' || typeof document === 'undefined') return fallback

  const raw = window
    .getComputedStyle(document.documentElement)
    .getPropertyValue(CHART_PALETTE_TOKENS[index])
    .trim()
  if (!raw) return fallback

  const cached = colorCache.get(raw)
  if (cached) return cached
  const resolved = cssColorToRgb(raw, fallback)
  if (colorCache.size >= 32) colorCache.clear()
  colorCache.set(raw, resolved)
  return resolved
}

/** 创建动态数组：数组长度稳定，每次读取都按当前主题/accent hue 解析 CSS token。 */
export function createChartPalette(): string[] {
  const palette = new Array<string>(CHART_PALETTE_TOKENS.length)
  CHART_PALETTE_TOKENS.forEach((_, index) => {
    Object.defineProperty(palette, index, {
      enumerable: true,
      get: () => resolveChartToken(index),
    })
  })
  return palette
}

/**
 * 解析任意语义 CSS token（如 `--text-primary`）为 rgb()。
 *
 * 用于「不属于数据系列」的图表元素：合计线、坐标轴、网格线、提示框文字。
 * 与色板同一条链路（Canvas 归一 → CSSOM 探针），但 token 名与主题都由调用方指定，
 * 因此不能缓存——同一模块里混用两组 token 名时 Map 会串味。
 */
export function resolveSemanticColor(tokenName: string, fallback = FALLBACK_TEXT_COLOR): string {
  void themeRevision.value
  if (typeof window === 'undefined' || typeof document === 'undefined') return fallback

  const raw = window.getComputedStyle(document.documentElement).getPropertyValue(tokenName).trim()
  if (!raw) return fallback
  return cssColorToRgb(raw, fallback)
}
