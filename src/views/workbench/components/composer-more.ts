/**
 * 输入栏底栏「更多」弹层的条目形状。
 *
 * 放在独立模块而不是组件里：`<script setup>` 不能有 ES 导出，
 * 而宿主（ComposerBar / 工作台欢迎态）都要按同一形状造条目。
 */
export interface ComposerMoreItem {
  key: string
  label: string
  icon?: string
  /** action = 整行可点；switch = 行尾开关；segment = 行尾分段单选（思考档位） */
  kind?: 'action' | 'switch' | 'segment'
  checked?: boolean
  disabled?: boolean
  /** action 行右侧角标（会话规则条数） */
  badge?: number | string
  /** segment 行的候选与当前值 */
  options?: { value: string; label: string }[]
  value?: string
}
