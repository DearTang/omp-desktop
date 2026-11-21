/**
 * 侧栏颜色标注的调色板（纯数据层，组件与单测共用）。
 *
 * 8 色固定顺序，持久化只存 id 不存色值：色值由 tokens.scss 的 `--label-*`
 * 令牌定义，换肤或调整语义 token 时颜色自动跟随，不会留下写死的旧色。
 * 排序与筛选刻意不做——颜色只是「扫一眼归类」的视觉标记，不是排序键。
 */

export type LabelColor =
  | 'red'
  | 'orange'
  | 'amber'
  | 'green'
  | 'teal'
  | 'blue'
  | 'violet'
  | 'pink'

/** 调色板顺序即菜单里的展示顺序（红→玫红，冷暖渐变） */
export const LABEL_COLORS: readonly LabelColor[] = [
  'red',
  'orange',
  'amber',
  'green',
  'teal',
  'blue',
  'violet',
  'pink',
]

const LABEL_COLOR_SET = new Set<string>(LABEL_COLORS)

/**
 * 持久化值白名单校验。localStorage 是任何脚本都能碰的，读取侧必须逐条夹：
 * 非法值在这里被丢成 undefined（调用方按「无标注」渲染），
 * 而不是让脏字符串流到 CSS 变量或模板里。
 */
export function isLabelColor(value: unknown): value is LabelColor {
  return typeof value === 'string' && LABEL_COLOR_SET.has(value)
}

/** 调色板 id → CSS 变量（唯一定色入口，组件样式不直接写色值） */
export function labelColorVar(color: LabelColor): string {
  return `var(--label-${color})`
}
