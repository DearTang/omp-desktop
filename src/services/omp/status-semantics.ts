/**
 * omp 工作区状态的唯一视觉语义表。
 *
 * 领域层继续保留自己的状态词（task / todo / tool / subagent），这里只把状态
 * 投影为稳定的 tone、CSS 类、静态图标与现有设计 token。颜色永远不是唯一线索：
 * 调用方仍负责渲染本地化状态文字或 title。
 */
import type { TaskRunState } from './session-registry'
import type { SubagentStatus, TodoStatus, ToolCallView } from './transcript'

export type StatusTone = 'accent' | 'success' | 'danger' | 'warning' | 'neutral' | 'info'
export type StatusCssVariable =
  | '--accent'
  | '--success'
  | '--danger'
  | '--warning'
  | '--text-tertiary'
  | '--info'

/** TaskHudPanel 使用的六态展示投影（与 task-hud.ts 的类型结构兼容）。 */
export type AgentDisplayState = 'running' | 'success' | 'failed' | 'cancelled' | 'interrupted' | 'unknown'

export interface StatusSemantics {
  readonly tone: StatusTone
  readonly className: `status-${StatusTone}`
  readonly icon: string
  readonly cssVariable: StatusCssVariable
}

function semantic(tone: StatusTone, icon: string, cssVariable: StatusCssVariable): StatusSemantics {
  return { tone, className: `status-${tone}`, icon, cssVariable }
}

/**
 * 会话行/任务运行态：done 表示一次正常结束的会话结果，而非工具执行成功。
 *
 * 取色按「需要你做什么」分级，而不是按底层状态词：
 * - running 绿（--success）：这条会话正在替你干活，看着是进展；
 * - done 黄（--warning）：跑完了但**还没被消费**，值得点进去看结果——
 *   用蓝色会和链接/次要信息混在一起，扫不出「这条还没看」；
 * - failed 红（--danger）：与「进行中 / 已完成」都拉得开。
 */
export const TASK_RUN_STATE_SEMANTICS = {
  running: semantic('success', 'RefreshRight', '--success'),
  done: semantic('warning', 'CircleCheck', '--warning'),
  failed: semantic('danger', 'CircleClose', '--danger'),
  stopped: semantic('neutral', 'VideoPause', '--text-tertiary'),
} as const satisfies Readonly<Record<TaskRunState, StatusSemantics>>

/** 计划任务：abandoned 是主动放弃，归入中性而非失败。 */
export const TODO_STATUS_SEMANTICS = {
  pending: semantic('neutral', 'Clock', '--text-tertiary'),
  in_progress: semantic('accent', 'RefreshRight', '--accent'),
  completed: semantic('success', 'CircleCheck', '--success'),
  blocked: semantic('warning', 'Warning', '--warning'),
  abandoned: semantic('neutral', 'CircleClose', '--text-tertiary'),
} as const satisfies Readonly<Record<TodoStatus, StatusSemantics>>

/** 工具调用原始四态。running 使用静态 RefreshRight，不驱动无限动画。 */
export const TOOL_STATUS_SEMANTICS = {
  running: semantic('accent', 'RefreshRight', '--accent'),
  success: semantic('success', 'CircleCheck', '--success'),
  error: semantic('danger', 'CircleClose', '--danger'),
  unknown: semantic('neutral', 'Clock', '--text-tertiary'),
} as const satisfies Readonly<Record<ToolCallView['status'], StatusSemantics>>

/** detached 子智能体快照五态。 */
export const SUBAGENT_STATUS_SEMANTICS = {
  running: semantic('accent', 'RefreshRight', '--accent'),
  completed: semantic('success', 'CircleCheck', '--success'),
  failed: semantic('danger', 'CircleClose', '--danger'),
  aborted: semantic('warning', 'VideoPause', '--warning'),
  unknown: semantic('neutral', 'Clock', '--text-tertiary'),
} as const satisfies Readonly<Record<SubagentStatus, StatusSemantics>>

/** 任务 HUD 的六态智能体/终端投影；取消与中断均用警告语义但图标不同。 */
export const AGENT_RUN_STATE_SEMANTICS = {
  running: semantic('accent', 'RefreshRight', '--accent'),
  success: semantic('success', 'CircleCheck', '--success'),
  failed: semantic('danger', 'CircleClose', '--danger'),
  cancelled: semantic('warning', 'VideoPause', '--warning'),
  interrupted: semantic('warning', 'Warning', '--warning'),
  unknown: semantic('neutral', 'Clock', '--text-tertiary'),
} as const satisfies Readonly<Record<AgentDisplayState, StatusSemantics>>

export function taskRunStateSemantics(state: TaskRunState): StatusSemantics {
  return TASK_RUN_STATE_SEMANTICS[state]
}

export function todoStatusSemantics(status: TodoStatus): StatusSemantics {
  return TODO_STATUS_SEMANTICS[status]
}

export function toolStatusSemantics(status: ToolCallView['status']): StatusSemantics {
  return TOOL_STATUS_SEMANTICS[status]
}

export function subagentStatusSemantics(status: SubagentStatus): StatusSemantics {
  return SUBAGENT_STATUS_SEMANTICS[status]
}

export function agentRunStateSemantics(state: AgentDisplayState): StatusSemantics {
  return AGENT_RUN_STATE_SEMANTICS[state]
}

/** 将 canonical token 投影为组件局部 CSS 变量；组件样式不直接写主题色。 */
export function statusCssStyle(semantics: StatusSemantics): Readonly<Record<'--status-color', string>> {
  return { '--status-color': `var(${semantics.cssVariable})` }
}

export type ProjectTypeClass =
  | 'project-type-dev'
  | 'project-type-design'
  | 'project-type-daily'
  | 'project-type-neutral'

/** 自定义项目类型不能把用户字符串直接拼成动态 CSS 类，统一回退中性。 */
export function projectTypeClass(type: string | undefined): ProjectTypeClass {
  switch (type) {
    case 'dev':
      return 'project-type-dev'
    case 'design':
      return 'project-type-design'
    case 'daily':
      return 'project-type-daily'
    default:
      return 'project-type-neutral'
  }
}
