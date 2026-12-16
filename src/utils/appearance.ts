/**
 * 外观不透明度的取值与换算。
 *
 * 设置页两个滑杆（界面不透明度 / 弹窗不透明度）以百分数呈现（40%-100%），
 * store 与 CSS 消费的是 0-1 的「实心度」（solidity）：0 = 设计基线的玻璃质感，
 * 1 = 完全不透明。
 *
 * 早先的实现是「基数 × 乘子」（alpha = 基数 * --ui-transparency）：基数在透出模式下
 * 只有 0.3，滑杆拉满也到不了不透明，表现为「界面透明度 100% 依然很透」。
 * 现在各玻璃 token 在「基线 alpha」与 1 之间按实心度线性插值，滑杆拉满即实底。
 */

/** 滑杆下限（百分比）：最透，等于设计基线的玻璃质感 */
export const OPACITY_MIN_PERCENT = 40
/** 滑杆上限（百分比）：完全不透明 */
export const OPACITY_MAX_PERCENT = 100

/** 实心度夹取到 0-1（持久化数据可能被外部改写） */
export function clampSolidity(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.min(1, Math.max(0, value))
}

/** 实心度（0-1）→ 滑杆百分数（40-100，取整） */
export function solidityToPercent(solidity: number): number {
  const ratio = clampSolidity(solidity)
  return Math.round(OPACITY_MIN_PERCENT + ratio * (OPACITY_MAX_PERCENT - OPACITY_MIN_PERCENT))
}

/** 滑杆百分数（40-100）→ 实心度（0-1），超出区间夹取 */
export function percentToSolidity(percent: number): number {
  if (!Number.isFinite(percent)) return 0
  const bounded = Math.min(OPACITY_MAX_PERCENT, Math.max(OPACITY_MIN_PERCENT, percent))
  return (bounded - OPACITY_MIN_PERCENT) / (OPACITY_MAX_PERCENT - OPACITY_MIN_PERCENT)
}

/* ---------- 界面字号（与实心度同一套「滑杆 ↔ 变量」约定） ---------- */

/**
 * 「界面字号」滑杆：直接以**正文字号（px）**呈现，步进 1px。
 *
 * 早先是百分比倍率（85%-130%）：倍率不是人话——滑杆停在 115% 时，用户既不知道
 * 正文现在几 px，也不知道该往哪拖才舒服。现在锚定 `--fs-md`（正文那一级，设计
 * 基线 14px），滑杆数值就是正文字号本身，看到 16px 就是 16px。
 *
 * 旋钮仍是 myui 的 `--fs-scale`（倍率 = px / 14）：整套 --fs-* 阶梯同乘它，
 * 应用侧 $fs-* 与 Element Plus 的 --el-font-size-* 都吃，所以正文、按钮、
 * 下拉选项、弹窗文字一起缩放（见 tokens.scss）。持久化存的也仍是倍率，
 * 旧百分比值（0.85 / 1.3）夹取后正好落在新区间两端，升级无感。
 */
export const FONT_SIZE_BASE_PX = 14
/** 下限：正文 12px（再小中文字形开始糊） */
export const FONT_SIZE_MIN_PX = 12
/** 上限：正文 18px（此时 --fs-3xl 已到 38.6px，再大标题喧宾夺主） */
export const FONT_SIZE_MAX_PX = 18
/** 步进：1px 一档 */
export const FONT_SIZE_STEP_PX = 1
/** 默认字号（设计基线倍率 1） */
export const FONT_SIZE_DEFAULT_PX = FONT_SIZE_BASE_PX

/** 缩放倍数夹取到滑杆区间（持久化数据可能被外部改写；非有限值回落到 1） */
export function clampFontScale(scale: number): number {
  if (!Number.isFinite(scale)) return 1
  const min = FONT_SIZE_MIN_PX / FONT_SIZE_BASE_PX
  const max = FONT_SIZE_MAX_PX / FONT_SIZE_BASE_PX
  return Math.min(max, Math.max(min, scale))
}

/** 滑杆 px（12-18）→ 缩放倍数；对齐到步进格 */
export function pxToFontScale(px: number): number {
  if (!Number.isFinite(px)) return 1
  const bounded = Math.min(FONT_SIZE_MAX_PX, Math.max(FONT_SIZE_MIN_PX, px))
  const snapped = Math.round(bounded / FONT_SIZE_STEP_PX) * FONT_SIZE_STEP_PX
  return snapped / FONT_SIZE_BASE_PX
}

/** 缩放倍数 → 滑杆 px（12-18，整数） */
export function fontScaleToPx(scale: number): number {
  return Math.round(clampFontScale(scale) * FONT_SIZE_BASE_PX)
}

/* ---------- 主题模式（浅色 / 深色 / 跟随系统） ---------- */

/** 主题三态：'system' 跟随操作系统 prefers-color-scheme */
export type ThemeMode = 'light' | 'dark' | 'system'

/** 系统是否偏好深色；无 matchMedia 的运行环境按浅色兜底 */
export function systemPrefersDark(): boolean {
  return typeof window.matchMedia === 'function' && window.matchMedia('(prefers-color-scheme: dark)').matches
}

/** 控件与持久化都是不可信输入：只认三个合法档位，其余回落深色 */
export function normalizeThemeMode(value: unknown): ThemeMode {
  return value === 'light' || value === 'system' ? value : 'dark'
}

/* ---------- 窗口材质与磨砂强度 ---------- */

/** 主窗口背景材质：不透明（默认）/ 纯透明 / Windows 亚克力（系统模糊）。 */
export type WindowMaterial = 'opaque' | 'clear' | 'acrylic'

/** 磨砂强度默认值（0-1）：透明模式下面板的基线遮盖浓度。 */
export const WINDOW_FROST_DEFAULT = 0.45

/** 持久化数据不可信：只认三个合法档位，其余回落不透明（存量观感不变）。 */
export function normalizeWindowMaterial(value: unknown): WindowMaterial {
  return value === 'clear' || value === 'acrylic' ? value : 'opaque'
}

/** 磨砂强度夹取到 0-1；非有限值回落默认值。 */
export function clampWindowFrost(value: number): number {
  if (!Number.isFinite(value)) return WINDOW_FROST_DEFAULT
  return Math.min(1, Math.max(0, value))
}
