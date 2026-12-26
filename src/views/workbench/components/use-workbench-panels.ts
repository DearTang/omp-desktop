import { computed, onBeforeUnmount, ref, watch, type Ref } from 'vue'
import { confirmDialog, notify, toast } from '@/components/MyUI'
import type { OmpSession } from '@/services/omp/rpc-client'
import { hasLiveWork } from '@/services/omp/session-registry'
import {
  SIDE_WINDOW_SPLIT_DEFAULT,
  SIDE_WINDOW_SPLIT_MAX,
  SIDE_WINDOW_SPLIT_MIN,
  type useOmpSettingsStore,
} from '@/stores/modules/omp-settings'
import type { SessionUiState, SideTab } from './session-ui-state'
import { openSidePanel } from './session-ui-state'
import type { OpenTask } from './workbench-types'
import { AGENT_STATE_LABEL_KEYS, currentTurnHasTodo, currentTurnTools, summarizeTools, workflowAgentRuns } from './task-hud'

/** 欢迎态能渲染的面板：都不需要会话进程（预览可手输本机 URL 打开） */
const WELCOME_SIDE_PANELS: Partial<Record<SideTab, true>> = { files: true, git: true, preview: true }
/** 远程欢迎态没有本机预览：只允许项目文件与 Git。 */
const REMOTE_WELCOME_SIDE_PANELS: Partial<Record<SideTab, true>> = { files: true, git: true }

interface PanelOptions {
  activeSession: Ref<OmpSession | null>
  activeTask: Ref<OpenTask | null>
  sessionUi: Ref<SessionUiState>
  settings: ReturnType<typeof useOmpSettingsStore>
  welcomeRemote: Ref<boolean>
  t: ReturnType<typeof import('@/composables/useLocale').useLocale>['t']
}

/** 任务 HUD、完成通知与主副窗口拖拽：只依赖会话显示状态，不拥有会话生命周期。 */
export function useWorkbenchPanels(options: PanelOptions) {
  const { activeSession, activeTask, sessionUi, settings, welcomeRemote, t } = options

  const allTools = computed(() => (activeSession.value ? activeSession.value.state.messages.flatMap((message) => message.tools) : []))
  const hudTools = computed(() => currentTurnTools(activeSession.value?.state.messages ?? []))
  // 复用 hudTools，避免每次流式消息更新都对 messages 再扫一遍
  const hudPhases = computed(() => (currentTurnHasTodo(hudTools.value) ? (activeSession.value?.state.todos ?? []) : []))
  const hudIdle = computed(() => !hasLiveWork(activeSession.value))
  const hudSummary = computed(() =>
    summarizeTools(hudTools.value, { idle: hudIdle.value, subagents: activeSession.value?.state.subagents ?? [] }),
  )
  const hudWorkflowAgents = computed(() => {
    const session = activeSession.value
    if (!session) return []
    return workflowAgentRuns(
      session.state.workflowRuns ?? [],
      session.processStartedAt,
      Date.now(),
      session.isDisposed || session.state.status.exited === true,
    )
  })
  const hudAgents = computed(() => [...hudSummary.value.agents, ...hudWorkflowAgents.value])
  const hudRuns = computed(() => hudSummary.value.terminal.runs)

  const infoBarExpanded = computed(() => sessionUi.value.infoBarExpanded ?? settings.sessionInfoBarExpanded)
  function toggleInfoBar(): void {
    sessionUi.value.infoBarExpanded = !infoBarExpanded.value
  }
  function openSessionInfo(): void {
    sessionUi.value.infoOpen = true
  }
  const sessionNameText = computed(() => activeSession.value?.state.status.sessionName || t('omp.unnamed'))

  function openAgentTab(id: string): void {
    const agent = hudAgents.value.find((item) => item.id === id)
    // 工作流智能体有落盘子会话（sessionFile）时开右侧详情看实时转录；
    // 没落盘（旧 run / 插件未持久化）只能聚焦消息流里的进度卡并展开
    if (agent?.source === 'workflow' && !agent.sessionFile) {
      sessionUi.value.focusedWorkflowAgentId = agent.workflowAgentId ?? ''
      sessionUi.value.focusedWorkflowAgentTick += 1
      sessionUi.value.focusedAgentId = ''
      sessionUi.value.focusedRunId = ''
      return
    }
    sessionUi.value.focusedAgentId = id
    sessionUi.value.focusedRunId = ''
    openSidePanel(sessionUi.value, 'agents')
  }
  function openRunTab(id: string): void {
    sessionUi.value.focusedRunId = id
    sessionUi.value.focusedAgentId = ''
    openSidePanel(sessionUi.value, 'terminal')
  }

  async function stopAgentRun(id: string): Promise<void> {
    const session = activeSession.value
    const agent = hudAgents.value.find((item) => item.id === id)
    if (!session || !agent?.subagentId) return
    const confirmed = await confirmDialog({
      title: t('omp.hudStopAgent'),
      message: t('omp.hudStopAgentConfirm'),
      type: 'warning',
    })
    if (!confirmed) return
    try {
      const cancelled = await session.cancelSubagent(agent.subagentId)
      if (cancelled) toast(t('omp.hudStopAgentDone'), { type: 'success' })
      else toast(t('omp.hudStopAgentNoop'), { type: 'info' })
      await session.refreshSubagents().catch(() => undefined)
    } catch (error) {
      toast(`${t('omp.hudStopAgentFailed')}${error instanceof Error ? error.message : String(error)}`, { type: 'error' })
    }
  }

  async function stopTerminalRuns(): Promise<void> {
    const session = activeSession.value
    if (!session) return
    const confirmed = await confirmDialog({
      title: t('omp.hudStopTerminal'),
      message: t('omp.hudStopTerminalConfirm'),
      type: 'warning',
    })
    if (!confirmed) return
    try {
      await session.abortBash()
      toast(t('omp.hudStopTerminalDone'), { type: 'success' })
    } catch (error) {
      toast(`${t('omp.hudStopTerminalFailed')}${error instanceof Error ? error.message : String(error)}`, { type: 'error' })
    }
  }

  function openBtwTab(open: boolean): void {
    sessionUi.value.btwOpen = open
  }

  const notifiedBackgroundAgents = new Map<string, Set<string>>()
  const backgroundRunningSnapshot = new Map<string, Set<string>>()
  const notifiedFailures = new Map<string, number>()
  const MAX_NOTIFIED_PER_SESSION = 50

  function clearTaskPanelNotifications(tabId: string): void {
    notifiedBackgroundAgents.delete(tabId)
    backgroundRunningSnapshot.delete(tabId)
    notifiedFailures.delete(tabId)
  }

  watch(
    () => summarizeTools(allTools.value, { idle: hudIdle.value, subagents: activeSession.value?.state.subagents ?? [] }).agents,
    (agents) => {
      const tabId = activeSession.value?.tabId
      if (!tabId) return
      const notified = notifiedBackgroundAgents.get(tabId) ?? new Set<string>()
      notifiedBackgroundAgents.set(tabId, notified)
      const wasRunning = backgroundRunningSnapshot.get(tabId) ?? new Set<string>()
      const runningNow = new Set<string>()
      for (const agent of agents) {
        if (!agent.background || agent.state === 'unknown') continue
        if (agent.state === 'running') {
          runningNow.add(agent.id)
          continue
        }
        if (!wasRunning.has(agent.id) || notified.has(agent.id)) continue
        notified.add(agent.id)
        notify({
          title: t('omp.agentNotifyTitle'),
          message: `${agent.label} · ${t(AGENT_STATE_LABEL_KEYS[agent.state])}`,
          type: agent.state === 'success' ? 'success' : 'warning',
          duration: 5000,
        })
      }
      backgroundRunningSnapshot.set(tabId, runningNow)
      if (notified.size > MAX_NOTIFIED_PER_SESSION) {
        notifiedBackgroundAgents.set(tabId, new Set([...notified].slice(-Math.floor(MAX_NOTIFIED_PER_SESSION / 2))))
      }
    },
  )

  watch(
    () => {
      const session = activeSession.value
      return session ? `${session.tabId}|${session.state.status.lastFailureAt}` : ''
    },
    () => {
      const session = activeSession.value
      if (!session) return
      const { tabId, state } = session
      const at = state.status.lastFailureAt
      const seen = notifiedFailures.get(tabId)
      notifiedFailures.set(tabId, at)
      if (!state.lastError || seen === undefined || seen === at) return
      const code = state.status.lastErrorStatus
      toast(code && code !== 0 ? `${state.lastError} · HTTP ${code}` : state.lastError, { type: 'error', duration: 5_000 })
    },
  )

  const sessionMainRef = ref<HTMLElement>()
  const sideResizing = ref(false)
  const sideGridStyle = computed(() => ({ gridTemplateColumns: gridColumns(sessionUi.value.sideTabs.length > 0) }))
  /**
   * 欢迎态（无会话）只可能打开项目级面板：子智能体与终端属于会话进程。
   * 预览还要求本机上下文，远端欢迎态不能保留一个没有正文的面板。
   * 激活为空时退回列表里第一个可用面板。
   */
  const welcomeSideTab = computed(() => {
    const allowed = welcomeRemote.value ? REMOTE_WELCOME_SIDE_PANELS : WELCOME_SIDE_PANELS
    const tab = sessionUi.value.sideTab
    if (allowed[tab]) return tab
    const fallback = sessionUi.value.sideTabs.find((candidate) => allowed[candidate]) ?? ''
    return allowed[fallback] ? fallback : ''
  })
  const welcomeGridStyle = computed(() => ({ gridTemplateColumns: gridColumns(!!welcomeSideTab.value) }))
  // 副窗口是否显示只看「有没有已打开的面板」，与当前选中哪个无关
  const sideWindowOpen = computed(() => sessionUi.value.sideTabs.length > 0)

  function gridColumns(open: boolean): string {
    return open
      ? `minmax(0, ${100 - settings.sideWindowSplit}fr) 5px minmax(320px, ${settings.sideWindowSplit}fr)`
      : 'minmax(0, 1fr)'
  }

  let stopSideResize: (() => void) | null = null
  function clampSplit(value: number): number {
    return Math.min(SIDE_WINDOW_SPLIT_MAX, Math.max(SIDE_WINDOW_SPLIT_MIN, Math.round(value)))
  }

  function startSideResize(event: MouseEvent): void {
    const container = sessionMainRef.value
    if (!container) return
    stopSideResize?.()
    event.preventDefault()
    const rect = container.getBoundingClientRect()
    if (rect.width <= 0) return
    sideResizing.value = true
    const body = document.body
    const prevCursor = body.style.cursor
    const prevSelect = body.style.userSelect
    body.style.cursor = 'col-resize'
    body.style.userSelect = 'none'
    const onMove = (moveEvent: MouseEvent) => {
      const sideRatio = ((rect.right - moveEvent.clientX) / rect.width) * 100
      settings.sideWindowSplit = clampSplit(sideRatio)
    }
    const onUp = () => {
      sideResizing.value = false
      body.style.cursor = prevCursor
      body.style.userSelect = prevSelect
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
      window.removeEventListener('blur', onUp)
      stopSideResize = null
    }
    stopSideResize = onUp
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
    window.addEventListener('blur', onUp, { once: true })
  }

  function onSideResizerKeydown(event: KeyboardEvent): void {
    const step = event.shiftKey ? 10 : 2
    let next: number | null = null
    if (event.key === 'ArrowLeft') next = settings.sideWindowSplit - step
    else if (event.key === 'ArrowRight') next = settings.sideWindowSplit + step
    else if (event.key === 'Home') next = SIDE_WINDOW_SPLIT_MIN
    else if (event.key === 'End') next = SIDE_WINDOW_SPLIT_MAX
    if (next === null) return
    event.preventDefault()
    settings.sideWindowSplit = clampSplit(next)
  }

  onBeforeUnmount(() => {
    stopSideResize?.()
    stopSideResize = null
  })

  return {
    allTools,
    hudTools,
    hudPhases,
    hudIdle,
    hudSummary,
    hudAgents,
    hudWorkflowAgents,
    hudRuns,
    infoBarExpanded,
    toggleInfoBar,
    openSessionInfo,
    sessionNameText,
    openAgentTab,
    openRunTab,
    stopAgentRun,
    stopTerminalRuns,
    openBtwTab,
    notifiedBackgroundAgents,
    backgroundRunningSnapshot,
    notifiedFailures,
    clearTaskPanelNotifications,
    sessionMainRef,
    sideResizing,
    sideGridStyle,
    welcomeSideTab,
    welcomeGridStyle,
    sideWindowOpen,
    startSideResize,
    onSideResizerKeydown,
    resetSideSplit: () => {
      settings.sideWindowSplit = SIDE_WINDOW_SPLIT_DEFAULT
    },
  }
}
