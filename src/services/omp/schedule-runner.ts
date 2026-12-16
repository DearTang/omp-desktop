/**
 * 定时任务执行引擎：分钟级扫描到期任务，在归属项目下起一个 omp 会话执行内容。
 *
 * - 到期判定：anchor = max(lastFiredAt, now - 90s)，nextCronRun(anchor) <= now 则触发。
 *   锚点用触发点本身更新，所以应用关闭期间错过的周期**不补跑**（下次到点再触发）；
 *   90 秒迟到窗口只兜 tick（30s）抖动，不是补跑机制。
 * - 执行会话注册进 session-registry 并绑定 sessionId：侧栏显示运行状态，
 *   用户点开时工作台复用同一进程（workbench 路由 watch 的复用分支），不会双进程。
 * - 回合结束 = onTurnEnd（agent_end）；进程退出 / 被用户接管后关闭 = 失败兜底轮询。
 */
import { i18n } from '@/languages'
import { notify } from '@/components/MyUI'
import { CHAT_MODE_APPROVAL_TIER, CHAT_MODE_META, normalizeChatMode, pendingModeDirectiveKeys } from '@/config/ompPrompts'
import { askToolAppendPrompt, challengeGateAppendPrompt, communicationAppendPrompt, outputLanguageAppendPrompt, richBlocksAppendPrompt, sessionInjectSoftLimit, verificationLoopAppendPrompt } from '@/config/ompSettings'
import { composePersonaPrompt } from '@/stores/modules/omp-personas'
import { useOmpSettingsStore } from '@/stores/modules/omp-settings'
import { useOmpProjectsStore } from '@/stores/modules/omp-projects'
import { isScheduleDue, useOmpSchedulesStore, type ScheduleTask } from '@/stores/modules/omp-schedules'
import { parseCron, nextCronRun } from './cron'
import { logError, logInfo } from '@/services/logger'
import { listenChannel } from '@/api/omp/bridge'
import { OmpSession } from './rpc-client'
import { bindTaskSession, registerSession } from './session-registry'
import { isSelectorProviderDisabled } from '@/config/ompProviders'

/** 该选择器能否作为会话模型下发（空 / 裸 id 都算可用）；被禁用供应商名下不下发 */
function usableScheduleModel(selector: string, disabled: ReadonlyArray<string>): string | undefined {
  const trimmed = selector.trim()
  if (!trimmed) return undefined
  return isSelectorProviderDisabled(trimmed, disabled) ? undefined : trimmed
}

/** 扫描间隔（与 auto-switch 引擎同档：30s 足够分钟粒度，还兜得住一次丢拍） */
const TICK_MS = 30_000
/** 退出兜底轮询间隔 */
const EXIT_POLL_MS = 2_000

const engine = { started: false, timer: null as ReturnType<typeof setInterval> | null }
/** scheduleId → 执行中的 promise（防同任务重入） */
const running = new Map<string, Promise<void>>()
/** 拼装实际发送的消息：模式指令 + 正文 + 附件清单（对齐 composer-extras.buildMessage） */
function buildScheduleMessage(task: ScheduleTask, session: OmpSession): string {
  const settings = useOmpSettingsStore()
  const { t } = i18n.global
  const parts: string[] = []
  const mode = normalizeChatMode(session.chatMode ?? task.mode)
  const smart = settings.smartPlanEnabled && mode !== 'plan'
  const pending = pendingModeDirectiveKeys(mode, smart, {
    signature: session.modeSignature,
    sent: session.modeDirectiveSent,
  })
  for (const key of pending.keys) {
    parts.push(key === 'omp.smartPlanDirective' ? t(key, { mode: t(CHAT_MODE_META[mode].labelKey) }) : t(key))
  }
  // 一次性回合，记账直接写会话：发送失败整个 run 已是失败，无「下次发送」需要重拼
  session.modeSignature = pending.signature
  session.modeDirectiveSent = pending.sent
  parts.push(task.prompt)
  if (task.attachments.length) {
    parts.push(`${t('omp.attachLabel')}\n${task.attachments.map((path) => `- ${path}`).join('\n')}`)
  }
  return parts.join('\n\n')
}

/** 等回合结束：onTurnEnd 为主；进程退出 / 被用户接管后 dispose 则轮询兜底判失败 */
function waitTurnEnd(session: OmpSession): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    let settled = false
    const finish = (failed: boolean) => {
      if (settled) return
      settled = true
      clearInterval(poller)
      resolve(failed)
    }
    session.onTurnEnd = (failed) => finish(failed)
    session.onExit = () => finish(true)
    const poller = setInterval(() => {
      if (session.isDisposed || session.state.status.exited) finish(true)
    }, EXIT_POLL_MS)
  })
}

/** 等 omp 会话文件 id 就位（对齐 workbench adoptSessionFileId：最多补拉 3 次） */
async function waitSessionId(session: OmpSession): Promise<string> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (session.state.status.sessionId) return session.state.status.sessionId
    await session.refreshState().catch(() => undefined)
  }
  return session.state.status.sessionId || ''
}

async function executeSchedule(task: ScheduleTask, trigger: 'cron' | 'manual'): Promise<void> {
  const store = useOmpSchedulesStore()
  const settings = useOmpSettingsStore()
  const projects = useOmpProjectsStore()
  const { t } = i18n.global
  const run = store.startRun(task.id, trigger)
  const session = new OmpSession(`sched-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`)
  session.chatMode = normalizeChatMode(task.mode)

  const failRun = (error: unknown) => {
    const message = error instanceof Error ? error.message : String(error)
    store.finishRun(run.id, 'failed', message)
    notify({
      title: t('omp.schedNotifyFailed', { name: task.name }),
      message,
      type: 'error',
    })
    logError('schedule', `定时任务执行失败：${task.name}`, { operation: 'task_run', schedule: task.id, message })
  }

  try {
    // 注入合成与工作台新会话同源（工作台多两段：会话记忆与护栏，定时任务没有）。
    // 分段带名：各段长度落日志，超软上限时一眼看出是哪段撑的（与工作台同格式）。
    // 无人值守不进 toast，但超软上限要留痕：否则任务人格越堆越长没人知道。
    const injectSegments: Array<[string, string]> = [
      ['outputLanguage', outputLanguageAppendPrompt(settings.outputLanguage)],
      ['askTool', askToolAppendPrompt(settings.outputLanguage)],
      ['challengeGate', challengeGateAppendPrompt(settings.outputLanguage)],
      ['verificationLoop', verificationLoopAppendPrompt(settings.outputLanguage)],
      ['communication', communicationAppendPrompt(settings.outputLanguage)],
      ['richBlocks', richBlocksAppendPrompt(settings.outputLanguage)],
      // 人格（角色覆盖）：与工作台新会话共用同一份合成逻辑
      ['persona', composePersonaPrompt(settings.outputLanguage)],
    ]
    const injectText = injectSegments.map(([, text]) => text).filter(Boolean).join(' ')
    logInfo('schedule', '定时任务注入分段长度', {
      schedule: task.id,
      total: injectText.length,
      segments: injectSegments
        .filter(([, text]) => text)
        .map(([name, text]) => `${name}:${text.length}`)
        .join(' '),
    })
    const injectLimit = sessionInjectSoftLimit(injectText.length)
    if (injectLimit) {
      logInfo('schedule', `定时任务注入超过建议上限 ${injectLimit.total} 字符（上限 ${injectLimit.limit}）`, { schedule: task.id })
    }
    await session.start({
      cwd: task.cwd,
      // 被禁用供应商名下的模型不下发：任务里存的固定模型可能指着已禁用的那家，
      // 传下去就是无人值守的一次必然失败。不传时 omp 用默认模型，任务照常跑。
      model: usableScheduleModel(task.model || settings.resolvedModel, settings.disabledProviders),
      thinking: task.thinking || settings.defaultThinking || undefined,
      approvalMode: CHAT_MODE_APPROVAL_TIER[normalizeChatMode(task.mode)],
      appendSystemPrompt: injectText,
    })
    registerSession(session)
    const sessionId = await waitSessionId(session)
    if (sessionId) {
      bindTaskSession(sessionId, session.tabId)
      store.setRunSession(run.id, sessionId)
      // 会话名 = 任务标题：侧栏（GUI 覆盖名）与会话文件（omp set_session_name）双写
      projects.setSessionName(sessionId, task.name)
      await session.renameSession(task.name).catch(() => undefined)
    }
    const failed = await (async () => {
      const turnEnd = waitTurnEnd(session)
      await session.prompt(buildScheduleMessage(task, session))
      return turnEnd
    })()
    store.finishRun(run.id, failed ? 'failed' : 'succeeded')
    if (failed) {
      notify({
        title: t('omp.schedNotifyFailed', { name: task.name }),
        message: session.state.status.lastErrorText || t('omp.schedTurnFailedHint'),
        type: 'error',
      })
    } else {
      notify({ title: t('omp.schedNotifyDone', { name: task.name }), type: 'success' })
    }
    logInfo('schedule', `定时任务回合结束：${task.name}`, { schedule: task.id, failed })
    // 释放进程（transcript 快照留在注册表）：会话文件已在磁盘，侧栏可恢复回看
    session.dispose()
  } catch (error) {
    failRun(error)
    session.dispose()
  } finally {
    running.delete(task.id)
  }
}
/** 到期扫描：命中即触发（防同任务重入） */
function fireDueSchedules(): void {
  const store = useOmpSchedulesStore()
  const now = Date.now()
  for (const task of store.tasks) {
    if (running.has(task.id) || !isScheduleDue(task, now)) continue
    // 先推进锚点再异步执行：执行耗时期间下一轮 tick 不会重复判定同一触发点
    store.markFired(task.id, now)
    running.set(
      task.id,
      executeSchedule(task, 'cron').catch(() => undefined),
    )
  }
}

/** 手动「立即执行」（管理界面按钮）：重入时记一条 skipped 而不是静默不动 */
export function runScheduleNow(task: ScheduleTask): void {
  const { t } = i18n.global
  if (running.has(task.id)) {
    const store = useOmpSchedulesStore()
    const run = store.startRun(task.id, 'manual')
    store.finishRun(run.id, 'skipped', t('omp.schedSkipRunning'))
    return
  }
  running.set(
    task.id,
    executeSchedule(task, 'manual').catch(() => undefined),
  )
}
/** 启动引擎（幂等）：收尾上次中断的记录 + 立即扫描 + 周期扫描 */
let runRequestUnsubscribe: (() => void) | null = null
let runRequestPending = false

export function startScheduleEngine(): void {
  if (engine.started) return
  engine.started = true
  if (!runRequestUnsubscribe && !runRequestPending) {
    runRequestPending = true
    void listenChannel('app-control-schedule-run', (payload) => {
      const id = typeof payload.scheduleId === 'string' ? payload.scheduleId : ''
      const task = useOmpSchedulesStore().tasks.find((item) => item.id === id)
      if (task) runScheduleNow(task)
    })
      .then((off) => {
        runRequestPending = false
        if (engine.started) runRequestUnsubscribe = off
        else off()
      })
      .catch(() => {
        runRequestPending = false
      })
  }
  const store = useOmpSchedulesStore()
  store.settleInterruptedRuns(i18n.global.t('omp.schedInterrupted'))
  fireDueSchedules()
  engine.timer = setInterval(fireDueSchedules, TICK_MS)
}

export function stopScheduleEngine(): void {
  if (engine.timer !== null) {
    clearInterval(engine.timer)
    engine.timer = null
  }
  runRequestUnsubscribe?.()
  runRequestUnsubscribe = null
  engine.started = false
}
