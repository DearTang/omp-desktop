import { computed, onActivated, onBeforeUnmount, onDeactivated, onMounted, ref, watch, type Ref } from 'vue'
import type { useRoute, useRouter } from 'vue-router'
import { toast } from '@/components/MyUI'
import { canInvokeCommands, isTauriRuntime, listenChannel } from '@/api/omp/bridge'
import { REMOTE_SESSION_STARTED_EVENT } from '@/services/omp/remote-mirror'
import { pickFolder, setMcpSessionOverride, setSessionMcpOverlay } from '@/api/omp/commands'
import type { SessionMeta } from '@/api/omp/types'
import type { useOmpSettingsStore } from '@/stores/modules/omp-settings'
import { projectNameOf, useOmpTasksStore } from '@/stores/modules/omp-tasks'
import { useOmpAutoswitchStore } from '@/stores/modules/omp-autoswitch'
import { useOmpProjectsStore } from '@/stores/modules/omp-projects'
import { useOmpTerminalStore } from '@/stores/modules/omp-terminal'
import { projectConfigPathOf, sameWorkspacePath } from '@/services/omp/worktree-owners'
import {
  askToolAppendPrompt,
  challengeGateAppendPrompt,
  communicationAppendPrompt,
  outputLanguageAppendPrompt,
  resolveSubagentModelOverrides,
  richBlocksAppendPrompt,
  sessionInjectSoftLimit,
  verificationLoopAppendPrompt,
} from '@/config/ompSettings'
import { composePersonaPromptFor, resolveSessionPersona, rekeySessionPersona, setSessionPersona } from '@/stores/modules/omp-personas'
import { CHAT_MODE_APPROVAL_TIER, normalizeChatMode } from '@/config/ompPrompts'
import { OmpSession } from '@/services/omp/rpc-client'
import { HermesSession } from '@/services/hermes/session'
import { classifyOmpExit, fallbackExitDetail, pickRetryModel, pickSessionFallback, restoreFailedModel, type SessionFallbackKind } from '@/services/omp/session-exit-reason'
import { sessionSpawnModelArgs, usableRecordedModel } from '@/services/omp/session-start-args'
import { catalogToModelInfos } from '@/services/omp/model-catalog'
import { thinkingModelBySelector } from '@/services/omp/thinking-levels'
import { isLeanSkippedInjection, resolveLeanSessionArgs, type LeanSessionArgs } from '@/services/omp/session-lean'
import { useOmpSessionFlagsStore } from '@/stores/modules/omp-session-flags'
import { useMcpDefaultSet } from '@/composables/useMcpDefaultSet'
import { discardSessionMcpOverrides, resolveSessionMcpAllowed, sessionUnlistedMcpServers, setSessionMcpAllowed } from '@/services/omp/session-mcp-overrides'
import { clearMcpApplyPending, markMcpApplyPending, pendingMcpApply } from '@/services/omp/mcp-pending'
import { guardInjectionFor } from './guard-injection'
import { planResumeNote, readStoredPlan } from '@/services/omp/plan-store'
import { AUTO_TITLE_LENGTH, nameSessionTitle } from '@/services/omp/session-namer'
import { stdinDisconnectNotice } from '@/services/omp/omp-compat'
import type { useOmpHealth } from '@/composables/useOmpHealth'
import { fetchLiveMcpReloadMinVersion, isLiveMcpReloadSupported } from '@/services/omp/recommended-version'
import { compareVersions } from '@/services/omp/omp-version'
import { OMP_CLEAR_CONTEXT_MIN_VERSION, OMP_RELOAD_MIN_VERSION } from '@/config/ompInstall'
import { onConfigRefreshRequested } from '@/services/omp/config-refresh'
import { acknowledgeTaskFailure, allSessions, bindTaskSession, claimSessionStart, dropTaskBinding, finishSessionStart, getRenderSession, getSession, getTaskSession, isSessionBusy, isSessionFileLive, killTaskSession, markSessionPlansViewed, registerSession, rekeySessionKeepAlive, removeSession, setUiCarrierPreferred, setViewedTaskId, takeStashedTodos } from '@/services/omp/session-registry'
import { formatDateTime, formatNumber } from '@/utils/format'
import { composerStateKey, discardComposerState } from './composer-extras'
import { discardSessionUi } from './session-ui-state'
import { discardTranscriptCollapse } from '@/services/omp/transcript-collapse'
import { claimPendingJump } from './pending-jump'
import { discardTempPrompts } from './temp-prompts'
import { useOmpQueueStore } from '@/stores/modules/omp-queue'
import { startAutoCompact, stopAutoCompact } from '@/composables/useAutoCompact'
import { attachAutoRetry } from '@/services/omp/auto-retry'
import { attachEmptyTurnResume } from '@/services/omp/empty-turn'
import { attachDoneNotice } from '@/services/omp/done-notice'
import { attachSessionNotice } from '@/services/omp/session-notice'
import { forgetDesktopActivitySession, setDesktopActivitySession } from '@/services/omp/desktop-activity'
import { attachRunLog, failedRunRecords, INTERRUPTED_REASON, reconcileOnStart, reconcileUnfinishedSessions, rekeyRunLog } from '@/services/omp/session-run-log'
import { SessionRecovery, awaitTurnStart, type RecoveryRequest } from '@/services/omp/session-recovery'
import { claimPendingSessionMemories, rekeySessionMemories, sessionMemoryPromptFor } from '@/services/omp/session-memories'
import { logError, logInfo, logWarn } from '@/services/logger'
import type { RemoteHost } from '@/services/omp/remote-dev'
import { stripRemoteErrorCode } from '@/services/omp/remote-dev'
import type { AbnormalSessionItem } from './AbnormalSessionsDialog.vue'
import { isTemporaryTaskId } from './use-workbench-welcome'
import type { CreateSessionOptions, CreatedSession, OpenTask } from './workbench-types'

export type WorkbenchSessions = ReturnType<typeof buildWorkbenchSessions>

/** 重开/自动恢复共用的会话启动参数：任何一处漏字段都会让用户设置静默丢失。 */
export function restartOptionsForTask(
  task: OpenTask,
  sessionId: string,
  restoreInterrupted?: boolean,
): CreateSessionOptions {
  // 临时占位 id（new-<ts>-<seq>）在 omp 磁盘上并不存在：不能作为 --resume 下发，否则启动 7s 后必报 Session not found
  const resumeId = isTemporaryTaskId(sessionId) ? undefined : sessionId
  return {
    taskId: sessionId,
    title: task.title,
    ...(resumeId ? { resumeId } : {}),
    workspace: task.workspace,
    maxCost: task.maxCost,
    ...(task.lean ? { lean: true } : {}),
    remoteHostId: task.remoteHostId,
    backend: task.backend,
    remoteWorkspace: task.remoteWorkspace,
    ...(restoreInterrupted === undefined ? {} : { restoreInterrupted }),
  }
}

export interface SessionOptions {
  route: ReturnType<typeof useRoute>
  router: ReturnType<typeof useRouter>
  settings: ReturnType<typeof useOmpSettingsStore>
  health: ReturnType<typeof useOmpHealth>
  tasksStore: ReturnType<typeof useOmpTasksStore>
  projectsStore: ReturnType<typeof useOmpProjectsStore>
  terminalStore: ReturnType<typeof useOmpTerminalStore>
  locale: Ref<string>
  t: ReturnType<typeof import('@/composables/useLocale').useLocale>['t']
  getRemoteHosts: () => RemoteHost[]
  getWelcomeRemote: () => boolean
  getRemoteWorkspace: () => string
  openRemoteFileTree: (task: OpenTask) => void
  onTaskClosed: (task: OpenTask) => void
  onTaskRestarted: (tabId: string) => void
  ensureWelcomeModelsFresh: () => void
}

function buildWorkbenchSessions(options: SessionOptions) {
  const { route, router, settings, health, tasksStore, projectsStore, terminalStore, locale, t, getRemoteHosts, getWelcomeRemote, getRemoteWorkspace, openRemoteFileTree, onTaskClosed, onTaskRestarted, ensureWelcomeModelsFresh } = options
  const memoryLabel = computed(() => t('omp.sessionMemoryInjectLabel'))
  const guardLabel = computed(() => t('omp.sessionGuardInjectLabel'))
  const mcpDefaultSet = useMcpDefaultSet()
  /** 当前存活标签的费用上限；仅内存保存，关闭/重开应用后不继承。 */
  const taskMaxCosts = new Map<string, number | undefined>()
  const mcpLiveReload = ref(false)
  const previewMode = !canInvokeCommands()
  const clearContextSupported = computed(() => previewMode || compareVersions(health.current.value, OMP_CLEAR_CONTEXT_MIN_VERSION) >= 0)
  let envGuideShown = false
  const recoveringTasks = new Set<string>()
  const recoveryAttempts = new Map<string, number>()
  const openTasks = ref<OpenTask[]>([])
  const activeTaskId = computed(() => String(route.query.task ?? ''))
  const activeTask = computed(() => openTasks.value.find((task) => task.taskId === activeTaskId.value) ?? null)
  const activeSession = computed<OmpSession | null>(() => {
    const task = activeTask.value
    if (!task) return null
    if (task.connectionLost) return getSession(task.tabId) ?? null
    return getRenderSession(task.tabId) ?? null
  })

  watch(
    [activeSession, activeTaskId],
    ([session, taskId]) => {
      setUiCarrierPreferred(session)
      // 会话提醒据此判定「用户已在对应会话界面」：有任务时才算出正在看，切走/关闭后清空
      setViewedTaskId(session ? taskId || null : null)
      if (taskId) markSessionPlansViewed(taskId)
      if (taskId) acknowledgeTaskFailure(taskId)
    },
    { immediate: true },
  )

  watch(
    () => activeSession.value?.state.status.sessionId,
    (sessionId) => {
      const task = activeTask.value
      const session = activeSession.value
      if (!sessionId || !task || session?.tabId !== task.tabId || task.taskId === sessionId) return
      void adoptSessionFileId(session, task, task.taskId).catch(() => undefined)
    },
  )

  function onSessionSwitched(): void {
    const task = activeTask.value
    const session = activeSession.value
    if (!task || !session) return
    void adoptSessionFileId(session, task, task.taskId).catch(() => undefined)
  }

  async function openHistoryTask(meta: SessionMeta): Promise<void> {
    const existing = openTasks.value.find((task) => task.taskId === meta.id)
    if (existing) {
      logInfo('session', '切换已打开的历史会话', { taskId: meta.id, tabId: existing.tabId })
      void router.push({ path: '/workbench', query: { task: meta.id, cwd: meta.cwd, t: String(Date.now()) } })
      return
    }
    try {
      const { session } = await createSession({
        taskId: meta.id,
        title: meta.title || t('omp.unnamedSession'),
        resumeId: meta.id,
        workspace: meta.cwd || settings.activeWorkspace,
      })
      // 复用已有 runtime 时，openTask 可能已迁到 resume fork 后的文件 id。
      const routeTaskId = session.state.status.sessionId || meta.id
      logInfo('session', '打开历史会话', { taskId: routeTaskId, cwd: meta.cwd, title: meta.title || undefined })
      void router.push({ path: '/workbench', query: { task: routeTaskId, cwd: meta.cwd, t: String(Date.now()) } })
    } catch (error) {
      startFailedToast(error)
      return
    }
  }

/**
 * 护栏 → 注入文本与 spawn 入参。
 *
 * 护栏路径同时进两处：提示词（让模型事先知道边界，多数拦截因此不会发生）
 * 与 `guardPaths`（omp 进程内的扩展，真拦）。拦截是兜底而非常态。
 *
 * 两侧由 `guard-injection.ts` 一次算出：允许列表只有一份来源，
 * 不会出现「提示词说能改、实际被拦」这种两边判据漂移。
 */
function sessionGuardPromptFor(sessionId: string, projectPath: string): string {
  return guardInjectionFor(sessionId, projectPath, guardLabel.value).prompt
}

/** 护栏允许列表的 spawn 入参（JSON）；没有护栏时给 undefined，Rust 就不挂扩展 */
function guardSpawnArg(sessionId: string, projectPath: string): string | undefined {
  return guardInjectionFor(sessionId, projectPath, guardLabel.value).spawnArg
}


/**
 * 最近打开的会话 id（仅本会话内存）。
 * 用途：从设置页返回、或任何不带 task query 的 /workbench 跳转时，把当前任务恢复回来 ——
 * 会话还在后台好好跑着，不该因为「去设置看一眼再回来」就变回欢迎页。
 */
const lastTaskId = ref('')
watch(
  activeTaskId,
  (taskId) => {
    if (taskId && taskId !== 'new') lastTaskId.value = taskId
  },
  { immediate: true },
)

/** keep-alive 重新激活：没有指定 task 时回到最近打开的会话（欢迎态 / 新建任务不受影响） */
onActivated(() => {
  refreshPendingTasks()
  // 失活期间清掉了「正在看」标记：回到工作台时按当前打开任务恢复（会话提醒据此判当前会话）
  setViewedTaskId(activeTaskId.value && activeTaskId.value !== 'new' ? activeTaskId.value : null)
  // 失活时被停掉的评估循环在这里恢复（start 幂等，重复调用不会起第二个定时器）
  startAutoCompact()
  // 排队表可能跨组件销毁存活（模块级状态）：恢复时补起轮询，否则这些改动再没人应用
  if (Object.keys(pendingMcpApply.value).length > 0) ensureMcpPendingTimer()
  // 从设置页（模型管理）回来：目录可能刚被改过，按 TTL 判定补拉一次
  ensureWelcomeModelsFresh()
  const taskId = lastTaskId.value
  if (activeTaskId.value || !taskId) return
  if (!openTasks.value.some((task) => task.taskId === taskId)) return
  void router.replace({ path: '/workbench', query: { task: taskId } })
})

/**
 * keep-alive 失活：停掉空闲自动压缩评估循环。
 * 工作台被 AppMain 的 `<keep-alive>` 缓存，切到设置页只失活不卸载——
 * 只在 onBeforeUnmount 里停的话，最常见的「切走」路径上定时器仍在后台空转，
 * 甚至会对已经不可见的会话触发 compact。
 */
onDeactivated(() => {
  // 工作台不可见（切到设置页等）：不再算「正在看该会话」，否则该会话的提醒会被误清
  setViewedTaskId(null)
  stopAutoCompact()
  // 排队项保留在模块级 pending 表里；只停后台轮询，重新激活时再按表现恢复。
  stopMcpPendingTimer()
  stopTasksRefreshTimers(true)
})

let unlistenMirror: (() => void) | null = null
let disposed = false

/** 设置保存后的自动应用：只有 omp 19.7.1+ 认 `/reload`，旧版本保持「下次会话生效」 */
const refreshSupported = computed(() => compareVersions(health.current.value, OMP_RELOAD_MIN_VERSION) >= 0)
let unsubscribeConfigRefresh: (() => void) | null = null

/**
 * 设置页刚保存了 omp 配置：让空闲的本地 omp 会话立即应用挂起的变更。
 *
 * omp 19.7.0 起会话中途改提示词 / 工具 / MCP / 技能 / 指令文件会挂起到下一次上下文刷新
 * （保住热的 prompt 缓存），`/reload` 让它立即生效；没有挂起变更时是空操作，不会白破缓存。
 * 忙碌会话跳过——命令会排到本轮结束后才执行，用户会以为没生效；远端与镜像会话的
 * 命令归属在发起端，这里不下发。
 */
async function applyHeldConfig(): Promise<void> {
  if (!refreshSupported.value) return
  let applied = 0
  let busy = 0
  let failed = 0
  for (const task of openTasks.value) {
    const session = getSession(task.tabId)
    if (!session || session.isDisposed || session.mirrored || session.remoteHostId || session.backend !== 'omp') continue
    // 上一轮失败、正等自动重试的会话也跳过：发命令等于「用户接管」，会撤销等待中的重试
    if (isSessionBusy(session) || session.state.status.lastRunFailed) {
      busy += 1
      continue
    }
    try {
      await session.prompt('/reload', 'followUp', undefined, true)
      applied += 1
    } catch (error) {
      failed += 1
      logWarn('session', '应用新设置失败', {
        tabId: session.tabId,
        message: error instanceof Error ? error.message : String(error),
      })
    }
  }
  const parts: string[] = []
  if (applied) parts.push(t('omp.configRefreshApplied', { applied }))
  if (busy) parts.push(t('omp.configRefreshDeferred', { busy }))
  if (failed) parts.push(t('omp.configRefreshFailed', { failed }))
  if (parts.length) toast(parts.join(' '), { type: failed ? 'warning' : 'success' })
}

onMounted(() => {
  unsubscribeConfigRefresh = onConfigRefreshRequested(() => {
    void applyHeldConfig()
  })
  startAutoCompact()
  void (async () => {
    try {
      const unlisten = await listenChannel(REMOTE_SESSION_STARTED_EVENT, (payload) => {
        const tabId = String(payload.tabId ?? '')
        const taskId = String(payload.taskId ?? '') || tabId
        if (!tabId || openTasks.value.some((task) => task.tabId === tabId)) return
        openTasks.value.push({
          taskId,
          tabId,
          title: String(payload.title ?? '') || t('omp.unnamedSession'),
          workspace: String(payload.workspace ?? ''),
          ready: true,
          pendingTitle: false,
          pendingUnnamedTitle: true,
        })
      })
      if (disposed) unlisten?.()
      else unlistenMirror = unlisten ?? null
    } catch {
      // 远程镜像通道不可用时不阻断本地工作台
    }
  })()
})

onBeforeUnmount(() => {
  disposed = true
  setViewedTaskId(null)
  unlistenMirror?.()
  unlistenMirror = null
  unsubscribeConfigRefresh?.()
  unsubscribeConfigRefresh = null
  stopAutoCompact()
  stopMcpPendingTimer()
  stopTasksRefreshTimers()
})


/** 新会话默认名称：「新会话 + 时间戳」 */
function defaultSessionTitle(): string {
  return `${t('omp.newSession')} ${formatDateTime(Date.now())}`
}

/** 会话名截取（兜底）：折叠空白后取前 AUTO_TITLE_LENGTH 个字 */
function titleFromText(text: string): string {
  return Array.from(text.replace(/\s+/g, ' ').trim()).slice(0, AUTO_TITLE_LENGTH).join('')
}

/**
 * 首条用户消息后：把「新会话 + 时间戳」替换为按内容生成的标题。
 * 优先让模型总结成 ≤AUTO_TITLE_LENGTH 字标题（概括用户意图），
 * 总结失败/超时时回落到截取正文前 AUTO_TITLE_LENGTH 字。
 */
async function autoNameSession(session: OmpSession | null, _taskId: string, rawText: string) {
  // 斜杠命令不是任务内容：保留待命名状态，等真正的首条消息再命名
  if (rawText.trimStart().startsWith('/') || !session) return
  // 按 tabId 找任务条目：新建会话的 taskId 会迁成会话文件 id（adoptSessionFileId），按旧 id 找会落空
  const task = openTasks.value.find((item) => item.tabId === session.tabId)
  // 两类待命名：新会话（pendingTitle）与标题槽为空的历史会话（pendingUnnamedTitle）。
  // 后者是 omp 在 rpc 模式下不生成标题的兜底——用户在这个会话里发第一条消息时补上。
  if (!task || (!task.pendingTitle && !task.pendingUnnamedTitle)) return
  // 先同步认领标志位再 await：总结要起一次性 omp 会话（冷启动数秒），
  // 期间用户再发消息会重复进入本函数，两路各写一次标题互相覆盖
  task.pendingTitle = false
  task.pendingUnnamedTitle = false
  const summarized = session.backend === 'omp' && !session.remoteHostId
    ? await nameSessionTitle(rawText, {
        cwd: task.workspace,
        model: settings.resolvedModel,
      }).catch(() => '')
    : ''
  const title = summarized || titleFromText(rawText)
  if (!title) return
  const boundTabId = session.tabId
  task.title = title
  let sessionId = session.state.status.sessionId
  if (!sessionId) {
    await session.refreshState().catch(() => undefined)
    sessionId = session.state.status.sessionId
  }
  // refreshState 期间任务可能已被关闭/替换；旧回调不能再写侧栏或当前会话。
  if (openTasks.value.find((item) => item.tabId === boundTabId) !== task) return
  setDesktopActivitySession(boundTabId, title)
  // 侧栏按会话文件 id 显示名称覆盖；omp 侧同步写回会话文件
  projectsStore.setSessionName(sessionId || task.taskId, title)
  await session.renameSession(title).catch(() => undefined)
}

/**
 * 侧栏延迟刷新：omp 子进程启动后约 3s 才落会话文件（文件头含标题行），
 * 过早扫描读不到；按 1.5s / 4s / 8s / 15s 四段补刷兜住冷启动与慢盘
 * （扫描走索引缓存，代价极低）。
 */
const tasksRefreshTimers: number[] = []
let pendingTasksRefresh = false

function refreshPendingTasks(): void {
  if (!pendingTasksRefresh) return
  void tasksStore.loadTasks(true)
}

function stopTasksRefreshTimers(keepPending = false): void {
  for (const timer of tasksRefreshTimers) window.clearTimeout(timer)
  tasksRefreshTimers.length = 0
  if (!keepPending) pendingTasksRefresh = false
}

function refreshTasksSoon(): void {
  pendingTasksRefresh = true
  void tasksStore.loadTasks(true)
  for (const delay of [1500, 4000, 8000, 15000]) {
    const timer = window.setTimeout(() => {
      tasksRefreshTimers.splice(tasksRefreshTimers.indexOf(timer), 1)
      if (tasksRefreshTimers.length === 0) pendingTasksRefresh = false
      void tasksStore.loadTasks(true)
    }, delay)
    tasksRefreshTimers.push(timer)
  }
}

async function chooseWorkspace(): Promise<string | null> {
  const picked = await pickFolder(t('omp.pickWorkspace'))
  if (picked) settings.setActiveWorkspace(picked)
  return picked
}

async function ensureWorkspace(): Promise<string> {
  if (getWelcomeRemote()) return getRemoteWorkspace()
  if (settings.activeWorkspace) return settings.activeWorkspace
  const picked = await chooseWorkspace()
  if (picked) return picked
  throw new Error(t('omp.workspaceRequired'))
}

/** 会话启动失败提示：带上后端给的原因（工作区不存在 / omp 起不来等），避免只剩笼统文案 */
function startFailedToast(error: unknown): void {
  const raw = error instanceof Error ? error.message.trim() : ''
  let detail = stripRemoteErrorCode(raw)
  // 首次连接的 host-key 失败由远程主机面板处理：这里补一句去哪核对指纹。
  if (detail.includes('Host key verification failed')) detail += ` ${t('omp.remoteDev.hostKeyFailedHint')}`
  toast(detail ? t('omp.startFailedDetail', { detail }) : t('omp.startFailed'), { type: 'warning' })
}


/** 创建会话（新任务或恢复历史任务） */
async function createSession(options: CreateSessionOptions): Promise<CreatedSession> {
  const ownTabId = `wb-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  // 会话级精简标记：新建时由欢迎页显式传入；恢复时按持久化标记表自动解析（覆盖所有 resume 入口）。
  const leanable = !options.remoteHostId && !options.hermesMode && !options.hermesGatewayUrl
  let lean = false
  if (leanable) {
    if (options.lean === true) {
      lean = true
    } else if (options.resumeId) {
      const flags = useOmpSessionFlagsStore()
      await flags.ensureLoaded()
      lean = flags.has(options.resumeId)
    }
    if (lean) options.lean = true
  }
  const claim = options.resumeId && !options.remoteHostId && !options.hermesMode
    ? claimSessionStart(options.workspace, options.resumeId, ownTabId)
    : null
  if (claim && !claim.owned) {
    const reused = await claim.ready
    if (!reused) {
      throw new Error('该会话启动失败，请重试')
    }
    bindTaskSession(options.taskId, reused.tabId)
    const existing = openTasks.value.find((task) => task.tabId === reused.tabId)
    if (existing) {
      // 调用方随后可能用旧 sessionId 导航；先指到现有条目的真实键。
      if (String(route.query.task ?? '') === options.taskId && existing.taskId !== options.taskId) {
        void router.replace({ path: '/workbench', query: { task: existing.taskId, cwd: existing.workspace } })
      }
    } else {
      openTasks.value.push({
        taskId: options.taskId,
        tabId: reused.tabId,
        title: options.title,
        workspace: options.workspace,
        ready: true,
        pendingTitle: false,
        pendingUnnamedTitle: false,
        ...(lean ? { lean: true } : {}),
      })
    }
    return { session: reused, ready: reused.waitForInputReady() }
  }
  // 同一会话文件已有活进程时再 resume，omp 会因文件被占用 fork 出副本：远程端点开桌面
  // 正在跑的会话就是这样分叉的（侧栏多一条同名会话，两边各写各的）。
  if (options.resumeId && !options.remoteHostId && !options.hermesMode && isSessionFileLive(options.resumeId)) {
    // 本次认领的占位必须释放，否则同会话的下一次启动会一直等这个不会完成的 ready
    if (claim) finishSessionStart(claim.tabId)
    throw new Error(t('omp.sessionAlreadyRunning'))
  }
  const tabId = claim?.tabId || ownTabId
  const session = options.hermesGatewayUrl || options.hermesMode
    ? new HermesSession(tabId, { gatewayUrl: options.hermesGatewayUrl, tunnelId: options.hermesTunnelId })
    : new OmpSession(tabId)
  if (lean && session instanceof OmpSession) session.lean = true
  // 恢复会话不传 model / thinking：omp 会按会话文件的记录还原（理由见 session-start-args）
  // 唯一例外是自动切换登记的待切换模型 —— 那是用户明确要求的改写，覆盖 omp 的还原值。
  // 读取即消费（take）：会话一旦启动，omp 自己会把模型写回会话文件，无需再留记录。
  // 取过一次后写回 options，启动失败的重试路径才不会再丢掉它。
  const pendingModel =
    options.pendingModel ??
    (options.resumeId ? useOmpAutoswitchStore().takePendingModel(options.resumeId) : '')
  options.pendingModel = pendingModel
  const spawnModel = sessionSpawnModelArgs({
    resumeId: options.resumeId,
    defaultModel: settings.resolvedModel,
    // 被禁用的供应商不下发：默认模型 / 自动切换登记可能还指着它
    disabledProviders: settings.disabledProviders,
    defaultThinking: settings.defaultThinking,
    forceModel: options.forceModel || pendingModel,
    recordedModel: options.resumeId ? tasksStore.recordedModelOf(options.resumeId) : '',
    knownSelectors: settings.modelCatalog.map((item) => item.selector),
  })
  // 精简启动参数只在这一处求解：工具白名单/CLI 开关/MCP 空集/思考档同源，
  // 恢复会话也要带上前三项（思考档由 omp 按会话文件还原）。
  const leanArgs: LeanSessionArgs | null = lean
    ? resolveLeanSessionArgs(
        thinkingModelBySelector(
          catalogToModelInfos(settings.modelCatalog),
          spawnModel.model || settings.resolvedModel,
        ),
      )
    : null
  if (leanArgs && !options.resumeId) {
    if (leanArgs.thinking) spawnModel.thinking = leanArgs.thinking
    else delete spawnModel.thinking
  }
  // 新会话以设置里的默认模式起步；会话内模式下拉只改本会话（不回写默认）。
  //
  // 恢复历史会话也走这里，即：模式**不随会话还原**，一律按当前全局默认起步。
  // 这是有意为之，不要顺手加「按会话 id 记住模式」的表（2026-10-16 审计后决定）：
  //
  // - 引擎侧档位不落会话文件（resolveApprovalFromContext 每次读 tools.approvalMode），
  //   真正还原要动 pi-coding-agent：照 `model_change` 的样子写一条 mode_change 事件
  //   （sessions.rs 的 ModelChangeEvent 是现成范式）。那是引擎的活，不在本仓库。
  // - 退而求其次记在 GUI（Record<sessionId, OmpChatMode> 持久化）代价高于收益：
  //   新会话 id 要等 adoptSessionFileId 才从 new-<ts> 变成真 id，这段窗口的记录得迁移；
  //   删会话要同步清理，漏了就是脏数据；且按会话 id 的表键数无界。
  //
  // 触发条件本身也窄：会话内切模式不回写全局默认（ComposerBar 只改 session.chatMode），
  // 只有「先用完全访问跑 → 改全局默认 → 再恢复该会话」三步都做才会撞上。
  //
  // 降级结果是安全的：恢复后模式下拉显示什么，overlay 就写什么，chip 与引擎同源，
  // 不会出现「界面说 plan、引擎按 yolo 跑」。想全程放行，切一下模式即可——
  // overlay 热重载后这一步是即时的，比改动之前重启会话快得多。
  session.chatMode = normalizeChatMode(settings.chatMode)
  session.onExit = (code) => {
    const task = openTasks.value.find((item) => item.tabId === tabId)
    if (options.remoteHostId) {
      // P0 没有常驻服务：SSH 断开即中断。保留会话条目与历史供重连。
      if (task) {
        task.connectionLost = true
        task.ready = false
        tasksStore.upsertRemoteTask({
          id: task.taskId,
          title: task.title,
          cwd: task.workspace,
          file: '',
          timestamp: new Date().toISOString(),
          modified: Math.floor(Date.now() / 1000),
          remoteHostId: task.remoteHostId,
          backend: task.backend,
          remoteWorkspace: task.remoteWorkspace,
          remoteHostName: getRemoteHosts().find((host) => host.id === task.remoteHostId)?.name,
          connectionLost: true,
        })
      }
      if (task && activeTaskId.value === task.taskId) {
        toast(t('omp.remoteDev.disconnected'), { type: 'warning' })
      }
      return
    }
    // 进程没了就必须把条目从 openTasks 摘掉：activeSession 只渲染 live 会话
    // （getRenderSession），留着 exited 条目会让 activeTask 非空而 activeSession 为 null，
    // 会话态模板直接消失、用户被弹回欢迎态。exit 后要回看 transcript 的路径是侧栏
    // 重新 resume（route watcher 会重建条目），不需要它继续占位。
    openTasks.value = openTasks.value.filter((item) => item.tabId !== tabId)
    forgetDesktopActivitySession(tabId)
    if (code === null || code === 0) {
      // 当前正停在这个会话上：显式跳欢迎态，别让 onActivated 的「恢复最近会话」
      // 把一个刚退出的 taskId 又拉回来（closeTask 里同一处理）。
      // 用 task.taskId 而非 options.taskId：新建会话的 new-<ts> 可能已迁成文件 id。
      if (task && activeTaskId.value === task.taskId) {
        void router.replace({ path: '/workbench', query: { task: 'new' } })
      }
      return
    }

    const stderr = session.stderrText
    const reason = classifyOmpExit(stderr)

    // 非 0 退出必落盘：omp 的 stderr 只在 Rust 侧按 Debug 档旁路记录，
    // 不经这里就只有 toast 一条线索，关掉窗口即丢 —— 排查「启动即退」只能靠这份日志
    logError('session', `omp 会话异常退出 code=${code}`, {
      action: 'session_exit',
      tab: tabId,
      task: options.taskId,
      resume: options.resumeId || null,
      model: settings.resolvedModel || null,
      ompVersion: health.current.value || 'unknown',
      reason,
      detail: fallbackExitDetail(stderr) || null,
      stderrTail: stderr.slice(-2000) || null,
    })

    // 启动失败后的回退：三种回退各只触发一次，且**按本次打开链**记账
    // （不是 taskId：按 taskId 永久记会让同一会话第二次被打开时不再尝试回退，
    //  模型还原失败就此变成死路——实测重开 01a162e5 始终 exit 1）。
    const tried = options.fallbackTried ?? new Set<SessionFallbackKind>()
    const fallbackModel = settings.resolvedModel
    // stderr 尾部只留 64KB（rpc-client 的 slice）：尾行可能正好切在模型名中间，
    // `stepFun/step-5-prev` 与完整名形态相同、正则分不出。对照模型目录确认存在
    // 才用它——目录里没有的名字当 --model 传下去，第二次启动只会以另一种方式失败。
    //
    // 存在性判定**大小写不敏感**（撞名场景下会话文件记 `stepFun/step-5-preview`、
    // 目录里是 `stepfun/step-5-preview`，大小写不敏感匹配才算「模型还在」），
    // 命中则用目录的**真实写法**作为重试值——直接拿原样名字当 --model 会让引擎
    // 落到内置 provider 的端点上（实测 `api.stepfun.ai` 而非用户自配的
    // `api.stepfun.com/step_plan/v1`）。
    //
    // catalog 为空（尚未加载）时不否掉记录值，与旧语义一致：那时无从判断，
    // 宁可让回退试一次，也不要过早把用户推向「去设置里挑模型」。
    const knownSelectors = settings.modelCatalog.map((item) => item.selector)
    const recorded = restoreFailedModel(stderr)
    const usableRecorded = recorded ? usableRecordedModel(recorded, knownSelectors) : ''
    const fallback = pickSessionFallback({ reason, tried, fallbackModel, usableRecorded })

    // 要自动重开就不跳欢迎态：三个回退分支都会用**同一个 taskId** 重建条目
    // （openTasks 同步 push，见 createSession），而路由还停在原 taskId 上——先跳
    // task=new 的话重建后 activeTask 按新路由谁都匹配不上，用户被弹回新建任务页，
    // 而 toast 说的却是「已重新打开」（实测：模型失效回退后点开会话落到欢迎态）。
    // 判据与下面三个分支的进入条件逐字对应；都不命中（无可回退 / 已回退过仍失败）
    // 才照旧跳欢迎态，把失败原因留给 toast。
    const willRetry =
      (fallback === 'model' && !!fallbackModel) ||
      (fallback === 'session-model' && !!options.resumeId) ||
      (fallback === 'resume' && !!options.resumeId)
    if (!willRetry && task && activeTaskId.value === task.taskId) {
      void router.replace({ path: '/workbench', query: { task: 'new' } })
    }

    // 持久化的默认模型失效（omp 升级后模型名变化等）会让 omp 启动即退出：
    // 清掉它并去掉 --model 自动重试一次，会话不必跟着挂掉
    if (fallback === 'model' && fallbackModel) {
      tried.add('model')
      settings.defaultModel = ''
      settings.setActiveSelector('')
      toast(t('omp.modelFallback', { model: fallbackModel }), { type: 'warning' })
      removeSession(tabId)
      openTasks.value = openTasks.value.filter((item) => item.tabId !== tabId)
      void createSession({ ...options, fallbackTried: tried }).catch(() => undefined)
      return
    }

    // 会话记录的模型已失效（供应商/模型被删或改名）：恢复会话时不传 --model 才会遇到，
    // 此时 omp 以「Could not restore model ...」启动即退。改用当前默认模型重开一次，历史对话不丢。
    //
    // 没有默认模型可换时**不重试**：omp 抛这个错本身就说明它自己也没找到兜底
    // （内部会先尝试 fallback 并给警告，只有彻底无解才 throw），再跑一遍同样的命令
    // 只会重复失败——直接把原因说清楚，让用户去设置里挑一个模型。
    // 例外：omp 18.12.x 的 restore 路径对「配置里在、CLI 也认」的模型也会抛这个错
    // （实测 stepFun/step-5-preview：`--resume <id>` 必退，`--resume <id> --model <同款>` 正常起）。
    // 那时会话文件里记的模型名依然有效，把它从 stderr 里取回显式塞进 --model 即可绕过，
    // 不需要用户先去设置里挑模型。
    //
    // 这条路径现在只是**兜底**：`sessionSpawnModelArgs` 已在 resume 前把「记录值与目录
    // 大小写不一致」的选择器归一成 `--model`（见 createSession），撞名会话第一次启动
    // 就成功，走不到这里。走到这里的只剩模型真被删/改名——提示文案要说清这一点。
    if (fallback === 'session-model' && options.resumeId) {
      tried.add('session-model')
      // 自动切换登记过待切换模型时优先用它：那是用户明确要求的改写，
      // 而"会话记录的模型已失效"恰恰说明记录里的值不能用——pending 反而更可能是对的。
      // 两者都没有才退回全局默认；全局默认也没有时用 stderr 里报出来的那个模型
      // （omp 自己认它，见上；已按目录大小写归一，见 usableRecorded）。选择规则见 pickRetryModel。
      const retryModel = pickRetryModel({
        pendingModel: options.pendingModel,
        fallback: fallbackModel,
        recorded: usableRecorded,
      })
      toast(t('omp.sessionModelFallback', { model: retryModel }), { type: 'warning' })
      removeSession(tabId)
      openTasks.value = openTasks.value.filter((item) => item.tabId !== tabId)
      void createSession({ ...options, forceModel: retryModel, fallbackTried: tried }).catch(() => undefined)
      return
    }

    // 会话记录的模型没能还原、又没有可回退的模型：说清楚，让用户去设置里挑一个。
    // 区分两种「没有回退」：从来没得回退（缺默认模型）vs 回退过一次仍然失败
    // （换过模型了还是起不来）——后者说「缺默认模型」是把用户引向错误的修复动作。
    if (reason === 'session-model-missing' && !fallback) {
      toast(
        tried.has('session-model')
          ? t('omp.sessionModelFallbackFailed')
          : t('omp.sessionModelMissingNoFallback'),
        { type: 'error' },
      )
      return
    }

    // 历史会话已被删除/移动时 omp 启动即退出（Session "x" not found）：
    // 去掉 --resume 自动重开一次新会话，点击侧栏不再表现为启动报错
    if (fallback === 'resume' && options.resumeId) {
      tried.add('resume')
      toast(t('omp.resumeMissing'), { type: 'warning' })
      removeSession(tabId)
      openTasks.value = openTasks.value.filter((item) => item.tabId !== tabId)
      // resumeId 清空后已经是全新会话，待切换模型对它没有意义（applyRule 那边也只按 resumeId 匹配）
      void createSession({ ...options, resumeId: undefined, pendingModel: '', fallbackTried: tried }).catch(() => undefined)
      return
    }

    // stdin 通道断开：stderr 首行是 Bun 打印的运行时源码（`Bun.stdin` 的实现首行），
    // 直接展示等于给用户一段 JS。换成说明故障与出处的文案。
    if (reason === 'stdin-disconnected') {
      // 本分支由 stderr 特征进入，与 omp 版本无关（故障出在应用自己的句柄继承），
      // 所以只陈述检测到的版本，不给「版本过新、可回退」这类无法执行的引导。
      const notice = stdinDisconnectNotice(health.current.value)
      toast(
        t('omp.exitStdinDisconnectedKnownGood', {
          code,
          version: notice.version || t('omp.versionUnknown'),
        }),
        { type: 'error' },
      )
      return
    }

    // 环境故障（未装 / bun 过旧）：装好前重试必然继续失败，toast 原因并弹安装/
    // 修复引导（与启动检测同一对话框）。每次应用生命周期只自动弹一次，之后只
    // toast——连续开会话的用户不需要反复被打断（引导入口在「关于」常驻可再开）。
    if (reason === 'omp-not-installed' || reason === 'runtime-outdated') {
      toast(t(reason === 'omp-not-installed' ? 'omp.exitNotInstalled' : 'omp.exitRuntimeOutdated'), {
        type: 'error',
      })
      if (!envGuideShown) {
        envGuideShown = true
        health.openGuide()
      }
      return
    }

    const detail = fallbackExitDetail(stderr)
    toast(detail ? t('omp.exitWithReason', { code, detail }) : t('omp.agentExited', { code }), { type: 'error' })
  }
  registerSession(session)
  bindTaskSession(options.taskId, tabId)
  // 错误码自动重试：回合失败（stopReason=error）后由引擎按设置决定是否重发
  attachAutoRetry(session)
  // 空回合兜底：回合「正常完成」却只有思考、没有正文和工具调用时自动催一次
  attachEmptyTurnResume(session)
  // 完成提醒：窗口不在前台时出声 + 任务栏闪烁（同样链式包装，保留上面的回调）
  attachDoneNotice(session)
  // 会话提醒：完成/失败与计划待确认（须在 attachDoneNotice 之后，链式保留它的回调）
  attachSessionNotice(session)
  // 运行记录：回合开始/结束与异常退出落盘（须在 attachAutoRetry 之后，链式保留它的回调）
  attachRunLog(session, options.taskId)
  if (session instanceof OmpSession && !session.mirrored && !options.remoteHostId) {
    session.resolveAgentModelOverrides = (activeModel) =>
      resolveSubagentModelOverrides(
        settings.subagentModelPolicy,
        settings.subagentFixedModel,
        settings.subagentFollowMainNames,
        activeModel || settings.defaultModel || '',
      )
    const recovery = new SessionRecovery(session, {
      recover: (request) => recoverStalledSession(session, request),
      attemptsChanged: (attempts) => {
        const sessionId = options.resumeId || session.state.status.sessionId || options.taskId
        if (attempts > 0) recoveryAttempts.set(sessionId, attempts)
        else recoveryAttempts.delete(sessionId)
      },
    }, recoveryAttempts.get(options.resumeId || options.taskId) ?? 0)
    session.setRecovery(recovery)
    recovery.start()
  }

  // 引擎级审批档位：由对话模式映射而来（CHAT_MODE_APPROVAL_TIER）。
  //
  // 此前这里是 store 里一个独立的「工具审批」设置（带项目级覆盖），和对话模式
  // 并存成两个控件，于是「完全访问 + 写入自动」这种自相矛盾的组合很常见——
  // 用户说别问了，引擎还是每个 bash 问一次。现在合并成一个选择器。
  //
  // 会话内切模式时 ComposerBar 会改写该会话的 overlay 文件即时同步（见 switchApprovalTier）。
  const spawnApprovalMode = CHAT_MODE_APPROVAL_TIER[normalizeChatMode(session.chatMode ?? settings.chatMode)]

  taskMaxCosts.set(tabId, options.maxCost)
  const openTask: OpenTask = {
    taskId: options.taskId,
    tabId,
    title: options.title,
    workspace: options.workspace,
    remoteHostId: options.remoteHostId,
    backend: session.backend,
    remoteWorkspace: options.remoteWorkspace,
    hermesTunnelId: options.hermesTunnelId,
    connectionLost: false,
    ready: false,
    // 只有恢复的历史会话才用 omp 里的名称，新会话保留传入的默认名
    pendingTitle: !options.resumeId,
    // 恢复的会话若标题槽为空（调用方只能给占位名），等用户在本会话发第一条
    // 消息时补命名；omp 自己有名字的会话不置位，避免覆盖既有标题
    pendingUnnamedTitle: !!options.resumeId && !options.title.trim(),
    maxCost: options.maxCost ?? taskMaxCosts.get(tabId),
    ...(lean ? { lean: true } : {}),
  }
  openTasks.value.push(openTask)
  // 桌面操作提示按 tabId 取会话标题：新会话先用占位名，自动命名后再更新
  setDesktopActivitySession(tabId, openTask.title)
  if (options.remoteHostId) {
    tasksStore.upsertRemoteTask({
      id: options.taskId,
      title: options.title,
      cwd: options.workspace,
      file: '',
      timestamp: new Date().toISOString(),
      modified: Math.floor(Date.now() / 1000),
      remoteHostId: options.remoteHostId,
      backend: session.backend,
      remoteWorkspace: options.remoteWorkspace,
      remoteHostName: getRemoteHosts().find((host) => host.id === options.remoteHostId)?.name,
      connectionLost: false,
    })
  }
  // 搜索里点「历史提问」进来的：把定位意图从「会话 id」搬到「tabId」。
  // 必须在这里（tabId 刚铸好、还没开始加载历史）——早了没有 tabId，
  // 晚了消息流已经挂载并错过唤醒。
  claimPendingJump(options.taskId, tabId)

  try {
    // 新会话：先把欢迎页预选的记忆挂到临时键上，下面拼注入文本才读得到
    if (!options.remoteHostId && options.taskId.startsWith('new-')) claimPendingSessionMemories(options.taskId)
    // 人格（角色覆盖）：**按会话**取——本会话记的是什么就注入什么。
    // 恢复历史会话时沿用当初那一条；新会话取欢迎态 chip 的预选（一次性：取到即清空，
    // 下次新建会话回到「无人格」重新选，不沿用上一次）。
    // 取到的立刻按 taskId 落库（此刻 omp 还没铸出会话文件 id，id 就位后迁过去）。
    // 名称快照（侧栏徽标/会话详情）由 store 一并写好，两处同源。
    const persona = options.remoteHostId ? null : resolveSessionPersona(options.taskId, !options.resumeId)
    if (persona) setSessionPersona(options.taskId, persona.id)
    // worktree 的实际 cwd 不变，但项目级配置与规则归属源项目。
    const projectPath = projectConfigPathOf(options.workspace)
    // worktree 目录不在项目主目录下：自动登记为源项目的附加目录，让应用按
    // 管理目录识别它（护栏放行 / --add-dir / 文件预览）。必须早于护栏注入。
    if (!options.remoteHostId && !sameWorkspacePath(projectPath, options.workspace)) {
      projectsStore.addProjectExtraDir(projectPath, options.workspace)
    }
    // 输出语言偏好 + 本会话挂载的记忆/护栏，都走 omp 的 system prompt 追加通道：
    // 静默注入、每轮持续生效、用户消息零污染。全空时 start 会省掉该 flag。
    // Rust 侧把这段落进文件、命令行只传路径（2026-10-29 起，修 cmd /C 回落
    // 路径 8191 上限把注入长的会话拦死在启动上的事故），所以这里想多长都行。
    //
    // 分段带名字：总长与各段长度都落日志——事故复盘时「哪段把注入撑爆的」
    // 完全看不出来（命令行里是原文、日志里什么都没有）。与 Rust 侧
    // 「omp 启动命令」的参数摘要互为表里。
    // 远端项目的记忆、人格和本机护栏都不读本机目录，只注入语言与交互约定。
    const injectSegments: Array<[string, string]> = options.remoteHostId
      ? [
          ['outputLanguage', outputLanguageAppendPrompt(settings.outputLanguage)],
          ['askTool', askToolAppendPrompt(settings.outputLanguage)],
          ['challengeGate', challengeGateAppendPrompt(settings.outputLanguage)],
          ['verificationLoop', verificationLoopAppendPrompt(settings.outputLanguage)],
          ['communication', communicationAppendPrompt(settings.outputLanguage)],
          ['richBlocks', richBlocksAppendPrompt(settings.outputLanguage)],
        ]
      : [
          ['outputLanguage', outputLanguageAppendPrompt(settings.outputLanguage)],
          ['askTool', askToolAppendPrompt(settings.outputLanguage)],
          ['challengeGate', challengeGateAppendPrompt(settings.outputLanguage)],
          ['verificationLoop', verificationLoopAppendPrompt(settings.outputLanguage)],
          ['communication', communicationAppendPrompt(settings.outputLanguage)],
          ['richBlocks', richBlocksAppendPrompt(settings.outputLanguage)],
          ['sessionMemory', sessionMemoryPromptFor(options.taskId, projectPath, memoryLabel.value)],
          ['sessionGuard', sessionGuardPromptFor(options.taskId, projectPath)],
          // 人格（角色覆盖）：人格整段进系统提示词，只对新会话生效
          ['persona', composePersonaPromptFor(persona, settings.outputLanguage)],
        ]
    const activeInjectSegments = lean
      ? injectSegments.filter(([name]) => !isLeanSkippedInjection(name))
      : injectSegments
    const injectText = activeInjectSegments.map(([, text]) => text).filter(Boolean).join(' ')
    logInfo('session', '会话注入分段长度', {
      taskId: options.taskId,
      total: injectText.length,
      segments: activeInjectSegments
        .filter(([, text]) => text)
        .map(([name, text]) => `${name}:${text.length}`)
        .join(' '),
    })
    // 软上限提示：超长不阻断（会话照样起），但 system prompt 每轮都带全文，
    // 人格/记忆堆太多会悄悄拖慢每一轮——有用户在场，用 toast 说清。
    const injectLimit = sessionInjectSoftLimit(injectText.length)
    if (injectLimit) {
      toast(t('omp.sessionInjectTooLong', { total: formatNumber(injectLimit.total), limit: formatNumber(injectLimit.limit) }), { type: 'warning' })
    }
    // 本会话允许加载的 MCP 集：默认集（全局启用 − 设置页排除）∪ 本会话打开
    // − 本会话关闭。键是待恢复的 sessionId；全新会话还没有 id，只带默认集。
    //
    // 默认集要 await：它读一次 mcp.json（含项目级），拿不到时回落空集
    // （一个都不加载）——静默拉起一堆服务器比不加载危险，见 useMcpDefaultSet。
    if (!options.remoteHostId && !lean) await mcpDefaultSet.load(projectPath)
    if (!options.remoteHostId && !lean && mcpDefaultSet.error.value) {
      toast(t('omp.mcpDefaultSetFailed'), { type: 'warning' })
    }
    await session.start({
      cwd: options.workspace,
      projectPath,
      remoteHostId: options.remoteHostId,
      remoteWorkspace: options.remoteWorkspace,
      remoteForce: options.remoteForce,
      ...(session instanceof HermesSession ? { tunnelId: options.hermesTunnelId || '' } : {}),
      resume: options.resumeId,
      // 恢复会话不传 model / thinking：让 omp 按会话文件的记录还原（见 session-start-args）
      // 远端模型目录与选择器都属于服务器，不能把本机默认模型带过去。
      model: options.remoteHostId ? undefined : spawnModel.model,
      thinking: options.remoteHostId ? undefined : spawnModel.thinking,
      maxCost: options.maxCost ?? taskMaxCosts.get(tabId),
      cliFlags: leanArgs?.cliFlags,
      allowedTools: leanArgs?.allowedTools,
      excludedTools: options.remoteHostId ? undefined : settings.disabledTools,
      // 项目的附加工作区目录 → omp --add-dir（多根）。resume 也要下发：omp 恢复会话时
      // 从会话文件 header 还原的是**创建时**的根集，后来在项目里新增的目录进不去
      // （旧会话仍把该目录当项目外）；omp 把 CLI --add-dir 与 header 根集做并集去重，
      // 重复下发不会在 /dirs 出现两份。worktree 会话的 cwd 本身也在附加目录里（自动
      // 登记），过滤掉与 cwd 同路径的一项，避免 --cwd 与 --add-dir 重复。
      extraDirs: options.remoteHostId
        ? undefined
        : projectsStore.projectExtraDirsOf(projectPath).filter((dir) => !sameWorkspacePath(dir, options.workspace)),
      // 项目绑定的专家团（白名单 → Rust 反算 `task.disabledAgents`）。
      // 工作树会话按源项目算：绑定记在项目根上，worktree 目录本身不是项目。
      // resume 的会话也要带：overlay 每次启动都重写，不传等于绑定失效。
      expertAgents: options.remoteHostId ? undefined : projectsStore.projectExpertAgentsOf(projectPath),
      mcpAllowed: options.remoteHostId ? undefined : leanArgs ? leanArgs.mcpAllowed : resolveSessionMcpAllowed(options.resumeId ?? '', mcpDefaultSet.defaultSetFor(projectPath)),
      appendSystemPrompt: injectText,
      // 护栏允许列表：非空时 Rust 把护栏扩展挂进这个进程，越界写入会被真拦下。
      // 文案语言随界面语言走（扩展只输出一种语言的弹窗/拦截原因）。
      // 远程会话不读取本机项目 MCP 名单，也不挂本机路径护栏扩展。
      guardPaths: options.remoteHostId ? undefined : guardSpawnArg(options.taskId, projectPath),
      guardLocale: options.remoteHostId ? undefined : locale.value,
      // 引擎级审批档位：与上面按当前对话模式求的是同一个值（Rust 端写 overlay 并下发 --config）
      approvalMode: options.remoteHostId ? undefined : spawnApprovalMode,
      // 子代理模型覆写（全局同主模型 / 统一模型 / 单子代理同主模型）
      agentModelOverrides: options.remoteHostId
        ? undefined
        : resolveSubagentModelOverrides(
            settings.subagentModelPolicy,
            settings.subagentFixedModel,
            settings.subagentFollowMainNames,
            spawnModel.model || settings.defaultModel || '',
          ),
      // 不传 proxy：Rust 侧按自己的网络代理配置解析（HTTP/HTTPS 透传、SOCKS5 经本地桥）
    })
    // start 之后仍要等 omp ready、状态快照和历史分页完成；用户可以先输入，
    // 但所有消息发送会由 OmpSession 统一等待这个 promise，避免历史与新消息交错。
    //
    // **必须显式交给会话**（setInitialLoadPromise）：waitForInputReady 等的
    // initialLoadPromise 默认是一条已 resolve 的空 promise，不接就等于没有闸门——
    // 欢迎态首条消息会在 omp ready 后立刻下发，而此刻 loadHistory 可能还在翻页
    // （长会话数十页、秒级），首条 prompt 的 message_* 帧与历史页交错归并，
    // 用户看到的就是「新会话顶部冒出别的内容」。
    const initialLoad = (async () => {
      const results: PromiseSettledResult<void>[] = []
      try {
        await session.refreshState()
        // 恢复的会话用 omp 里的名称覆盖侧栏标题（新会话保持默认名等首条消息）
        const name = session.state.status.sessionName
        if (name && options.resumeId) {
          openTask.title = name
          if (!session.isDisposed && openTasks.value.includes(openTask)) {
            setDesktopActivitySession(openTask.tabId, name)
          }
        }
        // 标题槽为空的会话 omp 也没有名字：占位标题留着，等用户在本会话发
        // 第一条消息时由 autoNameSession 补命名（pendingUnnamedTitle）
        // 新建会话：把 new-<ts> 临时 taskId 统一成 omp 会话文件 id（见 adoptSessionFileId）
        await adoptSessionFileId(session, openTask, options.taskId)
        results.push({ status: 'fulfilled', value: undefined })
      } catch (reason) {
        results.push({ status: 'rejected', reason })
      }
      try {
        await session.loadHistory()
        results.push({ status: 'fulfilled', value: undefined })
      } catch (reason) {
        results.push({ status: 'rejected', reason })
      }
      return results
    })().then((results) => {
      // settle 即表示加载阶段结束；失败不会把会话锁死，进程退出时仍由 exited 负责拦截。
      // 但**不能不看结果**：历史加载失败曾被整段吞掉，用户只看到「刚发的对话不见了」
      // 且没有任何提示。失败要落到会话状态上，由消息流顶部那条提示条展示 + 给重试。
      for (const result of results) {
        if (result.status === 'rejected') {
          logWarn('session', 'initial load failed', {
            tabId: session.tabId,
            message: result.reason instanceof Error ? result.reason.message : String(result.reason),
          })
        }
      }
      if (!session.isDisposed && !session.state.status.exited) openTask.ready = true
      // 计划任务恢复：omp 的 todo 是进程内存态，--resume 后 get_state.todoPhases
      // 为空（实测不随会话文件恢复）；runtime 释放时已按 sessionId 暂存最后全量，
      // 这里初始加载完成（refreshState 已把 state.todos 写空）之后取回写回。
      //
      // 必须**同时写回引擎**（set_todos），不能只补界面态：todoPhases 是会话状态的
      // 唯一数据源，只填界面会让面板看着正常而引擎侧仍是空的——下一次 todo 工具调用
      // 基于空列表重建，todo_reminder 不再触发，模型不知道自己处在第几步。
      const resumeKey = options.resumeId || session.state.status.sessionId
      const stashed = options.remoteHostId ? null : takeStashedTodos(resumeKey)
      if (stashed && stashed.length > 0 && !session.isDisposed && !session.state.status.exited) {
        session.state.todos = stashed
        void session.setTodos(stashed).catch((error: unknown) => {
          // 写回失败只降级为「界面有、引擎无」，不打断 resume：失败信息走日志
          logWarn('session', '待办写回引擎失败（界面已恢复）', {
            tabId: session.tabId,
            message: error instanceof Error ? error.message : String(error),
          })
        })
      }
      // 计划回读：上下文压缩会改写消息流，长会话恢复后计划正文可能已不在历史里。
      // 落盘副本是唯一凭据，以提示形态注入（不进消息流，避免伪造助手消息污染
      // 转录与「待确认」判定）。消息流里计划还完整时不注入，否则模型看到两份。
      if (!options.remoteHostId && !session.isDisposed && !session.state.status.exited) {
        void readStoredPlan(session.state.status.sessionId)
          .then((stored) => {
            const note = planResumeNote(stored, session.state.messages)
            if (!note || session.isDisposed || session.state.status.exited) return
            return session.prompt(note, 'followUp')
          })
          .catch((error: unknown) => {
            // 注入失败不打断 resume：计划是增强信息，不是会话可用性的前提
            logWarn('plan', '恢复时注入计划失败', {
              tabId: session.tabId,
              message: error instanceof Error ? error.message : String(error),
            })
          })
      }
    })
    // 闸门必须在任何 await 用户动作之前就位：initialLoad 自身也要 settle（不是 reject），
    // 所以这里包一层 catch——加载失败不该把会话锁死（进程退出仍由 exited 负责拦截）。
    session.setInitialLoadPromise(initialLoad.then(() => undefined))
    void initialLoad.then(
      () => finishSessionStart(tabId, session),
      () => finishSessionStart(tabId),
    )
    // 继续上次中断的工作：历史与状态都加载完之后再下发 /retry。
    // 顺序不能反——/retry 要剥掉上次失败/中止的 assistant 回合并重发，
    // 那回合还在历史里；历史没到位时重试会作用在错误的上下文上。
    if (options.restoreInterrupted && options.resumeId) {
      void initialLoad.then(() => continueInterruptedTurn(session)).catch(() => undefined)
    }
    // 模型/命令/统计刷新不立即发：等首条消息写入后再紧随下发（见 OmpSession.deferStartupRefresh）
    session.deferStartupRefresh()
    if (route.query.files === '1') openRemoteFileTree(openTask)
    return { session, ready: initialLoad }
  } catch (error) {
    finishSessionStart(tabId)
    // 失败回收
    session.dispose()
    removeSession(tabId)
    const openTask = openTasks.value.find((item) => item.tabId === tabId)
    openTasks.value = openTasks.value.filter((item) => item.tabId !== tabId)
    forgetDesktopActivitySession(tabId)
    // 只删除尚未落盘的占位条目；恢复失败的远端会话要保留侧栏记录供重连。
    if (openTask?.remoteHostId && openTask.taskId.startsWith('new-')) {
      tasksStore.removeRemoteTask(openTask.taskId)
    }
    throw error
  }
}

/**
 * 「继续上次中断的工作」：下发 /retry 让引擎接着跑上次没跑完的那一回合。
 *
 * 这是 CLI `--restore` 在 RPC 模式下的桌面端等价物（引擎在 --mode 下硬拒 --restore，
 * 见 CreateSessionOptions.restoreInterrupted）。引擎的 /retry 会剥掉上次失败/中止的
 * assistant 回合并重新发起（实测 agentInvoked=true）。
 *
 * **没有可重试的回合要说清楚，不能静默**：引擎对「尾部不是失败/中止回合」的会话
 * 返回 agentInvoked=false（例如上次是在等用户回答、或已经跑完了）。这时静默返回
 * 等于让用户以为在继续，其实什么都没发生——如实告知即可。
 */
async function continueInterruptedTurn(session: OmpSession): Promise<void> {
  try {
    const started = await session.retryTurn()
    if (!started) {
      toast(t('omp.restoreNothingToResume'), { type: 'info' })
    }
  } catch (error) {
    const detail = error instanceof Error ? error.message.trim() : ''
    toast(detail ? t('omp.restoreFailedDetail', { detail }) : t('omp.restoreFailed'), { type: 'error' })
  }
}

/**
 * 会话文件 id 就位后，把 new-<ts> 临时 taskId 迁移成 omp 会话文件 id（幂等）：
 * - 注册表补一条 文件id → tabId 绑定（侧栏存活/运行小点按文件 id 命中）；
 * - openTasks 条目改键 → 侧栏再点同一行时路由 watcher 早退，直接回到本会话，
 *   不再重复拉起一个 resume 进程；
 * - 仍停在本会话时**先**同步改路由 query、**再**改 openTasks 键，activeTask 不闪空；
 * - 运行记录键随迁（rekeyRunLog），进行中/失败记录不丢。
 */
async function adoptSessionFileId(session: OmpSession, task: OpenTask, currentId: string): Promise<void> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const sessionId = session.state.status.sessionId
    if (!sessionId) {
      // 首查早于 omp 就绪（新会话冷启动秒级）：补拉一次再等下一轮
      await session.refreshState().catch(() => undefined)
      continue
    }
    if (sessionId === currentId) return
    bindTaskSession(sessionId, task.tabId)
    // 先改路由再改键：反序的话 openTasks 里已是新键、route 还是旧键，activeTask 的
    // find 一瞬间谁都匹配不上 → activeTask / activeSession 变 null，会话态整棵卸载
    // （ComposerBar 卸载重挂、消息流重渲染），草稿 watch 的 activeTask 守卫也在那个
    // 窗口失效。替换是同步提交的，两侧不会出现「键已改、路由未改」的中间态。
    if (String(route.query.task ?? '') === currentId) {
      void router.replace({ path: '/workbench', query: { task: sessionId, cwd: task.workspace } })
    }
    task.taskId = sessionId
    useOmpQueueStore().rekeyScope(currentId, sessionId)
    if (task.remoteHostId) {
      tasksStore.upsertRemoteTask({
        id: sessionId,
        title: task.title,
        cwd: task.workspace,
        file: '',
        timestamp: new Date().toISOString(),
        modified: Math.floor(Date.now() / 1000),
        remoteHostId: task.remoteHostId,
        backend: task.backend,
        remoteWorkspace: task.remoteWorkspace,
        ...(session instanceof HermesSession ? { hermesMode: true } : {}),
        remoteHostName: getRemoteHosts().find((host) => host.id === task.remoteHostId)?.name,
        connectionLost: task.connectionLost,
      })
      tasksStore.removeRemoteTask(currentId)
    }
    rekeyRunLog(session, sessionId)
    // 保活标记同迁：不迁的话，用户标过保活的会话在 id 就位后就掉出保护范围
    // （新会话走 new-<ts> → 文件 id；resume 会 fork 出新 id，两种都会换键）
    rekeySessionKeepAlive(currentId, sessionId)
    const attempts = recoveryAttempts.get(currentId)
    if (attempts !== undefined) {
      recoveryAttempts.delete(currentId)
      recoveryAttempts.set(sessionId, attempts)
    }
    // 会话记忆的挂载键同迁：不迁的话新会话上勾的记忆会在 id 就位后变成孤儿
    rekeySessionMemories(currentId, sessionId)
    // 人格同迁：启动时按临时 taskId 落库（那一刻还没有正式 id），
    // 迁完按会话 id 也能查到；旧键保留不删——迁移失败重试要靠它
    rekeySessionPersona(currentId, sessionId)
    // 人格溯源（名称快照）同迁：侧栏按会话 id 也能查到；旧键保留不删——
    // 侧栏取并集，多一个命中无害，而删掉它会让「id 迁移失败重试」的路径丢掉记录
    const persona = projectsStore.sessionPersonaOf(currentId)
    if (persona) projectsStore.setSessionPersona(sessionId, persona)
    // 精简标记随正式会话 id 迁移（新建 new-<ts> → 文件 id；resume fork 旧 id → 新 id）：
    // 旧 id 已不对应会话文件，用 move 而不是再 mark 一条，否则标记表随每次 fork 增长
    if (task.lean && !task.remoteHostId) {
      await useOmpSessionFlagsStore().move(currentId, sessionId)
    }
    // 旧临时键的绑定撤掉（只解绑、不动注册表）：空闲超时按 tabId 反查时才不会拿到旧键、清错运行记录
    dropTaskBinding(currentId)
    // 文件 id 就位 = omp 已就绪、会话文件已在磁盘上：此刻刷新侧栏必能扫到。
    // 「侧栏 + 新建」等先建会话后发消息的路径，此前只有 spawn 后 1.5/4/8s 三段补刷，
    // 撞上慢冷启动全部落空，之后没有任何事件驱动补刷——新会话直到手动刷新才出现。
    refreshTasksSoon()
    return
  }
}

/**
 * 重开会话：让「进程启动参数类」的设置真正生效。
 *
 * 覆盖一处——会话记忆（`--append-system-prompt`，进程内不可变），改了不重启就等于没改。
 * 走 --resume 恢复同一个会话文件，对话历史不丢。
 *
 * 工具审批档位曾经也走这里（`--approval-mode` 只被 yargs 在启动时解析一次）。现在它
 * 改写 overlay 文件即时生效，不再需要重启——这条路径因此只剩记忆一个用途。
 *
 * 三道拒绝：正在跑回合时重启会硬杀当前回合（多半是误点）；面板本身也会禁用
 * 选择器，这里是第二道闸；omp 还没铸出正式会话 id 时拿 new-<ts> 去 --resume
 * 会开出一个空会话。
 */
async function restartSession(reasonKey: string, params?: Record<string, unknown>): Promise<void> {
  const task = activeTask.value
  if (task) await restartTaskSession(task, reasonKey, params)
}

/**
 * 按任务重开会话：走 --resume 恢复同一个会话文件，历史不丢。
 *
 * 从 activeTask 参数化到指定 task 是为了「会话空闲后自动应用 MCP 开关」：
 * 排队的会话不一定是当前激活的那个，只认 activeTask 的旧实现让后台改动永远
 * 等不到执行。
 *
 * 三态返回而不是 void：自动路径要区分「会话又忙了（下一拍重试）」与「启动失败
 * （不再重试）」。交互路径仍按原样 toast 两种拒绝原因。
 */
async function restartTaskSession(
  task: OpenTask,
  reasonKey: string,
  params?: Record<string, unknown>,
  quiet = false,
): Promise<'restarted' | 'busy' | 'failed'> {
  const session = getTaskSession(task.taskId)
  if (!session && !task.remoteHostId) return 'failed'
  // 远端断线后 runtime 已释放，但持久任务仍保留主机与会话身份，允许直接重连。
  if (session && session.isDisposed && !task.remoteHostId) return 'failed'
  // 进程已退出：自动路径没有可应用的目标（覆盖表已写，下次启动自然带上），直接放弃；
  // 交互路径保持改造前的行为——对已退出的会话 --resume 复活它，不能静默什么都不做。
  if (quiet && session?.state.status.exitCode !== null) return 'failed'
  if (session && isSessionBusy(session)) {
    if (!quiet) toast(t('omp.sessionMemoryRestartBusy'), { type: 'warning' })
    return 'busy'
  }
  // 远端会话没有本机 session id，用 taskId 作为复用的会话身份；
  // 本机会话仍要求真实 id，否则会拿 new-<ts> 去 --resume（omp 报 Session not found）。
  const sessionId = session?.state.status.sessionId || (task.remoteHostId ? task.taskId : '')
  if (!sessionId) {
    if (!quiet) toast(t('omp.sessionMemoryRestartTooEarly'), { type: 'warning' })
    return 'busy'
  }
  // 远端会话重开：必须等旧进程真的停掉。
  // dispose 只是发起停止（不等）；旧会话的远端工作区租约还在，新会话取锁会撞上
  // 「另一台 ompDesktop 正在使用」——持有者就是刚关掉的自己，重连偶发失败。
  // 本机会话没有租约，等与不等都一样，统一 await 也不会多花时间。
  if (session) await session.stopAndWait()
  if (session) removeSession(task.tabId)
  onTaskRestarted(task.tabId)
  stopTasksRefreshTimers()
  // 重开不是关闭：只清理重启后不再适用的 UI/覆盖状态，保留 PTY、草稿与待发送队列。
  discardSessionUi(task.tabId)
  discardTranscriptCollapse(task.tabId)
  discardTempPrompts(task.tabId)
  onTaskClosed(task)
  const unlisted = sessionUnlistedMcpServers(task.taskId)
  for (const name of unlisted) {
    void setMcpSessionOverride(name, false).catch((error: unknown) => {
      toast(error instanceof Error ? error.message : t('omp.capLoadFailed'), { type: 'error' })
    })
  }
  discardSessionMcpOverrides(task.taskId)
  clearMcpApplyPending(task.taskId)
  openTasks.value = openTasks.value.filter((item) => item.tabId !== task.tabId)
  try {
    await createSession({
      ...restartOptionsForTask(task, sessionId),
      ...(session instanceof HermesSession || task.backend === 'hermes' ? { hermesMode: true } : {}),
    })
    if (!quiet) toast(params ? t(reasonKey, params) : t(reasonKey), { type: 'success' })
    return 'restarted'
  } catch (error) {
    startFailedToast(error)
    return 'failed'
  }
}

async function recoverStalledSession(session: OmpSession, request: RecoveryRequest): Promise<boolean> {
  const task = openTasks.value.find((item) => item.tabId === session.tabId)
  if (!task || task.remoteHostId || recoveringTasks.has(task.taskId)) return false
  recoveringTasks.add(task.taskId)
  try {
    if (request.restored) {
      for (const text of [...request.restored.steering, ...request.restored.followUp]) {
        const queue = useOmpQueueStore()
        queue.ensureScope(task.taskId)
        queue.enqueue({ text, preview: text, behavior: 'followUp', images: [], attachments: [], summary: '' })
      }
    }
    if (request.action === 'restart') {
      session.dispose()
      const sessionId = session.state.status.sessionId || task.taskId
      removeSession(task.tabId)
      onTaskRestarted(task.tabId)
      releaseTaskResources(task, { preserveQueue: true })
      openTasks.value = openTasks.value.filter((item) => item.tabId !== task.tabId)
      const created = await createSession(
        restartOptionsForTask(task, sessionId, !request.hadResponse),
      )
      await created.ready
      if (request.hadResponse) {
        if (!created.session.isDisposed && !created.session.state.status.exited && !(await awaitTurnStart(created.session, () => !created.session.isDisposed))) {
          await created.session.prompt(t('omp.abnormalContinuePrompt'), 'followUp')
        }
      } else if (!created.session.isDisposed && !created.session.state.status.exited && !created.session.state.status.streaming) {
        if (!(await awaitTurnStart(created.session, () => !created.session.isDisposed))) {
          await created.session.prompt(t('omp.abnormalContinuePrompt'), 'followUp')
        }
      }
      return true
    }
    if (request.restored) {
      session.state.status.streaming = false
      session.state.status.awaitingResponse = false
    }
    let started = false
    if (!request.hadResponse) started = await session.retryTurn()
    if (started && await awaitTurnStart(session, () => !session.isDisposed)) return true
    if (session.isDisposed || session.state.status.exited) return false
    if (started && session.state.status.streaming) return true
    session.state.status.awaitingResponse = false
    session.recovery?.beginTurn()
    await session.prompt(t('omp.abnormalContinuePrompt'), 'followUp')
    return true
  } finally {
    recoveringTasks.delete(task.taskId)
  }
}

const restartSessionForMemories = (): Promise<void> => restartSession('omp.sessionMemoryRestartDone')

/** 输入区设置费用上限：仅本会话生效；运行中必须先停止，不能覆盖正在进行的回合。 */
async function applySessionMaxCost(value: number | undefined): Promise<boolean> {
  const task = activeTask.value
  if (!task || task.remoteHostId || task.backend === 'hermes') return false
  if (value !== undefined && (!Number.isFinite(value) || value <= 0)) {
    toast(t('omp.maxCostInvalid'), { type: 'warning' })
    return false
  }
  const session = getTaskSession(task.taskId)
  if (session && isSessionBusy(session)) {
    toast(t('omp.sessionMemoryRestartBusy'), { type: 'warning' })
    return false
  }
  if (!session || session.isDisposed || session.state.status.exited) {
    toast(t('omp.maxCostSessionUnavailable'), { type: 'warning' })
    return false
  }
  task.maxCost = value
  const result = await restartTaskSession(task, 'omp.maxCostApplied')
  if (result !== 'restarted') task.maxCost = session.maxCost
  return result === 'restarted'
}

/** omp 侧 settings 文件轮询 500ms + debounce 200ms：留到 900ms 再发 `/mcp reload` */
const MCP_OVERLAY_SETTLE_MS = 900
/**
 * 能力门槛等待上限：开关是交互动作，不为一条补充信息卡住。
 *
 * 远端配置拉取与建议版本共用缓存；超过这个时间还没回来就按「不支持」处理
 * （走重启，语义与改造前一致），拉取本身继续跑，下次开关直接用缓存。
 */
const LIVE_MCP_GATE_WAIT_MS = 1_500

/**
 * 本机 omp 是否支持会话级 MCP 热重载（RPC 侧 `/mcp reload` 真正重连）。
 *
 * 门槛来自远端 `omp-recommended.json` 的 `liveMcpReloadMinVersion`：那个键缺席
 * 说明 omp 还没发布该能力（旧版只在 TUI 里重连，RPC 分支是空操作）。
 */
async function canLiveReloadMcp(): Promise<boolean> {
  const current = health.current.value
  if (!current) return false
  const min = await Promise.race([
    fetchLiveMcpReloadMinVersion(),
    new Promise<string>((resolve) => setTimeout(() => resolve(''), LIVE_MCP_GATE_WAIT_MS)),
  ])
  return isLiveMcpReloadSupported(current, min)
}

/** 版本检测出结果 / 换版本后重判一次：能力面板的提示文案与开关路径必须同一口径 */
watch(
  () => health.current.value,
  () => {
    void canLiveReloadMcp().then((supported) => {
      mcpLiveReload.value = supported
    })
  },
  { immediate: true },
)

/**
 * 能力面板里翻转某 MCP 服务器的「本会话」开关。
 *
 * 空闲时立即应用：热重载优先（改 overlay + `/mcp reload`，进程不重启），
 * 旧引擎重启会话（--resume，历史不丢）。
 *
 * 回合进行中不拒绝：覆盖表立即写入（开关显示目标态），并登记「待应用」，
 * 由 drainPendingMcpApply 在会话空闲后统一落进引擎。见下面两条注释。
 *
 * 覆盖表的键是 sessionId：重启铸新 tabId，但 resume 延用同一个会话 id，
 * 所以「本会话临时打开」能跨重启存活，而关掉会话重开即回默认集。
 *
 * ## 全局停用（`enabled: false`）的服务器
 *
 * overlay 剔不掉它，也加不回来：`disabledExtensions` 只能减。要加载它必须先写
 * 用户级 mcp.json 的 `enabledServers` 名单（实测 omp 18.18.6 认这个覆盖）。
 * 这份名单**跨客户端可见**（CLI 也会看到），所以只在真正应用前才写；
 * 写失败就把本次解禁项退回「停用」，不能出现「界面显示已开、引擎仍是停用」。
 */
async function onToggleSessionMcp(name: string, allowed: boolean, unlisted = false): Promise<void> {
  const session = activeSession.value
  const task = activeTask.value
  if (!session || !task || task.remoteHostId) return
  const sessionId = session.state.status.sessionId
  if (!sessionId) {
    toast(t('omp.capMcpSessionTooEarly'), { type: 'warning' })
    return
  }
  if (isSessionBusy(session)) {
    // 关闭解禁是清理动作，不能延后：队列可能一直排到回合结束，期间 CLI 等
    // 客户端仍会看到这台服务器被解禁。打开解禁才等应用时再写。
    if (unlisted && !allowed) {
      try {
        await setMcpSessionOverride(name, false)
      } catch (error) {
        toast(error instanceof Error ? error.message : t('omp.capLoadFailed'), { type: 'error' })
        return
      }
    }
    setSessionMcpAllowed(sessionId, name, allowed, unlisted)
    markMcpApplyPending(task.taskId)
    ensureMcpPendingTimer()
    toast(t('omp.capMcpQueued'), { type: 'info' })
    return
  }
  setSessionMcpAllowed(sessionId, name, allowed, unlisted)
  const key = allowed ? 'omp.capMcpSessionEnabled' : 'omp.capMcpSessionBlocked'
  await applySessionMcpChange(task, session, key, { mcp: name })
}

/** 待应用表的轮询间隔：只处理排队项，1s 足够灵敏且成本可忽略 */
const MCP_PENDING_POLL_MS = 1_000
let mcpPendingTimer: ReturnType<typeof setInterval> | null = null

function ensureMcpPendingTimer(): void {
  if (mcpPendingTimer) return
  mcpPendingTimer = setInterval(() => {
    void drainPendingMcpApply()
  }, MCP_PENDING_POLL_MS)
}

function stopMcpPendingTimer(): void {
  if (!mcpPendingTimer) return
  clearInterval(mcpPendingTimer)
  mcpPendingTimer = null
}

/**
 * 把排队的 MCP 改动落进引擎：会话已关 / 已退出 → 丢弃（覆盖表随 closeTask 回收）；
 * 仍忙 → 留到下一拍；空闲 → 先取出再执行。
 *
 * 先清表再执行：执行可能耗时数秒（热重载约 1s，重启更久），期间下一拍不能对
 * 同一个会话重复下发。执行中被重新排队的项（会话又忙了）会由下一拍接上。
 */
async function drainPendingMcpApply(): Promise<void> {
  const taskIds = Object.keys(pendingMcpApply.value)
  if (taskIds.length === 0) {
    stopMcpPendingTimer()
    return
  }
  for (const taskId of taskIds) {
    if (!(taskId in pendingMcpApply.value)) continue
    const task = openTasks.value.find((item) => item.taskId === taskId)
    const session = getTaskSession(taskId)
    if (!task || !session || session.isDisposed) {
      clearMcpApplyPending(taskId)
      continue
    }
    if (isSessionBusy(session)) continue
    clearMcpApplyPending(taskId)
    await applySessionMcpChange(task, session, 'omp.capMcpApplied', undefined, true)
  }
  if (Object.keys(pendingMcpApply.value).length === 0) stopMcpPendingTimer()
}

/**
 * 把本会话的允许集落进引擎。
 *
 * 1. 全局停用的服务器：补写用户级 `enabledServers` 名单（排队期间不写）。
 * 2. 热重载：写 overlay → 等 omp 的配置轮询 → 下发 `/mcp reload`。
 * 3. 旧引擎：重启会话；忙碌（判定后被新回合抢先）则重新排队，启动失败不再重试。
 */
async function applySessionMcpChange(
  task: OpenTask,
  session: OmpSession,
  announceKey: string,
  announceParams?: Record<string, unknown>,
  quiet = false,
): Promise<void> {
  const sessionId = session.state.status.sessionId
  if (!sessionId) return
  // 排队期间会话被关闭 / 重启：旧 session 对象不再代表任何进程，别往孤儿 overlay 里写
  if (getTaskSession(task.taskId) !== session) return
  const announce = () =>
    toast(announceParams ? t(announceKey, announceParams) : t(announceKey), { type: 'success' })

  const unlisted = sessionUnlistedMcpServers(sessionId)
  const written: string[] = []
  try {
    for (const name of unlisted) {
      await setMcpSessionOverride(name, true)
      written.push(name)
    }
  } catch (error) {
    for (const name of written) void setMcpSessionOverride(name, false).catch(() => undefined)
    // 本次没写成的解禁项退回停用；其他开关的覆盖保持不动
    for (const name of unlisted) setSessionMcpAllowed(sessionId, name, false, true)
    toast(error instanceof Error ? error.message : t('omp.capLoadFailed'), { type: 'error' })
    return
  }

  if (await canLiveReloadMcp()) {
    try {
      // 与 spawn 时同一口径：默认集 ∪ 本会话打开 − 本会话关闭
      const allowedSet = resolveSessionMcpAllowed(sessionId, mcpDefaultSet.defaultSetFor(projectConfigPathOf(task.workspace)))
      await setSessionMcpOverlay(task.tabId, allowedSet, projectConfigPathOf(task.workspace))
      // omp 的 settings 轮询（500ms）+ debounce（200ms）：等新名单落进引擎再触发重连
      await new Promise((resolve) => setTimeout(resolve, MCP_OVERLAY_SETTLE_MS))
      await session.prompt('/mcp reload', 'followUp', undefined, true)
      announce()
      return
    } catch (error) {
      // overlay 没写成 / 命令没下发：回落重启，语义与改造前一致（历史不丢）
      logWarn('mcp', '会话级 MCP 热重载失败，回落重启', {
        session: sessionId,
        tab: task.tabId,
        reason: error instanceof Error ? error.message : String(error),
      })
    }
  }

  const outcome = await restartTaskSession(task, announceKey, announceParams, quiet)
  if (outcome === 'restarted') {
    // quiet 路径（自动应用）不在 restartTaskSession 里播报，这里补一次
    if (quiet) announce()
    return
  }
  if (outcome === 'busy') {
    // 两次判定之间会话又忙起来：重新排队，下一拍再试
    markMcpApplyPending(task.taskId)
    ensureMcpPendingTimer()
  }
  // failed：startFailedToast 已经说明原因，不再重试
}


/**
 * 启动时的「打开哪个会话？」清单：异常会话 + 最近会话，同一弹窗。
 *
 * 异常段来自持久化运行记录（侧栏红点同源：失败 + 未过期 + 未看过），置顶且不受
 * 数量限制；普通段按最后活跃时间倒序补足 `RECENT_SESSION_PICK_LIMIT` 个。
 * 依据运行记录判定，而不是会话文件内容——「异常」指上一次回合没跑完。会话文件
 * 已消失 / 已归档 / 子代理的条目不列：点「打开」必然失败的动作不该出现在列表里。
 */
const RECENT_SESSION_PICK_LIMIT = 5

const abnormalItems = ref<AbnormalSessionItem[]>([])
const abnormalOpen = ref(false)

async function promptAbnormalSessions(): Promise<void> {
  if (!settings.startupSessionPickerEnabled) return
  // 远程端不弹：这是桌面应用启动时的恢复流程，远程页面没有「上次崩溃」；布局一重建
  // 还会再弹一次，而默认勾选的最新会话往往正在桌面运行，点「打开」就会去 resume 它。
  if (!isTauriRuntime()) return
  // 记录收成最终态（幂等；侧栏也调，谁先挂载谁生效）
  reconcileOnStart()
  // 标题 / cwd 来自会话列表：冷启动时扫描可能还没回来，等它 settle 再列。
  // 拿不到列表就不弹——没有 cwd 的会话起不来，弹了只会让人点出一个错误。
  await tasksStore.loadTasks(true).catch(() => undefined)
  const deadline = Date.now() + 5000
  while (!tasksStore.tasks.length && (tasksStore.loading || tasksStore.refreshing) && Date.now() < deadline) {
    await new Promise((resolve) => window.setTimeout(resolve, 120))
  }
  // 运行记录可能随强杀 / 更新安装一起丢：拿会话文件尾部补判「上次没跑完」，
  // 必须在读 failedRunRecords 之前完成，补出来的失败才会进这次清单
  await reconcileUnfinishedSessions(
    tasksStore.tasks
      .filter((task) => !projectsStore.isSessionArchived(task.id))
      .map((task) => ({ id: task.id, file: task.file, modified: task.modified })),
  ).catch(() => undefined)
  const failures = failedRunRecords()
  const known = new Map(tasksStore.tasks.map((task) => [task.id, task]))
  const items: AbnormalSessionItem[] = []
  const seen = new Set<string>()
  for (const { taskId, record } of failures) {
    const task = known.get(taskId)
    if (!task || projectsStore.isSessionArchived(taskId)) continue
    items.push({
      id: taskId,
      title: projectsStore.sessionTitleOf(taskId, task.title || t('omp.unnamedSession')),
      project: projectNameOf(task.cwd),
      reason: record.reason === INTERRUPTED_REASON ? t('omp.sessionRunInterrupted') : record.reason,
      code: record.code,
      abnormal: true,
      modified: task.modified,
    })
    seen.add(taskId)
  }
  // 普通段：最近会话按时间倒序补足（已在异常段出现过的不重复列）
  const recent = [...tasksStore.tasks]
    .filter((task) => !seen.has(task.id) && !projectsStore.isSessionArchived(task.id))
    .sort((a, b) => b.modified - a.modified)
    .slice(0, RECENT_SESSION_PICK_LIMIT)
  for (const task of recent) {
    items.push({
      id: task.id,
      title: projectsStore.sessionTitleOf(task.id, task.title || t('omp.unnamedSession')),
      project: projectNameOf(task.cwd),
      reason: '',
      code: 0,
      abnormal: false,
      modified: task.modified,
    })
  }
  if (!items.length) return
  abnormalItems.value = items
  abnormalOpen.value = true
}

/**
 * 逐个打开勾选的异常会话，并各发一条「继续」接着跑。
 *
 * 串行而不是并发：每个会话都要起一个 omp 进程，并发拉起会在存活上限上互相挤
 * （回到 LRU 回收），而这里恰恰是「刚起来就要干活」，不能被回收。
 * 单条失败只提示、不中断：用户选的是一批，一条起不来不该把其余也废掉。
 */
async function continueAbnormalSessions(ids: string[]): Promise<void> {
  abnormalOpen.value = false
  const targets = abnormalItems.value.filter((item) => ids.includes(item.id))
  let firstOpened = ''
  for (const item of targets) {
    const task = tasksStore.tasks.find((entry) => entry.id === item.id)
    if (!task) continue
    try {
      // 已经打开的会话直接复用进程（不能 resume 出第二个 omp 进程互踩）
      const existing = openTasks.value.find((entry) => entry.taskId === item.id)
      const live = existing ? getSession(existing.tabId) : undefined
      let session: OmpSession | null =
        live && !live.isDisposed && !live.state.status.exited && live.state.status.exitCode === null
          ? live
          : null
      if (!session) {
        const created = await createSession({
          taskId: item.id,
          title: item.title,
          resumeId: item.id,
          workspace: task.cwd || settings.activeWorkspace,
        })
        await created.ready
        session = created.session
      }
      if (session.isDisposed || session.state.status.exited) throw new Error(t('omp.startFailed'))
      // 只有异常会话发「继续」接着跑；普通会话只打开，发消息会打断用户
      if (item.abnormal) {
        await session.prompt(t('omp.abnormalContinuePrompt'))
        // 回合一开始 markRunStarted 就覆盖了失败记录，侧栏红点随之消失，无需额外记账
      }
      firstOpened ||= item.id
    } catch (error) {
      const detail = error instanceof Error ? error.message.trim() : ''
      toast(`${item.title}：${detail || t('omp.startFailed')}`, { type: 'error', duration: 5_000 })
    }
  }
  // 跳到第一条打开的会话，让用户直接看到；一条都没成时留在原地
  if (firstOpened) {
    const cwd = tasksStore.tasks.find((entry) => entry.id === firstOpened)?.cwd ?? ''
    void router.push({ path: '/workbench', query: { task: firstOpened, cwd, t: String(Date.now()) } })
  }
}


/**
 * 用户主动关闭当前标签。
 *
 * 关闭即视为「看过这个会话的失败」：红点是「你还没处理」的提醒，用户点开看过
 * 又关掉了，标记就该撤掉（之后真再失败一次会重新亮起）。
 *
 * 放在 killTaskSession 之前——它会解绑会话，失败时刻就取不到了。
 * 只走这条 UI 路径：归档等内部关标签的场景不算「看过」。
 */
function closeActiveTask(): void {
  const taskId = activeTaskId.value
  if (!taskId || taskId === 'new') return
  acknowledgeTaskFailure(taskId)
  closeTask(taskId)
}

function releaseTaskResources(task: OpenTask, options: { preserveQueue?: boolean } = {}): void {
  taskMaxCosts.delete(task.tabId)
  // 该会话名下开的终端整批回收：终端跟会话绑定，会话关了终端不该继续跑
  // （关 tab 走 TerminalView 卸载 → stopPty，Rust 侧 Job 连根终止，dev server
  // 之类的后代一并带走）。终端里想保长任务的用户会在关闭前看到面板还在，自行取舍。
  const closedTerminals = terminalStore.terminateOwner(task.taskId)
  if (closedTerminals.length > 0) {
    toast(t('omp.terminalClosedWithSession', { n: closedTerminals.length }), { type: 'info' })
  }
  // 已关会话的未发送草稿一并作废（ ComposerBar 卸载保存会因 dispose 跳过，
  // 这里兜住关闭后台会话的情况，防快照泄漏与恢复时串稿）。快照键是 tabId。
  discardComposerState(composerStateKey(task.tabId))
  discardSessionUi(task.tabId)
  // 桌面操作提示的 per-session 记账随会话关闭回收
  forgetDesktopActivitySession(task.tabId)
  discardTranscriptCollapse(task.tabId)
  // 临时提示词同批回收：会话已关，「仅本次有效」的条目不该留在 sessionStorage 里
  discardTempPrompts(task.tabId)
  // 待发送队列的存档桶一并丢弃：会话已关，留着就是永不回收的孤儿条目
  if (!options.preserveQueue) useOmpQueueStore().discardScope(task.taskId)
  // 完成通知的记账同样按 tabId 存：不清理的话 Map 会随开过的会话数无限增长
  // （与上面几处同类孤儿状态同点回收）
  onTaskClosed(task)
  // MCP 会话级覆盖同批回收：会话已关，下次重开该会话应按默认集加载
  // （键是 sessionId，与 taskId 同值：resume 时 createSession 传的就是它）
  //
  // 临时解禁的服务器要连磁盘上的 enabledServers 名单一起清：那是用户级共享字段，
  // 留着会让 CLI 等其他客户端也看到这些服务器被解禁（本方案的固有代价，
  // 清理是唯一的补救）。本函数是同步的（UI 关闭流程），清理走 void + catch：
  // 失败只提示，不阻断关闭——卡住会让覆盖表都回收不掉，那比残留名单更糟。
  const unlisted = sessionUnlistedMcpServers(task.taskId)
  for (const name of unlisted) {
    void setMcpSessionOverride(name, false).catch((error) => {
      toast(error instanceof Error ? error.message : t('omp.capLoadFailed'), { type: 'error' })
    })
  }
  discardSessionMcpOverrides(task.taskId)
  // 排队的开关改动随会话关闭一并作废：覆盖表已回收，再应用只会把旧意图写进新进程
  clearMcpApplyPending(task.taskId)
}

function closeTask(taskId: string) {
  const task = openTasks.value.find((item) => item.taskId === taskId)
  if (task) {
    logInfo('session', '关闭会话标签', { taskId, tabId: task.tabId, title: task.title })
    // 主动关闭标签 = 一并结束后台进程（释放内存）；会话记录保留，可从侧栏再次恢复
    killTaskSession(taskId)
    stopTasksRefreshTimers()
    releaseTaskResources(task)
    openTasks.value = openTasks.value.filter((item) => item.taskId !== taskId)
    if (activeTaskId.value === taskId) {
      // 显式跳到欢迎态（task=new），否则 onActivated 的「恢复最近会话」会把刚关的任务又拉回来
      void router.push({ path: '/workbench', query: { task: 'new' } })
    }
  }
}


/** 路由 query 驱动：打开历史任务；t 是同任务重新打开的意图令牌，必须显式监听 */
watch(
  () => [route.query.task, route.query.cwd, route.query.t, route.query.files],
  async ([task, cwd, , files]) => {
    if (route.path !== '/workbench') return
    if (!task || task === 'new') return
    const taskId = String(task)
    // 归档会话在创建进程前拒绝：直达旧链接 / 刷新不能绕过回收站状态。
    // 必须早于 createSession —— 建了进程再关是白起一次 omp 进程。
    if (projectsStore.isSessionArchived(taskId)) {
      if (activeTaskId.value === taskId) await router.replace({ path: '/workbench', query: { task: 'new' } })
      return
    }
    const existing = openTasks.value.find((item) => item.taskId === taskId)
    if (existing?.remoteHostId && existing.connectionLost) {
      await restartTaskSession(existing, 'omp.remoteDev.reconnected')
      return
    }
    const remoteTask = tasksStore.remoteTasks.find((item) => item.id === taskId)
    if (remoteTask && !existing) {
      await createSession({
        taskId,
        title: remoteTask.title,
        resumeId: taskId,
        workspace: remoteTask.cwd,
        remoteHostId: remoteTask.remoteHostId,
        backend: remoteTask.backend,
        remoteWorkspace: remoteTask.remoteWorkspace,
        ...(remoteTask.backend === 'hermes' ? { hermesMode: true } : {}),
      }).catch(startFailedToast)
      return
    }
    if (existing) {
      const session = getSession(existing.tabId)
      // 释放只回收 omp 进程，工作台条目可能还在；仅当会话仍存活时才复用。
      const live = !!session && !session.isDisposed && !session.state.status.exited && session.state.status.exitCode === null
      if (live) {
        // 会话已开着（搜索里点的正是当前会话）：意图直接搬到它的 tabId
        claimPendingJump(taskId, existing.tabId)
        if (files === '1') openRemoteFileTree(existing)
        return
      }
      // 远端会话不能落入下面的本地 resume 兜底：它没有本机会话文件，
      // 且工作区是服务器路径。必须带着主机身份重连。
      if (existing.remoteHostId) {
        await restartTaskSession(existing, 'omp.remoteDev.reconnected')
        return
      }
      // 自然退出已释放 runtime；重开前再从注册表摘除旧 tabId，避免每次重开
      // 都留下一个持有 transcript / 回调的 OmpSession。
      session?.dispose()
      removeSession(existing.tabId)
      openTasks.value = openTasks.value.filter((item) => item.tabId !== existing.tabId)
    }
    // 迁移没跟上的兜底：新建会话的 openTasks 条目可能还留着 new-<ts>（adoptSessionFileId
    // 的重试窗口没抢到 sessionId，或补刷侧栏早于它），而侧栏早就扫到了 omp 会话文件 id。
    // 用户点侧栏那一行时按文件 id 找不到条目，往下走会 resume 同一个会话文件、起第二个
    // omp 进程，还新开一个 tab——原 tab 里未发送的草稿按 tabId 存档，从此取不回来
    // （表现为「切到别的会话再切回，内容消失」）。
    // 这里按 sessionId 反查在册会话：命中就补做迁移（改键 + 补绑定）并复用同一 tab。
    const bySessionId = allSessions().find(
      (session) => !session.isDisposed && session.state.status.sessionId === taskId,
    )
    if (bySessionId) {
      const stale = openTasks.value.find((item) => item.tabId === bySessionId.tabId)
      if (stale) {
        bindTaskSession(taskId, bySessionId.tabId)
        claimPendingJump(taskId, bySessionId.tabId)
        if (stale.taskId !== taskId) {
          dropTaskBinding(stale.taskId)
          rekeyRunLog(bySessionId, taskId)
          rekeySessionKeepAlive(stale.taskId, taskId)
          rekeySessionMemories(stale.taskId, taskId)
        }
        stale.taskId = taskId
        return
      }
    }
    // 定时任务后台执行中的会话：注册表里已绑定该 taskId，直接挂回工作台复用同一进程。
    // 不挂的话下一步 createSession 会 resume 同一会话文件，起第二个 omp 进程互踩。
    // 挂载即接管：此后关闭标签 / 空闲回收按常规路径结束该进程，执行记录由 runner 收尾。
    const bound = getTaskSession(taskId)
    if (bound && !bound.isDisposed && !bound.state.status.exited && bound.state.status.exitCode === null) {
      claimPendingJump(taskId, bound.tabId)
      openTasks.value.push({
        taskId,
        tabId: bound.tabId,
        title: projectsStore.sessionTitleOf(taskId, taskId),
        workspace: String(cwd || bound.cwd || ''),
        ready: true,
        pendingTitle: false,
        pendingUnnamedTitle: false,
        // 在册会话自己知道是不是精简启动（后台定时任务/别处已起的会话也要带徽标与切模型规则）
        ...(bound.lean ? { lean: true } : {}),
      })
      return
    }
    // 临时占位 id 对应的进程已不在册：omp 磁盘上不存在该会话文件，直接回欢迎页，绝不拿它去 --resume
    if (isTemporaryTaskId(taskId)) {
      if (activeTaskId.value === taskId) await router.replace({ path: '/workbench', query: { task: 'new' } })
      return
    }
    if (!previewMode) {
      const meta: SessionMeta = {
        id: taskId,
        // 占位标题：标题槽为空时 createSession 据此置 pendingUnnamedTitle，
        // 用户在本会话发第一条消息后补命名；omp 自己有名字时 refreshState 会覆盖它
        title: t('omp.unnamedSession'),
        // 用 || 而非 ??：侧栏会话的 cwd 可能是空字符串，空目录会让子进程启动直接失败
        cwd: String(cwd || settings.activeWorkspace || ''),
        file: '',
        timestamp: '',
        modified: 0,
        size: 0,
      }
      try {
        // 打开历史会话默认只读回看：续跑（/retry 会产生费用）只由异常恢复链路显式触发，
        // 不再从 URL 带意图，避免任何链接都能让引擎重跑一回合。
        await createSession({
          taskId,
          title: meta.title,
          resumeId: meta.id,
          workspace: meta.cwd,
        })
      } catch (error) {
        startFailedToast(error)
      }
    }
  },
  { immediate: true },
)


  return {
    previewMode,
    openTasks,
    activeTaskId,
    activeTask,
    activeSession,
    mcpDefaultSet,
    mcpLiveReload,
    clearContextSupported,
    defaultSessionTitle,
    titleFromText,
    autoNameSession,
    refreshTasksSoon,
    ensureWorkspace,
    startFailedToast,
    createSession,
    adoptSessionFileId,
    onSessionSwitched,
    openHistoryTask,
    restartSession,
    restartTaskSession,
    restartSessionForMemories,
    applySessionMaxCost,
    canLiveReloadMcp,
    onToggleSessionMcp,
    ensureMcpPendingTimer,
    stopMcpPendingTimer,
    abnormalItems,
    abnormalOpen,
    promptAbnormalSessions,
    isSessionRecovering: (taskId: string) => recoveringTasks.has(taskId),
    recoveryAttempts: (taskId: string) => recoveryAttempts.get(taskId) ?? 0,
    continueAbnormalSessions,
    closeActiveTask,
    closeTask,
  }
}

/** 会话生命周期、恢复、MCP 热重载与异常恢复；UI 展示状态由宿主注入。 */
export function useWorkbenchSessions(options: SessionOptions): WorkbenchSessions {
  return buildWorkbenchSessions(options)
}
