/**
 * 会话提醒：授权/选择/计划待确认/完成/失败统一成一条队列，按主窗口是否可见
 * 分流到应用内右上角 notify 或桌面右上角卡片窗。
 *
 * 状态单一来源在本模块（主窗口内存，不持久化）：桌面窗只是快照投影，点击/
 * 关闭经 Rust 转发回主窗口处理。当前会话且主窗口可见时不出卡片——居中授权框、
 * 消息流里的计划卡片与流式结果已经覆盖，再弹卡片就是同一件事两处呈现。
 */
import { ref, watch } from 'vue'
import { i18n } from '@/languages'
import { notify } from '@/components/MyUI'
import { invokeCommand, isTauriRuntime } from '@/api/omp/bridge'
import type { OmpUiRequest, RawFrame } from '@/api/omp/types'
import type { OmpSession } from './rpc-client'
import type { WorkflowRunProgress } from './workflow-progress'
import { useOmpSettingsStore } from '@/stores/modules/omp-settings'
import { isMainWindowForeground, useWindowVisible } from '@/composables/useWindowVisible'
import { alertUnseenWindow } from './done-notice'
import { desktopActivitySessionTitle } from './desktop-activity'
import { isPlanAwaitingConfirm, taskIdOfTab, viewedTaskId } from './session-registry'
import {
  DONE_NOTICE_DURATION_MS,
  UI_REQUEST_NOTICE_DELAY_MS,
  isBlockingKind,
  mergeSessionNotices,
  noticeTarget,
  shouldAlertUnseen,
  type SessionNotice,
  type SessionNoticeKind,
  type SessionNoticePayload,
} from './session-notice-model'

export {
  DONE_NOTICE_DURATION_MS,
  DESKTOP_NOTICE_MAX_VISIBLE,
  NOTICE_MAX,
  UI_REQUEST_NOTICE_DELAY_MS,
  isBlockingKind,
  mergeSessionNotices,
  noticeKey,
  noticePriority,
  noticeTarget,
  shouldAlertUnseen,
} from './session-notice-model'
export type { NoticeTarget, SessionNotice, SessionNoticeKind, SessionNoticePayload } from './session-notice-model'

/** 当前提醒队列（主窗口唯一状态源）。 */
export const sessionNotices = ref<SessionNotice[]>([])

let installed = false
let openHandler: ((taskId: string) => void) | null = null
const notifyHandles = new Map<string, { close: () => void }>()
/** 程序化关闭的通知不当作「用户点了关闭」，onClose 里据此跳过出队。 */
const suppressedCloseIds = new Set<string>()
let lastAlertAt = 0
let reconciling = false
let desktopPushTimer: ReturnType<typeof setTimeout> | null = null
let lastDesktopPayload: string | null = null

/** 主窗口路由跳转：MainWindowRuntime 注入（模块不直接持有 router） */
export function setNoticeOpenHandler(handler: ((taskId: string) => void) | null): void {
  openHandler = handler
}

export function dismissSessionNotice(id: string): void {
  const next = sessionNotices.value.filter((item) => item.id !== id)
  if (next.length === sessionNotices.value.length) return
  sessionNotices.value = next
}

function pushSessionNotice(notice: SessionNotice): void {
  sessionNotices.value = mergeSessionNotices(sessionNotices.value, notice)
}

export function openTaskFromNotice(taskId: string): void {
  if (taskId) openHandler?.(taskId)
}

function kindLabel(kind: SessionNoticeKind): string {
  switch (kind) {
    case 'approval':
      return i18n.global.t('omp.sessionNoticeApproval')
    case 'choice':
      return i18n.global.t('omp.sessionNoticeChoice')
    case 'plan':
      return i18n.global.t('omp.sessionNoticePlan')
    case 'done':
      return i18n.global.t('omp.sessionNoticeDone')
    case 'failed':
      return i18n.global.t('omp.sessionNoticeFailed')
  }
}

function kindNotifyType(kind: SessionNoticeKind): 'success' | 'warning' | 'error' {
  if (kind === 'done') return 'success'
  if (kind === 'failed') return 'error'
  return 'warning'
}

/** 应用内右上角卡片：复用 MyUI notify（显式 duration 不受全局 5 秒默认值影响） */
function presentNotify(notice: SessionNotice): { close: () => void } {
  const blocking = isBlockingKind(notice.kind)
  const title = i18n.global.t('omp.sessionNoticeTitle', { title: notice.title })
  const message = [kindLabel(notice.kind), notice.detail.trim(), i18n.global.t('omp.sessionNoticeClickOpen')]
    .filter(Boolean)
    .join(' · ')
  return notify({
    title,
    message,
    type: kindNotifyType(notice.kind),
    duration: blocking ? 0 : DONE_NOTICE_DURATION_MS,
    showClose: true,
    onClick: () => openNotice(notice),
    onClose: () => {
      if (suppressedCloseIds.delete(notice.id)) return
      dismissSessionNotice(notice.id)
    },
  })
}

function openNotice(notice: SessionNotice): void {
  const handle = notifyHandles.get(notice.id)
  if (handle) {
    notifyHandles.delete(notice.id)
    suppressedCloseIds.add(notice.id)
    handle.close()
  }
  dismissSessionNotice(notice.id)
  openTaskFromNotice(notice.taskId)
}

function toPayload(notice: SessionNotice): SessionNoticePayload {
  return { id: notice.id, taskId: notice.taskId, title: notice.title, kind: notice.kind, detail: notice.detail }
}

function syncDesktopWindow(show: boolean): void {
  if (!isTauriRuntime()) return
  const payload = show ? JSON.stringify(sessionNotices.value.map(toPayload)) : ''
  if (desktopPushTimer !== null) {
    clearTimeout(desktopPushTimer)
    desktopPushTimer = null
  }
  if (payload === lastDesktopPayload) return
  desktopPushTimer = setTimeout(() => {
    desktopPushTimer = null
    if (payload === lastDesktopPayload) return
    lastDesktopPayload = payload
    if (!payload) {
      void invokeCommand('desktop_notice_hide').catch(() => undefined)
      return
    }
    void invokeCommand('desktop_notice_update', {
      notices: JSON.parse(payload) as SessionNoticePayload[],
    }).catch(() => undefined)
  }, 60)
}

/** 按当前可见性与「正在看的会话」重新投影队列：应用内卡片与桌面窗只呈现各自该显示的部分。 */
function reconcile(): void {
  if (!installed || reconciling) return
  reconciling = true
  try {
    const desktop = isTauriRuntime()
    const foreground = isMainWindowForeground()
    const visible = useWindowVisible().value
    const currentTaskId = viewedTaskId.value
    // 用户正在看的会话：提醒已由会话内 UI 接管，直接从队列移除（视为已处理）。
    // 只关闭卡片不移除的话，切到别的会话后同一条会被重新弹出来。
    if (visible && currentTaskId) {
      const next = sessionNotices.value.filter((notice) => notice.taskId !== currentTaskId)
      if (next.length !== sessionNotices.value.length) sessionNotices.value = next
    }
    const keepNotify = new Set<string>()
    let hasDesktop = false
    for (const notice of sessionNotices.value) {
      const target = noticeTarget({
        desktop,
        visible,
        foreground,
        isCurrentSession: currentTaskId !== null && notice.taskId === currentTaskId,
      })
      if (target === 'desktop') {
        hasDesktop = true
        continue
      }
      if (target !== 'notify') continue
      keepNotify.add(notice.id)
      if (!notifyHandles.has(notice.id)) notifyHandles.set(notice.id, presentNotify(notice))
    }
    for (const [id, handle] of [...notifyHandles]) {
      if (keepNotify.has(id)) continue
      notifyHandles.delete(id)
      suppressedCloseIds.add(id)
      handle.close()
    }
    syncDesktopWindow(hasDesktop)
  } finally {
    reconciling = false
  }
}

/**
 * 安装呈现监听（主窗口运行时调用一次，幂等）。
 *
 * 触发点：队列变化、当前会话切换（居中弹窗接管时撤卡片）、窗口可见性/焦点变化。
 */
export function installSessionNoticePresenter(): void {
  if (installed) return
  installed = true
  const windowVisible = useWindowVisible()
  watch([sessionNotices, viewedTaskId, windowVisible], () => reconcile())
  window.addEventListener('focus', reconcile)
  window.addEventListener('blur', reconcile)
  document.addEventListener('visibilitychange', reconcile)
  reconcile()
}

function sessionTitle(session: OmpSession, _taskId: string): string {
  const mapped = desktopActivitySessionTitle(session.tabId)
  return mapped || i18n.global.t('omp.sessionNoticeUntitled')
}

function requestKind(request: OmpUiRequest): 'approval' | 'choice' {
  if (request.approval === true) return 'approval'
  // 老版 omp 的审批帧不带 approval 标记：正文有 `Allow tool:` 即审批
  const head = `${request.title}\n${request.message}`.slice(0, 400)
  return /^\s*(Allow|Approve)\s+tool\s*[:：]/im.test(head) ? 'approval' : 'choice'
}

function truncate(text: string, max: number): string {
  const chars = Array.from(text.trim().replace(/\s+/g, ' '))
  return chars.length > max ? `${chars.slice(0, max).join('')}…` : chars.join('')
}

function detailOf(request: OmpUiRequest): string {
  if (request.kind === 'ask' || request.kind === 'form') {
    const first = request.questions?.[0]
    return truncate(first?.question || first?.header || request.title || '', 48)
  }
  const title = request.title && request.title !== 'OMP' ? request.title : ''
  return truncate(title || request.message || '', 48)
}

/** 阻塞类在窗口不可见时补声音与任务栏闪烁（不受「完成提醒」开关约束，全局节流） */
function alertUnseen(): void {
  if (!isTauriRuntime() || isMainWindowForeground()) return
  const now = Date.now()
  if (!shouldAlertUnseen(now, lastAlertAt)) return
  lastAlertAt = now
  void alertUnseenWindow().catch(() => undefined)
}

/**
 * rpc-client 在 extension_ui_request 帧归并后调用。
 *
 * 延迟 800ms 再看请求是否还在队列里：完全访问档会在帧入口自动应答 ask/form，
 * 工具审批也按对话模式自动放行——立即提醒会闪一下卡片。
 */
export function reportUiRequestFrame(session: OmpSession, frame: RawFrame): void {
  const method = typeof frame.method === 'string' ? frame.method : ''
  if (!method || method === 'notify' || method === 'open_url') return
  const requestId =
    typeof frame.id === 'string' ? frame.id : typeof frame.requestId === 'string' ? frame.requestId : ''
  if (!requestId) return
  setTimeout(() => {
    if (session.isDisposed) return
    const request = session.state.uiRequests.find((item) => item.id === requestId)
    if (!request) return
    if (request.kind === 'notify' || request.kind === 'open_url' || request.kind === 'unknown') return
    const taskId = taskIdOfTab(session.tabId)
    if (!taskId) return
    const kind = requestKind(request)
    pushSessionNotice({
      id: `${kind}:${taskId}:${request.id}`,
      taskId,
      tabId: session.tabId,
      title: sessionTitle(session, taskId),
      kind,
      detail: detailOf(request),
      createdAt: Date.now(),
    })
    alertUnseen()
  }, UI_REQUEST_NOTICE_DELAY_MS)
}

/**
 * 会话内后台工作流的 run 进入终态时提醒一次（rpc-client 在观察到
 * running → 终态时调用；历史重放不会走到这里）。
 *
 * 后台工作流不占主回合，主回合的完成提醒早就响过，所以需要独立一条；
 * 同 run 用稳定 id（`workflow:<taskId>:<runId>`）合并，重复调用只保留一条。
 * 与回合完成提醒同受「完成提醒」开关约束。
 */
export function reportWorkflowTerminal(session: OmpSession, run: WorkflowRunProgress): void {
  const taskId = taskIdOfTab(session.tabId)
  if (!taskId) return
  let enabled = false
  try {
    enabled = useOmpSettingsStore().doneNoticeEnabled
  } catch {
    enabled = false
  }
  if (!enabled) return
  const name = run.name || run.runId
  const failed = run.status === 'failed'
  let outcomeKey = 'omp.workflowNoticeCompleted'
  if (run.status === 'failed') outcomeKey = 'omp.workflowNoticeFailed'
  else if (run.status === 'aborted') outcomeKey = 'omp.workflowNoticeAborted'
  const outcome = i18n.global.t(outcomeKey, { name })
  const reason = truncate(run.error || run.resultPreview || '', 100)
  pushSessionNotice({
    id: `workflow:${taskId}:${run.runId}`,
    taskId,
    tabId: session.tabId,
    title: sessionTitle(session, taskId),
    kind: failed ? 'failed' : 'done',
    detail: reason ? `${outcome} · ${reason}` : outcome,
    createdAt: Date.now(),
  })
}

/**
 * 挂到会话上（须在 attachDoneNotice 之后）：回合终态生成完成/失败提醒，并检查
 * 计划是否停在待确认。阻塞类不受「完成提醒」开关控制。
 */
export function attachSessionNotice(session: OmpSession): void {
  const prevTurnEnd = session.onTurnEnd
  session.onTurnEnd = (failed: boolean, terminal?: boolean) => {
    prevTurnEnd?.(failed, terminal)
    if (terminal === false) return
    const taskId = taskIdOfTab(session.tabId)
    if (!taskId) return
    const now = Date.now()
    const title = sessionTitle(session, taskId)
    if (isPlanAwaitingConfirm(session, taskId)) {
      pushSessionNotice({
        id: `plan:${taskId}`,
        taskId,
        tabId: session.tabId,
        title,
        kind: 'plan',
        detail: '',
        createdAt: now,
      })
    }
    let enabled = false
    try {
      enabled = useOmpSettingsStore().doneNoticeEnabled
    } catch {
      enabled = false
    }
    if (!enabled) return
    const kind: SessionNoticeKind = failed ? 'failed' : 'done'
    pushSessionNotice({
      id: `${kind}:${taskId}:${now}`,
      taskId,
      tabId: session.tabId,
      title,
      kind,
      detail: '',
      createdAt: now,
    })
  }
}
