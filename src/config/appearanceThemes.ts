/**
 * 外观主题（外观设置的命名快照）：把当前所有外观调整固化成一套主题，点击一键切换。
 *
 * 存在的理由：外观设置分散在 13 个控件里（明暗、主题色、两档不透明度、字号、动效、
 * 主副窗占比、正文风格、背景模式/图/强度），用户调出一套满意的组合后没有任何办法
 * 留住它——换个场景（白天写代码、晚上读会话）就得把 13 个控件重新拖一遍。
 *
 * 快照字段与「外观」分区一一对应（见 views/settings 的 appearance 块）：
 *   isDark / accentHue / uiSolidity / popupSolidity / uiFontScale / motionEnabled /
 *   proseTheme / backgroundMode / backgroundImage / backgroundOpacity
 *   + omp-settings 的 sideWindowSplit / sessionInfoBarExpanded
 *
 * 明确**不在**快照里的：
 * - customProseThemes：是用户资产库（自己写的 CSS），不是外观值。删一套主题就
 *   连带删掉用户的 CSS 库是不可接受的损失。
 * - 悬浮球 / 桌宠开关：开关会创建或销毁原生窗口，是功能开关而非外观调校。
 * - 侧栏折叠等布局项：不住在外观分区，归顶栏抽屉管。
 *
 * 本模块是纯函数：不 import 任何 store，读写都经由调用方传入的结构化参数。
 * 这样单元测试能直接构造假 store，不必为了测一次快照把整个 Pinia 装起来。
 */

/** 一套外观主题的完整快照（字段与 store 中的外观值同名同义） */
export interface AppearanceValues {
  isDark: boolean
  accentHue: number
  /** 界面实心度 0-1 */
  uiSolidity: number
  /** 弹窗实心度 0-1 */
  popupSolidity: number
  /** 字号缩放倍数（12-18px 正文 → 0.857-1.286） */
  uiFontScale: number
  motionEnabled: boolean
  /** 正文字体风格 id；'system' = 不着色。
   *  存的是**存盘那一刻当前明暗**选的那一份（store 里明暗各记一份，
   *  见 GlobalState 的 proseThemeDark / proseThemeLight） */
  proseTheme: string
  backgroundMode: 'glow' | 'grid' | 'image' | 'none'
  /** 背景图 URL（http/https/data:image/asset 协议）；非 image 模式下存空串 */
  backgroundImage: string
  /** 背景强度 0.05-0.8 */
  backgroundOpacity: number
  /** 副窗口占会话区的百分比（20-60） */
  sideWindowSplit: number
  /** 会话信息栏默认展开 */
  sessionInfoBarExpanded: boolean
}

/** 用户保存的一套外观主题 */
export interface AppearanceTheme {
  id: string
  label: string
  values: AppearanceValues
}

/** 读取外观值所需的两个 store 的最小结构（真实 store 天然满足） */
export interface AppearanceSources {
  global: {
    isDark: boolean
    /** 主题是否跟随系统；快照记录的是显式明暗，应用时退出跟随 */
    followSystemTheme: boolean
    accentHue: number
    uiSolidity: number
    popupSolidity: number
    uiFontScale: number
    motionEnabled: boolean
    /** 明暗各记一份的正文字体风格（见 GlobalState 的同名字段） */
    proseThemeDark: string
    proseThemeLight: string
    backgroundMode: string
    backgroundImage: string
    backgroundOpacity: number
  }
  settings: {
    sideWindowSplit: number
    sessionInfoBarExpanded: boolean
  }
}

/** 最多保存几套（chips 一行放得下，再多就得滚动，反而难挑） */
export const APPEARANCE_THEMES_MAX = 12
/** 主题名上限（与自定义正文风格同名长，视觉节奏一致） */
export const APPEARANCE_THEME_NAME_MAX = 40
/**
 * 主题总预算（字节，UTF-16 长度近似）。
 *
 * 唯一能撑大快照的字段是背景图 URL：本地壁纸经 convertFileSrc 得到的是短
 * asset 路径，但粘贴 data:image 的 base64 时单条就能到数百 KB。localStorage
 * 总额约 5MB，整套 global store 只该占到一个零头。
 */
export const APPEARANCE_THEMES_MAX_BYTES = 256 * 1024

/* ---------- 取值范围（持久化数据是不可信输入，读写两侧都夹） ---------- */

const SOLIDITY_RANGE = [0, 1] as const
const BACKGROUND_OPACITY_RANGE = [0.05, 0.8] as const
const FONT_SCALE_RANGE = [12 / 14, 18 / 14] as const
const ACCENT_HUE_RANGE = [0, 360] as const
const SIDE_WINDOW_SPLIT_RANGE = [20, 60] as const
const BACKGROUND_MODES = ['glow', 'grid', 'image', 'none'] as const

function clampNumber(value: unknown, fallback: number, range: readonly [number, number]): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.min(range[1], Math.max(range[0], value))
}

/**
 * 归一一条快照：持久化值可能被外部改写（localStorage 是任何脚本都能碰的），
 * 也可能来自旧版本（字段增减过）。所有字段夹回合法区间，类型不对的回落设计默认值。
 *
 * 设计默认值取 store 的初始值：明暗为暗、主题色青绿、界面玻璃、弹窗半实、
 * 字号基线、动效开、正文不着色、背景光晕 22%、副窗 30%、信息栏展开。
 */
export function normalizeAppearanceValues(raw: unknown): AppearanceValues {
  const source = (raw ?? {}) as Partial<AppearanceValues>
  const mode: AppearanceValues['backgroundMode'] = BACKGROUND_MODES.includes(
    source.backgroundMode as AppearanceValues['backgroundMode'],
  )
    ? (source.backgroundMode as AppearanceValues['backgroundMode'])
    : 'glow'
  return {
    isDark: typeof source.isDark === 'boolean' ? source.isDark : true,
    accentHue: clampNumber(source.accentHue, 180, ACCENT_HUE_RANGE),
    uiSolidity: clampNumber(source.uiSolidity, 0, SOLIDITY_RANGE),
    popupSolidity: clampNumber(source.popupSolidity, 0.5, SOLIDITY_RANGE),
    uiFontScale: clampNumber(source.uiFontScale, 1, FONT_SCALE_RANGE),
    motionEnabled: typeof source.motionEnabled === 'boolean' ? source.motionEnabled : true,
    proseTheme: typeof source.proseTheme === 'string' ? source.proseTheme : 'system',
    backgroundMode: mode,
    // 非图片模式下不留图：否则切到 glow 再切回来会突然多出一张没人选过的壁纸
    backgroundImage: mode === 'image' && typeof source.backgroundImage === 'string' ? source.backgroundImage : '',
    backgroundOpacity: clampNumber(source.backgroundOpacity, 0.22, BACKGROUND_OPACITY_RANGE),
    sideWindowSplit: clampNumber(source.sideWindowSplit, 30, SIDE_WINDOW_SPLIT_RANGE),
    sessionInfoBarExpanded:
      typeof source.sessionInfoBarExpanded === 'boolean' ? source.sessionInfoBarExpanded : true,
  }
}

/** 从两个 store 读当前外观值。
 *  `proseTheme` 取**当前明暗对应的那一份**（store 里明暗各记一份，
 *  见 GlobalState 的 proseThemeDark / proseThemeLight）。 */
export function readAppearanceValues(sources: AppearanceSources): AppearanceValues {
  return normalizeAppearanceValues({
    isDark: sources.global.isDark,
    accentHue: sources.global.accentHue,
    uiSolidity: sources.global.uiSolidity,
    popupSolidity: sources.global.popupSolidity,
    uiFontScale: sources.global.uiFontScale,
    motionEnabled: sources.global.motionEnabled,
    proseTheme: sources.global.isDark ? sources.global.proseThemeDark : sources.global.proseThemeLight,
    backgroundMode: sources.global.backgroundMode,
    backgroundImage: sources.global.backgroundImage,
    backgroundOpacity: sources.global.backgroundOpacity,
    sideWindowSplit: sources.settings.sideWindowSplit,
    sessionInfoBarExpanded: sources.settings.sessionInfoBarExpanded,
  })
}

/** 写回两个 store。逐字段赋值（而非 $patch 整块）：App.vue 的 watch 按字段监听，逐字段写才能逐个触发。
 *  `proseTheme` 写回**快照自己记的那个明暗**对应的字段：暗色下存的主题应用到
 *  亮色界面时只改亮色侧，不会把暗色侧也冲掉（2026-11-05 拆分后各归其位）。 */
export function applyAppearanceValues(sources: AppearanceSources, values: AppearanceValues): void {
  const next = normalizeAppearanceValues(values)
  // 快照记的是「存盘那一刻显式选定的明暗」：应用后退出跟随系统，
  // 否则下一次系统主题变化会把刚应用的主题又翻回去。
  sources.global.followSystemTheme = false
  sources.global.isDark = next.isDark
  sources.global.accentHue = next.accentHue
  sources.global.uiSolidity = next.uiSolidity
  sources.global.popupSolidity = next.popupSolidity
  sources.global.uiFontScale = next.uiFontScale
  sources.global.motionEnabled = next.motionEnabled
  if (next.isDark) {
    sources.global.proseThemeDark = next.proseTheme
  } else {
    sources.global.proseThemeLight = next.proseTheme
  }
  sources.global.backgroundMode = next.backgroundMode
  sources.global.backgroundImage = next.backgroundImage
  sources.global.backgroundOpacity = next.backgroundOpacity
  sources.settings.sideWindowSplit = next.sideWindowSplit
  sources.settings.sessionInfoBarExpanded = next.sessionInfoBarExpanded
}

/**
 * 两条快照是否一致（用于判断「当前外观是否正贴着某套主题」）。
 *
 * 比的是归一后的值：滑杆步进是 5%，从主题恢复到 store 的浮点与快照里的
 * 归一值可能差在末位，直接比原始浮点会永远显示「已改动」。
 */
export function appearanceValuesEqual(a: AppearanceValues, b: AppearanceValues): boolean {
  const left = normalizeAppearanceValues(a)
  const right = normalizeAppearanceValues(b)
  return (
    left.isDark === right.isDark &&
    left.accentHue === right.accentHue &&
    left.uiSolidity === right.uiSolidity &&
    left.popupSolidity === right.popupSolidity &&
    left.uiFontScale === right.uiFontScale &&
    left.motionEnabled === right.motionEnabled &&
    left.proseTheme === right.proseTheme &&
    left.backgroundMode === right.backgroundMode &&
    left.backgroundImage === right.backgroundImage &&
    left.backgroundOpacity === right.backgroundOpacity &&
    left.sideWindowSplit === right.sideWindowSplit &&
    left.sessionInfoBarExpanded === right.sessionInfoBarExpanded
  )
}

/** 主题列表占用的字节数（UTF-16 长度近似；落盘时还有 JSON 结构开销，这里只做粗预算） */
export function appearanceThemesBytes(themes: readonly AppearanceTheme[]): number {
  let total = 0
  for (const theme of themes) total += theme.label.length * 2 + theme.values.backgroundImage.length * 2 + 256
  return total
}

/** 加上一条后是否超出字节预算 */
export function appearanceThemesWithinBudget(
  themes: readonly AppearanceTheme[],
  incoming: AppearanceTheme,
): boolean {
  return appearanceThemesBytes([...themes, incoming]) <= APPEARANCE_THEMES_MAX_BYTES
}

/** 生成主题 id（时间戳 + 随机后缀，同毫秒建两条也不撞） */
export function newAppearanceThemeId(): string {
  return `theme-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
}

/** 校验主题名：空名与超长名在写入前就要拦掉（prompt 可能被用户直接回车） */
export function validAppearanceThemeName(name: string): boolean {
  const trimmed = name.trim()
  return trimmed.length > 0 && trimmed.length <= APPEARANCE_THEME_NAME_MAX
}

/** 是否与现有主题重名（大小写无关；重名让「更新的是哪一套」变得不可判定） */
export function appearanceThemeNameTaken(name: string, themes: readonly AppearanceTheme[], exceptId?: string): boolean {
  const target = name.trim().toLowerCase()
  if (!target) return false
  return themes.some((theme) => theme.id !== exceptId && theme.label.trim().toLowerCase() === target)
}
