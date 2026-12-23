import { watch, type Ref } from 'vue'
import type { useRoute, useRouter } from 'vue-router'
import { confirmDialog, confirmDialogAction, isImeKeyEvent, toast } from '@/components/MyUI'
import { gitWorktreeCreate, gitWorktreeList, listContextFiles, remoteSetEnabled } from '@/api/omp/commands'
import type { OmpSession } from '@/services/omp/rpc-client'
import type { useOmpSettingsStore } from '@/stores/modules/omp-settings'
import type { useOmpProjectsStore } from '@/stores/modules/omp-projects'
import { useOmpFlowLibraryStore } from '@/stores/modules/omp-flow-library'
import { rememberWorktreeOwner, worktreeOwnerOf } from '@/services/omp/worktree-owners'
import { compactSession, handoffSession } from '@/services/omp/context-guard'
import { isRemoteLeaseStale, stripRemoteErrorCode } from '@/services/omp/remote-dev'
import { parsePromptSequence } from '@/utils/prompt-sequence'
import { stripModeDirective, stripSkillExpansion } from '@/config/ompPrompts'
import { logInfo } from '@/services/logger'
import type ComposerBar from './ComposerBar.vue'
import type { useComposerExtras } from './composer-extras'
import type { NewSessionBranchChoice } from './session-branch'
import { saveWelcomeDraft, saveWelcomeGoal, type WelcomeGoalDraft } from './welcome-draft'
import type { ComposerSentContext, CreateSessionOptions, CreatedSession, OpenTask } from './workbench-types'

/**
 * 新会话的临时 taskId（`new-<ts>` 形态，id 就位后迁到 omp 会话文件 id）。
 *
 * **必须唯一**：`Date.now()` 只有毫秒精度，连发两单（自动化、脚本、连点）
 * 会落在同一毫秒里，两个会话共用一个 key——人格、记忆、护栏、排队项全按这个
 * key 存，于是第二个会话捡到第一个会话的人格。尾部加单调计数兜住同毫秒。
 *
 * 计数放模块级：工作台组件可能同时挂载多份（keep-alive + 弹层），组件内的
 * 计数各自从 1 开始，同一毫秒里照样撞。
 */
let temporaryTaskSeq = 0
export function nextTemporaryTaskId(): string {
  temporaryTaskSeq += 1
  return `new-${Date.now()}-${temporaryTaskSeq}`
}

/** 是否为新建会话尚未迁移成本地文件 id 前的临时占位 taskId（永远不存在于 omp 磁盘会话中）。 */
export function isTemporaryTaskId(id: string | null | undefined): boolean {
  return typeof id === 'string' && /^new-\d+-\d+$/.test(id)
}

/** 超过该阈值才记录新会话启动分段耗时，避免正常路径刷日志 */
const SLOW_SESSION_START_MS = 3000

interface WelcomeOptions {
  route: ReturnType<typeof useRoute>
  router: ReturnType<typeof useRouter>
  settings: ReturnType<typeof useOmpSettingsStore>
  projectsStore: ReturnType<typeof useOmpProjectsStore>
  extras: ReturnType<typeof useComposerExtras>
  activeTask: Ref<OpenTask | null>
  openTasks: Ref<OpenTask[]>
  activeSession: Ref<OmpSession | null>
  welcomeDraft: Ref<string>
  /** 欢迎态预选目标（可选注入：旧调用方/测试不传即视为无目标） */
  welcomeGoal?: Ref<WelcomeGoalDraft | null>
  welcomeMaxCost?: Ref<number | undefined>
  creating: Ref<boolean>
  pendingSequence: Ref<string[]>
  handleSlashKeydown: (event: KeyboardEvent) => boolean
  handleWelcomeFileKeydown: (event: KeyboardEvent) => boolean
  currentProjectHome: Ref<string>
  selectedRemoteHostId: Ref<string>
  remoteWorkspace: Ref<string>
  hermesMode: Ref<boolean>
  newSessionBranch: Ref<NewSessionBranchChoice | null>
  newSessionWorktree: Ref<boolean>
  newSessionLean: Ref<boolean>
  composerRef: Ref<InstanceType<typeof ComposerBar> | null>
  ensureWorkspace: () => Promise<string>
  createSession: (options: CreateSessionOptions) => Promise<CreatedSession>
  defaultSessionTitle: () => string
  titleFromText: (text: string) => string
  autoNameSession: (session: OmpSession | null, taskId: string, rawText: string) => Promise<void> | void
  refreshTasksSoon: () => void
  startFailedToast: (error: unknown) => void
  restartTaskSession: (task: OpenTask, reasonKey: string) => Promise<unknown>
  sessionCommandPending: Ref<boolean>
  t: ReturnType<typeof import('@/composables/useLocale').useLocale>['t']
}

/** 欢迎态首条消息、快捷提示词与会话命令入口。 */
export function useWorkbenchWelcome(options: WelcomeOptions) {
  const {
    route,
    router,
    settings,
    projectsStore,
    extras,
    activeTask,
    openTasks,
    activeSession,
    welcomeDraft,
    welcomeGoal,
    welcomeMaxCost,
    creating,
    pendingSequence,
    handleSlashKeydown,
    handleWelcomeFileKeydown,
    currentProjectHome,
    selectedRemoteHostId,
    remoteWorkspace,
    hermesMode,
    newSessionBranch,
    newSessionWorktree,
    newSessionLean,
    composerRef,
    ensureWorkspace,
    createSession,
    defaultSessionTitle,
    titleFromText,
    autoNameSession,
    refreshTasksSoon,
    startFailedToast,
    restartTaskSession,
    sessionCommandPending,
    t,
  } = options
  const flowLibraryStore = useOmpFlowLibraryStore()

  /**
   * 把欢迎态预选目标登记到新会话。不 await：目标登记不该挡住首条消息，
   * 且 `goal create` 不会自动起跑 agent（只影响下一轮）。
   */
  function applyGoalDraft(session: OmpSession, draft: WelcomeGoalDraft | null): void {
    const objective = draft?.objective.trim()
    if (!objective) return
    void session
      .goal('create', { objective, tokenBudget: draft?.tokenBudget })
      .catch((error: unknown) => {
        // 不恢复预选：首条消息成功后它已被消费，迟到的失败回写会让下个会话意外带上旧目标
        toast(`${t('omp.goalCreateFailed')}${error instanceof Error ? error.message : String(error)}`, { type: 'error' })
      })
  }

  function onWelcomeKeydown(event: KeyboardEvent): void {
    if (isImeKeyEvent(event)) return
    if (handleSlashKeydown(event)) return
    if (handleWelcomeFileKeydown(event)) return
    if (event.key !== 'Enter' || event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) return
    event.preventDefault()
    void sendWelcomeMessage()
  }

  async function prepareSessionWorktree(
    workspace: string,
    choice: NewSessionBranchChoice | null,
    isolate: boolean,
  ): Promise<{ workspace: string; worktreePath: string; sourceCwd: string } | null> {
    // 分支已在其他 worktree 中检出：git 不允许重复检出，直接在那个目录里开
    // 会话（与 worktree 列表的「新建会话」一致），不再创建新工作树。
    if (choice?.worktreePath) {
      // workspace 本身可能就是工作树：归属记到源项目，避免写出「工作树 → 工作树」链；
      // 未登记的 workspace 用 git worktree list 找主检出，不能拿它自己当归属（否则
      // 复用主检出时会把主检出登记成工作树，侧栏/项目归组会错位）。
      const owner =
        worktreeOwnerOf(workspace) ||
        (await gitWorktreeList(workspace).catch(() => null))?.find((entry) => entry.isMain)?.path ||
        workspace
      rememberWorktreeOwner(choice.worktreePath, owner)
      return { workspace: choice.worktreePath, worktreePath: choice.worktreePath, sourceCwd: workspace }
    }
    const explicit = !!choice && (choice.isNew || !choice.isCurrent)
    if (!isolate && !explicit) return { workspace, worktreePath: '', sourceCwd: '' }
    const options = choice?.isNew
      ? { newBranch: choice.name }
      : explicit
        ? { checkoutBranch: choice!.name }
        : undefined
    try {
      const created = await gitWorktreeCreate(workspace, options)
      if (!created?.path) throw new Error(t('omp.worktreeCreateEmpty'))
      rememberWorktreeOwner(created.path, created.sourceCwd || workspace)
      toast(t('omp.worktreeCreated', { branch: created.branch }), { type: 'info' })
      return { workspace: created.path, worktreePath: created.path, sourceCwd: workspace }
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      toast(t('omp.worktreeCreateAborted', { reason }), { type: 'error' })
      return null
    }
  }

  const PROJECT_INIT_DECLINED_PREFIX = 'omp.project-init-declined:'

  async function shouldOfferProjectInit(workspace: string, text: string): Promise<boolean> {
    if (text.startsWith('/')) return false
    const projectPath = currentProjectHome.value || workspace
    const declinedKey = `${PROJECT_INIT_DECLINED_PREFIX}${projectPath}`
    if (localStorage.getItem(declinedKey) === '1') return false
    const files = await listContextFiles(projectPath).catch(() => null)
    if (!Array.isArray(files)) return false
    if (files.some((file) => file.kind === 'agents' && file.scope === 'project' && file.exists)) return false
    const confirmed = await confirmDialogAction({
      title: t('omp.projectInitTitle'),
      message: t('omp.projectInitConfirm', { project: projectsStore.projectNameOf(projectPath) }),
      type: 'info',
      confirmButtonText: t('omp.projectInitAction'),
      cancelButtonText: t('omp.projectInitCancel'),
    })
    if (confirmed === 'cancel') localStorage.setItem(declinedKey, '1')
    return confirmed === 'confirm'
  }

  async function sendWelcomeMessage(queueTexts: string[] = []): Promise<void> {
    const text = welcomeDraft.value.trim()
    const welcomeDraftAtSend = welcomeDraft.value
    if (!text || creating.value || extras.optimizing.value) return
    const startedAt = Date.now()
    // 目标快照：会话起来后登记；Hermes 后端没有 omp goal，跳过
    const goalDraft = hermesMode.value && selectedRemoteHostId.value ? null : (welcomeGoal?.value ?? null)
    creating.value = true
    let taskId = ''
    let title = ''
    let workspace = ''
    let remoteHostId: string | undefined
    let remoteWorkspacePath: string | undefined
    let remoteHermesGatewayUrl: string | undefined
    let remoteHermesTunnelId: string | undefined
    let preparedSource: Awaited<ReturnType<typeof prepareSessionWorktree>> | null = null
    remoteHostId = selectedRemoteHostId.value || undefined
    remoteWorkspacePath = remoteHostId ? remoteWorkspace.value : undefined
    const remoteBackend = remoteHostId && hermesMode.value ? 'hermes' as const : 'omp' as const
    const taskAtRoute = String(route.query.task ?? '')
    let createStartedAt = 0
    let createdSessionAt = 0
    let navigatedAt = 0
    let readyAt = 0

    /**
     * 进入会话页 / 同步真实会话 id。
     *
     * `afterReady=false`：createSession 一返回就先用临时 taskId 切进会话页，
     * 让 omp 冷启动期间显示「正在启动会话…」而不是把用户扣在欢迎页（实测 10s+）。
     * `afterReady=true`：initialLoad 完成后的兜底——adoptSessionFileId 通常已把
     * 路由替换成会话文件 id；若还没换且 id 已就位就补一次 replace。
     * 路由失败只降级为停在欢迎态，不抛出。
     */
    const enterSession = async (session: OmpSession, tempTaskId: string, afterReady: boolean): Promise<boolean> => {
      if (session.isDisposed || session.state?.status?.exited) return false
      const current = String(route.query.task ?? '')
      const sessionId = session.state?.status?.sessionId || ''
      const target = afterReady && sessionId ? sessionId : tempTaskId
      if (current === taskAtRoute) {
        await router.push({ path: '/workbench', query: { task: target, cwd: workspace } }).catch(() => undefined)
        return String(route.query.task ?? '') === target
      }
      if (afterReady && current === tempTaskId && sessionId) {
        await router.replace({ path: '/workbench', query: { task: sessionId, cwd: workspace } }).catch(() => undefined)
        return true
      }
      return current === target
    }

    const consumeWelcomeDraft = (sourceCwd: string) => {
      if (welcomeDraft.value !== welcomeDraftAtSend) return
      welcomeDraft.value = ''
      saveWelcomeDraft(sourceCwd, '', { hostId: remoteHostId, backend: remoteBackend })
      extras.resetAfterSend()
      // 目标已登记到这个会话：清掉预选与持久化键，避免下个新会话重复带上。
      // 这里必须显式写存储：消费发生时已在会话态，composer 的保存 watch 会跳过。
      if (welcomeGoal && welcomeGoal.value === goalDraft) {
        welcomeGoal.value = null
        saveWelcomeGoal(sourceCwd, null, { hostId: remoteHostId, backend: remoteBackend })
      }
    }
    try {
      workspace = await ensureWorkspace()
      pendingSequence.value = queueTexts
      if (remoteHostId) {
        if (!remoteWorkspacePath) {
          toast(t('omp.remoteDev.chooseDirFirst'), { type: 'warning' })
          return
        }
        workspace = remoteWorkspacePath
      } else {
        if (projectsStore.restoreProjectIfArchived(workspace)) {
          toast(t('omp.projectReactivated', { project: projectsStore.projectNameOf(workspace) }), { type: 'info' })
        }
        preparedSource = await prepareSessionWorktree(workspace, newSessionBranch.value, newSessionWorktree.value)
        if (!preparedSource) return
        workspace = preparedSource.workspace
      }
      const initBeforePrompt = remoteHostId ? false : await shouldOfferProjectInit(preparedSource?.sourceCwd || workspace, text)
      taskId = nextTemporaryTaskId()
      title = text.startsWith('/') ? defaultSessionTitle() : titleFromText(text) || defaultSessionTitle()
      if (remoteHostId && hermesMode.value) {
        remoteHermesGatewayUrl = ''
        remoteHermesTunnelId = ''
      }
      createStartedAt = Date.now()
      const leanForNew = !remoteHostId && newSessionLean.value
      const { session, ready: sessionReady } = await createSession({
        taskId,
        title,
        workspace,
        remoteHostId,
        ...(leanForNew ? { lean: true } : {}),
        remoteWorkspace: remoteWorkspacePath,
        hermesGatewayUrl: remoteHermesGatewayUrl,
        hermesTunnelId: remoteHermesTunnelId,
        hermesMode: Boolean(remoteHostId && hermesMode.value),
        maxCost: welcomeMaxCost?.value,
      })
      // 精简开关只作用于本次新建，不残留到下一个欢迎态。
      if (leanForNew) newSessionLean.value = false
      createdSessionAt = Date.now()
      // 立刻切到会话页：omp 冷启动期间 TranscriptPane 显示「正在启动会话…」，
      // 临时 taskId 的路由由 adoptSessionFileId 迁移成真实 id；刷新拿临时 id
      // 会被路由 watcher 送回欢迎页，不会当历史会话去 --resume。
      if (await enterSession(session, taskId, false)) navigatedAt = Date.now()
      applyGoalDraft(session, goalDraft)
      if (initBeforePrompt) {
        try {
          await session.prompt('/init', 'followUp')
        } catch (error) {
          toast(error instanceof Error ? error.message : t('omp.sendFailed'), { type: 'error' })
        }
      }
      const message = extras.buildMessage(text, session)
      const modeCommit = extras.takeModeDirectiveCommit()
      const images = remoteHostId ? [] : extras.buildImages()
      const firstPrompt = session.prompt(message, 'followUp', images)
      void firstPrompt.catch(() => undefined)
      // initialLoad（refreshState + loadHistory）只作为首条消息下发与 id 同步的闸门，
      // 不再阻塞切页——切页已在 createSession 返回时完成。
      await sessionReady
      readyAt = Date.now()
      // 兜底：adoptSessionFileId 没来得及把路由换成真实 id 时补一次。
      if (await enterSession(session, taskId, true) && !navigatedAt) navigatedAt = Date.now()
      try {
        await firstPrompt
        consumeWelcomeDraft(preparedSource?.sourceCwd || workspace)
        modeCommit?.()
        void autoNameSession(session, taskId, text)
      } catch (error) {
        toast(error instanceof Error ? error.message : t('omp.sendFailed'), { type: 'error' })
        void composerRef.value?.fillDraft(text, { overwrite: false })
      }
      const finishedAt = Date.now()
      if (finishedAt - startedAt >= SLOW_SESSION_START_MS) {
        logInfo('session', '新会话启动耗时', {
          taskId,
          tabId: session.tabId,
          totalMs: finishedAt - startedAt,
          preMs: createStartedAt - startedAt,
          createMs: createdSessionAt - createStartedAt,
          navMs: navigatedAt ? navigatedAt - createdSessionAt : -1,
          readyMs: readyAt - createdSessionAt,
          promptMs: finishedAt - readyAt,
        })
      }
      refreshTasksSoon()
    } catch (error) {
      // 已提前切进会话页却在 ready 前失败：送回欢迎态，别让用户留在空会话页。
      if (navigatedAt && String(route.query.task ?? '') === taskId) {
        await router.replace({ path: '/workbench', query: { ...route.query, task: taskAtRoute || 'new' } }).catch(() => undefined)
      }
      const message = error instanceof Error ? error.message : String(error)
      if (remoteHostId && isRemoteLeaseStale(message)) {
        const takeover = await confirmDialog({
          title: t('omp.remoteDev.takeoverTitle'),
          message: stripRemoteErrorCode(message),
          type: 'warning',
          confirmButtonText: t('omp.remoteDev.takeover'),
        })
        if (takeover) {
          try {
            const { session: retriedSession, ready: retriedReady } = await createSession({
              taskId,
              title,
              workspace,
              remoteHostId,
              remoteWorkspace: remoteWorkspacePath,
              remoteForce: true,
              hermesGatewayUrl: remoteHermesGatewayUrl,
              hermesTunnelId: remoteHermesTunnelId,
              hermesMode: Boolean(remoteHostId && hermesMode.value),
              maxCost: welcomeMaxCost?.value,
            })
            if (await enterSession(retriedSession, taskId, false)) navigatedAt = Date.now()
            applyGoalDraft(retriedSession, goalDraft)
            const retryMessage = extras.buildMessage(text, retriedSession)
            const retryPrompt = retriedSession.prompt(retryMessage, 'followUp', remoteHostId ? [] : extras.buildImages())
            void retryPrompt.catch(() => undefined)
            await retriedReady
            await enterSession(retriedSession, taskId, true)
            await retryPrompt
            consumeWelcomeDraft(preparedSource?.sourceCwd || workspace)
            void autoNameSession(retriedSession, taskId, text)
          } catch (retryError) {
            startFailedToast(retryError)
          }
          return
        }
      }
      startFailedToast(error)
    } finally {
      pendingSequence.value = []
      creating.value = false
    }
  }

  // 离开工作台（含切到别的页面）即复位开关，避免下次新建无意带精简参数。
  watch(
    () => route.path,
    (path) => {
      if (path !== '/workbench') newSessionLean.value = false
    },
  )

  watch(
    () => [route.query.task, route.query.flow, route.query.t] as const,
    async ([task, flow]) => {
      if (route.path !== '/workbench' || !flow || task !== 'new') return
      const request = flowLibraryStore.consumeRun()
      if (!request) return
      if (request.cwd) settings.setActiveWorkspace(request.cwd)
      welcomeDraft.value = request.text
      if (request.mode === 'send') await sendWelcomeMessage()
    },
    { immediate: true },
  )

  function onSessionBranched(text: string): void {
    const draft = stripSkillExpansion(stripModeDirective(text)).trim()
    if (draft) void composerRef.value?.fillDraft(draft)
    composerRef.value?.focus()
  }

  function onComposerSent(text: string, context?: ComposerSentContext): void {
    const session = activeSession.value
    if (context && (context.session !== session || context.taskId !== activeTask.value?.taskId || context.sessionId !== session?.tabId)) return
    const task = openTasks.value.find((item) => item.tabId === session?.tabId)
    if (task && (task.pendingTitle || task.pendingUnnamedTitle)) refreshTasksSoon()
    void autoNameSession(context?.session ?? session, context?.taskId ?? activeTask.value?.taskId ?? '', text)
  }

  async function reconnectRemoteTask(): Promise<void> {
    const task = activeTask.value
    if (!task?.remoteHostId) return
    await restartTaskSession(task, 'omp.remoteDev.reconnected')
  }

  async function stopRemoteControl(): Promise<void> {
    await remoteSetEnabled(false)
  }

  function useQuickPrompt(prompt: string): void {
    const { segments, autoSend } = parsePromptSequence(prompt)
    if (!autoSend) {
      welcomeDraft.value = prompt
      extras.originalPrompt.value = ''
      return
    }
    welcomeDraft.value = segments[0]
    extras.originalPrompt.value = ''
    void sendWelcomeMessage(segments.slice(1))
  }

  async function runSessionCommand(action: () => Promise<unknown>): Promise<void> {
    if (sessionCommandPending.value) return
    sessionCommandPending.value = true
    try {
      await action()
    } finally {
      sessionCommandPending.value = false
    }
  }

  async function runSlashCommand(command: string): Promise<void> {
    const session = activeSession.value
    const slash = command.trim()
    if (session && session.backend !== 'hermes' && (slash === '/compact' || slash.startsWith('/compact '))) {
      await runSessionCommand(() => compactSession(session, { reason: 'manual', announce: true }))
      return
    }
    if (session && session.backend !== 'hermes' && (slash === '/handoff' || slash.startsWith('/handoff '))) {
      await runSessionCommand(() => handoffSession(session))
      return
    }
    await composerRef.value?.fillDraft(command)
    await composerRef.value?.submit()
  }

  return {
    onWelcomeKeydown,
    sendWelcomeMessage,
    onSessionBranched,
    onComposerSent,
    reconnectRemoteTask,
    stopRemoteControl,
    useQuickPrompt,
    runSlashCommand,
  }
}
