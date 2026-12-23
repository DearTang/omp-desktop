/**
 * 会话提醒的纯模型：类型、队列合并、呈现分流与节流判定。
 *
 * 与呈现层（session-notice.ts）拆开的原因：这里被单测直接导入，不能把
 * MyUI / Tauri / Vue 状态拖进测试加载路径。
 */

/** 五类会话事件：前三个是「不处理就永远停着」的阻塞态，后两个是回合结果。 */
export type SessionNoticeKind = 'approval' | 'choice' | 'plan' | 'done' | 'failed'

export interface SessionNotice {
  /** 稳定标识：同一请求/同一计划重复上报时覆盖而不是堆叠 */
  id: string
  /** 路由跳转与会话标题的键 */
  taskId: string
  /** 会话 tabId：判断「用户是否正在看这个会话」 */
  tabId: string
  title: string
  kind: SessionNoticeKind
  detail: string
  createdAt: number
}

/** 推给桌面提醒窗的字段（只带渲染需要的内容，不传 tabId 等内部键）。 */
export interface SessionNoticePayload {
  id: string
  taskId: string
  title: string
  kind: SessionNoticeKind
  detail: string
}

/** 授权请求入队后延迟确认：完全访问档会在帧入口自动应答，立即提醒会闪一下。 */
export const UI_REQUEST_NOTICE_DELAY_MS = 800
/** 队列上限：超出后先丢最旧的非阻塞条目。 */
export const NOTICE_MAX = 20
/** 桌面窗最多同时铺开的卡片数，其余折叠成计数。 */
export const DESKTOP_NOTICE_MAX_VISIBLE = 3
/** 阻塞类提醒的声音/闪烁节流：多个会话同时卡住时不要连响。 */
export const ALERT_THROTTLE_MS = 5_000
/** 应用内完成/失败卡片的展示时长；阻塞类常驻。 */
export const DONE_NOTICE_DURATION_MS = 8_000

export function isBlockingKind(kind: SessionNoticeKind): boolean {
  return kind === 'approval' || kind === 'choice' || kind === 'plan'
}

export function noticeKey(notice: Pick<SessionNotice, 'taskId'>): string {
  return notice.taskId
}

/** 排序权重：阻塞类在前，失败次之，完成最后（同权重按时间倒序）。 */
export function noticePriority(kind: SessionNoticeKind): number {
  if (isBlockingKind(kind)) return 0
  return kind === 'failed' ? 1 : 2
}

/**
 * 合并一条提醒：同一会话只保留最新一条（新条目覆盖旧条目，状态随会话推进），
 * 阻塞类排前、新的在前；超过上限时先丢最旧的非阻塞条目，全是阻塞才丢最旧。
 */
export function mergeSessionNotices(
  list: readonly SessionNotice[],
  next: SessionNotice,
  max = NOTICE_MAX,
): SessionNotice[] {
  const key = noticeKey(next)
  const merged = list.filter((item) => noticeKey(item) !== key)
  merged.push(next)
  merged.sort((a, b) => noticePriority(a.kind) - noticePriority(b.kind) || b.createdAt - a.createdAt)
  while (merged.length > max) {
    let dropIndex = merged.length - 1
    for (let index = merged.length - 1; index >= 0; index -= 1) {
      if (!isBlockingKind(merged[index].kind)) {
        dropIndex = index
        break
      }
    }
    merged.splice(dropIndex, 1)
  }
  return merged
}

export type NoticeTarget = 'notify' | 'desktop' | 'none'

/**
 * 呈现目标：窗口可见且正在看该会话时由会话内 UI（居中授权框 / 消息流里的计划
 * 卡片 / 流式结果）接管，不出卡片——窗口失焦但没切走也算「正在看」；桌面端窗口
 * 不可见或失焦 → 右上角卡片窗（隐藏时看不到界面，仍需提醒）；其余会话 → 应用内
 * 右上角 notify。远程端没有本地桌面，恒走应用内。
 */
export function noticeTarget(input: {
  desktop: boolean
  visible: boolean
  foreground: boolean
  isCurrentSession: boolean
}): NoticeTarget {
  if (input.isCurrentSession && input.visible) return 'none'
  if (input.desktop && !input.foreground) return 'desktop'
  if (input.isCurrentSession) return 'none'
  return 'notify'
}

/** 阻塞类声音/闪烁节流判定（lastAt <= 0 表示从未响过）。 */
export function shouldAlertUnseen(now: number, lastAt: number, windowMs = ALERT_THROTTLE_MS): boolean {
  return lastAt <= 0 || now - lastAt >= windowMs
}
