/**
 * 正文字体风格清单（mweb-themes 资产目录的单一索引）。
 *
 * 资产本体在 `src/styles/prose-themes/`，全部来自 imageslr/mweb-themes 的
 * release 构建产物（v0.2.6），上游已用 postcss-prefix-selector 把每条规则
 * 收敛到 `.markdown-body` 前缀下——本应用把该类挂到助手正文段上
 * （MessageMarkdown 的 `.message-prose`），主题因此只作用于正文，
 * 不会污染侧栏、输入栏与壳层。
 *
 * 为什么是"引入成品 CSS"而不是自己写几套：上游 31 套主题是现成的排版资产，
 * 自己写三套的收益远小于引入成本；而把它当资产目录消费（不引入它的 scss
 * 源码与 sass/rollup 工具链）是本项目依赖面的最小增量。
 *
 * 深浅二选一：这些主题按"整页阅读场景"设计，深色主题假设深底、浅色主题假设
 * 白底。本应用的正文区是透明底、明暗由壳层决定，因此按当前界面主题过滤——
 * 深色壳下只列 dark 套，浅色壳下只列 light 套，避免出现"深色正文配亮色壳"
 * 这种读不清的组合。用户不需要记两套选择。
 *
 * 懒加载而非静态 import：31 套 CSS 合计约 225KB，静态引入会全部进入口 chunk。
 * 用 `?raw` 让打包器把每套作为一个字符串模块吐出（仓库里 CHANGELOG 已经是
 * 这个套路，见 utils/changelog.ts），只有用户选中那套才会被加载；静态映射
 * （而非动态拼路径）保证打包器能分析到全部 31 个文件。
 */

/** 主题的明暗归属：与上游 mweb-config.js 的 mode 字段一致 */
export type ProseThemeMode = 'light' | 'dark'

export interface ProseTheme {
  /** 稳定 id，同时是持久化值与 CSS 文件名后缀（`mweb-<id>.css`） */
  id: string
  /** 展示名。多数为专有名词，中英共用原文 */
  label: string
  mode: ProseThemeMode
  /** 懒加载入口；静态映射保证打包器能收集到全部 31 个 CSS 文件 */
  load: () => Promise<{ default: string }>
}

/** 默认不着色：与引入本能力之前的观感完全一致，升级零惊喜 */
export const PROSE_THEME_SYSTEM = 'system'

/**
 * 31 套主题。id 与 `src/styles/prose-themes/mweb-<id>.css` 一一对应，
 * 由 tests/design-system-tokens.test.ts 的资产断言看守（多文件、缺文件都会红）。
 */
export const PROSE_THEMES: readonly ProseTheme[] = [
  // ── 浅色（19 套） ──
  { id: 'ayu', label: 'Ayu', mode: 'light', load: () => import('@/styles/prose-themes/mweb-ayu.css?raw') },
  { id: 'bear-default', label: 'Bear', mode: 'light', load: () => import('@/styles/prose-themes/mweb-bear-default.css?raw') },
  { id: 'contrast', label: 'Contrast', mode: 'light', load: () => import('@/styles/prose-themes/mweb-contrast.css?raw') },
  { id: 'd-boring', label: 'D-Boring', mode: 'light', load: () => import('@/styles/prose-themes/mweb-d-boring.css?raw') },
  { id: 'default', label: 'Default', mode: 'light', load: () => import('@/styles/prose-themes/mweb-default.css?raw') },
  { id: 'duotone-heat', label: 'Duotone Heat', mode: 'light', load: () => import('@/styles/prose-themes/mweb-duotone-heat.css?raw') },
  { id: 'duotone-light', label: 'Duotone Light', mode: 'light', load: () => import('@/styles/prose-themes/mweb-duotone-light.css?raw') },
  { id: 'gandalf', label: 'Gandalf', mode: 'light', load: () => import('@/styles/prose-themes/mweb-gandalf.css?raw') },
  { id: 'indigo', label: 'Indigo', mode: 'light', load: () => import('@/styles/prose-themes/mweb-indigo.css?raw') },
  { id: 'jzman', label: 'Jzman', mode: 'light', load: () => import('@/styles/prose-themes/mweb-jzman.css?raw') },
  { id: 'lark', label: 'Lark（飞书）', mode: 'light', load: () => import('@/styles/prose-themes/mweb-lark.css?raw') },
  { id: 'lark-bold-color', label: 'Lark Bold', mode: 'light', load: () => import('@/styles/prose-themes/mweb-lark-bold-color.css?raw') },
  { id: 'olive-dunk', label: 'Olive Dunk', mode: 'light', load: () => import('@/styles/prose-themes/mweb-olive-dunk.css?raw') },
  { id: 'red-graphite', label: 'Red Graphite', mode: 'light', load: () => import('@/styles/prose-themes/mweb-red-graphite.css?raw') },
  { id: 'smartblue', label: 'SmartBlue', mode: 'light', load: () => import('@/styles/prose-themes/mweb-smartblue.css?raw') },
  { id: 'solarized-light', label: 'Solarized Light', mode: 'light', load: () => import('@/styles/prose-themes/mweb-solarized-light.css?raw') },
  { id: 'typo', label: 'Typo', mode: 'light', load: () => import('@/styles/prose-themes/mweb-typo.css?raw') },
  { id: 'v-green', label: 'V-Green', mode: 'light', load: () => import('@/styles/prose-themes/mweb-v-green.css?raw') },
  { id: 'vue', label: 'Vue', mode: 'light', load: () => import('@/styles/prose-themes/mweb-vue.css?raw') },
  // ── 深色（12 套） ──
  { id: 'ayu-mirage', label: 'Ayu Mirage', mode: 'dark', load: () => import('@/styles/prose-themes/mweb-ayu-mirage.css?raw') },
  { id: 'charcoal', label: 'Charcoal', mode: 'dark', load: () => import('@/styles/prose-themes/mweb-charcoal.css?raw') },
  { id: 'cobalt', label: 'Cobalt', mode: 'dark', load: () => import('@/styles/prose-themes/mweb-cobalt.css?raw') },
  { id: 'dark-graphite', label: 'Dark Graphite', mode: 'dark', load: () => import('@/styles/prose-themes/mweb-dark-graphite.css?raw') },
  { id: 'dieci', label: 'Dieci', mode: 'dark', load: () => import('@/styles/prose-themes/mweb-dieci.css?raw') },
  { id: 'dracula', label: 'Dracula', mode: 'dark', load: () => import('@/styles/prose-themes/mweb-dracula.css?raw') },
  { id: 'gotham', label: 'Gotham', mode: 'dark', load: () => import('@/styles/prose-themes/mweb-gotham.css?raw') },
  { id: 'lighthouse', label: 'Lighthouse', mode: 'dark', load: () => import('@/styles/prose-themes/mweb-lighthouse.css?raw') },
  { id: 'nord', label: 'Nord', mode: 'dark', load: () => import('@/styles/prose-themes/mweb-nord.css?raw') },
  { id: 'panic', label: 'Panic', mode: 'dark', load: () => import('@/styles/prose-themes/mweb-panic.css?raw') },
  { id: 'solarized-dark', label: 'Solarized Dark', mode: 'dark', load: () => import('@/styles/prose-themes/mweb-solarized-dark.css?raw') },
  { id: 'toothpaste', label: 'Toothpaste', mode: 'dark', load: () => import('@/styles/prose-themes/mweb-toothpaste.css?raw') },
]

/** id → 主题；未知 id 返回 undefined（调用方据此回落到 system） */
const THEME_BY_ID = new Map(PROSE_THEMES.map((theme) => [theme.id, theme]))

export function proseThemeById(id: string): ProseTheme | undefined {
  return THEME_BY_ID.get(id)
}

/** 当前界面明暗下可用的主题（深色壳只列 dark 套，浅色壳只列 light 套） */
export function proseThemesFor(dark: boolean): readonly ProseTheme[] {
  const want: ProseThemeMode = dark ? 'dark' : 'light'
  return PROSE_THEMES.filter((theme) => theme.mode === want)
}

/**
 * 旧版单值 `proseTheme` → 明暗双字段的归位结果。
 *
 * 2026-11-05 之前只有一个 `proseTheme`，暗色下选的深色套切到亮色界面会继续
 * 生效（助手输出白字）。改成 `proseThemeDark` / `proseThemeLight` 后，读入旧
 * 配置时按主题自己的 `mode` 归位——用户此前的选择不丢，只是各归其位。
 */
export interface LegacyProseThemeSplit {
  /** 归位到暗色侧的值；'system' = 不着色 */
  dark: string
  /** 归位到亮色侧的值 */
  light: string
}

/**
 * 把旧的单值按 mode 拆成明暗两份。
 *
 * - 内置主题 → 按它自己的 `mode` 进对应侧，另一侧 'system'
 *   （那一侧用户从没选过，不着色最安全）
 * - 'system' / 未知 id / 空串 → 两侧都 'system'
 *   （未知 id 可能是已删除的自定义主题，硬塞到某一侧只会让它在错明暗下生效）
 */
export function splitLegacyProseTheme(legacy: string): LegacyProseThemeSplit {
  const theme = proseThemeById(legacy)
  if (!theme) return { dark: PROSE_THEME_SYSTEM, light: PROSE_THEME_SYSTEM }
  return theme.mode === 'dark'
    ? { dark: theme.id, light: PROSE_THEME_SYSTEM }
    : { dark: PROSE_THEME_SYSTEM, light: theme.id }
}

/* ---------- 用户自定义主题 ---------- */

/**
 * 用户自己写的正文字体风格：一段 CSS + 名称与明暗归属。
 *
 * 与内置 31 套的关系是**合并**而不是替代：自定义主题排在内置之后，
 * 同一 id 以内置为准（用户不能覆盖官方资产，只能新增）。
 *
 * 为什么允许自定义：内置主题是第三方成品，色值自带且不可调；而"想要一个
 * 只在标题上加自己配色的风格"这种需求，写一段 5 行 CSS 比在 31 套里挑更直接。
 * 上限与字段约束见 stores/modules/global.ts 的 customProseThemes。
 */
export interface CustomProseTheme {
  /** 稳定 id（用户新建时生成；编辑不改 id，这样已选中的会话不会失效） */
  id: string
  /** 展示名（必填；空名的条目在列表里无法辨认） */
  label: string
  mode: ProseThemeMode
  /** 用户写的 CSS 全文（会原样注入 <style>） */
  css: string
}

/** 自定义主题名与单套 CSS 的长度上限（防 localStorage 被一段巨物撑爆） */
export const CUSTOM_PROSE_THEME_NAME_MAX = 40
export const CUSTOM_PROSE_THEME_CSS_MAX = 20_000
/** 最多保留几套（localStorage 总额通常 5MB，20KB × 40 已接近 800KB，够用且不危险） */
export const CUSTOM_PROSE_THEMES_MAX = 40

/** 新建条目时的默认 CSS：一段最小可用样例，比空编辑器友好 */
export const CUSTOM_PROSE_THEME_TEMPLATE = `/* 只写 .markdown-body 下的规则，例如： */
.markdown-body h1,
.markdown-body h2,
.markdown-body h3 {
  color: var(--accent);
}

.markdown-body strong {
  color: var(--accent);
}
`

/** 生成自定义主题 id（时间戳 + 随机后缀，避免同毫秒新建两条撞 id） */
export function newCustomProseThemeId(): string {
  return `custom-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
}

/** 把自定义主题并入查找表（内置优先，同 id 不覆盖官方资产） */
export function proseThemeWithCustom(id: string, custom: readonly CustomProseTheme[]): ProseTheme | undefined {
  return THEME_BY_ID.get(id) ?? toProseTheme(custom.find((theme) => theme.id === id))
}

function toProseTheme(theme: CustomProseTheme | undefined): ProseTheme | undefined {
  if (!theme) return undefined
  return { id: theme.id, label: theme.label, mode: theme.mode, load: async () => ({ default: theme.css }) }
}

/** 内置 + 自定义的合并清单（自定义在后） */
export function allProseThemes(custom: readonly CustomProseTheme[]): readonly ProseTheme[] {
  return [...PROSE_THEMES, ...custom.map(toProseTheme).filter((theme): theme is ProseTheme => !!theme)]
}
