/**
 * 会话视图诊断快照：给日志上下文提供「消息流此刻长什么样」，不参与渲染。
 *
 * 由 TranscriptPane 写入（滚动 / 虚拟化），工作台的日志上下文提供者读取。
 * 刻意用普通对象而不是 reactive：贴底滚动每帧都会写，响应式追踪纯属浪费；
 * 日志侧只在 warn/error 时读一次，读到的是最近一帧的值。
 */
export interface ViewDiagnostics {
  /** 虚拟滚动是否启用（消息数 > 120） */
  virtualized: boolean
  /** 是否处于贴底跟随 */
  pinned: boolean
  scrollTop: number
  scrollHeight: number
  /** 当前消息行数（用于判断长会话量级） */
  messageRows: number
}

export const viewDiagnostics: ViewDiagnostics = {
  virtualized: false,
  pinned: true,
  scrollTop: 0,
  scrollHeight: 0,
  messageRows: 0,
}

export function updateViewDiagnostics(patch: Partial<ViewDiagnostics>): void {
  Object.assign(viewDiagnostics, patch)
}
