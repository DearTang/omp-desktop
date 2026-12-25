<script setup lang="ts">

/**
 * 主工作台：欢迎态（问候 + 工作区 + 首条消息输入）/ 会话态（消息流 + 输入栏）。
 * 路由 query.task 驱动：new=新会话欢迎态；<会话id>=打开/切换任务（resume）。
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useTelemetry } from '@/composables/useTelemetry'
import { useRoute, useRouter } from 'vue-router'
import { useLocale } from '@/composables/useLocale'
import { MyAlert, MyButton, MyDialog, MyDropdown, MyIcon, MySelect, MyToggle, MyTooltip, toast } from '@/components/MyUI'
import type { MyDropdownItem } from '@/components/MyUI'
import ComposerTextarea from './components/ComposerTextarea.vue'

import { canInvokeCommands, isTauriRuntime } from '@/api/omp/bridge'
import { registerLogContext } from '@/services/logger'
import { viewDiagnostics } from '@/services/omp/view-diagnostics'
import { loadSkillCommands } from '@/services/omp/skill-commands'
import {
  SIDE_WINDOW_SPLIT_DEFAULT,
  SIDE_WINDOW_SPLIT_MAX,
  SIDE_WINDOW_SPLIT_MIN,
  useOmpSettingsStore,
} from '@/stores/modules/omp-settings'
import { projectNameOf, useOmpTasksStore } from '@/stores/modules/omp-tasks'
import { useOmpProjectsStore } from '@/stores/modules/omp-projects'
import { useOmpTerminalStore } from '@/stores/modules/omp-terminal'
import { useOmpPromptsStore } from '@/stores/modules/omp-prompts'
import { CHAT_MODE_DOT_COLORS } from '@/config/ompPrompts'
import { ruleCountFor } from './components/guard-injection'
import { projectConfigPathOf } from '@/services/omp/worktree-owners'
import { useOmpHealth } from '@/composables/useOmpHealth'

import AppImageViewer from '@/components/AppImageViewer.vue'
import ComposerBar from './components/ComposerBar.vue'
import { useWelcomeDictation } from './components/use-welcome-dictation'
import { useSessionChanges, type SessionChangesView } from './composables/use-session-changes'
import GoalChip from './components/GoalChip.vue'
import ModelPicker from './components/ModelPicker.vue'
import PersonaChip from './components/PersonaChip.vue'
import ComposerMore from './components/ComposerMore.vue'
import ProjectMenu from './components/ProjectMenu.vue'
import RemoteProjectDialog from './components/RemoteProjectDialog.vue'
import ProjectTypeBadge from './components/ProjectTypeBadge.vue'
import ExpertTeamPicker from './components/ExpertTeamPicker.vue'
import QuickPromptBar from './components/QuickPromptBar.vue'
import SlashCommandMenu from './components/SlashCommandMenu.vue'
import TerminalDock from './components/TerminalDock.vue'
import TaskHudPanel from './components/TaskHudPanel.vue'
import TaskSidePanel from './components/TaskSidePanel.vue'
import TranscriptPane from './components/TranscriptPane.vue'
import SessionNameBar from './components/SessionNameBar.vue'
import SessionStatsDialog from './components/SessionStatsDialog.vue'
import LiveSessionsPanel from './components/LiveSessionsPanel.vue'
import AbnormalSessionsDialog from './components/AbnormalSessionsDialog.vue'
import SessionMemoriesPanel from './components/SessionMemoriesPanel.vue'
import SubagentPanel from './components/SubagentPanel.vue'
import BtwPanel from './components/BtwPanel.vue'
import WorkflowPanel from './components/WorkflowPanel.vue'
import FlowComposeDialog from './components/FlowComposeDialog.vue'
import GitBranchPicker from './components/GitBranchPicker.vue'
import VsCodeIcon from './components/VsCodeIcon.vue'
import { useComposerExtras } from './components/composer-extras'
import { useSessionUi } from './components/session-ui-state'
import { buildDropText, INSERT_DRAFT_EVENT, insertDraftText, type DraftDropPayload } from './components/use-text-drag'

import { remoteControlled } from '@/services/omp/remote-flag'
import { brandIconOf } from '@/icons/brand'
import { workflowCenterOpen } from '@/services/omp/workflow-center'
import FileMentionMenu from './components/FileMentionMenu.vue'
import { PENDING_SESSION_ID } from '@/services/omp/session-memories'
import { useWorkbenchPanels } from './components/use-workbench-panels'
import { useWorkbenchRemote } from './components/use-workbench-remote'
import { useWorkbenchComposer, type ModeMenuOption } from './components/use-workbench-composer'
import { useWorkbenchDrop } from './components/use-workbench-drop'
import { useWorkbenchFiles } from './components/use-workbench-files'
import { clearWorkbenchPlanState, createWorkbenchPlanState, useWorkbenchPlan } from './components/use-workbench-plan'
import { useWorkbenchProjects } from './components/use-workbench-projects'
import { useWorkbenchSessions } from './components/use-workbench-sessions'
import { useWorkbenchWelcome } from './components/use-workbench-welcome'
import type { OpenTask } from './components/workbench-types'

defineOptions({ name: 'WorkbenchHome' })

const telemetry = useTelemetry()

/** 会话自动命名：首条消息先用模型总结成标题（≤AUTO_TITLE_LENGTH 字），失败回落到截取式命名 */

const route = useRoute()
const router = useRouter()
const { t, locale } = useLocale()
const settings = useOmpSettingsStore()
const health = useOmpHealth()
const tasksStore = useOmpTasksStore()
const projectsStore = useOmpProjectsStore()
const terminalStore = useOmpTerminalStore()
const extras = useComposerExtras()

const {
  selectedRemoteHostId,
  remoteWorkspace,
  hermesMode,
  hermesSessionsOpen,
  remoteHosts,
  remoteIdentityHosts,
  hermesSessions,
  hermesSessionsLoading,
  remoteOmpSessions,
  remoteOmpSessionsOpen,
  remoteOmpSessionsLoading,
  remoteOmpSessionsHostId,
  hermesSessionsScope,
  welcomeRemote,
  welcomeDraftScope,
  openHermesSessions,
  openRemoteOmpSessions,
  chooseRemoteOmpSession,
  chooseHermesSession,
  activeRemoteScope,
  currentProjectPath,
  currentProjectKey,
  welcomeRemoteScope,
  currentProjectHome,
  currentProjectName,
  currentProjectType,
  currentProjectTitle,
  currentProjectRemote,
  currentProjectBackend,
  currentProjectIconLabel,
  openRemoteSessions,
} = useWorkbenchRemote({
  route,
  router,
  settings,
  tasksStore,
  projectsStore,
  getActiveTask: () => activeTask.value,
  createSession: (options) => createSession(options),
  startFailedToast: (error) => startFailedToast(error),
  t,
})

/**
 * 欢迎态粘贴：远程欢迎态不接管（附件只支持本地文件，与 ComposerBar.onPaste 的远端分支一致），
 * 本地交给共用 handlePaste。
 *
 * 必须用命名函数：模板里写 `@paste="welcomeRemote ? undefined : extras.handlePaste"`
 * 会被编译成 `$event => (三元)`——只返回函数引用、从未调用，粘贴静默失效。
 */
function onWelcomePaste(event: ClipboardEvent): void {
  if (welcomeRemote.value) return
  void extras.handlePaste(event)
}

const composerRef = ref<InstanceType<typeof ComposerBar> | null>(null)
const { dragOver, onHtmlDragOver, onHtmlDrop } = useWorkbenchDrop({
  composerRef,
  extras,
  currentProjectRemote,
  t,
})
/**
 * 终端的归属键：会话态 = taskId；欢迎态 = `welcome:${项目路径}`。
 *
 * 打开终端时定格，此后不迁移：会话关闭时按它整批回收（terminalStore.terminateOwner），
 * 切到别的会话不会看到也不影响别处的终端（各自 PTY 独立跑，输出不丢）。
 */
const terminalOwnerKey = computed(() =>
  activeTask.value ? activeTask.value.taskId : `welcome:${currentProjectPath.value || 'default'}`,
)
/** 当前归属名下正在运行的终端数（顶栏运行态与任务面板「我的终端」行共用） */
const myTerminalRunning = computed(() => terminalStore.runningCountOfOwner(terminalOwnerKey.value))
/** 当前归属名下的终端总数（含已退出的） */
const myTerminalTotal = computed(() => terminalStore.tabsOfOwner(terminalOwnerKey.value).length)
/** 底部终端面板仅在当前归属存在标签且面板展开时展示，切到无终端的项目/会话不露空壳 */
const terminalDockVisible = computed(() => terminalStore.open && !currentProjectRemote.value && myTerminalTotal.value > 0)

/** 顶部项目行：斜杠命令面板的高度天花板，避免顶部一截被它压住 */
const projectBarEl = ref<HTMLElement | null>(null)

/**
 * 会话态输入卡实测高度（px），转发给消息流做底部内边距。
 *
 * 输入卡悬浮在消息流之上（ComposerBar 的 position: sticky），消息流必须在
 * 底部留出等高的空白，否则最后一条消息被压在卡下、滚不到底。卡高不能用
 * 静态 CSS 表达：队列展开、图片缩略图、附件、快捷提示词条都会撑高它，
 * textarea 的 autosize 又随输入行数持续变——所以由卡自己用 ResizeObserver
 * 实测并经 height 暴露出来，这里读成响应式值。
 *
 * 兜底用 --composer-min-height（静置底高）：卡尚未挂载 / 已卸载时取 0，
 * 此时回落令牌值，避免 padding-bottom 归零导致消息被压。
 */
const composerHeightPx = computed(() => Number(composerRef.value?.height) || 0)

/** 状态条实测高度（px），供 .session-pane 回写 --status-bar-h。
 *  36 只是首帧默认（SCSS 里的同值常量）：状态条内容高于 20px 行高时实际
 *  高度更大，任务面板与消息流按常量避让就会被压住（用户 2026-11-30 报）。
 *  来源是 TranscriptPane 的 ResizeObserver，见 @status-bar-height。 */
const statusBarHeightPx = ref(36)

/** 计划/上下文等绕过 ComposerBar 的用户动作共用一把发送锁 */
const sessionCommandPending = ref(false)
/** 「存为流程」弹窗：读取当前会话的实际处理内容生成待审核草稿 */
const flowComposeOpen = ref(false)
const planState = createWorkbenchPlanState()

const {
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
  continueAbnormalSessions,
  closeActiveTask,
  closeTask,
} = useWorkbenchSessions({
  route,
  router,
  settings,
  health,
  tasksStore,
  projectsStore,
  terminalStore,
  locale: computed(() => locale.value),
  t,
  getRemoteHosts: () => remoteHosts.value,
  getWelcomeRemote: () => welcomeRemote.value,
  getRemoteWorkspace: () => remoteWorkspace.value,
  openRemoteFileTree: (task) => openRemoteFileTreeImpl?.(task),
  onTaskClosed: (task) => {
    clearTaskPanelNotifications(task.tabId)
    clearWorkbenchPlanState(planState, task.tabId)
  },
  onTaskRestarted: (tabId) => clearWorkbenchPlanState(planState, tabId),
  ensureWelcomeModelsFresh: () => ensureWelcomeModelsFresh(),
})

/** 「新建远程项目」只在能管理远程主机的环境出现：桌面端与浏览器预览，手机端没有主机管理 */
const canCreateRemoteProject = isTauriRuntime() || previewMode

/** 归属各会话自己的显示状态（session-ui-state）：组件级 ref 切会话会串 */
const sessionUi = useSessionUi(() => activeSession.value?.tabId)
const sessionChangesSource = useSessionChanges(
  activeSession,
  computed(() => activeTask.value?.workspace ?? activeSession.value?.cwd),
  activeRemoteScope,
)
const sessionChanges = computed<SessionChangesView>(() => ({
  changes: sessionChangesSource.changes.value,
  gitChanges: sessionChangesSource.gitChanges.value,
  statsAvailable: sessionChangesSource.statsAvailable.value,
  loading: sessionChangesSource.loading.value,
  partial: sessionChangesSource.partial.value,
  refresh: sessionChangesSource.refresh,
  rewind: sessionChangesSource.rewind,
}))

/**
 * 日志上下文：warn/error 落盘时自动带上「当前会话 + 消息流状态」。
 *
 * 没有它时窗口错误只剩 `ResizeObserver loop` 与文件行号，无法判断是哪个会话、
 * 多少条消息、是否虚拟化、滚到哪——排障只能靠用户复述。
 * 读取全部 O(1)：消息数是数组长度，滚动状态来自 TranscriptPane 写出的普通对象。
 */
registerLogContext(() => {
  const session = activeSession.value
  const view = { ...viewDiagnostics }
  if (!session) return view
  return {
    activeTab: session.tabId,
    sessionId: session.state.status.sessionId || undefined,
    messages: session.state.messages.length,
    streaming: session.state.status.streaming,
    awaiting: session.state.status.awaitingResponse,
    ...view,
  }
})
onBeforeUnmount(() => registerLogContext(null))

const { runPlanConfirm, onPlanNotesChange, runPlanAnnotate, approvePlanByTyping } = useWorkbenchPlan({
  state: planState,
  activeSession,
  sessionUi,
  settings,
  extras,
  sessionCommandPending,
  t,
})

const {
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
} = useWorkbenchPanels({ activeSession, activeTask, sessionUi, settings, welcomeRemote, t })

let openRemoteFileTreeImpl: ((task: OpenTask) => void) | null = null
const {
  gitPreselectPath,
  openGitAtFile,
  openSessionChange,
  openBrowserPreview,
  openGitPanelSurface,
  onOpenGitPanel,
  newSessionBranch,
  newSessionWorktree,
  newSessionLean,
  openRemoteFileTree: openRemoteFileTreeAction,
} = useWorkbenchFiles({
  activeTask,
  activeSession,
  selectedRemoteHostId,
  currentProjectPath,
  currentProjectHome,
  sessionUi,
  projectsStore,
  t,
})
openRemoteFileTreeImpl = openRemoteFileTreeAction

const promptsStore = useOmpPromptsStore()
const {
  typeLabelOf,
  typeChoice,
  typeChoiceCopy,
  confirmTypeChoice,
  onTypeChoiceVisible,
  sessionBranchLabel,
  sessionInWorktree,
  openLiveSession,
  toggleTerminal,
  openMyTerminal,
  openWithItems,
  onOpenWithCommand,
  projectOptions,
  onCreateProject,
  switchProject,
  remoteProjectDialogOpen,
  onCreateRemoteProject,
  onRemoteProjectSaved,
  openRemoteHostSettings,
} = useWorkbenchProjects({
  router,
  settings,
  tasksStore,
  projectsStore,
  promptsStore,
  terminalStore,
  activeTask,
  activeRemoteScope,
  remoteHosts,
  currentProjectPath,
  currentProjectHome,
  currentProjectName,
  currentProjectRemote,
  terminalOwnerKey,
  t,
})

/**
 * 「新建任务」入口带的 cwd：项目行「+」/手机端新建会话跳 `?task=new&cwd=<项目>`，
 * 由这里把全局工作区切过去（欢迎态没有会话，activeWorkspace 就是它的项目）。
 * 归档项目里继续开工视为重新启用：不恢复的话新会话会被旧归档标记挡住
 * （与旧「新建会话」链路同一条语义，见 restoreProjectIfArchived）。
 * 在欢迎态草稿 watch 之前同步执行：先切项目，草稿恢复 watch 才会读到该项目的键。
 */
watch(
  () => [route.query.task, route.query.cwd] as const,
  ([task, cwd], oldValue) => {
    if (route.path !== '/workbench' || task !== 'new' || route.query.remoteHostId) return
    const target = String(cwd ?? '').trim()
    if (!target || target === settings.activeWorkspace) return
    // 用户自己在下拉里切了项目又跳同一个 task=new：cwd 已与旧值相同则无意图，不抢
    if (oldValue && String(oldValue[1] ?? '').trim() === target && oldValue[0] === task) return
    settings.setActiveWorkspace(target)
    if (projectsStore.restoreProjectIfArchived(target)) {
      toast(t('omp.projectReactivated', { project: projectsStore.projectNameOf(target) }), { type: 'info' })
    }
  },
  { immediate: true },
)

/** 状态条入口角标：本会话挂载的规则条数（记忆 + 护栏合计） */
const attachedRuleCount = computed(() =>
  activeTask.value ? ruleCountFor(activeTask.value.taskId) : 0,
)

/** 欢迎页入口角标：预选给下一个新会话的规则条数（记忆 + 护栏合计） */
const pendingRuleCount = computed(() => ruleCountFor(PENDING_SESSION_ID))

const {
  welcomeDraft,
  creating,
  pendingSequence,
  welcomePreviewOpen,
  welcomePreviewIndex,
  welcomePreviewTrigger,
  welcomePreviewUrls,
  welcomePreviewCaption,
  openWelcomeImagePreview,
  welcomeCommands,
  welcomeCursor,
  welcomeInputRef,
  slashMatches,
  slashMatchCount,
  slashIndex,
  slashVisible,
  slashSub,
  acceptSlash,
  handleSlashKeydown,
  syncWelcomeCursor,
  welcomeSlashListboxId,
  welcomeSlashActiveOptionId,
  welcomeFileMatches,
  welcomeFileIndex,
  welcomeFileVisible,
  acceptWelcomeFile,
  handleWelcomeFileKeydown,
  welcomeFileMentionActive,
  welcomeFileListboxId,
  welcomeFileActiveOptionId,
  greeting,
  workspaceOptions,
  welcomeModels,
  refreshWelcomeModels,
  ensureWelcomeModelsFresh,
  welcomeModelChoices,
  welcomeModelValue,
  welcomeModelLabel,
  welcomeModeValue,
  welcomeModeMeta,
  welcomeModeDotColor,
  welcomeModeMenuItems,
  onWelcomeModeCommand,
  welcomeSelectedModel,
  welcomeThinkingOptions,
  welcomeThinkingValue,
  welcomeFooterRef,
  welcomeSecondaryRef,
  welcomeCollapsed,
  optimizeWelcomeDraft,
  restoreWelcomeDraft,
  welcomeGoal,
  welcomeGoalOpen,
  welcomeMaxCost,
  welcomeMoreItems,
  onWelcomeMoreAction,
  quickActions,
  openUsage,
  openModelSettings,
  openPersonaSettings,
} = useWorkbenchComposer({
  route,
  router,
  settings,
  extras,
  activeTask,
  openTasks,
  welcomeRemote,
  welcomeDraftScope,
  currentProjectPath,
  welcomeRemoteScope,
  pendingRuleCount,
  newSessionLean,
  sessionUi,
  toggleTerminal,
  t,
})

const {
  onWelcomeKeydown,
  sendWelcomeMessage,
  onSessionBranched,
  onComposerSent,
  reconnectRemoteTask,
  stopRemoteControl,
  useQuickPrompt,
  runSlashCommand,
} = useWorkbenchWelcome({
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
})

/**
 * 新建会话页语音输入：欢迎页还没有会话进程，听写经临时承载会话完成。
 * 只在本机桌面端欢迎态显示（远程端与远程项目不显示）。
 */
const welcomeDictation = useWelcomeDictation({
  cwd: () => currentProjectPath.value,
  draft: welcomeDraft,
  cursor: welcomeCursor,
  input: welcomeInputRef,
})
const welcomeDictationAvailable = computed(() => !welcomeRemote.value && isTauriRuntime())
const welcomeDictationPreparing = computed(
  () => welcomeDictation.preparing.value || welcomeDictation.state.value.phase === 'starting',
)
const welcomeDictationTip = computed(() => {
  if (welcomeDictationPreparing.value) return welcomeDictation.preparingText.value
  return welcomeDictation.active.value ? t('omp.dictationStop') : t('omp.dictationStart')
})

// 离开欢迎态（进入会话 / 切到远程项目）后临时承载会话不再有用：立刻回收
watch(
  () => [Boolean(activeTask.value && activeSession.value), welcomeRemote.value] as const,
  ([inSession, remote]) => {
    if (inSession || remote) welcomeDictation.dispose()
  },
  { immediate: true },
)
onBeforeUnmount(() => welcomeDictation.dispose())

/** 会话统计弹窗开关（顶部项目名旁按钮） */
const statsOpen = ref(false)

/**
 * 工作流 / Git 面板开关保持全局：它们是项目级面板（同一工作区内容一致，
 * 切换会话不该重置）。会话级面板（侧问/子智能体/记忆/历史/上下文/任务面板）
 * 一律走 sessionUi，见 session-ui-state。
 * 工作流开关本身放在 `services/omp/workflow-center`：入口在全局侧栏顶排。
 */
/**
 * 当前打开的会话被归档（侧栏右键归档 / 项目归档连带）时，工作台自动退出该会话：
 * 不退的话消息流还停在已归档的会话上（侧栏已隐藏它，没有任何入口能再关掉）。
 * immediate：归档记录持久化在 localStorage，刷新后带着 ?task=<已归档id> 直达时
 * 路由 watcher 会先把这个会话拉起来，这里要在首帧就把它收掉。
 */
watch(
  () => (activeTaskId.value && activeTaskId.value !== 'new' ? projectsStore.isSessionArchived(activeTaskId.value) : false),
  (archived) => {
    if (archived) closeTask(activeTaskId.value)
  },
  { immediate: true },
)

// 首次遥测说明是阻塞式隐私决策，完成前不弹启动会话选择框；读取失败也不阻断启动。
let startupSessionsPrompted = false
function promptStartupSessionsOnce(): void {
  if (startupSessionsPrompted) return
  startupSessionsPrompted = true
  void promptAbnormalSessions()
}
watch(
  () => [telemetry.ready.value, telemetry.status.value?.consentRequired] as const,
  ([ready, required]) => {
    if (ready && required !== true) promptStartupSessionsOnce()
  },
  { immediate: true },
)

onMounted(() => {
  void settings.ensureProviders()
  void tasksStore.loadTasks()
  void telemetry.load()
  if (!currentProjectRemote.value) void loadSkillCommands(settings.activeWorkspace || undefined)
})

/**
 * 欢迎态没有 ComposerBar：接收插入事件。
 * - rawText（diff 评论）：完整提示词以空行分段追加到欢迎草稿；
 * - 文件树路径 / 预览划选代码：按当前光标处插入 `@路径 ` 或行区间引用块，
 *   插入后回写光标（与 ComposerBar 的 onInsertDraft 同口径）。
 */
function onWelcomeDraftInsert(event: Event): void {
  const payload = (event as CustomEvent<DraftDropPayload>).detail
  if (!payload?.path || !welcomeInputRef.value) return
  const text = buildDropText(payload)
  if (payload.rawText) {
    welcomeDraft.value += `${welcomeDraft.value ? '\n\n' : ''}${text}`
    welcomeCursor.value = welcomeDraft.value.length
    welcomeInputRef.value.focus()
    return
  }
  const inserted = insertDraftText(welcomeDraft.value, text, welcomeCursor.value)
  welcomeDraft.value = inserted.draft
  // 回写光标：连续拖入文件/代码时依次接在上一项之后，不落回旧光标
  welcomeCursor.value = inserted.caret
  void nextTick(() => {
    welcomeInputRef.value?.focus()
    welcomeInputRef.value?.setCaret(inserted.caret)
  })
}

onMounted(() => window.addEventListener(INSERT_DRAFT_EVENT, onWelcomeDraftInsert))
onBeforeUnmount(() => window.removeEventListener(INSERT_DRAFT_EVENT, onWelcomeDraftInsert))
</script>

<template>
  <div
    class="workbench-page"
    @dragover="onHtmlDragOver"
    @dragleave="dragOver = false"
    @drop="onHtmlDrop"
  >
    <!-- 项目行：会话态与新建任务态共用（切换项目 / 新建项目 / 新建任务）
         提到内容框外面、通栏钉在主区顶端：只有这样它才和侧栏工具行、窗口键
         落在同一条 44px 顶排上，窗口键也才能贴在它右端而不是悬在卡片上沿。
         deep：整排空白处是 Tauri 拖拽区（双击最大化同样由 Tauri 接管），按钮/下拉自动豁免 -->
    <div ref="projectBarEl" class="project-bar" data-tauri-drag-region="deep">
      <!-- 会话态锁项目：会话与目录绑定，切换项目等于换掉当前会话；
           这里只读展示项目名，分支另起一条只读 chip。欢迎态仍可切换 / 新建项目。 -->
      <ProjectMenu
        v-if="!activeTask || !activeSession"
        :options="projectOptions"
        :current-path="currentProjectKey"
        :can-create-remote="canCreateRemoteProject"
        placement="bottom-start"
        @select="switchProject"
        @create="onCreateProject"
        @create-remote="onCreateRemoteProject"
      >
        <button type="button" class="project-picker" :title="currentProjectTitle" :aria-label="currentProjectName">
          <ProjectTypeBadge v-if="currentProjectPath && !currentProjectRemote" :type="currentProjectType" />
          <MyIcon v-if="currentProjectRemote" :name="brandIconOf(currentProjectBackend)" class="project-picker-icon" :label="currentProjectIconLabel" />
          <MyIcon v-else :name="currentProjectPath ? 'Folder' : 'FolderAdd'" class="project-picker-icon" />
          <span class="project-picker-name">{{ currentProjectName }}</span>
          <MyIcon name="ChevronDown" class="project-picker-arrow" />
        </button>
      </ProjectMenu>
      <button
        v-else
        type="button"
        class="project-picker is-locked"
        :title="`${currentProjectTitle} · ${t('omp.gitBranchLockedHint')}`"
        :aria-label="currentProjectName"
      >
        <ProjectTypeBadge v-if="currentProjectPath && !currentProjectRemote" :type="currentProjectType" />
        <MyIcon v-if="currentProjectRemote" :name="brandIconOf(currentProjectBackend)" class="project-picker-icon" :label="currentProjectIconLabel" />
        <MyIcon v-else :name="currentProjectPath ? 'Folder' : 'FolderAdd'" class="project-picker-icon" />
        <span class="project-picker-name">{{ currentProjectName }}</span>
      </button>
      <span
        v-if="activeTask && activeSession && sessionBranchLabel"
        class="project-branch"
        :class="{ 'is-worktree': sessionInWorktree }"
        :title="
          sessionInWorktree
            ? t('omp.gitBranchWorktreeHint', { branch: sessionBranchLabel })
            : sessionBranchLabel
        "
      >
        <MyIcon name="Share" class="project-branch-icon" />
        <span class="project-branch-name">{{ sessionBranchLabel }}</span>
        <span v-if="sessionInWorktree" class="project-branch-badge">{{ t('omp.gitWorktreeBadge') }}</span>
      </span>
      <span
        v-if="activeTask && activeSession && activeTask.lean"
        class="project-branch is-worktree"
        :title="t('omp.leanBadgeHint')"
      >
        <MyIcon name="Lightning" class="project-branch-icon" />
        <span class="project-branch-name">{{ t('omp.leanBadge') }}</span>
      </span>
      <!-- 会话名称框：顶栏居中（左项目 / 中会话）。放在这里而不是会话卡片里——
           信息栏位置有限，窄窗口下次级读数会被逐级收纳，名称是最占宽度的一项；
           顶栏本就为它留着一片空白（两个 project-flex 之间）。单击展开/收起
           信息栏，双击打开会话详情。欢迎态无会话，不渲染。 -->
      <span class="project-flex" />
      <SessionNameBar
        v-if="activeTask && activeSession"
        :title="sessionNameText"
        :expanded="infoBarExpanded"
        @toggle="toggleInfoBar"
        @open-details="openSessionInfo"
      />
      <span class="project-flex" />

      <!-- 运行中会话：跨项目的进程存活列表（三档计数 + 点进 / 关闭）。
           放在打开方式左侧——它回答的是「现在有哪些会话在跑」，属全局运行态，
           与右侧那几个「对当前项目做什么」的工具不同族。 -->
      <LiveSessionsPanel :active-id="activeTaskId" @open="openLiveSession" />

      <!-- 打开方式：系统文件管理器 / VS Code（VS Code 以当前项目为工作区打开） -->
      <MyDropdown
        :items="openWithItems"
        trigger="click"
        placement="bottom-end"
        @command="onOpenWithCommand"
      >
        <button type="button" class="project-tool-btn" :title="t('omp.openWith')" :aria-label="t('omp.openWith')" :disabled="currentProjectRemote">
          <MyIcon name="FolderOpened" />
          <MyIcon name="ChevronDown" class="project-tool-arrow" />
        </button>
        <template #item="{ item }">
          <VsCodeIcon v-if="item.command === 'vscode'" class="open-with-icon" />
          <MyIcon v-else name="FolderOpened" class="open-with-icon" />
          <span>{{ item.label }}</span>
        </template>
      </MyDropdown>

      <!-- Git 管理：有会话时切右侧 Git tab；欢迎态用对话框承载同一个 GitPanel，
           不再置灰——新建任务时也要能看仓库、初始化仓库 -->
      <MyTooltip :content="t('omp.gitManage')" placement="bottom">
        <button
          type="button"
          class="project-tool-btn"
          :class="{ active: sideWindowOpen && sessionUi.sideTab === 'git' }"
          :aria-label="t('omp.gitManage')"
          :disabled="!currentProjectPath"
          @click="openGitPanelSurface"
        >
          <MyIcon name="Share" />
        </button>
      </MyTooltip>

      <!-- 底部终端面板开关：按当前会话/项目归属显示运行态，不被别处隐藏终端点亮 -->
      <MyTooltip
        :content="currentProjectRemote ? t('omp.remoteDev.terminalLocalOnly') : myTerminalRunning > 0 ? t('omp.terminalRunning') : t('omp.terminal')"
        placement="bottom"
      >
        <button
          type="button"
          class="project-tool-btn"
          :class="{ active: terminalDockVisible, 'is-running': myTerminalRunning > 0 }"
          :disabled="currentProjectRemote"
          :title="currentProjectRemote ? t('omp.remoteDev.terminalLocalOnly') : myTerminalRunning > 0 ? t('omp.terminalRunning') : t('omp.terminal')"
          :aria-label="currentProjectRemote ? t('omp.remoteDev.terminalLocalOnly') : myTerminalRunning > 0 ? t('omp.terminalRunning') : t('omp.terminal')"
          @click="toggleTerminal"
        >
          <MyIcon name="Terminal" />
          <span
            v-if="myTerminalRunning > 0"
            class="project-tool-dot"
            data-motion="decorative"
            aria-hidden="true"
          />
        </button>
      </MyTooltip>

      <!-- 会话统计：当前项目的上下文 token 汇总。只留图标（文案在 title / aria-label 里）：
           原位置被项目选择器占着，文字标签在窄视口下会把整排挤爆；新建任务入口已删
           （侧栏顶排同名入口，功能重复），这一格让给统计。 -->
      <button
        type="button"
        class="project-tool-btn"
        :disabled="!currentProjectPath || currentProjectRemote"
        :title="t('omp.sessionStatsTitle')"
        :aria-label="t('omp.sessionStatsTitle')"
        @click="statsOpen = true"
      >
        <MyIcon name="DataLine" />
      </button>
    </div>

    <div
      class="workbench-content-frame"
      :class="{
        'is-session': Boolean(activeTask && activeSession),
        'side-open': sideWindowOpen,
      }"
    >
      <WorkflowPanel
        v-if="!currentProjectRemote"
        v-model="workflowCenterOpen"
        :workspace="currentProjectPath"
        :session-tab-id="activeSession?.tabId"
      />
      <FlowComposeDialog v-model="flowComposeOpen" :session="activeSession ?? null" />

    <!-- 会话态：头部已并入消息流状态条（会话名称交互 + 详情面板），不再单独占一行 -->
    <template v-if="activeTask && activeSession">
      <MyAlert v-if="activeTask.connectionLost" tone="warning" class="connection-alert">
        <span>{{ t('omp.remoteDev.disconnected') }}</span>
        <MyButton size="small" @click="reconnectRemoteTask">{{ t('omp.remoteDev.reconnect') }}</MyButton>
        <MyButton size="small" variant="ghost-danger" @click="closeActiveTask">{{ t('omp.remoteDev.endSession') }}</MyButton>
      </MyAlert>
      <MyAlert v-if="remoteControlled" tone="info" class="connection-alert">
        <span>{{ t('omp.remoteDev.controlled') }}</span>
        <MyButton size="small" variant="ghost-danger" @click="stopRemoteControl">{{ t('omp.remoteDev.interruptRemote') }}</MyButton>
      </MyAlert>
      <div
        class="session-pane"
        :class="{ 'info-collapsed': !infoBarExpanded }"
        :style="{ '--status-bar-h': `${statusBarHeightPx}px` }"
      >
        <!-- 主区：消息流列 + 分隔条 + 右侧详情窗口横向并排（grid，按设置里的占比分宽）。
             侧问不在这层——它是居中对话框（见下方 btw-dialog），
             因此 hud-rail 的 absolute right 只需避开右侧窗口。 -->
        <div
          ref="sessionMainRef"
          class="session-main"
          :class="{ 'side-resizing': sideResizing }"
          :style="sideGridStyle"
        >
          <!-- 消息流列：副窗口关闭时不渲染分隔条与右侧窗口，本列铺满整宽 -->
          <div class="session-stream" :style="{ '--composer-h': `${composerHeightPx}px` }">
            <TranscriptPane
            :session="activeSession"
            :remote-session="currentProjectRemote"
            :live-mcp-reload="mcpLiveReload"
            :clear-context-supported="clearContextSupported"
            @run-slash="runSlashCommand"
            @plan-run="runPlanConfirm"
            @plan-adjust="composerRef?.focus()"
            @plan-notes-change="onPlanNotesChange"
            @plan-annotate-send="runPlanAnnotate"
            @close="closeActiveTask"
            @branched="onSessionBranched"
            @session-switched="onSessionSwitched"
            :btw-open="sessionUi.btwOpen"
            @toggle-btw="openBtwTab(!sessionUi.btwOpen)"
            @open-file="openGitAtFile"
            @open-preview="openBrowserPreview"
            @toggle-session-mcp="onToggleSessionMcp"
            @status-bar-height="statusBarHeightPx = $event"
          />
            <!-- 任务面板概览仍在右上角浮着（原位不动）：只收计数与清单，详情进右侧窗口 -->
            <div class="session-hud-rail">
              <TaskHudPanel
                v-if="!currentProjectRemote"
                :tab-id="activeSession.tabId"
                :phases="hudPhases"
                :tools="hudTools"
                :subagents="activeSession.state.subagents"
                :workflow-agents="hudWorkflowAgents"
                :history-busy="activeSession.historyProgress?.value.loading === true"
                :idle="hudIdle"
                :active-agent-id="sessionUi.focusedAgentId"
                :active-run-id="sessionUi.focusedRunId"
                :my-terminal-running="myTerminalRunning"
                :my-terminal-total="myTerminalTotal"
                @select-agent="openAgentTab"
                @select-run="openRunTab"
                @stop-agent="stopAgentRun"
                @stop-terminal="stopTerminalRuns"
                @open-terminal="openMyTerminal"
              />
            </div>
            <!-- 输入框跟着主列走：副窗口开着时它只占主列宽，不横跨到副窗下方。
                 放进 .session-stream 而不是留在 .session-pane 外层——
                 那样它会是整个会话区的底部横条，副窗底下也有一段（截图可见）。 -->
            <ComposerBar
              ref="composerRef"
              :session="activeSession"
              :task-id="activeTask.taskId"
              :remote-scope="activeRemoteScope"
              :session-changes="sessionChanges"
              :ready="activeTask.ready"
              :lean="activeTask.lean === true"
              :menu-ceiling="projectBarEl"
              :pending-sequence="pendingSequence"
              :rule-count="attachedRuleCount"
              :my-terminal-running="myTerminalRunning"
              :on-before-send="approvePlanByTyping"
              :on-apply-max-cost="applySessionMaxCost"
              @sent="onComposerSent"
              @open-memories="sessionUi.memoriesOpen = true"
              @manage-models="openModelSettings"
              @open-terminal="openMyTerminal"
              @open-session-changes="openSessionChange('', '')"
              @open-session-change="openSessionChange"
              @save-flow="flowComposeOpen = true"
            >
              <!-- 快捷提示词收进输入卡顶部（embedded：去自带内边距，间距由卡片 gap 承担）。
                   必须走 #prompts 具名插槽——直接当子元素会落进默认插槽，ComposerBar 不渲染默认插槽 -->
              <template #prompts>
                <QuickPromptBar
                  mode="session"
                  embedded
                  :cwd="activeTask.workspace"
                  :session-key="() => activeTask?.tabId"
                  @select="(prompt) => composerRef?.applyPrompt(prompt)"
                  @manage="openPersonaSettings"
                />
              </template>
            </ComposerBar>
          </div>
          <!-- 分隔条：只在副窗口开着时出现（副窗口关闭时 grid 只有一列）。
               role=separator 让读屏能认出这是可调分隔；tabindex 让键盘可达。
               双击复位到设置里的默认值。 -->
          <div
            v-if="sessionUi.sideTabs.length"
            class="side-resizer"
            role="separator"
            tabindex="0"
            aria-orientation="vertical"
            :aria-label="t('omp.sideWindowResize')"
            :aria-valuenow="settings.sideWindowSplit"
            :aria-valuemin="SIDE_WINDOW_SPLIT_MIN"
            :aria-valuemax="SIDE_WINDOW_SPLIT_MAX"
            :title="t('omp.sideWindowResizeTip')"
            @mousedown.prevent="startSideResize"
            @keydown="onSideResizerKeydown"
            @dblclick="settings.sideWindowSplit = SIDE_WINDOW_SPLIT_DEFAULT"
          />
          <!-- 右侧详情窗口（按需打开面板）：一个都没打开时不渲染。
               侧问不在这儿——它是往会话发消息的写操作，已改为居中对话框
               （见下方 MyDialog）；两个窗口同时操作同一个会话更难排查。 -->
          <TaskSidePanel
            v-if="sessionUi.sideTabs.length"
            :project-only="currentProjectRemote"
            :tab-id="activeSession.tabId"
            :agents="hudAgents"
            :runs="hudRuns"
            :detached="activeSession.state.subagents"
            :session="activeSession"
            :workspace="activeTask.workspace"
            :remote-scope="activeRemoteScope"
            :changes="sessionChanges"
            :git-preselect-path="gitPreselectPath"
            @open-subagents="sessionUi.subagentsOpen = true"
          />
        </div>
      </div>
      <!-- 后台子智能体控制台（状态条入口，仅会话态）；会话树已并入历史问题面板 -->
      <SubagentPanel v-model="sessionUi.subagentsOpen" :session="activeSession" />
      <!-- 侧问：独立对话框（v1.47.0 起）。它是往会话发消息的**写操作**，
           放进右侧详情窗口不合适——那个窗口只做只读展示。
           无底栏：侧问靠输入面自带按钮提交，「确认/取消」在这里没有语义；
           不加 body-scroll：记录列表在 BtwPanel 内部已自带滚动，外层再套一层
           就是「框里还有一个框」。 -->
      <MyDialog
        v-if="!currentProjectRemote"
        v-model="sessionUi.btwOpen"
        :title="t('omp.btwTitle')"
        width="min(760px, calc(100vw - 48px))"
        hide-footer
        dismissable
      >
        <div class="btw-dialog">
          <BtwPanel
            :model-value="true"
            embedded
            :session="activeSession"
            @update:model-value="sessionUi.btwOpen = $event"
          />
        </div>
      </MyDialog>
      <!-- 会话记忆（状态条入口，角标显示本会话挂载条数）：记忆属于项目、挂载属于会话 -->
      <SessionMemoriesPanel
        v-if="!currentProjectRemote"
        v-model="sessionUi.memoriesOpen"
        :session-id="activeTask.taskId"
        :project-path="projectConfigPathOf(activeTask.workspace)"
        @restart="restartSessionForMemories"
      />
    </template>

    <!-- 欢迎态 -->
    <template v-else>
      <!-- 副窗口在欢迎态同样可开（只有项目文件 / Git 两个项目级 tab）：
           文件树与 git 都按当前项目打开，不再要求先开会话。 -->
      <div
        ref="sessionMainRef"
        class="session-main welcome-main"
        :class="{ 'side-resizing': sideResizing }"
        :style="welcomeGridStyle"
      >
      <MyDialog v-model="remoteOmpSessionsOpen" :title="t('omp.remoteDev.ompSessions')" width="560px">
        <div class="hermes-session-list">
          <button v-for="session in remoteOmpSessions" :key="session.id" type="button" class="hermes-session-row" @click="chooseRemoteOmpSession(session)">
            <strong>{{ session.title || session.id }}</strong>
            <span>{{ session.cwd || session.id }}</span>
          </button>
          <p v-if="!remoteOmpSessions.length">{{ t('omp.remoteDev.remoteSessionsEmpty') }}</p>
        </div>
      </MyDialog>
      <MyDialog v-model="hermesSessionsOpen" :title="t('omp.remoteDev.hermesSessions')" width="560px">
        <div class="hermes-session-list">
          <button
            v-for="session in hermesSessions"
            :key="session.id"
            type="button"
            class="hermes-session-row"
            @click="chooseHermesSession(session.id)"
          >
            <strong>{{ session.title || session.id }}</strong>
            <span>{{ session.cwd || session.id }}</span>
          </button>
          <p v-if="!hermesSessions.length">{{ t('omp.remoteDev.hermesEmpty') }}</p>
        </div>
      </MyDialog>
      <RemoteProjectDialog
        v-model="remoteProjectDialogOpen"
        @saved="onRemoteProjectSaved"
        @manage-hosts="openRemoteHostSettings"
      />
      <div class="welcome">
        <h1 class="welcome-greeting">{{ greeting }}</h1>

        <QuickPromptBar
          v-if="!selectedRemoteHostId"
          mode="welcome"
          class="welcome-quick-prompts"
          :cwd="settings.activeWorkspace"
          @select="useQuickPrompt"
          @manage="openPersonaSettings"
        />

        <div class="welcome-composer">
          <SlashCommandMenu
            v-if="slashVisible"
            :commands="slashMatches"
            :active-index="slashIndex"
            :total="slashMatchCount"
            :sub="slashSub"
            :id="welcomeSlashListboxId"
            :aria-label="t('omp.welcomePlaceholder')"
            @accept="acceptSlash"
            @hover="slashIndex = $event"
          />

          <!-- @ 文件引用菜单：与 / 菜单同族，按 cwd 查项目文件；slash 优先时让位 -->
          <FileMentionMenu
            v-if="welcomeFileMentionActive"
            :hits="welcomeFileMatches"
            :active-index="welcomeFileIndex"
            :id="welcomeFileListboxId"
            @accept="acceptWelcomeFile"
            @hover="welcomeFileIndex = $event"
          />

          <!-- 与上方项目行同一套菜单：可切项目、可新建项目（只有「新建项目」才弹文件夹选择框）、可按分支开新会话 -->
          <div class="welcome-project-row">
            <!-- 与顶栏同一个项目菜单：本机与远程项目都在这里选，「新建项目」「新建远程项目」
                 在菜单顶部。远程项目的主机、目录与应用类型随项目带出，所以这里不再有
                 「运行位置」「会话引擎」两个下拉 -->
            <ProjectMenu
              :options="projectOptions"
              :current-path="currentProjectKey"
              :can-create-remote="canCreateRemoteProject"
              placement="top-start"
              @select="switchProject"
              @create="onCreateProject"
              @create-remote="onCreateRemoteProject"
            >
              <button type="button" class="workspace-chip" :title="currentProjectTitle">
                <MyIcon v-if="currentProjectRemote" :name="brandIconOf(currentProjectBackend)" :label="currentProjectIconLabel" />
                <MyIcon v-else name="FolderOpened" />
                <span class="workspace-chip-name">{{ currentProjectName }}</span>
                <MyIcon name="ChevronDown" class="workspace-chip-arrow" />
              </button>
            </ProjectMenu>

            <MyTooltip v-if="currentProjectRemote" :content="t('omp.remoteDev.historySessionsHint')" placement="top">
              <button
                type="button"
                class="workspace-chip"
                :loading="hermesMode ? hermesSessionsLoading : remoteOmpSessionsLoading"
                :aria-label="`${t('omp.remoteDev.historySessions')}: ${currentProjectName}`"
                @click="openRemoteSessions"
              >
                <MyIcon name="Collection" />
                <span class="workspace-chip-name">{{ t('omp.remoteDev.historySessions') }}</span>
              </button>
            </MyTooltip>

            <!-- 新建任务的分支与隔离：分支决定会话从哪起步，worktree 决定是否
                 另开一份工作树。开关不持久化，每次进入新建任务都回到关闭。 -->
            <GitBranchPicker
              v-if="!currentProjectRemote"
              v-model="newSessionBranch"
              :workspace="currentProjectPath"
              :prompt-text="welcomeDraft"
              @manage="openGitPanelSurface"
            />

            <span class="welcome-project-flex" />

            <MyTooltip v-if="!currentProjectRemote" :content="t('omp.newSessionWorktreeHint')" placement="top">
              <span class="worktree-switch" @click="newSessionWorktree = !newSessionWorktree">
                <MyIcon name="CopyDocument" class="worktree-switch-icon" />
                <span class="worktree-switch-label">{{ t('omp.newSessionWorktreeLabel') }}</span>
                <MyToggle v-model="newSessionWorktree" :aria-label="t('omp.newSessionWorktreeLabel')" @click.stop />
              </span>
            </MyTooltip>
            <MyTooltip v-if="!currentProjectRemote" :content="t('omp.newSessionLeanHint')" placement="top">
              <span class="worktree-switch" @click="newSessionLean = !newSessionLean">
                <MyIcon name="Lightning" class="worktree-switch-icon" />
                <span class="worktree-switch-label">{{ t('omp.newSessionLeanLabel') }}</span>
                <MyToggle v-model="newSessionLean" :aria-label="t('omp.newSessionLeanLabel')" @click.stop />
              </span>
            </MyTooltip>
          </div>

          <div v-if="extras.attachments.value.length" class="welcome-attachments">
            <span
              v-for="(item, index) in extras.attachments.value"
              :key="item.path"
              class="workspace-chip"
              :title="item.path"
            >
              <MyIcon name="Document" />
              <span class="workspace-chip-name">{{ item.name }}</span>
              <button
                type="button"
                class="attach-remove"
                :aria-label="t('omp.attachmentRemove')"
                @click="extras.removeAttachment(index)"
              >
                <MyIcon name="Close" />
              </button>
            </span>
          </div>

          <!-- 粘贴的图片（Ctrl+V）：与会话态共用 images，随 prompt 的 images 字段下发；点击缩略图进大图查看器 -->
          <div v-if="extras.images.value.length" class="welcome-attachments">
            <span
              v-for="(image, index) in extras.images.value"
              :key="image.id"
              class="welcome-image"
            >
              <button
                type="button"
                class="welcome-image-thumb"
                :title="t('omp.messageImageZoom')"
                :aria-label="`${t('omp.messageImageZoom')}: ${image.name}`"
                @click="openWelcomeImagePreview(index, $event.currentTarget)"
              >
                <img :src="image.preview" :alt="image.name" />
              </button>
              <button
                type="button"
                class="attach-remove"
                :title="t('omp.imageRemove')"
                @click="extras.removeImage(index)"
              >
                <MyIcon name="Close" />
              </button>
            </span>
          </div>

          <AppImageViewer
            v-if="welcomePreviewOpen && welcomePreviewUrls.length"
            :urls="welcomePreviewUrls"
            :initial-index="welcomePreviewIndex"
            :caption="welcomePreviewCaption"
            :opener="welcomePreviewTrigger"
            @close="welcomePreviewOpen = false"
          />

          <!-- 预选目标（goal）：还没会话，只记草稿；会话起来后由 welcome 链路登记。
               无目标时 GoalChip 不渲染芯片（容器高度 0），入口在下方控件行的目标按钮。 -->
          <div v-if="!welcomeRemote" class="welcome-goal">
            <GoalChip v-model="welcomeGoalOpen" :session="null" v-model:draft-goal="welcomeGoal" />
          </div>

          <ComposerTextarea
            ref="welcomeInputRef"
            v-model="welcomeDraft"
            class="welcome-input"
            data-text-drop
            role="combobox"
            aria-autocomplete="list"
            :aria-expanded="slashVisible || welcomeFileMentionActive"
            :aria-controls="welcomeFileMentionActive ? welcomeFileListboxId : welcomeSlashListboxId"
            :aria-activedescendant="welcomeFileActiveOptionId ?? welcomeSlashActiveOptionId"
            :aria-label="t('omp.welcomePlaceholder')"
            :autosize="{ minRows: 2, maxRows: 8 }"
            :placeholder="t('omp.welcomePlaceholder')"
            :disabled="extras.optimizing.value"
            @keydown="onWelcomeKeydown"
            @keyup="syncWelcomeCursor"
            @input="syncWelcomeCursor"
            @click="syncWelcomeCursor"
            @select="syncWelcomeCursor"
            @paste="onWelcomePaste"
          />

          <div v-if="welcomeDictation.active.value" class="welcome-dictation-preview" aria-live="polite">
            <span class="dictation-preview-text">
              {{
                welcomeDictationPreparing
                  ? welcomeDictation.preparingText.value
                  : welcomeDictation.state.value.preview || t('omp.dictationListening')
              }}
            </span>
            <button
              v-if="welcomeDictationPreparing"
              type="button"
              class="dictation-cancel"
              @click="welcomeDictation.stop()"
            >
              {{ t('common.cancel') }}
            </button>
          </div>

          <div
            ref="welcomeFooterRef"
            class="welcome-composer-footer"
            :class="{ 'is-collapsed': welcomeCollapsed }"
          >
            <MyTooltip v-if="!welcomeRemote" :content="t('omp.attachFiles')" placement="top">
              <button type="button" class="footer-tool-btn" :aria-label="t('omp.attachFiles')" :disabled="extras.optimizing.value" @click="extras.attach">
                <MyIcon name="Plus" />
              </button>
            </MyTooltip>

            <MyTooltip v-if="welcomeDictationAvailable" :content="welcomeDictationTip" placement="top">
              <button
                type="button"
                class="footer-tool-btn dictation-btn"
                :class="{
                  'is-dictating': welcomeDictation.active.value && !welcomeDictationPreparing,
                  'is-preparing': welcomeDictationPreparing,
                }"
                :aria-label="welcomeDictationTip"
                :aria-pressed="welcomeDictation.active.value"
                :aria-disabled="welcomeDictationPreparing ? 'true' : undefined"
                :disabled="extras.optimizing.value"
                @click="welcomeDictation.toggle"
              >
                <MyIcon name="VoiceWave" />
              </button>
            </MyTooltip>

            <!-- 对话模式（ZCode 四档）：与会话内输入栏同一套富下拉 -->
            <MyTooltip v-if="!welcomeRemote" :content="welcomeModeMeta ? t(welcomeModeMeta.tipKey) : ''" :disabled="!welcomeModeMeta" placement="top">
              <MyDropdown
                :items="welcomeModeMenuItems as unknown as MyDropdownItem[]"
                trigger="click"
                placement="top-start"
                @command="onWelcomeModeCommand"
              >
                <button
                  type="button"
                  class="footer-tool-btn mode-btn"
                  :aria-label="welcomeModeMeta ? t(welcomeModeMeta.labelKey) : t('omp.chatModeLabel')"
                >
                  <span class="mode-dot" :style="{ background: welcomeModeDotColor }" />
                  <span class="mode-btn-label">{{ welcomeModeMeta ? t(welcomeModeMeta.labelKey) : '' }}</span>
                  <MyIcon name="ChevronDown" class="mode-btn-arrow" />
                </button>
                <template #item="{ item }">
                  <span class="mode-menu-item">
                    <span class="mode-menu-text">
                      <span class="mode-menu-label">{{ item.label }}</span>
                      <span class="mode-menu-tip">{{ (item as unknown as ModeMenuOption).tip }}</span>
                    </span>
                  </span>
                </template>
              </MyDropdown>
            </MyTooltip>

            <!-- 人格（角色覆盖）：与模式档位同一族。放在模式旁，两个都是「这场会话怎么干活」的开关 -->
            <MyTooltip v-if="!welcomeRemote" :content="t('omp.personaSwitchTip')" placement="top">
              <PersonaChip :on-manage="openPersonaSettings" />
            </MyTooltip>

            <!-- 次要簇（优化提示词 / 还原 / 会话记忆）：底栏恒为一行，放不下时整组
                 收进行尾「更多」，与会话输入栏同一套判定（见 use-collapsible-row） -->
            <span v-if="!welcomeCollapsed && !welcomeRemote" ref="welcomeSecondaryRef" class="welcome-secondary">
              <MyTooltip
                :content="
                  extras.optimizing.value
                    ? t('omp.optimizing')
                    : extras.originalPrompt.value
                      ? t('omp.optimizeRestoreHint')
                      : t('omp.optimizePrompt')
                "
                placement="top"
              >
                <button
                  type="button"
                  class="footer-tool-btn optimize-btn"
                  :aria-label="extras.optimizing.value ? t('omp.optimizing') : t('omp.optimizePrompt')"
                  :disabled="!welcomeDraft.trim() || creating || extras.optimizing.value || welcomeDraft.trimStart().startsWith('/')"
                  @click="optimizeWelcomeDraft"
                >
                  <!-- 呼吸而非旋转：与输入栏那颗是同一个动作、同一种动效（.is-pulse，见 ComposerBar） -->
                  <MyIcon
                    name="MagicStick"
                    :class="{ 'is-busy': extras.optimizing.value, 'is-pulse': extras.optimizing.value }"
                  />
                </button>
              </MyTooltip>

              <MyTooltip v-if="extras.originalPrompt.value" :content="t('omp.restoreOriginal')" placement="top">
                <button type="button" class="footer-tool-btn accent" :aria-label="t('omp.restoreOriginal')" @click="restoreWelcomeDraft">
                  <MyIcon name="RefreshLeft" />
                </button>
              </MyTooltip>

              <!-- 会话记忆（欢迎页入口）：预选给接下来新建的会话，首个进程就带着它起来 -->
              <MyTooltip :content="t('omp.sessionRulePanelTitle')" placement="top">
                <button
                  type="button"
                  class="footer-tool-btn welcome-memory-btn"
                  :class="{ accent: pendingRuleCount > 0 }"
                  :aria-label="t('omp.sessionRulePanelTitle')"
                  @click="sessionUi.memoriesOpen = true"
                >
                  <MyIcon name="Collection" />
                  <span v-if="pendingRuleCount > 0" class="welcome-memory-count">{{ pendingRuleCount }}</span>
                </button>
              </MyTooltip>

              <!-- 目标（goal）：预选给接下来新建的会话，首个会话启动时登记 -->
              <MyTooltip :content="t('omp.goalTitle')" placement="top">
                <button
                  type="button"
                  class="footer-tool-btn goal-btn"
                  :class="{ accent: !!welcomeGoal }"
                  :aria-label="t('omp.goalTitle')"
                  @click="welcomeGoalOpen = true"
                >
                  <MyIcon name="Aim" />
                </button>
              </MyTooltip>
            </span>
            <ComposerMore
              v-else-if="!welcomeRemote"
              :items="welcomeMoreItems"
              :label="t('omp.composerMore')"
              @action="onWelcomeMoreAction"
            />

            <span class="welcome-flex" />

            <!-- 模型 + 思考：合并成一只参数胶囊（与会话输入栏同构） -->
            <span v-if="!welcomeRemote" class="welcome-params">
              <ModelPicker
                v-model="welcomeModelValue"
                :models="welcomeModelChoices"
                :label="welcomeModelLabel"
                :provider-aliases="settings.providerAliasMap"
                :provider-order="settings.providerOrder"
                :model-order="settings.declaredModelOrder"
                :loading="settings.modelCatalogLoading"
                @manage="openModelSettings"
              />

              <MyTooltip
                v-if="welcomeThinkingOptions.length"
                :content="newSessionLean ? t('omp.leanThinkingReadonlyHint') : ''"
                :disabled="!newSessionLean"
                placement="top"
              >
                <div class="welcome-level-select">
                  <MySelect
                    v-model="welcomeThinkingValue"
                    :options="welcomeThinkingOptions"
                    size="small"
                    :filterable="false"
                    :clearable="false"
                    :disabled="newSessionLean"
                    :placeholder="t('omp.thinking')"
                    :aria-label="t('omp.thinking')"
                  />
                </div>
              </MyTooltip>
            </span>

            <MyButton
              class="welcome-send-btn"
              variant="primary"
              :disabled="!welcomeDraft.trim() || creating || extras.optimizing.value"
              :loading="creating"
              :aria-label="t('omp.send')"
              @click="sendWelcomeMessage()"
            >
              <span class="send-btn-label">{{ t('omp.send') }}</span>
              <!-- 与会话输入栏同一个图标（库内 Promotion → lucide send 纸飞机） -->
              <MyIcon name="Promotion" class="send-btn-icon" />
            </MyButton>
          </div>
        </div>

        <div class="welcome-quick">
          <button v-for="action in quickActions" :key="action.key" type="button" class="quick-chip" @click="action.run">
            <MyIcon :name="action.icon" />
            <span>{{ action.label }}</span>
          </button>
        </div>

        <!-- 会话记忆（欢迎页，草稿态）：没有会话可重开，提示语与标记走 draft 口径 -->
        <SessionMemoriesPanel
          v-if="!welcomeRemote"
          v-model="sessionUi.memoriesOpen"
          :session-id="PENDING_SESSION_ID"
          :project-path="settings.activeWorkspace"
          :restartable="false"
        />

        <div v-if="previewMode" class="preview-banner">{{ t('omp.previewBanner') }}</div>
      </div>
        <div
          v-if="welcomeSideTab"
          class="side-resizer"
          role="separator"
          tabindex="0"
          aria-orientation="vertical"
          :aria-label="t('omp.sideWindowResize')"
          :aria-valuenow="settings.sideWindowSplit"
          :aria-valuemin="SIDE_WINDOW_SPLIT_MIN"
          :aria-valuemax="SIDE_WINDOW_SPLIT_MAX"
          :title="t('omp.sideWindowResizeTip')"
          @mousedown.prevent="startSideResize"
          @keydown="onSideResizerKeydown"
          @dblclick="settings.sideWindowSplit = SIDE_WINDOW_SPLIT_DEFAULT"
        />
        <!-- 无会话时 TaskSidePanel 只出项目文件 / Git；agents / terminal 属于会话进程 -->
        <TaskSidePanel
          v-if="welcomeSideTab"
          project-only
          :agents="[]"
          :runs="[]"
          :detached="[]"
          :workspace="currentProjectPath"
          :remote-scope="welcomeRemoteScope"
        />
      </div>
    </template>
    </div>

    <!-- 底部内嵌终端：常挂（v-show 开关）。关面板只收起，非活动 tab 的 PTY 与
         xterm 滚动缓冲全部保留，重开原样恢复多终端。宽度随上方主/副窗口状态同步对齐。 -->
    <TerminalDock
      v-show="terminalDockVisible"
      class="workbench-terminal-dock"
      :class="{
        'is-session': Boolean(activeTask && activeSession),
        'side-open': sideWindowOpen,
      }"
      :cwd="currentProjectPath"
      :owner-key="terminalOwnerKey"
    />

    <!-- 文件拖入投放提示：Tauri drag-drop / 浏览器 dragover 触发 -->
    <div v-if="dragOver" class="drop-overlay" aria-hidden="true">
      <MyIcon name="Plus" />
      <span>{{ t('omp.dropToAttach') }}</span>
    </div>

    <!-- 会话统计：当前项目的上下文 token 汇总（顶部项目名旁按钮） -->
    <SessionStatsDialog v-if="!currentProjectRemote" v-model="statsOpen" :project-path="projectConfigPathOf(currentProjectPath)" :project-name="currentProjectName" />

    <!-- 启动恢复清单：仅有异常会话时出现，勾选后逐个打开并各发一条「继续」接着跑 -->
    <AbnormalSessionsDialog v-model="abnormalOpen" :items="abnormalItems" @continue="continueAbnormalSessions" />

    <!-- 业务类型选择：新建项目时补选，或原类型被删除后要求重选 -->
    <MyDialog
      :model-value="typeChoice.open"
      :title="typeChoiceCopy.title"
      size="sm"
      @update:model-value="onTypeChoiceVisible"
    >
      <p class="type-choice-hint">{{ typeChoiceCopy.hint }}</p>
      <MySelect v-model="typeChoice.type" :options="promptsStore.businessTypes.map((type) => ({ value: type, label: typeLabelOf(type) }))" />
      <!-- 专家团只在新项目时可选：绑定会收窄该项目会话可用的团队型子智能体 -->
      <ExpertTeamPicker
        v-if="typeChoice.reason === 'new'"
        v-model="typeChoice.expertAgentNames"
        :project-path="typeChoice.path"
        :active="typeChoice.open"
      />
      <template #footer>
        <MyButton variant="primary" @click="confirmTypeChoice">{{ t('common.confirm') }}</MyButton>
      </template>
    </MyDialog>
  </div>
</template>

<style scoped lang="scss">
.workbench-page {
  display: flex;
  flex-direction: column;
  // 随父容器（.app-content 显式高度）撑满：输入框永远钉在窗口底部
  height: 100%;
  min-height: 0;
  overflow: hidden;
  position: relative;
  // 70% 会话框的最小宽度按右侧主区计算，不能用 viewport 断点代替：
  // 侧栏可拖宽时同一个 viewport 会对应不同的可用宽度。
  container-type: inline-size;
  container-name: workbench;
}

/* 主页 / 会话态共用模型管理页的圆角内容框；背景图留在 body 底层，
   框的 --surface-translucent 随界面实心度变化，负责控制壁纸透出程度。
   row-gap 是顶栏与消息流的分离带：顶部栏是半透明玻璃时，消息流滚出的正文
   不能直接贴着它（字会透进顶栏背景里干扰读数），中间留一条空的框面缓冲。
   面板类子元素（Workflow/Git 等 MyDialog）teleport 到 body，不占 flex 位。 */
.workbench-content-frame {
  box-sizing: border-box;
  flex: 1 1 auto;
  min-width: 0;
  min-height: 0;
  width: 100%;
  display: flex;
  flex-direction: column;
  row-gap: $space-2;
  overflow: hidden;
  padding: $space-2;
  border: 1px solid var(--glass-border);
  border-radius: $radius-lg;
  background: var(--surface-translucent);
  /* 只留半透明底、不加 backdrop-filter：消息看板按用户要求还原透明态
     （v1.78.2 起 blur 从静默失效变为生效，观感从「透出壁纸」变成「磨砂」）。
     模糊只保留在顶部状态栏与底部输入栏两条浮卡上。 */
  box-shadow: var(--glass-highlight), var(--shadow-sm);
  transition: background $duration-base $ease-out, border-color $duration-base $ease-out;
}

/* 会话态：外框宽度分三种形态。

   单栏（详情面板关）：70% 居中，且不低于 960px —— 消息流本身不需要超宽，
   两侧留白是刻意的（读长行正文时行长受控更舒适）。窗口再宽也只到这里。

   双栏（详情面板开）：外框主动往外扩，吃掉单栏留下的两侧留白，
   主 + 副并排铺开；扩到 `--session-shell-max`（tokens.scss）即停，
   窗口再宽也不再摊。没有这条规则时副窗口只能在固定的 70% 里挤，
   两侧那 150px 留白永远拿不到，副窗口想宽也宽不了。

   用 `min(100%, …)` 而不是 `width: 100% + max-width`：后者在窗口窄于
   上限时同样成立，但 max-width 会被同规则的 `min-width: 960px`
   抢先命中（CSS 规则 max-width 让步于 min-width），写不出「按比例、
   再封顶」的两段语义。

   ⚠️ 单栏的 min-width 必须带 100% 封顶（实测问题：主区不足 960px 时
   居中元素溢出容器——实测主区 820px 时外框仍 960px，left 越到侧栏底下、
   right 超出主区右界 70px，被 body{overflow-x:hidden} 一刀裁掉，
   表现为「窗口右边界没在框内 + 输出内容被切」）。写 `min(960px, 100%)`
   后窄窗口下外框跟着容器收缩；并排态本来就 min-width: 0，不受影响。 */
.workbench-content-frame.is-session {
  width: 70%;
  min-width: min(960px, 100%);
  align-self: center;
}

.workbench-content-frame.is-session.side-open {
  /* 双栏宽度下限 = 单栏宽度（70%）：封顶 1680 只在超宽屏生效，而单栏的
     70% 在 2400+ 宽屏下会超过它（实测 2560 屏单栏 1792 > 双栏 1680），
     打开副窗外框反而变窄。取 max 保证「双栏不窄于单栏」，再按
     --session-shell-max 封顶、100% 兜窄窗。 */
  width: min(100%, max(70%, var(--session-shell-max)));
  min-width: 0;
}

/* 副窗口开着时外框让位：不做「把主副两个窗口一起包住」的容器。
   此前这一层玻璃卡把消息流与副窗口圈在同一张边框里，视觉上是一个大框被切成
   两半；要的是两块并排的独立面板。外框此后只剩宽度与四周留白（padding 留着，
   两枚卡的外侧间距靠它），主列自己拿走那张卡（见下一条），
   副窗口本来就自带（TaskSidePanel 的 .side-window）。 */
.workbench-content-frame.side-open {
  border-color: transparent;
  background: transparent;
  backdrop-filter: none;
  box-shadow: none;
}

/* 主窗口卡片：双栏态下主列自成一块，样式与外框/副窗口同源
   （同一族边框 + 圆角），两栏看起来才是两张并排的等权面板。
   四边等距：基础规则那条 padding-right 是给分隔条留缝的，这里换成卡片内边距。
   底边**不**让出输入卡高度：让位只由 .message-list 的 padding-bottom
   一处负责。这条曾写成四值简写（含 var(--composer-h)），与
   .message-list 的 padding-bottom 重复抵消——输入卡是 position:absolute
   不占布局高度，两层叠加把消息流可视区从底部多挤掉一份，滚到底时
   最后一条消息被推到卡下方、被 overflow-y:auto 裁掉（用户 2026-11-21 报
   「打开副窗后输出内容底部没到输入框上方」，实测内容底边超出 list 底边 28px）。
   底色只留半透明（--surface-translucent），不加 backdrop-filter：
   消息看板按用户要求还原透明态（v1.78.2 起 blur 从静默失效变为生效，
   观感从「透出壁纸」变成「磨砂」，这里回到透出）。模糊只保留在
   顶部状态栏与底部输入栏两条浮卡上。 */
.workbench-content-frame.side-open .session-stream {
  /* 双栏态改四边等距，右侧同样走变量：否则任务面板的 right 仍按单栏的
     4px 量，卡片边框与面板右边框会错开这 4px。 */
  --stream-pad-right: #{$space-2};
  padding: $space-2 $space-2 0 $space-2;
  border: 1px solid var(--glass-border);
  border-radius: $radius-lg;
  background: var(--surface-translucent);
  box-shadow: var(--glass-highlight), var(--shadow-sm);
}

/* 底部终端外框宽度与上方可见窗口左右边框严格对齐：
   无副窗时外框自身带边框，终端与之同宽居中；有副窗时外框透明并含左右 $space-2 内边距，
   终端收窄 2*$space-2 以对齐主窗口左边框到副窗口右边框的合并宽度。 */
.workbench-terminal-dock {
  width: 100%;
  margin: $space-2 0 0;
}

/* .workbench-content-frame.side-open 仍保留 1px 透明边框 + $space-2 内边距（单侧共 $space-2 + 1px），
   扣掉双侧 ($space-2 * 2 + 2px) 才能与主窗口左边框、副窗口右边框做到 0px 误差对齐。 */
.workbench-terminal-dock.side-open {
  width: calc(100% - #{$space-2 * 2 + 2px});
  align-self: center;
  margin: 0 0 $space-2;
}

.workbench-terminal-dock.is-session {
  width: 70%;
  min-width: min(960px, 100%);
  align-self: center;
  margin: $space-2 0 0;
}

.workbench-terminal-dock.is-session.side-open {
  width: calc(min(100%, max(70%, var(--session-shell-max))) - #{$space-2 * 2 + 2px});
  min-width: 0;
  align-self: center;
  margin: 0 0 $space-2;
}

/* 窄窗口无需另设兜底：`width: min(100%, …)` 在容器窄于上限时已经等于 100%，
   再叠一条 95% 只会把外框从铺满缩回去（两侧各留 2.5% 缝），与并排态
   「吃掉单栏留白」的目的相反。旧 70% 布局需要这条（1371 ≈ 960/0.7），
   布局改成 min() 之后它已失去成立前提。 */

/* 文件拖入投放提示：覆盖整页，不拦截拖拽事件（pointer-events: none） */
.drop-overlay {
  position: absolute;
  inset: 0;
  z-index: 50;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: $space-2;
  border: 2px dashed var(--accent);
  border-radius: $radius-lg;
  background: var(--accent-subtle);
  color: var(--accent);
  font-size: $fs-lg;
  font-weight: 600;
  pointer-events: none;
}

/* 会话区：主区（消息流 + 右侧栏）+ 可选的侧问停靠面板（横向并排）。
   面板停靠而非浮层：侧问的用途是「一边看主回合继续跑一边问」，覆盖会遮住转录。 */
.session-pane {
  /* 状态条高度：状态条自身与右侧栏都读它（见 TranscriptPane 的 .status-bar
     与下方 .session-hud-rail）。定在这里是因为这两者一个在 .transcript-pane 内、
     一个是它的兄弟，变量必须挂在共同祖先上才都能取到。
     36px = $space-2 上下内边距 + 20px 行高；与输入框静置底高
     （tokens.scss 的 --composer-min-height）同值，用户拍板的统一高度。
     只是**首帧默认**：运行期由 TranscriptPane 实测状态条高度后经
     @status-bar-height 回写成本元素的内联样式（内容更高时任务面板/正文
     的避让跟着长，否则面板会压住顶栏右端读数）。 */
  --status-bar-h: #{$space-2 * 2 + 20px};

  position: relative;
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: row;
}

/*
 * 主区：消息流 | 分隔条 | 右侧详情窗口。
 *
 * 用 grid 而非双 flex：分隔条要占一列，而 flex 下多一个兄弟节点很难算准谁该
 * 吃掉空隙（会随内容变化）。列宽由 `sideGridStyle` 内联给出——副窗口关闭时
 * 只有一列，消息流铺满。
 * 侧问自 v1.47.0 起是居中对话框，不再占这里的位置。
 */
.session-main {
  position: relative;
  flex: 1;
  min-width: 0;
  min-height: 0;
  display: grid;
  align-items: stretch;
}

/* 消息流列：吃掉除分隔条与副窗口外的全部宽度。
   纵向 flex：消息流 flex:1 吃掉剩余高度，输入框贴底（跟着本列走，
   副窗口开着时不会横跨到它下方——见模板里 ComposerBar 的位置）。
   左右内边距让输入框与分隔条/副窗之间有一条缝，两块面板不贴死。 */
.session-stream {
  /* 消息流列相对本列边框的右留白。它只是「卡片边框的右边界」，
     **不是**任务面板的右偏移量：面板对齐的是卡片内容右边界，见 .session-hud-rail。 */
  --stream-pad-right: #{$space-1};
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
  position: relative;
  padding-right: var(--stream-pad-right);
  /* 底部不再让出输入卡高度：输入卡是 absolute（见 .composer-bar），
     让它压在消息流**内部**而不是把本容器截断——截断的话滚动内容
     永远止于卡上沿，出不了「文字滑过输入卡玻璃」的效果（顶栏状态条
     是同构做法：absolute 贴消息流顶 + padding-top 只保证第一条不被压）。
     最后一条消息不被压住由 .message-list 的 padding-bottom 负责。 */
  padding-bottom: 0;
}

/*
 * 主副窗口分隔条。
 *
 * 常态完全透明（1px 的隐形命中区已经够用），hover / 聚焦时才显出强调色细线——
 * 拖拽能力的可见性不必常驻，否则它在安静的会话区里一直是一道竖线。
 * 5px 命中区对齐 TerminalDock 的 dock-resizer（同一套手感）。
 */
.side-resizer {
  cursor: col-resize;
  background: transparent;
  border-radius: 1px;
  /* 拖拽中不参与 hover 高亮：光标已被 body 接管为 col-resize */
  transition: background-color 0.15s ease;

  &:hover,
  &:focus-visible {
    background: var(--accent);
    outline: none;
  }
}

/* 拖拽期间：光标与不可选中由 startSideResize 挂在 body 上，这里只防子元素抢事件 */
.session-main.side-resizing {
  .session-stream,
  :deep(.side-window) {
    user-select: none;
  }
}

/* 右侧栏：纵向排列任务面板与智能体详情；空白区域不拦截消息流交互 */
.session-hud-rail {
  position: absolute;
  /* 顶到状态条下方。用 calc 跟着状态条的高度走，不写死像素：
     状态条改内边距或字号时这里自动跟上（此前是 48px 魔法数字，
     状态条一改高度面板就压住右侧读数）。--status-bar-h 由本文件的 .session-pane 定义。 */
  top: calc(var(--status-bar-h, 36px) + #{$space-2});
  /* 与消息流正文（提问块 / 工具卡）的右边界对齐，不是与状态条卡片的**外边框**对齐：
     正文还要再往里缩一档（消息流内边距 $space-4），滚动条槽就落在那一档里。
     面板若贴到状态条外边框那条线，整条滚动条都被压在面板底下点不到
     （用户 2026-10-28 报）。
     这一档 = .message-list 的 padding-right（扣掉滚动条槽、槽位又恒定占位，
     两者相加恒为 $space-4）。absolute 的 right 从 padding box 量，
     所以还要加上本列自身的 padding。 */
  right: calc(var(--stream-pad-right, #{$space-1}) + #{$space-4});
  /* 底边抬到悬浮输入卡上方：absolute 定位不受容器 padding 影响，
     不抬的话任务面板会落到输入卡后面（点不到也看不清）。
     --composer-h 语义同 .session-stream 的 padding-bottom。 */
  bottom: calc(var(--composer-h, var(--composer-min-height, 110px)) + #{$space-2});
  z-index: 6;
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: $space-2;
  pointer-events: none;

  > * {
    pointer-events: auto;
    min-height: 0;
  }
}

/* 信息栏经顶栏名称框收起时：任务面板上移到消息区最顶上（不留 36px 悬空，
   也不留缝——收起态要把纵向空间全部还给消息流）。
   类由模板按 infoBarExpanded 绑在 .session-pane 上。 */
.session-pane.info-collapsed .session-hud-rail {
  top: 0;
}

/* 侧问对话框：BtwPanel 原本是右侧停靠面板，自带宽度与内部滚动。
   放进 MyDialog 后要显式给一个视口上限，否则记录列表会把对话框顶到超出屏幕。 */
.btw-dialog {
  display: flex;
  flex-direction: column;
  height: min(64vh, 560px);
  min-height: 0;
  overflow: hidden;
}

/* 项目选择行：左上角项目切换 + 最右新建会话
   通栏钉在主区顶端（不在内容框里），高度对齐 --chrome-top-height，
   右侧留出 --window-controls-width：分隔线 + 三枚窗口键由 WindowControls 画在这里。
   左侧 $space-3 是设计基线；侧栏收起时为「展开侧栏」钮让位的那条覆盖写在
   壳层（layouts/index.vue 的 .sidebar-collapsed .workbench-main）。 */
.project-bar {
  display: flex;
  align-items: center;
  gap: $space-2;
  padding: 0 var(--window-controls-width) 0 $space-3;
  border-bottom: 1px solid var(--border-subtle);
  flex-shrink: 0;
  min-height: var(--chrome-top-height);
  /* 与左侧菜单、设置菜单同一块轻纱玻璃（--glass-bg、不叠模糊）：
     壁纸/光晕原样透出，整条顶排与侧栏观感一致；
     此前用 --glass-bg-strong + 模糊，与透出的侧栏并排是两种灰度 */
  background: var(--glass-bg);

  /* el-dropdown 为 inline-flex：不放开收缩约束，长项目名会把「+」挤出可视区 */
  > :deep(.el-dropdown) {
    min-width: 0;
    max-width: 100%;
  }
}

.project-picker {
  display: inline-flex;
  align-items: center;
  gap: $space-1;
  /* 尽量展示项目全称（长名才回落省略号），不再用 60% 的窄上限裁剪 */
  max-width: min(100%, 520px);
  min-width: 0;
  padding: 2px $space-2;
  border: 1px solid transparent;
  border-radius: $radius-md;
  background: transparent;
  color: var(--text-secondary);
  font-size: $fs-xs;
  font-weight: 600;
  cursor: pointer;

  &:hover {
    border-color: var(--border-base);
    background: var(--bg-elevated);
    color: var(--text-primary);
  }

  &:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 1px;
  }
}

.project-picker-icon {
  display: inline-flex;
  color: var(--text-disabled);
}

.project-picker-name {
  flex: 0 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.project-picker-arrow {
  flex-shrink: 0;
  font-size: 10px;
  color: var(--text-disabled);
}

/* 会话态：项目名只读（不弹下拉、无 hover 反馈） */
.project-picker.is-locked {
  cursor: default;

  &:hover {
    border-color: transparent;
    background: transparent;
    color: var(--text-secondary);
  }
}

/* 会话态当前分支：纯展示，无交互（切分支走右侧 Git 面板） */
.project-branch {
  display: inline-flex;
  align-items: center;
  gap: $space-1;
  flex-shrink: 1;
  min-width: 0;
  max-width: 180px;
  padding: 2px $space-2;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-md;
  color: var(--text-tertiary);
  font-size: $fs-xs;

  &.is-worktree {
    color: var(--accent);
    border-color: var(--accent-subtle);
    background: var(--accent-subtle);
  }
}

.project-branch-icon {
  flex-shrink: 0;
  font-size: $fs-xs;
  opacity: 0.7;
}

.project-branch-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.project-branch-badge {
  flex-shrink: 0;
  padding: 0 4px;
  border-radius: 2px;
  background: var(--bg-surface);
  color: var(--accent);
  font-size: $fs-xs;
}

.project-flex {
  flex: 1;
}

/* 顶部栏右侧工具按钮（打开方式 / 终端） */
.project-tool-btn {
  position: relative; // 运行态小点要钉在按钮角上
  display: inline-flex;
  align-items: center;
  gap: 2px;
  height: 24px;
  padding: 0 $space-1;
  border: 1px solid transparent;
  border-radius: $radius-sm;
  background: transparent;
  color: var(--text-secondary);
  font-size: $fs-sm;
  cursor: pointer;

  &:hover,
  &.active {
    border-color: var(--border-base);
    background: var(--bg-elevated);
    color: var(--accent);
  }

  &:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 1px;
  }
}

.project-tool-arrow {
  font-size: 10px;
  color: var(--text-disabled);
}

/* 终端运行态：PTY 活着时按钮转主色 + 右下角呼吸点。
   呼吸而不是常亮，是为了让「一直开着但闲着的终端」和「正在跑东西」在余光里可分。 */
.project-tool-btn.is-running {
  color: var(--accent);
}

.project-tool-dot {
  position: absolute;
  right: 1px;
  bottom: 1px;
  width: 5px;
  height: 5px;
  border-radius: 50%;
  background: var(--success);
  box-shadow: 0 0 5px var(--success);
  animation: project-tool-blink 1.6s ease-in-out infinite;
}

@keyframes project-tool-blink {
  0%,
  100% {
    opacity: 1;
  }

  50% {
    opacity: 0.35;
  }
}

.open-with-icon {
  margin-right: $space-1;
  color: var(--text-tertiary);
}

.open-with-check {
  margin-left: auto;
  padding-left: $space-3;
  color: var(--accent);
}

.project-action {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  border: 1px solid transparent;
  border-radius: $radius-sm;
  background: transparent;
  color: var(--text-secondary);
  font-size: $fs-sm;
  cursor: pointer;

  &:hover {
    border-color: var(--border-base);
    background: var(--bg-elevated);
    color: var(--accent);
  }

  &:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 1px;
  }
}

.welcome {
  flex: 1;
  min-height: 0;
  /* grid 列内的收缩基准：输入面定宽 680，窄窗下要能跟着列宽缩 */
  min-width: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: $space-5;
  padding: $space-6;
  /* 手势条机型：欢迎卡贴着屏幕底，不给让位时底部快捷按钮落在手势区里。
     桌面 env() 为 0，取值回落到 $space-6 不变。 */
  padding-bottom: max($space-6, env(safe-area-inset-bottom, 0px));
  overflow-y: auto;
}

.welcome-greeting {
  margin: 0;
  font-size: $fs-2xl;
  font-weight: 600;
  color: var(--text-primary);
  /* 透出模式标题直接叠在壁纸上：深字压中灰壁纸看不清。
     给文字垫一圈随主题的局部光晕（亮色白雾/暗色黑雾），四周壁纸保持可见 */
  text-shadow:
    0 1px 12px var(--welcome-text-halo),
    0 0 28px var(--welcome-text-halo),
    0 0 44px var(--welcome-text-halo);
}

.welcome-composer {
  position: relative;
  width: min(680px, 100%);
  display: flex;
  flex-direction: column;
  gap: $space-2;
  padding: $space-3;
  border: 1px solid var(--glass-border);
  border-radius: $radius-lg;
  /* 玻璃面板：跟随「界面不透明度」滑杆（与内容框同一族）。
     曾用 --bg-surface 实底——壁纸模式下玻璃卡会与背景糊成一片，但实底让
     不透明度滑杆在这块输入区完全失效；改为 strong 档玻璃（基线 0.7），
     壁纸上仍有足够辨识度，滑杆从最透到实底全程有效。 */
  background: var(--glass-bg-strong);
  backdrop-filter: blur(var(--glass-blur)) saturate(var(--glass-saturation));
  box-shadow: var(--glass-highlight), 0 10px 28px oklch(0.03 0 0 / 0.5);

  &:focus-within {
    border-color: var(--accent);
    /* 不加 --glow-accent：输入卡聚焦只保留一条边框色变化，
       背景光晕会把卡内玻璃层次糊成一片（用户明确要求取消）。 */
  }
}

/* 语音输入中：按钮点亮主题色（与会话输入栏同形），输入框下方一行实时预览 */
.footer-tool-btn.dictation-btn.is-dictating {
  color: var(--accent);
}

/* 准备阶段：按钮置灰不可重复触发，取消走预览行 */
.footer-tool-btn.dictation-btn.is-preparing {
  color: var(--text-disabled);
  cursor: progress;
}

.welcome-dictation-preview {
  display: flex;
  align-items: center;
  gap: $space-2;
  padding: $space-1 $space-2;
  border-radius: $radius-md;
  background: var(--bg-elevated);
  color: var(--text-secondary);
  font-size: $fs-sm;
  font-style: italic;
  overflow-wrap: anywhere;
}

.welcome-dictation-preview .dictation-cancel {
  flex-shrink: 0;
  padding: 0;
  border: none;
  background: transparent;
  color: var(--accent);
  font: inherit;
  font-style: normal;
  cursor: pointer;

  &:hover {
    color: var(--accent-hover);
  }
}

.workspace-chip {
  display: inline-flex;
  align-items: center;
  gap: $space-1;
  align-self: flex-start;
  padding: $space-1 $space-2;
  border: none;
  border-radius: $radius-md;
  background: var(--bg-elevated);
  color: var(--text-secondary);
  font-size: $fs-xs;
  cursor: pointer;

  &:hover {
    color: var(--accent);
  }
}

.welcome-attachments {
  display: flex;
  gap: $space-2;
  flex-wrap: wrap;
}

/* 预选目标芯片行：只在有目标时由 GoalChip 自己渲染内容；容器常驻（高度 0 不占位） */
.welcome-goal {
  display: flex;
  min-width: 0;
}

/* 欢迎态粘贴的图片缩略图：点击整块进大图查看器（原悬停 320px 弹层已删） */
.welcome-image {
  position: relative;
  display: inline-flex;
  width: 56px;
  height: 56px;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-md;
  overflow: hidden;
}

.welcome-image-thumb {
  display: block;
  width: 100%;
  height: 100%;
  padding: 0;
  border: none;
  background: none;
  cursor: zoom-in;

  img {
    width: 100%;
    height: 100%;
    object-fit: cover;
  }

  &:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: -2px;
  }
}

.welcome-image .attach-remove {
  position: absolute;
  top: 2px;
  right: 2px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 16px;
  height: 16px;
  border-radius: 50%;
  background: rgba(0, 0, 0, 0.55);
  color: #fff;
}

.attach-remove {
  display: inline-flex;
  align-items: center;
  border: none;
  background: transparent;
  color: var(--text-disabled);
  cursor: pointer;
  padding: 0;

  &:hover {
    color: var(--danger);
  }
}

/* 无框图标按钮：页脚有九个控件，全带描边会让它们等重、谁都不突出。
   平时只有图标（tertiary 灰），悬停浮出一层底 —— 视觉重量让给发送按钮。 */
.footer-tool-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 24px;
  border: 1px solid transparent;
  border-radius: $radius-md;
  background: transparent;
  color: var(--text-tertiary);
  font-size: $fs-sm;
  cursor: pointer;

  &:hover:not(:disabled):not(.is-preparing) {
    color: var(--text-primary);
    background: var(--bg-elevated);
  }

  &:disabled {
    color: var(--text-disabled);
    cursor: not-allowed;
  }

  &.accent {
    color: var(--accent);
  }
}

/* 欢迎页记忆入口的条数角标：与状态条 .status-tool-badge 同一套尺寸口径 */
.welcome-memory-btn {
  position: relative;
}

.welcome-memory-count {
  position: absolute;
  top: -5px;
  right: -6px;
  min-width: 14px;
  height: 14px;
  padding: 0 3px;
  border-radius: 7px;
  background: var(--accent);
  color: var(--accent-fg);
  font-size: 10px;
  line-height: 14px;
  text-align: center;
}

.optimize-btn {
  flex-shrink: 0;
}

.welcome-quick-prompts {
  padding: 0;
  background: transparent;
  /* 宽度必须给死：欢迎页是 column flex + align-items:center，条子不指定宽度就
     按内容收缩，而「放得下几个 chip」又按这条自己的宽度算 —— 自我收缩成
     一个 chip 的宽度，行尾「更多」被 overflow:hidden 裁掉，点不到。
     取与 .welcome-composer 同宽，左边界对齐输入卡。 */
  width: min(680px, 100%);
}

.workspace-chip-name {
  max-width: 260px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.workspace-chip-arrow {
  color: var(--text-disabled);
}

/* 三段式第一段：项目芯片行；下边框与底部控件行上方那条同款，
   把「选项目 / 写提示词 / 调参数」三层分开（用户 2026-11-26 按参考图要求）。
   必须用宿主自己的 div 承载横线：ProjectMenu 的 class 经 $attrs 落在内层
   trigger 上，父组件的 scoped 选择器命中不到（实测 border 从未生效）。 */
.welcome-project-row {
  display: flex;
  align-items: center;
  gap: $space-2;
  min-width: 0;
  padding-bottom: $space-2;
  border-bottom: 1px solid var(--border-subtle);
}

.welcome-project-flex {
  flex: 1;
  min-width: $space-1;
}

/* worktree 开关与项目 / 分支同一行，靠最右；窄窗口只留开关不留长文案 */
.worktree-switch {
  display: inline-flex;
  align-items: center;
  gap: $space-1;
  flex: none;
  color: var(--text-secondary);
  font-size: $fs-xs;
  user-select: none;
}

.worktree-switch-icon {
  opacity: 0.7;
}

.worktree-switch-label {
  white-space: nowrap;
}

@media (max-width: 520px) {
  .worktree-switch-label {
    display: none;
  }
}

.welcome-input {
  width: 100%;
  border: none;
  outline: none;
  resize: none;
  background: transparent;
  font-size: $fs-sm;
  line-height: 1.6;
  color: var(--text-primary);
  font-family: inherit;

  &::placeholder {
    color: var(--text-disabled);
  }
}

/* 输入框底高不在这里定：ComposerTextarea 已经用 --composer-min-height 统一兜住
   会话态与欢迎态。曾经这里单独写过 78px，两条规则同特异度、靠打包顺序决胜负，
   改一处忘一处就会两边不一样。 */

/* 输入面与操作面用一条内嵌分隔线切开（与会话输入栏同构） */
.welcome-composer-footer {
  display: flex;
  align-items: center;
  gap: $space-2;
  /* 与会话输入栏同构：恒为一行。换行会把发送按钮甩到第二行行首，
     放不下时次要簇整组收进行尾「更多」（判定见 use-collapsible-row） */
  flex-wrap: nowrap;
  padding-top: $space-2;
  border-top: 1px solid var(--border-subtle);
  container-type: inline-size;
  container-name: welcome-footer;

  /* 与会话输入栏同构：子项默认不收缩（收缩会把「完全访问」挤成竖排），
     只有收起次要项之后的参数区允许截断模型名 */
  > * {
    flex-shrink: 0;
  }

  &.is-collapsed > .welcome-params {
    flex-shrink: 1;
  }
}

/* 可收纳的次要簇（优化提示词 / 还原 / 会话记忆）：组内不收缩，要收就整组收 */
.welcome-secondary {
  display: inline-flex;
  align-items: center;
  gap: $space-2;
  flex-shrink: 0;
}

/* 对话模式富下拉触发按钮（footer-tool-btn 定宽方形，这里放开为自适应）。
   与模型选择触发器同一规格的边框胶囊（26px / 8px 圆角 / border-base / elevated 底）：
   底栏四个选项（模式 / 人格 / 模型 / 思考）读数一致，不再混用「浅底无框」与「描边」两种形态。 */
.welcome-composer-footer .mode-btn {
  width: auto;
  height: 26px;
  gap: $space-1;
  padding: 0 $space-2;
  border: 1px solid var(--border-base);
  border-radius: $radius-md;
  background: var(--bg-elevated);
  color: var(--text-secondary);

  &:hover:not(:disabled) {
    border-color: var(--accent);
    color: var(--accent);
  }
}

.mode-btn-label {
  font-size: $fs-sm;
}

.mode-btn-arrow {
  font-size: 10px;
  color: var(--text-disabled);
}

.mode-menu-item {
  display: flex;
  align-items: center;
  gap: $space-2;
  min-width: 250px;
  color: var(--text-secondary);
}

.mode-menu-text {
  display: flex;
  flex-direction: column;
  min-width: 0;
}

.mode-menu-label {
  font-size: $fs-sm;
}

.mode-menu-tip {
  font-size: $fs-xs;
  color: var(--text-tertiary);
}

/* 思考等级：按内容自适应宽度。v1.47.7 起 MySelect 把消费方 class 落到最外层
   字段容器（.my-field），内层控件是 .my-select / .my-select__trigger / .my-select__display。
   外观与模型选择触发器（ModelPicker .picker-trigger）对齐：26px 高、8px 圆角、
   1px --border-base 内描边、--bg-elevated 底、hover 转 accent。
   myui 默认 32px 高 / 4px 方角 / 透明底，并排时两个控件一眼不是同一族
   （用户 2026-11-25 报「选框类型不一样」）。 */
.welcome-level-select {
  flex-shrink: 0;
  display: inline-flex;

  :deep(.my-select) {
    width: auto !important;
    min-width: 0;
  }

  :deep(.my-select__trigger) {
    min-width: 0 !important;
    height: 26px;
    min-height: 26px;
    padding: 0 $space-2 !important;
    border-radius: $radius-md;
    background: var(--bg-elevated);
    box-shadow: 0 0 0 1px var(--border-base) inset;
    transition: box-shadow $duration-fast $ease-out;
  }

  :deep(.my-select__trigger:hover) {
    box-shadow: 0 0 0 1px var(--accent) inset;
  }

  :deep(.my-select__display) {
    min-width: 0;
    max-width: none;
    white-space: nowrap;
    color: var(--text-primary);
    font-size: $fs-sm;
  }
}

.welcome-flex {
  flex: 1;
}

/* ---------- 参数区（模型 + 思考）：与会话输入栏同构 ----------
 * 与会话输入栏同一套：两个控件各自独立成框，不再合并成一只描边胶囊。
 * 合并的代价是控件边界消失——极速开关那枚圆点紧贴思考档位时，
 * 分不清它管的是哪一项。各给一只框更诚实。 */
.welcome-params {
  display: inline-flex;
  align-items: center;
  /* 与会话输入栏同一套：控件各自独立成框，间距同档 */
  gap: $space-2;
  min-width: 0;
  /* overflow:hidden 让 scrollWidth 如实反映自然宽度 —— 收纳判定靠它算
     「全展开要多宽」，所以**基础态不许收缩**（组一收缩，组宽就跟着变小，
     判定量到的需求偏小，于是「明明放不下却没收起」）。
     截断只在 .is-collapsed 下开：先收起次要按钮，再轮到模型名。 */
  overflow: hidden;
}

.welcome-params :deep(.picker-trigger) {
  /* 与会话输入栏同因：min-width:auto 会卡在模型名的 min-content 上，
     把思考档位挤出可见范围；放开后模型名走省略号 */
  min-width: 0;
  height: 26px;
  padding: 0 $space-2;
  /* 欢迎卡只有 680px 宽，触发器默认 200px 上限会把整行挤爆。
     压到 160px 后单行放得下，完整模型名仍由 title 与下拉面板承担。 */
  max-width: 160px;
}

.welcome-params :deep(.picker-trigger:hover:not(:disabled)) {
  color: var(--accent);
}

/* 模式状态点：一颗点表示「放手的程度」（计划蓝/确认黄/编辑绿/完全访问红） */
.mode-dot {
  flex-shrink: 0;
  width: 6px;
  height: 6px;
  border-radius: 50%;
}

/* 发送：全页唯一的高饱和块，只留图标（文字由 tooltip 承担）。
   永不收缩、永不换行：它掉到第二行行首就是用户报的「选项被换行」。
   不加背景光晕：周围那圈 accent 光只让底栏更吵（用户要求取消）。 */
.welcome-send-btn {
  flex-shrink: 0;
  margin-left: $space-1;
}

/* 与底部选项胶囊同高（26px）：MyButton 默认 32px，会比旁边的模型/思考框
   高出一截（用户 2026-11-26 报「发送按钮比菜单大」）。 */
.welcome-composer-footer .welcome-send-btn {
  height: 26px;
  padding: 0 $space-2;
  border-radius: $radius-md;
}

.welcome-send-btn .send-btn-label {
  display: none;
}

.welcome-send-btn .send-btn-icon {
  display: inline-flex;
}

/* 与会话输入栏 .send-btn-icon 同规则：暗色主题下纸飞机跟随界面文字色 */
html.dark .welcome-send-btn:not(.is-disabled) .send-btn-icon {
  color: var(--text-primary);
}

.welcome-quick {
  display: flex;
  gap: $space-2;
  flex-wrap: wrap;
  justify-content: center;
}

.quick-chip {
  display: inline-flex;
  align-items: center;
  gap: $space-1;
  padding: $space-2 $space-3;
  border: 1px solid var(--glass-border);
  border-radius: $radius-md;
  background: var(--glass-bg);
  color: var(--text-secondary);
  font-size: $fs-xs;
  cursor: pointer;

  &:hover {
    border-color: var(--accent);
    color: var(--accent);
  }
}

.preview-banner {
  font-size: $fs-xs;
  color: var(--warning);
}

/* 业务类型弹窗：说明文字与下拉之间留白 */
.type-choice-hint {
  margin-bottom: $space-3;
  font-size: $fs-xs;
  line-height: 1.6;
  color: var(--text-secondary);
}

/*
 * 欢迎卡极窄（手机竖屏）下的底栏降级：思考档位让位给发送。
 *
 * 与会话态同一条理由：收纳只收「可收起的次要簇」，剩下的
 * 「附件 + 模式 + 人格 + 更多 + 模型 + 思考 + 发送」在 375px 下自然宽合计
 * 约 390px，而欢迎卡内容列只有 283px —— 发送按钮被推到 x=376 之外。
 * 思考档位在这里整块退场：欢迎页只是「发起第一轮」的入口，档位可以在
 * 会话里随时改（会话输入栏的收纳判定同样会先保它），而发送按钮没有第二处。
 *
 * 必须排在 .welcome-level-select / .welcome-params 的**基础规则之后**：
 * 容器查询的规则与基础规则特异度相同（都是 0-2-0 加 scope），同特异度靠
 * 源码序决胜。写在前面时基础规则的 display:inline-flex 会反过来压过
 * 容器里的 display:none（实测：规则明明在样式表里却不生效）。
 * 容器定义在 .welcome-composer-footer 上（容器查询要按这条自己的宽度判，
 * 不能用视口断点——欢迎卡宽度随壳层侧栏与详情窗变化）。
 */
@container welcome-footer (max-width: 420px) {
  .welcome-level-select {
    display: none;
  }

  /* 模型触发器：留图标不留名（完整名与下拉面板照常可用） */
  .welcome-params :deep(.picker-trigger) {
    max-width: 56px;
  }

  /* 人格 chip：名可省，切换能力留着。
     :deep() 必需——chip 在 PersonaChip 内部，带的是它自己的 scope id，
     普通 scoped 选择器永远匹配不到（与 .picker-trigger 同因）。 */
  :deep(.persona-chip-label) {
    display: none;
  }

  /*
   * 模式档位只留状态点：四档（计划 / 确认 / 编辑 / 完全访问）由点的颜色区分
   * （--accent 之外各自有语义色，见 CHAT_MODE_DOT_COLORS），档位名称在
   * tooltip 与下拉菜单里都完整保留。它本来就是「放手程度」的一枚指示灯，
   * 不是读数——窄列下省掉文字不损失信息。
   *
   * 放在最后一条：这一条省出 62px，是让发送按钮回到视口内的关键一档
   * （实测收起后底栏总宽 283px 内可容纳全部剩余控件）。
   */
  .mode-btn-label {
    display: none;
  }

  /* 档位点与下拉箭头之间不再需要 gap：文字没了，两个图标紧挨着更像一枚按钮 */
  .mode-btn {
    gap: 0;
    padding: 0 $space-1;
  }

  /*
   * 发送按钮收紧内边距：图标按钮的默认横内边距（15px）是按「有文字时图文间距」
   * 设计的，图标-only 形态下那 30px 全是白占。收到 8px 后宽度从 46 降到 32px，
   * 是最后 1px 溢出的来源（实测 330 vs 283）。
   *
   * 高度不动（32px）：MyButton 的高度由 size 定，压内边距不碰它。
   */
  .welcome-send-btn {
    padding: 0 $space-2;
  }
}

/*
 * 窄视口（手机 / 远程端）顶排降级。
 *
 * 实测 390px 下这一排放不下：项目选择器 77 + 若干枚按钮 + gap 合计接近可用宽度。
 * 顶排按钮已全部是纯图标（title / aria-label 表达含义），只需把 gap 与按钮尺寸
 * 按触控目标重排（24px 高在手机上点不准）。
 * 桌面窗口最小 960px，永远命中不到这里；触屏笔记本也不受影响。
 */
@media (max-width: 820px) {
  .project-bar {
    gap: $space-1;
    /* 刘海 / 灵动岛：顶排整体下移，按钮不被遮。桌面 env() 为 0，高度不变。 */
    min-height: calc(var(--chrome-top-height) + env(safe-area-inset-top, 0px));
    padding-top: env(safe-area-inset-top, 0px);
    /* 让位给壳层的「展开侧栏」钮：窄视口下侧栏收起时它固定在 left:4 宽 36，
       而让位规则（layouts/index.vue 的 .sidebar-collapsed）只认持久化的
       sidebarCollapsed，不认「窄视口 + 抽屉关闭」这条路径——实测钮占 4..36、
       项目选择器占 12..30，整块压在项目名上点不到。
       抽屉打开时主区被遮罩盖住，这条留白看不见，所以无条件加。 */
    padding-left: calc(var(--chrome-top-height) + #{$space-2});
  }

  /* 项目选择器只留图标：顶排按钮已排满，名称占的那 50 余像素正是溢出的来源。
     完整项目名仍在按钮 title 与欢迎态 chip 里，不丢信息。 */
  .project-picker-name {
    display: none;
  }

  /* 分支条同理：窄屏只留分支图标，完整分支名在 title 里 */
  .project-branch-name,
  .project-branch-badge {
    display: none;
  }

  .project-picker {
    min-width: 44px;
    min-height: 44px;
  }

  .project-tool-btn {
    justify-content: center;
    min-width: 44px;
    height: 44px;
  }

  /* flex-shrink: 0 必需：顶排控件合计已接近可用宽度，不许把触控目标压小。 */
  .project-action {
    flex-shrink: 0;
    width: 44px;
    height: 44px;
  }

  .welcome-composer-footer .footer-tool-btn,
  .welcome-composer-footer .mode-btn,
  .welcome-params :deep(.picker-trigger),
  .welcome-level-select :deep(.my-select__trigger),
  .welcome-composer-footer .welcome-send-btn,
  :deep(.persona-chip) {
    min-height: 44px;
  }

  .welcome-composer-footer .footer-tool-btn {
    min-width: 44px;
  }

  .workspace-chip,
  .quick-chip,
  .worktree-switch {
    min-height: 44px;
  }

  .worktree-switch {
    cursor: pointer;
  }

  .welcome-params :deep(.picker-trigger),
  .welcome-composer-footer .welcome-send-btn {
    min-width: 44px;
  }
}
</style>
