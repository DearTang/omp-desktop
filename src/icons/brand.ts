/**
 * 应用类型图标（远程项目用它区分 omp 与 Hermes）：注册进 MyUI 图标注册表，
 * 模板里按名字用 `<MyIcon name="BrandOmp" />`。
 *
 * omp 取上游仓库的 assets/icon.svg（π 加橙色插头），主体改用 currentColor 以适配明暗主题；
 * Hermes 取上游仓库的 assets/icon-master.svg，原图 116KB 的细节剪影不适合内联，
 * 转成 128px 位图嵌在 svg 里（只有 svg 才吃得到 MyUI 的图标尺寸规则）。
 */
import { h, type Component } from 'vue'
import { registerIcon } from '@/icons'
import type { RemoteBackend } from '@/services/omp/remote-projects'
import hermesIconUrl from '@/assets/brand/hermes.png'

// 图标库的样式表把 svg 的 fill 统一成 currentColor，固定色只能走内联样式
const plugStyle = { fill: '#f97316' }
const holeStyle = { fill: 'var(--bg-elevated)' }

const OmpMark: Component = () =>
  h('svg', { viewBox: '0 0 120 120' }, [
    // 官方图是 120×90，包进方形画布并垂直居中，免得被方形槽位拉扁
    h('g', { transform: 'translate(0 15)' }, [
      h('rect', { x: 10, y: 8, width: 100, height: 12, rx: 2, fill: 'currentColor' }),
      h('rect', { x: 25, y: 20, width: 12, height: 62, rx: 2, fill: 'currentColor' }),
      h('rect', { x: 75, y: 20, width: 12, height: 45, rx: 2, fill: 'currentColor' }),
      h('rect', { x: 71, y: 55, width: 20, height: 16, rx: 3, style: plugStyle }),
      h('rect', { x: 76, y: 59, width: 3, height: 8, rx: 1, style: holeStyle }),
      h('rect', { x: 82, y: 59, width: 3, height: 8, rx: 1, style: holeStyle }),
      h('circle', { cx: 18, cy: 14, r: 2, opacity: 0.8, style: plugStyle }),
      h('circle', { cx: 102, cy: 14, r: 2, opacity: 0.8, style: plugStyle }),
    ]),
  ])

const HermesMark: Component = () =>
  h('svg', { viewBox: '0 0 16 16' }, [h('image', { href: hermesIconUrl, width: 16, height: 16 })])

const BRAND_ICON = { omp: 'BrandOmp', hermes: 'BrandHermes' } as const

/** 应用类型 → 注册表图标名 */
export function brandIconOf(backend: RemoteBackend): string {
  return BRAND_ICON[backend]
}

const BRAND_NAME = { omp: 'omp', hermes: 'Hermes' } as const

/** 应用类型的展示名（产品名，不走翻译），给图标的可访问名称用 */
export function brandNameOf(backend: RemoteBackend): string {
  return BRAND_NAME[backend]
}

let registered = false

/** 桌面与远程 Web 两个入口各调一次：注册表是 myui 包内的模块级单例。 */
export function registerBrandIcons(): void {
  if (registered) return
  registered = true
  registerIcon(BRAND_ICON.omp, OmpMark)
  registerIcon(BRAND_ICON.hermes, HermesMark)
}
