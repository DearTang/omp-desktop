/**
 * 上下文文件变更的跨面板广播。
 *
 * 上下文面板与自进化面板同屏挂在设置页的「上下文」分区：任一侧写入后，
 * 另一侧的列表、计数与槽位状态必须立刻跟上。两个面板没有父子关系，
 * 也不共用 store，用一个 window 事件做最小耦合——比引入全局 store 便宜。
 */
export interface ContextChangedPayload {
  kind: string
  scope: string
  /** 写入后的实际文件路径（项目级用于区分工作区） */
  path: string
}

const EVENT_NAME = 'omp:context-changed'

/** 通知所有订阅者：某个上下文文件刚被写入 */
export function emitContextChanged(payload: ContextChangedPayload): void {
  window.dispatchEvent(new CustomEvent<ContextChangedPayload>(EVENT_NAME, { detail: payload }))
}

/** 订阅变更；返回解绑函数（组件卸载时必须调用，否则 KeepAlive 会累积监听） */
export function onContextChanged(handler: (payload: ContextChangedPayload) => void): () => void {
  const listener = (event: Event): void => {
    const detail = (event as CustomEvent<ContextChangedPayload>).detail
    if (detail) handler(detail)
  }
  window.addEventListener(EVENT_NAME, listener)
  return () => window.removeEventListener(EVENT_NAME, listener)
}

export interface ContextFocusPayload {
  kind: 'agents' | 'evolved' | 'rules' | 'system' | 'appendSystem'
  scope: 'user' | 'project'
  openOptimize?: boolean
}

const FOCUS_EVENT_NAME = 'omp:context-focus'
let pendingFocus: ContextFocusPayload | null = null

/** 请求上下文面板切换到指定文件（并可选打开优化对话框），兼容目标面板尚未挂载的场景 */
export function emitContextFocus(payload: ContextFocusPayload): void {
  pendingFocus = payload
  window.dispatchEvent(new CustomEvent<ContextFocusPayload>(FOCUS_EVENT_NAME, { detail: payload }))
}

/** 消费最近一次待处理的聚焦请求（目标面板挂载或激活时调用） */
export function consumePendingContextFocus(): ContextFocusPayload | null {
  const value = pendingFocus
  pendingFocus = null
  return value
}

export function onContextFocus(handler: (payload: ContextFocusPayload) => void): () => void {
  const listener = (event: Event): void => {
    const detail = (event as CustomEvent<ContextFocusPayload>).detail
    if (detail) {
      pendingFocus = null
      handler(detail)
    }
  }
  window.addEventListener(FOCUS_EVENT_NAME, listener)
  return () => window.removeEventListener(FOCUS_EVENT_NAME, listener)
}
