<script setup lang="ts">

/**
 * 主工作台：欢迎态（问候 + 工作区 + 首条消息输入）/ 会话态（消息流 + 输入栏）。
 * 路由 query.task 驱动：new=新会话欢迎态；<会话id>=打开/切换任务（resume）。
 */
import { computed, nextTick, onActivated, onBeforeUnmount, onDeactivated, onMounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { useLocale } from '@/composables/useLocale'
import { MyButton, MyDialog, MyDropdown, MyIcon, MySelect, MyToggle, MyTooltip, confirmDialog, confirmDialogAction, notify, toast, isImeKeyEvent } from '@/components/MyUI'
import type { MyDropdownItem, SelectOption } from '@/components/MyUI'
import ComposerTextarea from './components/ComposerTextarea.vue'
import { openInApp, pickFolder, gitWorktreeCreate, listContextFiles, setPlanPending, setMcpSessionOverride, setSessionMcpOverlay } from '@/api/omp/commands'
import { canInvokeCommands, isTauriRuntime, listenChannel } from '@/api/omp/bridge'
import { requestUsageRefresh } from '@/services/omp/usage-refresh'
import { REMOTE_SESSION_STARTED_EVENT } from '@/services/omp/remote-mirror'
import { fallbackSlashCommands, loadSkillCommands } from '@/services/omp/skill-commands'
import type { OmpCatalogModel, OmpModelInfo, SessionMeta } from '@/api/omp/types'
import {
  SIDE_WINDOW_SPLIT_DEFAULT,
  SIDE_WINDOW_SPLIT_MAX,
  SIDE_WINDOW_SPLIT_MIN,
  useOmpSettingsStore,
} from '@/stores/modules/omp-settings'
import { projectNameOf, useOmpTasksStore } from '@/stores/modules/omp-tasks'
import { useOmpAutoswitchStore } from '@/stores/modules/omp-autoswitch'
import { useOmpProjectsStore } from '@/stores/modules/omp-projects'
import { isWorktreeWorkspace, rememberWorktreeOwner, sameWorkspacePath, worktreeOwnerOf } from '@/services/omp/worktree-owners'
import { useOmpTerminalStore } from '@/stores/modules/omp-terminal'
import { useOmpPromptsStore } from '@/stores/modules/omp-prompts'
import { useOmpFlowLibraryStore } from '@/stores/modules/omp-flow-library'
import { requestFlowCompose } from '@/services/omp/flow-library-request'
import { OMP_OPEN_TARGETS, OPEN_TARGET_LABEL_KEYS, type OmpOpenTarget } from '@/config/ompOpen'
import { askToolAppendPrompt, challengeGateAppendPrompt, communicationAppendPrompt, outputLanguageAppendPrompt, sessionInjectSoftLimit, verificationLoopAppendPrompt } from '@/config/ompSettings'
import { composePersonaPromptFor, resolveSessionPersona, rekeySessionPersona, setSessionPersona } from '@/stores/modules/omp-personas'
import { filterDeclaredModels, filterDisabledModels, mergeDeclaredMissing } from '@/config/ompProviders'
import { catalogToModelInfos, MODEL_CATALOG_TTL_MS } from '@/services/omp/model-catalog'
import { CHAT_MODE_APPROVAL_TIER, CHAT_MODE_DOT_COLORS, CHAT_MODE_META, CHAT_MODES, isPlanApprovalText, normalizeChatMode, stripModeDirective, stripSkillExpansion, type OmpChatMode } from '@/config/ompPrompts'
import { useBusinessTypeLabel } from '@/composables/useBusinessTypeLabel'
import { effortsOf, thinkingLevelsFor, configuredLevelOf } from '@/services/omp/thinking-levels'
import { OmpSession } from '@/services/omp/rpc-client'
import {
  classifyOmpExit,
  fallbackExitDetail,
  pickRetryModel,
  pickSessionFallback,
  restoreFailedModel,
  type SessionFallbackKind,
} from '@/services/omp/session-exit-reason'
import { sessionSpawnModelArgs, usableRecordedModel } from '@/services/omp/session-start-args'
import { useMcpDefaultSet } from '@/composables/useMcpDefaultSet'
import {
  discardSessionMcpOverrides,
  resolveSessionMcpAllowed,
  sessionUnlistedMcpServers,
  setSessionMcpAllowed,
} from '@/services/omp/session-mcp-overrides'
import { clearMcpApplyPending, markMcpApplyPending, pendingMcpApply } from '@/services/omp/mcp-pending'
import { guardInjectionFor, ruleCountFor } from './components/guard-injection'
import { loadWelcomeDraft, saveWelcomeDraft } from './components/welcome-draft'
import { findPendingPlanId } from '@/services/omp/turn-stats'
import { persistPlan, planResumeNote, readStoredPlan } from '@/services/omp/plan-store'
import {
  AUTO_TITLE_LENGTH,
  nameSessionTitle,
} from '@/services/omp/session-namer'
import { stdinDisconnectNotice } from '@/services/omp/omp-compat'
import { useOmpHealth } from '@/composables/useOmpHealth'
import { fetchLiveMcpReloadMinVersion, isLiveMcpReloadSupported } from '@/services/omp/recommended-version'
import {
  acknowledgeTaskFailure,
  allSessions,
  bindTaskSession,
  dropTaskBinding,
  getRenderSession,
  getSession,
  getTaskSession,
  hasLiveWork,
  isSessionBusy,
  killTaskSession,
  registerSession,
  rekeySessionKeepAlive,
  removeSession,
  markSessionPlansViewed,
  setUiCarrierPreferred,
  takeStashedTodos,
} from '@/services/omp/session-registry'
import { formatDateTime, formatNumber } from '@/utils/format'
import { parsePromptSequence } from '@/utils/prompt-sequence'
import type { OmpProjectType } from '@/config/ompPrompts'
import AppImageViewer from '@/components/AppImageViewer.vue'
import ComposerBar from './components/ComposerBar.vue'
import ModelPicker from './components/ModelPicker.vue'
import PersonaChip from './components/PersonaChip.vue'
import ComposerMore from './components/ComposerMore.vue'
import type { ComposerMoreItem } from './components/composer-more'
import { useCollapsibleRow } from './components/use-collapsible-row'
import ProjectMenu from './components/ProjectMenu.vue'
import ProjectTypeBadge from './components/ProjectTypeBadge.vue'
import ExpertTeamPicker from './components/ExpertTeamPicker.vue'
import QuickPromptBar from './components/QuickPromptBar.vue'
import SlashCommandMenu from './components/SlashCommandMenu.vue'
import TerminalDock from './components/TerminalDock.vue'
import TaskHudPanel from './components/TaskHudPanel.vue'
import TaskSidePanel from './components/TaskSidePanel.vue'
import { currentTurnTools, summarizeTools, AGENT_STATE_LABEL_KEYS } from './components/task-hud'
import TranscriptPane from './components/TranscriptPane.vue'
import SessionNameBar from './components/SessionNameBar.vue'
import SessionStatsDialog from './components/SessionStatsDialog.vue'
import LiveSessionsPanel from './components/LiveSessionsPanel.vue'
import AbnormalSessionsDialog, { type AbnormalSessionItem } from './components/AbnormalSessionsDialog.vue'
import SessionMemoriesPanel from './components/SessionMemoriesPanel.vue'
import SubagentPanel from './components/SubagentPanel.vue'
import BtwPanel from './components/BtwPanel.vue'
import WorkflowPanel from './components/WorkflowPanel.vue'
import GitBranchPicker from './components/GitBranchPicker.vue'
import { useWorkspaceGitStatus } from './components/use-git-status'
import { type NewSessionBranchChoice } from './components/session-branch'
import VsCodeIcon from './components/VsCodeIcon.vue'
import { composerStateKey, discardComposerState, useComposerExtras } from './components/composer-extras'
import { discardSessionUi, useSessionUi } from './components/session-ui-state'
import { claimPendingJump } from './components/pending-jump'
import { FILE_PREVIEW_OPEN_EVENT, FILE_TREE_OPEN_EVENT, previewFileTarget } from '@/services/omp/file-tree'
import { GIT_PANEL_OPEN_EVENT } from '@/services/omp/git-workspace'
import { workflowCenterOpen } from '@/services/omp/workflow-center'
import { buildPlanFeedback, writePlanNotes, type PlanAnnotationDraft } from '@/services/omp/plan-annotations'
import { discardTempPrompts } from './components/temp-prompts'
import { useOmpQueueStore } from '@/stores/modules/omp-queue'
import { slashCommandListboxId, slashCommandOptionId, useSlashCommands } from './components/use-slash-commands'
import { fileMentionListboxId, fileMentionOptionId, useFileMentions } from './components/use-file-mentions'
import FileMentionMenu from './components/FileMentionMenu.vue'
import { startAutoCompact, stopAutoCompact } from '@/composables/useAutoCompact'
import { attachAutoRetry } from '@/services/omp/auto-retry'
import { attachDoneNotice } from '@/services/omp/done-notice'
import { attachRunLog, failedRunRecords, INTERRUPTED_REASON, reconcileOnStart, rekeyRunLog } from '@/services/omp/session-run-log'
import {
  PENDING_SESSION_ID,
  claimPendingSessionMemories,
  guardAllowListFor,
  guardrailIdsOf,
  memoryIdsOf,
  rekeySessionMemories,
  sessionMemoryPromptFor,
} from '@/services/omp/session-memories'
import { logError, logInfo, logWarn } from '@/services/logger'
import { compactSession, handoffSession } from '@/services/omp/context-guard'

defineOptions({ name: 'WorkbenchHome' })

/** 会话自动命名：首条消息先用模型总结成标题（≤AUTO_TITLE_LENGTH 字），失败回落到截取式命名 */

const route = useRoute()
const router = useRouter()
const { t, locale } = useLocale()
/** 注入文本里「记忆」这个词的形态：按界面语言给，存储层不引 i18n */
const memoryLabel = computed(() => t('omp.sessionMemoryInjectLabel'))
/** 注入文本里「护栏」这个词的形态 */
const guardLabel = computed(() => t('omp.sessionGuardInjectLabel'))
const settings = useOmpSettingsStore()
const health = useOmpHealth()
/** 新会话的 MCP 默认加载集（全局启用 − 设置页排除）；createSession 与能力面板共用 */
const mcpDefaultSet = useMcpDefaultSet()
/** 本机 omp 能否把会话级 MCP 开关热生效（能力面板文案与开关路径共用） */
const mcpLiveReload = ref(false)
/** 会话失败的环境故障引导框只自动弹一次（每次应用生命周期），之后仅 toast 原因 */
let envGuideShown = false
const tasksStore = useOmpTasksStore()
const projectsStore = useOmpProjectsStore()
const terminalStore = useOmpTerminalStore()
const extras = useComposerExtras()

const composerRef = ref<InstanceType<typeof ComposerBar> | null>(null)
/**
 * 终端的归属键：会话态 = taskId；欢迎态 = `welcome:${项目路径}`。
 *
 * 打开终端时定格，此后不迁移：会话关闭时按它整批回收（terminalStore.terminateOwner），
 * 切到别的会话不会看到也不影响别处的终端（各自 PTY 独立跑，输出不丢）。
 */
const terminalOwnerKey = computed(() =>
  activeTask.value ? activeTask.value.taskId : `welcome:${currentProjectPath.value || 'default'}`,
)
/** 当前归属名下正在运行的终端数（任务面板「我的终端」行用） */
const myTerminalRunning = computed(() => terminalStore.runningCountOfOwner(terminalOwnerKey.value))
/** 当前归属名下的终端总数（含已退出的） */
const myTerminalTotal = computed(() => terminalStore.tabsOfOwner(terminalOwnerKey.value).length)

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

interface OpenTask {
  taskId: string
  tabId: string
  title: string
  workspace: string
  /** 初始状态与历史已经 settle；输入可编辑不代表消息已经下发 */
  ready: boolean
  /** 新会话：等首条用户消息到达后按内容命名 */
  pendingTitle: boolean
  /**
   * 恢复的历史会话标题槽为空（omp 在 rpc 模式下不写标题）：用户在本会话
   * 发出第一条消息时补一次命名，否则侧栏一直显示「未命名会话 + 日期」。
   *
   * 只在**标题确实为空**时置位：omp 自己有名字的会话不得被覆盖。
   */
  pendingUnnamedTitle: boolean
}

interface CreatedSession {
  session: OmpSession
  /** refreshState + loadHistory 的统一完成信号，用户发送通过 OmpSession 自动等待 */
  ready: Promise<void>
}

const openTasks = ref<OpenTask[]>([])
const welcomeDraft = ref('')

/* ---------- 欢迎页草稿持久化：按工作区存 localStorage，重启/跨页不丢 ---------- */
/* 键规则与读写在 welcome-draft.ts（纯逻辑，工作台主文件不掺这块） */

const creating = ref(false)
/** 欢迎态图片大图预览：点击缩略图打开（与会话态输入栏同一只 AppImageViewer） */
const welcomePreviewOpen = ref(false)
const welcomePreviewIndex = ref(0)
const welcomePreviewUrls = computed(() => extras.images.value.map((image) => image.preview))
const welcomePreviewCaption = computed(() => extras.images.value[welcomePreviewIndex.value]?.name ?? '')
function openWelcomeImagePreview(index: number): void {
  welcomePreviewIndex.value = index
  welcomePreviewOpen.value = true
}
/**
 * 随新会话传给输入栏的待提交分段：欢迎页选了「单独一行 enter」的多段提示词时，
 * 首段建会话发出，其余分段由新会话的输入栏排进队列（挂载即消费，发送结束即清空）。
 */
const pendingSequence = ref<string[]>([])
/** 计划/上下文等绕过 ComposerBar 的用户动作共用一把发送锁 */
const sessionCommandPending = ref(false)
const previewMode = !canInvokeCommands()

/** 欢迎态命令清单：优先已打开会话里 omp 上报的真实清单，其次内置命令 + 技能命令兜底 */
const welcomeCommands = computed(() => {
  for (const task of openTasks.value) {
    const session = getSession(task.tabId)
    if (session && session.state.commands.length) return session.state.commands
  }
  return fallbackSlashCommands()
})

/** 欢迎态输入框光标（斜杠补全以光标为锚点；null = 按草稿末尾处理） */
const welcomeCursor = ref<number | null>(null)
const welcomeInputRef = ref<InstanceType<typeof ComposerTextarea> | null>(null)

const {
  matches: slashMatches,
  matchCount: slashMatchCount,
  index: slashIndex,
  visible: slashVisible,
  sub: slashSub,
  accept: acceptSlash,
  handleKeydown: handleSlashKeydown,
  caretAfterAccept: welcomeCaretAfterAccept,
} = useSlashCommands(welcomeDraft, welcomeCommands, welcomeCursor)

watch(welcomeCaretAfterAccept, (position) => {
  if (position === null) return
  welcomeCaretAfterAccept.value = null
  void nextTick(() => welcomeInputRef.value?.setCaret(position))
})

function syncWelcomeCursor(event: Event): void {
  const target = event.target as HTMLTextAreaElement | null
  if (!target || typeof target.selectionStart !== 'number') return
  welcomeCursor.value = target.selectionStart
}
const welcomeSlashListboxId = slashCommandListboxId('welcome-slash-commands')
const welcomeSlashActiveOptionId = computed(() =>
  slashVisible.value ? slashCommandOptionId(welcomeSlashListboxId, slashIndex.value) : undefined,
)

const activeTaskId = computed(() => String(route.query.task ?? ''))

const activeTask = computed(() => openTasks.value.find((task) => task.taskId === activeTaskId.value) ?? null)
/**
 * 当前渲染的会话。
 *
 * 走 `getRenderSession` 而非 `getSession`：后者会把 runtime 已释放的 snapshot 会话
 * 一并返回（那是「退出后回看 transcript」的语义），而这里是渲染链路——冷启动期间
 * 让一个已 dispose 的旧会话占着会话态模板，消息流会显示它的历史快照，
 * 即「新会话顶部冒出别处输出」。live + 未退出才渲染，见 getRenderSession 的注释。
 */
const activeSession = computed<OmpSession | null>(() =>
  activeTask.value ? getRenderSession(activeTask.value.tabId) ?? null : null,
)

// 草稿是 welcomeDraft 的持久化镜像：与当前工作区键内容不一致才写（含发送成功清空后的清键）。
// 会话态下欢迎输入框不渲染、welcomeDraft 不会变，watch 天然只在欢迎态触发。
// 换项目时二分：稿子已落在旧键（text 未动且 text===旧键内容）→ 不写新键，交给恢复 watch
// 决定换稿或跟随；悬空稿（旧键没有，比如先打字后选项目）→ 跟随写进新项目键。
watch([welcomeDraft, () => settings.activeWorkspace], ([text, cwd], [prevText, prevCwd]) => {
  if (activeTask.value || text === loadWelcomeDraft(cwd)) return
  if (text === prevText && text === loadWelcomeDraft(prevCwd ?? '')) return
  saveWelcomeDraft(cwd, text)
})

// 进入欢迎态（或欢迎页换工作区）时恢复该项目上次的未发内容；
// 已被发送消费过的键是空的，恢复成空白，不会复活旧消息。
// 「先打字、后选项目」：activeWorkspace 为空时输入无处落键（saveWelcomeDraft 对空 cwd
// 直接跳过），换项目时判定「没落到任何键的内容」让它跟随到新项目，而不是凭空消失。
watch(
  () => [activeTask.value, settings.activeWorkspace] as const,
  ([task, cwd], oldValue) => {
    if (task) return
    // oldValue 仅在 immediate 首调是 undefined（挂载时输入框必为空，unsaved 恒空串）：
    // 用可选链取 prevCwd，不走「首调直接 return」——那会让挂载时的草稿恢复失效。
    const prevCwd = oldValue?.[1]
    const unsaved =
      oldValue &&
      welcomeDraft.value.trim() &&
      welcomeDraft.value !== loadWelcomeDraft(prevCwd ?? '')
        ? welcomeDraft.value
        : ''
    welcomeDraft.value = loadWelcomeDraft(cwd) || unsaved
  },
  { immediate: true },
)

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
    if (route.path !== '/workbench' || task !== 'new') return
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

/** 全量工具调用：后台完成通知等跨问题的全局判定用 */
const allTools = computed(() => (activeSession.value ? activeSession.value.state.messages.flatMap((message) => message.tools) : []))

/**
 * 任务面板的终端/智能体数据源：只取当前问题（最近一条用户消息起）的工具调用。
 * 「每个问题一份」：新问题发出后，上一问题的记录自动退出面板。
 */
const hudTools = computed(() => currentTurnTools(activeSession.value?.state.messages ?? []))

/**
 * 会话空闲（回合已结束/进程已退出）：仍处 running 的调用在投影里降级为「已中断」。
 * 判据取 hasLiveWork 的反面（与输入栏、状态条同源）：后台子智能体在跑时不能判 idle，
 * 否则面板会把仍在推进的条目全标成「已中断」（v1.47.0 修复项）。
 */
const hudIdle = computed(() => !hasLiveWork(activeSession.value))


/**
 * 任务面板的聚合结果：右侧详情窗口的清单与面板同源，避免两处各跑一次 summarizeTools。
 *
 * 必须带上子智能体快照：后台/批量派发的 task 工具**派发即返回** success，
 * 工具条目上的终态是「派发成功」而非「子智能体跑完」——不接快照的话，
 * 跑了十几分钟的子智能体会被显示成「耗时 <1s」（用户实测 01a14259）。
 */
const hudSummary = computed(() =>
  summarizeTools(hudTools.value, { idle: hudIdle.value, subagents: activeSession.value?.state.subagents ?? [] }),
)
const hudAgents = computed(() => hudSummary.value.agents)
const hudRuns = computed(() => hudSummary.value.terminal.runs)

/** 归属各会话自己的显示状态（session-ui-state）：组件级 ref 切会话会串 */
/** 侧问是**居中对话框**（见下方 btw-dialog），开关走 btwOpen，与 sideTab 无关 */
const sessionUi = useSessionUi(() => activeSession.value?.tabId)

/**
 * 会话信息栏（消息流顶部状态条）的展开态：单会话临时态优先，否则跟随设置默认值
 * （与 TranscriptPane 里同名 computed 同一口径——它管状态条显隐，这里管顶栏
 * 名称框的箭头方向与 .session-pane 的 info-collapsed 类）。
 */
const infoBarExpanded = computed(() => sessionUi.value.infoBarExpanded ?? settings.sessionInfoBarExpanded)

function toggleInfoBar(): void {
  sessionUi.value.infoBarExpanded = !infoBarExpanded.value
}

/** 顶栏名称框双击：打开会话详情面板（面板本体在 TranscriptPane，开关走 sessionUi） */
function openSessionInfo(): void {
  sessionUi.value.infoOpen = true
}

/** 顶栏名称框展示的会话名（未命名占位；真身是 omp 上报的会话名，改名后经 RPC 回写） */
const sessionNameText = computed(() => activeSession.value?.state.status.sessionName || t('omp.unnamed'))

/** 打开右侧窗口并切到对应 tab：任务面板点哪枚芯片/条目，右侧就展示谁的详情 */
function openAgentTab(id: string): void {
  sessionUi.value.focusedAgentId = id
  sessionUi.value.focusedRunId = ''
  sessionUi.value.sideTab = 'agents'
}

function openRunTab(id: string): void {
  sessionUi.value.focusedRunId = id
  sessionUi.value.focusedAgentId = ''
  sessionUi.value.sideTab = 'terminal'
}

/**
 * 任务面板的行内停止：子智能体按快照 id 硬中止（cancel_subagent），终端走 abort_bash。
 *
 * 智能体 id 有两套：面板发的是条目 id（工具调用 id 或 `${id}#${index}`），
 * cancel_subagent 只认快照自己的 id，所以必须经 hudAgents 换一次键。
 * 换不到就不发请求——必然 cancelled=false 的调用只会让用户以为按钮坏了。
 */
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
    // 状态不手动改：omp 推 subagent_lifecycle 帧；补拉快照兜住竞态
    await session.refreshSubagents().catch(() => undefined)
  } catch (error) {
    toast(`${t('omp.hudStopAgentFailed')}${error instanceof Error ? error.message : String(error)}`, { type: 'error' })
  }
}

/** 停止运行中的 shell 命令（不打断 agent 回合）。omp 无单条粒度，确认框里说明了「全部」 */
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

/** 侧问开关（TranscriptPane 状态条上的那枚按钮）：只管自己的对话框，不再动 sideTab */
function openBtwTab(open: boolean): void {
  sessionUi.value.btwOpen = open
}

/**
 * 后台子智能体完成通知（对齐 ZCode 的 task-notification）：
 * 只有 run_in_background 的运行才弹——前台完成用户本来就看得到。
 *
 * **记账按会话分桶 + 只认 running→终态的边沿**。两者缺一都会误弹：
 * - 单一模块级 Set（此前）：打开历史会话时 watch 首次触发，把该会话里**早已完成**
 *   的后台子智能体全当成「刚结束」弹一遍（实测：打开 01a14007 立刻收到两条通知，
 *   来自几天前那次失败的 scout 调用）。跨会话共享记账等于没有记账。
 * - 只按「首次见到就通知」：切回旧会话同样会重播该会话的历史。
 *
 * 边沿判定用上一拍的 running 快照：上一拍在跑、这一拍已终态，才是真的刚跑完。
 * 快照与记账同桶同键，切会话自然各算各的。
 */
const notifiedBackgroundAgents = new Map<string, Set<string>>()
/** 上一拍在跑的后台子智能体（按会话分桶），边沿判定的依据 */
const backgroundRunningSnapshot = new Map<string, Set<string>>()
/** 每个会话记 50 条：够覆盖一轮里并发派发的量，又不会让 Map 无限长 */
const MAX_NOTIFIED_PER_SESSION = 50

watch(
  // 同样要带子智能体快照：不带的话批量派发的子智能体从派发那刻起就是 success，
  // 边沿（running→终态）永远不成立，完成通知也就永远不触发。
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
      // 边沿：上一拍在跑 → 这一拍已终态。没这条判定，历史条目会被当成新完成弹出来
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
      // 超出就丢最早的一半：Set 按插入序迭代，保留尾部即可
      notifiedBackgroundAgents.set(
        tabId,
        new Set([...notified].slice(-Math.floor(MAX_NOTIFIED_PER_SESSION / 2))),
      )
    }
  },
)

/** 最后的运行错误：runtime 出错时 transcript 把提示文案写进 state.lastError
 * （已知失败是 explainError 归类出的中文，未识别透传原文；匹配用的原文在
 * status.lastErrorText，供 auto-retry 做关键字匹配）、失败时刻写进
 * status.lastFailureAt（同批刷新）。提示按「新失败」弹一次：
 * lastError 是常驻字段（成功回合不清空），此前按报文文本去重——两个会话各挂
 * 一条不同的旧错误时来回切换，文本交替变化 → 每次切换都重弹旧错误。
 * 现在按 tabId 记账最后一次的 lastFailureAt：时刻没前进 = 旧错误，不再打扰；
 * 首次见到某会话（重放/恢复的历史失败）只记账不弹。 */
const notifiedFailures = new Map<string, number>()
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
  stopAutoCompact()
})

const greeting = computed(() => {
  const hour = new Date().getHours()
  if (hour < 6) return t('omp.greetingNight')
  if (hour < 12) return t('omp.greetingMorning')
  if (hour < 18) return t('omp.greetingAfternoon')
  return t('omp.greetingEvening')
})

const workspaceOptions = computed(() => {
  const items = [...settings.recentWorkspaces]
  if (settings.activeWorkspace && !items.includes(settings.activeWorkspace)) {
    items.unshift(settings.activeWorkspace)
  }
  return items
})

/**
 * 欢迎态模型候选：`omp models --json` 目录快照（浏览器预览或 omp 不可用时留空，仅展示 placeholder）。
 *
 * 取数直接落在 settings.modelCatalog 上——欢迎页与设置页默认模型候选是同一份快照，
 * 此前各存一份，于是在模型管理里新建的供应商只出现在设置页，欢迎页要重启才见。
 */
const welcomeModels = computed<OmpCatalogModel[]>(() => settings.modelCatalog)

/**
 * 补拉欢迎态模型清单（single-flight + TTL 判定都收口在 ensureModelCatalogFresh）。
 *
 * 应用启动已预热（MainWindowRuntime），这里只兜住「预热失败 / 目录过期 /
 * 换工作区 / 从设置页改完模型回来」这几条路径；失败保留上一次快照，
 * 旧清单至少还能选，清空则连选择器都空了。
 */
async function refreshWelcomeModels(): Promise<void> {
  const { ensureModelCatalogFresh } = await import('@/services/omp/model-catalog')
  await ensureModelCatalogFresh().catch(() => undefined)
}

/**
 * 目录失效或过期时补拉。
 *
 * 触发点：工作区切换、重新激活（从设置页改完模型回来）、以及模型面板落盘后的
 * invalidateModelCatalog（快照时间戳归零）。此前只在工作区变化时拉一次，
 * 于是「新建供应商 → 回到欢迎页」看不到新模型，要重启应用才出现。
 */
function ensureWelcomeModelsFresh(): void {
  const stale = Date.now() - settings.modelCatalogAt > MODEL_CATALOG_TTL_MS
  const workspaceChanged = settings.modelCatalogWorkspace !== settings.activeWorkspace
  if (settings.modelCatalog.length > 0 && !stale && !workspaceChanged) return
  void refreshWelcomeModels()
}

/**
 * 目录条目 → 选择器清单（与 ModelPicker 的 OmpModelInfo 同构：provider 必填、name 可空）。
 * 转换走共享的 catalogToModelInfos（含 parseThinkingSpec 归一），过滤按 models.yml 声明清单；
 * 再并上「声明了但目录快照还没跟上」的模型——保存供应商后快照标脏，重拉完成前
 * 欢迎页也要能看到新模型（与输入栏的 mergeDeclaredMissing 同一语义）。
 *
 * 末尾剔除被禁用的供应商（模型管理里的启用开关），与会话输入栏同口径。
 */
const welcomeModelChoices = computed<OmpModelInfo[]>(() =>
  filterDisabledModels(
    mergeDeclaredMissing(
      filterDeclaredModels(catalogToModelInfos(welcomeModels.value), settings.providers),
      settings.providers,
      (seed) => ({ id: seed.id, provider: seed.provider, name: seed.name, input: ['text'] }),
    ),
    settings.disabledProviders,
  ),
)

/** 欢迎态模型选择：默认取设置的默认模型；显式选择后立即成为新会话默认 */
const welcomeModelValue = computed({
  get: () => settings.resolvedModel || '',
  set: (value: string) => {
    settings.defaultModel = value
    // 与会话态输入栏一致：清掉模型管理里的 selector 级默认，避免两者打架
    settings.setActiveSelector('')
  },
})

/** 欢迎页触发按钮上的模型名：友好名优先，取不到回落选择器原文 */
const welcomeModelLabel = computed(() => {
  const selector = welcomeModelValue.value
  if (!selector) return ''
  const model = welcomeModels.value.find((item) => item.selector === selector)
  if (!model) return selector
  const name = model.name?.trim()
  return name && name !== model.id ? name : model.id
})

/** 欢迎页对话模式：这里的修改就是「默认模式」（下一个新会话按它起步）；会话内下拉只改单会话 */
const welcomeModeValue = computed({
  get: () => normalizeChatMode(settings.chatMode),
  set: (value: OmpChatMode) => {
    settings.chatMode = value
  },
})

const welcomeModeMeta = computed(() => CHAT_MODE_META[welcomeModeValue.value])

/** 模式状态点配色：一颗点表示「放手的程度」（计划蓝/确认黄/编辑绿/完全访问红） */
const welcomeModeDotColor = computed(() => CHAT_MODE_DOT_COLORS[welcomeModeValue.value] ?? 'var(--text-tertiary)')

/** 富下拉选项：在 MyDropdownItem 基础上携带 command/tip/selected */
type ModeMenuOption = Omit<MyDropdownItem, 'icon'> & { command: OmpChatMode; tip: string; selected?: boolean }

const welcomeModeMenuItems = computed<ModeMenuOption[]>(() =>
  CHAT_MODES.map((mode) => ({
    command: mode,
    label: t(CHAT_MODE_META[mode].labelKey),
    tip: t(CHAT_MODE_META[mode].tipKey),
    selected: mode === welcomeModeValue.value,
  })),
)

function onWelcomeModeCommand(item: MyDropdownItem): void {
  welcomeModeValue.value = item.command as OmpChatMode
}

/** 欢迎页思考等级：按所选模型的**真实**可选档位收敛（omp 逐模型上报，目录缺失时全量兜底） */
const welcomeSelectedModel = computed(
  () => welcomeModelChoices.value.find((model) => selectorOf(model) === welcomeModelValue.value) ?? null,
)

/** 与 welcomeModels 的 selector 字段同构（`provider/id`） */
function selectorOf(model: OmpModelInfo): string {
  return model.provider ? `${model.provider}/${model.id}` : model.id
}

const welcomeThinkingOptions = computed<SelectOption[]>(() => {
  const levels = [...thinkingLevelsFor(welcomeSelectedModel.value)]
  if (settings.defaultThinking && !levels.includes(settings.defaultThinking)) {
    levels.unshift(settings.defaultThinking)
  }
  return levels.map((level) => ({ value: level, label: `${t('omp.thinking')}: ${level}` }))
})

const welcomeThinkingValue = computed({
  get: () => settings.defaultThinking,
  set: (value: string) => {
    welcomeThinkingTouched = true
    settings.defaultThinking = value as typeof settings.defaultThinking
  },
})

/** 欢迎页是否手动选过思考等级：没选过时切模型自动取支持的最高档 */
let welcomeThinkingTouched = false

/* ---------- 欢迎态底栏收纳：与输入栏同一套判定，放不下就整组收进「更多」 ---------- */

const welcomeFooterRef = ref<HTMLElement | null>(null)
const welcomeSecondaryRef = ref<HTMLElement | null>(null)

const { collapsed: welcomeCollapsed } = useCollapsibleRow({
  rowRef: () => welcomeFooterRef.value,
  groups: () => [welcomeSecondaryRef.value],
  signature: () =>
    [
      welcomeModelValue.value,
      welcomeThinkingValue.value,
      String(!!extras.originalPrompt.value),
      String(!!welcomeDraft.value.trim()),
      String(creating.value),
    ].join('|'),
})

const welcomeMoreItems = computed<ComposerMoreItem[]>(() => [
  {
    key: 'optimize',
    label: extras.originalPrompt.value ? t('omp.restoreOriginal') : t('omp.optimizePrompt'),
    icon: extras.originalPrompt.value ? 'RefreshLeft' : 'MagicStick',
    disabled:
      !welcomeDraft.value.trim() || creating.value || extras.optimizing.value || welcomeDraft.value.trimStart().startsWith('/'),
  },
  { key: 'memories', label: t('omp.sessionRulePanelTitle'), icon: 'Collection', badge: pendingRuleCount.value || undefined },
])

function onWelcomeMoreAction(key: string): void {
  if (key === 'optimize') {
    if (extras.originalPrompt.value) restoreWelcomeDraft()
    else void optimizeWelcomeDraft()
  } else if (key === 'memories') {
    // script 里要显式 .value：useSessionUi 返回的是 ComputedRef（模板里才自动解包）
    sessionUi.value.memoriesOpen = true
  }
}

/**
 * 默认模型变化（首次解析出 / 用户切换）时对齐思考等级，优先级与输入栏一致：
 * 模型管理里配了该模型的默认档 → 照它走；用户手动选过 → 保持不动；
 * 都没配置 → 取该模型支持的最高档。
 */
watch(welcomeSelectedModel, (model, previous) => {
  if (!model) return
  // 比稳定标识而不是对象引用：welcomeModelChoices 每次目录刷新都产出新对象
  // （find 命中的是新数组里的元素），原来的 `model === previous` 恒不成立，
  // 于是每次刷新都会重跑这段逻辑并把用户刚选的档位顶掉
  const selector = selectorOf(model)
  if (previous && selector === selectorOf(previous)) return
  const configured = configuredLevelOf(settings.modelProfiles[selector])
  if (configured) {
    settings.defaultThinking = configured
    return
  }
  if (welcomeThinkingTouched) return
  const efforts = effortsOf(model)
  const top = efforts?.length ? efforts[efforts.length - 1] : null
  if (top) settings.defaultThinking = top as typeof settings.defaultThinking
})

/**
 * 工作区切换后重拉模型清单；`invalidateModelCatalog`（模型面板落盘）也走这里。
 * 时间戳归零后 `ensureWelcomeModelsFresh` 会判定为过期并重拉。
 */
watch(
  () => [settings.activeWorkspace, settings.modelCatalogAt] as const,
  () => {
    ensureWelcomeModelsFresh()
  },
  { immediate: true },
)

const quickActions = computed(() => [
  { key: 'terminal', icon: 'Terminal', label: t('omp.terminal'), run: toggleTerminal },
  { key: 'agents', icon: 'Ai', label: t('omp.agentAdmin'), run: () => router.push({ path: '/settings', query: { section: 'subagents' } }) },
  { key: 'usage', icon: 'DataLine', label: t('omp.usageTitle'), run: openUsage },
  { key: 'search', icon: 'Search', label: t('omp.historyTask'), run: () => router.push({ query: { ...route.query, palette: '1' } }) },
])

/** 使用统计：设置页被 keep-alive 缓存，每次点入口都发刷新信号，面板据此重拉 */
function openUsage(): void {
  requestUsageRefresh()
  void router.push({ path: '/settings', query: { section: 'usage' } })
}

/** 输入栏 / 欢迎页「管理模型」：跳设置页模型管理（供应商与模型的唯一管理界面） */
function openModelSettings(): void {
  void router.push({ path: '/settings', query: { section: 'model' } })
}

/** 人格切换条的「管理」：跳设置页提示词分区（人格库挂在那里） */
function openPersonaSettings(): void {
  void router.push({ path: '/settings', query: { section: 'prompts' } })
}

/* ---------- 项目选择（会话窗口左上角） ---------- */

/** 当前项目：打开会话的工作区优先，其次全局默认工作区 */
const currentProjectPath = computed(() => activeTask.value?.workspace || settings.activeWorkspace)

/**
 * 欢迎态 `@` 文件引用补全：与 `useSlashCommands` 同一只 composable 的兄弟（use-file-mentions），
 * 数据源是 Rust 侧项目遍历。cwd 为空（还没选项目）时 composable 直接清空不查询，
 * 菜单自然不弹；`welcomeCursor` 与 slash 补全共用同一个光标锚点。
 */
const {
  matches: welcomeFileMatches,
  index: welcomeFileIndex,
  visible: welcomeFileVisible,
  accept: acceptWelcomeFile,
  handleKeydown: handleWelcomeFileKeydown,
  caretAfterAccept: welcomeFileCaret,
} = useFileMentions(welcomeDraft, currentProjectPath, welcomeCursor)

// 「/@命令」两个 token 都能命中：slash 优先，@ 菜单让位（keydown 亦按此顺序，同 ComposerBar）
const welcomeFileMentionActive = computed(() => welcomeFileVisible.value && !slashVisible.value)

/** 接受回填后把光标放回引用之后（v-model 回写是异步的，必须等下一帧） */
watch(welcomeFileCaret, (position) => {
  if (position === null) return
  welcomeFileCaret.value = null
  void nextTick(() => welcomeInputRef.value?.setCaret(position))
})

const welcomeFileListboxId = fileMentionListboxId('welcome-file-mentions')
const welcomeFileActiveOptionId = computed(() =>
  welcomeFileMentionActive.value ? fileMentionOptionId(welcomeFileListboxId, welcomeFileIndex.value) : undefined,
)

/**
 * 当前项目的归属路径：会话在独立 worktree 里时归到它的源项目。
 * 工作目录本身仍用 currentProjectPath（文件树 / git / 终端都跟着真实目录走）。
 */
const currentProjectHome = computed(() => {
  const path = currentProjectPath.value
  return path ? worktreeOwnerOf(path) || path : ''
})

/**
 * 当前项目名（只读）：来自项目设置对话框的命名，未命名时用目录名。
 * 顶部只做展示与切换，改名一律走项目右键菜单 → 项目设置对话框。
 */
const currentProjectName = computed(() =>
  currentProjectHome.value ? projectsStore.projectNameOf(currentProjectHome.value) : t('omp.selectProject'),
)

const currentProjectType = computed(() => projectsStore.projectTypeOf(currentProjectHome.value))

/* ---------- 业务类型失效校验：业务类型被删除后，启动该项目会话时要求重选 ---------- */

const promptsStore = useOmpPromptsStore()
const flowLibraryStore = useOmpFlowLibraryStore()

/** 会话统计弹窗开关（顶部项目名旁按钮） */
const statsOpen = ref(false)

/**
 * 工作流 / Git 面板开关保持全局：它们是项目级面板（同一工作区内容一致，
 * 切换会话不该重置）。会话级面板（侧问/子智能体/记忆/历史/上下文/任务面板）
 * 一律走 sessionUi，见 session-ui-state。
 * 工作流开关本身放在 `services/omp/workflow-center`：入口在全局侧栏顶排。
 */
/** Git tab 打开时要定位的文件（工具卡路径按钮写入；空 = 不定位） */
const gitPreselectPath = ref('')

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

/**
 * UI 请求承载会话的首选 = 当前打开任务的会话（回退逻辑在注册表的 uiCarrierSession）。
 * 应答对话框（UiRequestDialog）挂在 App 级：工作台被 keep-alive 失活期间（用户在
 * 设置页发起订阅登录）teleport 弹窗会随失活组件一起脱离文档，必须由常驻组件应答。
 */
watch(
  activeSession,
  (session) => {
    setUiCarrierPreferred(session)
    // 进入会话即视为「看过它待确认的计划」：侧栏的待确认标记是提醒去看一眼，
    // 人已经到了这里、卡片就摆在眼前，标记不该继续挂着。
    // 记账不依赖会话实例（注册表按 taskId 反查），所以传 activeTaskId。
    if (activeTaskId.value) markSessionPlansViewed(activeTaskId.value)
    // 同理：进入会话也视为「看过上次的失败」——红点是「你还没处理」的提醒，
    // 人已经点进来了还挂着，就成了永远消不掉的噪声。
    if (activeTaskId.value) acknowledgeTaskFailure(activeTaskId.value)
  },
  { immediate: true },
)

/**
 * 会话文件 id 变化（历史面板 fork / branch、或 omp 续作新文件）→ 补做 id 迁移。
 *
 * omp 换文件没有专用帧：forkFrom / branchFrom 只发一次 `session-switched`，而迁移
 * 在那一刻只试 3 次；`status.sessionId` 晚到时后续再无补偿，openTasks 与注册表的
 * 绑定都停在旧 id。侧栏按**新文件 id** 展示，于是状态点、行尾结束按钮、当前行
 * 高亮全丢（底部计时照常，它读的是 activeSession 对象）。盯住已生效的 sessionId，
 * 任何路径换文件都能自愈；adoptSessionFileId 对「已经相等」早退，重复触发无副作用。
 */
watch(
  () => activeSession.value?.state.status.sessionId,
  (sessionId) => {
    const task = activeTask.value
    const session = activeSession.value
    if (!sessionId || !task || !session) return
    if (task.taskId === sessionId) return
    void adoptSessionFileId(session, task, task.taskId).catch(() => undefined)
  },
)

/**
 * 历史问题面板分支完成：所选问题恢复为草稿（可能携带历史模式指令与误粘的
 * 技能展开正文，先剥离），回填输入栏聚焦，由用户修改后重新发出——发出即走新分支。
 */
function onSessionBranched(text: string): void {
  const draft = stripSkillExpansion(stripModeDirective(text)).trim()
  if (draft) void composerRef.value?.fillDraft(draft)
  composerRef.value?.focus()
}

/**
 * 历史问题面板换了会话文件（老版本 omp 回退到 `branch`，或 `fork`）：omp 铸了新
 * sessionId，而它只会在标题变化时发 `session_info_update`——分支不会触发，所以
 * 这里主动采纳，否则运行记录 / 保活 / 会话记忆全留在旧 id 上、新会话文件也不进侧栏。
 *
 * 复用 `adoptSessionFileId`：它负责改 tab 键、迁移路由与四类按 id 记账，并补刷侧栏。
 */
function onSessionSwitched(): void {
  const task = activeTask.value
  const session = activeSession.value
  if (!task || !session) return
  void adoptSessionFileId(session, task, task.taskId).catch(() => undefined)
}

/** 业务类型标签：统一走 useBusinessTypeLabel（名称优先、内置走 i18n、自建回退编码） */
const { typeLabel: typeLabelOf } = useBusinessTypeLabel()

/** 弹窗提问：new = 刚选的新文件夹还没有业务类型；invalid = 原类型被删除需重选 */
type TypeChoiceReason = 'new' | 'invalid'

const typeChoice = ref<{ open: boolean; path: string; type: string; reason: TypeChoiceReason; expertAgentNames?: string[] }>({
  open: false,
  path: '',
  type: 'dev',
  reason: 'invalid',
})
/** 本会话内已提示过的项目（避免同一项目反复弹窗打扰） */
const typePromptedPaths = new Set<string>()
/** 正在等待类型确认的调用方（新建任务时要先定类型再建会话，故需要 await） */
let typeChoiceResolver: (() => void) | null = null

/**
 * 弹出业务类型选择；返回的 Promise 在弹窗关闭（确认或放弃）后 resolve。
 * 新建任务流程会 await 它，保证会话建立时类型已定（类型决定会话内展示哪些提示词）。
 */
function askProjectType(path: string, reason: TypeChoiceReason): Promise<void> {
  // 同一时刻只允许一个待选问题：先把上一个放行，避免其调用方永久 await
  typeChoiceResolver?.()
  typePromptedPaths.add(path)
  const current = projectsStore.projectTypeOf(path)
  typeChoice.value = {
    open: true,
    path,
    // 原类型还在就直接作为默认项，否则回退到第一个可用业务类型
    type: promptsStore.businessTypes.includes(current) ? current : (promptsStore.businessTypes[0] ?? 'dev'),
    reason,
    // 新建时才允许选团；重选业务类型不碰已绑定的专家团
    expertAgentNames: reason === 'new' ? projectsStore.projectExpertAgentsOf(path) : undefined,
  }
  return new Promise((resolve) => {
    typeChoiceResolver = resolve
  })
}

/** commit=false（用户放弃/关闭）时不落库：项目保留原类型，下次再选该目录还会提示 */
function closeTypeChoice(commit: boolean): void {
  const choice = typeChoice.value
  typeChoice.value = { open: false, path: '', type: choice.type, reason: 'invalid' }
  if (commit && choice.path) {
    projectsStore.setProjectType(choice.path, choice.type)
    // 只写用户显式选过的团：reason 不是 new 时这里是 undefined，别把已有绑定清掉
    if (choice.reason === 'new') projectsStore.setProjectExpertAgents(choice.path, choice.expertAgentNames)
  }
  const resolver = typeChoiceResolver
  typeChoiceResolver = null
  resolver?.()
}

function confirmTypeChoice(): void {
  closeTypeChoice(true)
}

/** 弹窗被关闭（X / 遮罩 / ESC）时走放弃分支：放行等待方，不写业务类型 */
function onTypeChoiceVisible(visible: boolean): void {
  if (!visible && typeChoice.value.open) closeTypeChoice(false)
}

/** 弹窗文案：两种提问原因给不同说明，避免「已被删除」出现在新项目上 */
const typeChoiceCopy = computed(() =>
  typeChoice.value.reason === 'new'
    ? { title: t('omp.promptTypeNewTitle'), hint: t('omp.promptTypeNewHint') }
    : { title: t('omp.promptTypeChooseTitle'), hint: t('omp.promptTypeChooseHint') },
)

watch(
  () => activeTask.value?.workspace,
  (workspace) => {
    if (!workspace) return
    // 工作树会话的业务类型记在源项目上（工作树目录每次都新，不能各自存一份）
    const cwd = worktreeOwnerOf(workspace) || workspace
    const type = projectsStore.projectTypeOf(cwd)
    if (promptsStore.businessTypes.includes(type) || typePromptedPaths.has(cwd)) return
    // 项目携带的业务类型已不存在（被删除）：弹窗要求重新选择
    void askProjectType(cwd, 'invalid')
  },
  { immediate: true },
)

/** 悬停提示：名称 + 完整路径（项目名可能重名，路径才是唯一标识） */
const currentProjectTitle = computed(() =>
  currentProjectPath.value ? `${currentProjectName.value} · ${currentProjectPath.value}` : t('omp.selectProject'),
)

/**
 * 会话态顶栏的分支条（只读）：复用文件树 / 分支条同一份 git 状态源，
 * 自带 20s 轮询 + GIT_WORKSPACE_CHANGED_EVENT 刷新（Git 面板切分支后自动跟上）。
 */
const sessionGit = useWorkspaceGitStatus(() => activeTask.value?.workspace)
const sessionBranchLabel = computed(() => {
  const status = sessionGit.status.value
  if (!status?.isRepository) return ''
  return status.detached || !status.branch ? t('omp.gitDetached') : status.branch
})
/**
 * 会话是否跑在独立 worktree 里：worktree 目录不登记为项目（新建任务只登记项目根），
 * 用「工作区不在项目登记表」区分主检出会话与隔离会话。
 * shortcut: 用户手工把 worktree 路径登记成项目会判错，出现时改用 git_worktree_list 判定
 */
const sessionInWorktree = computed(() => {
  const workspace = activeTask.value?.workspace
  return !!workspace && isWorktreeWorkspace(workspace)
})

/* ---------- 顶部栏工具：打开方式 / 底部终端 ---------- */

/** 顶栏「运行中会话」点行：与侧栏行同一条路由意图（t 令牌强制重开已释放的会话） */
function openLiveSession(payload: { id: string; cwd: string }): void {
  void router.push({ path: '/workbench', query: { task: payload.id, cwd: payload.cwd, t: String(Date.now()) } })
}

/** 顶部栏终端按钮：开关工作台底部内嵌终端（默认 cwd 为当前项目）。
 *  打开时当前归属名下没有终端则新建一个；已有关闭只收起，PTY 与输出全保留。 */
function toggleTerminal() {
  terminalStore.toggle(terminalOwnerKey.value, currentProjectPath.value)
}

/** 任务面板「我的终端」行：打开底部终端面板（面板已收起时展开；不重复新建 tab） */
function openMyTerminal() {
  if (!terminalStore.open) terminalStore.toggle(terminalOwnerKey.value, currentProjectPath.value)
}

/** 「存为流程」：把当前会话标题带进流程库新建草稿，正文由用户在编辑器里补 */
function onSaveFlow(): void {
  const title = activeTask.value?.title || t('omp.flowUnnamed')
  requestFlowCompose({
    title,
    description: t('omp.flowCaptureDesc', { title }),
  })
}

/**
 * 打开方式下拉：用系统文件管理器或 VS Code 打开当前项目。
 * VS Code 会以该目录作为工作区打开，同时把它对齐为当前工作区。
 */
async function openWith(target: OmpOpenTarget) {
  settings.openTarget = target
  const path = currentProjectPath.value
  if (!path) {
    toast(t('omp.workspaceRequired'), { type: 'warning' })
    return
  }
  if (!canInvokeCommands()) {
    toast(t('omp.previewBanner'), { type: 'warning' })
    return
  }
  try {
    await openInApp(target, path)
    // 当前项目仍是源项目：会话在 worktree 里只说明这一条会话的工作目录，
    // 把 wt 目录设为 activeWorkspace 会让之后的欢迎态新会话落进隔离树
    if (target === 'vscode') settings.setActiveWorkspace(currentProjectHome.value || path)
    toast(t('omp.openedWith', { app: t(OPEN_TARGET_LABEL_KEYS[target]), name: currentProjectName.value }), {
      type: 'success',
    })
  } catch (error) {
    toast(error instanceof Error ? error.message : t('omp.openFailed'), { type: 'error' })
  }
}

/** 打开方式菜单：当前选项 selected 高亮（勾选标记由 MyDropdown 内建） */
const openWithItems = computed<MyDropdownItem[]>(() =>
  OMP_OPEN_TARGETS.map((target) => ({
    command: target,
    label: t(OPEN_TARGET_LABEL_KEYS[target]),
    selected: settings.openTarget === target,
  })),
)

function onOpenWithCommand(item: MyDropdownItem) {
  void openWith(String(item.command) as OmpOpenTarget)
}

/** 可选项目：当前项目 → 有会话的项目 → 最近工作区 → 已登记项目（去重、跳过归档） */
const projectOptions = computed(() => {
  const seen = new Set<string>()
  const options: Array<{ path: string; name: string; type: string }> = []
  const push = (path: string) => {
    const trimmed = (path ?? '').trim()
    if (!trimmed || seen.has(trimmed) || projectsStore.isProjectArchived(trimmed)) return
    // 工作树目录不是项目：它的会话归到源项目，选择器里也不该出现
    if (isWorktreeWorkspace(trimmed)) return
    seen.add(trimmed)
    options.push({
      path: trimmed,
      name: projectsStore.projectNameOf(trimmed),
      type: projectsStore.projectTypeOf(trimmed),
    })
  }
  push(settings.activeWorkspace)
  for (const group of tasksStore.groupedTasks) push(group.cwd)
  for (const path of settings.recentWorkspaces) push(path)
  for (const path of Object.keys(projectsStore.projects)) push(path)
  return options
})

async function onCreateProject() {
  await createProject()
}

/** 新建项目：打开文件夹选择框作为项目根目录，登记并切换为当前项目 */
async function createProject() {
  const picked = await pickFolder(t('omp.pickProjectFolder'))
  if (!picked) return
  projectsStore.ensureMeta(picked)
  // 选到已归档目录（含它自己归档过的）：新建即视为重新启用
  if (projectsStore.restoreProjectIfArchived(picked)) {
    toast(t('omp.projectReactivated', { project: projectsStore.projectNameOf(picked) }), { type: 'info' })
  }
  // 首次登记的目录只有 ensureMeta 兜的默认 dev，不是用户的选择：让用户定一次业务类型
  // （不 await：类型只影响提示词与徽标，欢迎态可以先切过去，弹窗盖在上面）
  if (!projectsStore.projects[picked]?.typeChosen) void askProjectType(picked, 'new')
  await switchProject(picked)
}

/**
 * 切换当前项目：设为当前工作区并回到该项目的欢迎态（新会话草稿）。
 * 不自动恢复历史会话——避免仅做一次切换就拉起无关的 omp 进程，历史会话仍从侧栏进入。
 */
async function switchProject(path: string) {
  const target = path.trim()
  if (!target) return
  settings.setActiveWorkspace(target)
  if (target === activeTask.value?.workspace) return
  await router.push({ path: '/workbench', query: { task: 'new', cwd: target, t: String(Date.now()) } })
}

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
  const summarized = await nameSessionTitle(rawText, {
    cwd: task.workspace,
    model: settings.resolvedModel,
  }).catch(() => '')
  const title = summarized || titleFromText(rawText)
  if (!title) return
  const boundTabId = session.tabId
  task.title = title
  // 会话文件 id 可能尚未回填（新建会话）：补拉一次状态再登记名称覆盖
  let sessionId = session.state.status.sessionId
  if (!sessionId) {
    await session.refreshState().catch(() => undefined)
    sessionId = session.state.status.sessionId
  }
  // refreshState 期间任务可能已被关闭/替换；旧回调不能再写侧栏或当前会话。
  if (openTasks.value.find((item) => item.tabId === boundTabId) !== task) return
  // 侧栏按会话文件 id 显示名称覆盖；omp 侧同步写回会话文件
  projectsStore.setSessionName(sessionId || task.taskId, title)
  await session.renameSession(title).catch(() => undefined)
}

/**
 * 侧栏延迟刷新：omp 子进程启动后约 3s 才落会话文件（文件头含标题行），
 * 过早扫描读不到；按 1.5s / 4s / 8s / 15s 四段补刷兜住冷启动与慢盘
 * （扫描走索引缓存，代价极低）。
 */
function refreshTasksSoon(): void {
  void tasksStore.loadTasks(true)
  for (const delay of [1500, 4000, 8000, 15000]) {
    window.setTimeout(() => void tasksStore.loadTasks(true), delay)
  }
}

async function chooseWorkspace(): Promise<string | null> {
  const picked = await pickFolder(t('omp.pickWorkspace'))
  if (picked) settings.setActiveWorkspace(picked)
  return picked
}

async function ensureWorkspace(): Promise<string> {
  if (settings.activeWorkspace) return settings.activeWorkspace
  const picked = await chooseWorkspace()
  if (picked) return picked
  throw new Error(t('omp.workspaceRequired'))
}

/** 会话启动失败提示：带上后端给的原因（工作区不存在 / omp 起不来等），避免只剩笼统文案 */
function startFailedToast(error: unknown): void {
  const detail = error instanceof Error ? error.message.trim() : ''
  toast(detail ? t('omp.startFailedDetail', { detail }) : t('omp.startFailed'), { type: 'warning' })
}

interface CreateSessionOptions {
  taskId: string
  title: string
  resumeId?: string
  workspace: string
  /**
   * 强制指定模型（仅在「会话记录的模型已失效」重试时使用）。
   * 恢复会话的常规路径**不该**传——见 session-start-args 的说明。
   */
  forceModel?: string
  /**
   * 自动切换登记的待切换模型。首次进入时从 store 消费（take 即删），
   * 之后随 options 一起在启动失败的重试里传递，避免重试时丢掉用户要的模型。
   */
  pendingModel?: string
  /**
   * 恢复「上次没跑完的工作」：会话起来后接着跑上次中断的那一回合。
   *
   * **不能下发 `--restore`**：引擎在 `--mode`（含 `--mode rpc`）下硬拒该 flag
   * （cli/args.ts 的 validateRestoreLaunch：「--restore requires an interactive
   * terminal (not --print or --mode)」），桌面端每次带它都会启动即退（exit 2）。
   * 且 RPC 协议没有 restore 命令，`--restore` 的「补记中断收尾 + 唤醒子代理」
   * 语义在 RPC 下拿不到。
   *
   * 桌面端的等价实现是**恢复会话 + 下发 `/retry`**：引擎的 /retry 会剥掉上次
   * 失败/中止的 assistant 回合并重新发起（实测 agentInvoked=true）。因此：
   * - 只在用户显式点「继续上次中断的工作」时才发，绝不在普通恢复路径上默认开
   *   （它会重新产生 token 费用）；
   * - 只对恢复历史会话有意义，新会话无历史可续。
   */
  restoreInterrupted?: boolean
  /**
   * 本次「打开链」内已经用过的回退（按 kind 去重）。
   *
   * 熔断必须**按打开链**而不是按 taskId：按 taskId 永久熔断会让同一会话
   * 第二次被打开时不再尝试回退——用户看到的模型还原失败就此变成死路
   * （实测：重开 01a162e5 始终 exit 1，而显式 --model 同款立刻就能起）。
   */
  fallbackTried?: Set<SessionFallbackKind>
}

/** 创建会话（新任务或恢复历史任务） */
async function createSession(options: CreateSessionOptions): Promise<CreatedSession> {
  const tabId = `wb-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  const session = new OmpSession(tabId)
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
    defaultThinking: settings.defaultThinking,
    forceModel: options.forceModel || pendingModel,
    recordedModel: options.resumeId ? tasksStore.recordedModelOf(options.resumeId) : '',
    knownSelectors: settings.modelCatalog.map((item) => item.selector),
  })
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
    // 进程没了就必须把条目从 openTasks 摘掉：activeSession 只渲染 live 会话
    // （getRenderSession），留着 exited 条目会让 activeTask 非空而 activeSession 为 null，
    // 会话态模板直接消失、用户被弹回欢迎态。exit 后要回看 transcript 的路径是侧栏
    // 重新 resume（route watcher 会重建条目），不需要它继续占位。
    openTasks.value = openTasks.value.filter((item) => item.tabId !== tabId)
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
  // 完成提醒：窗口不在前台时出声 + 任务栏闪烁（同样链式包装，保留上面的回调）
  attachDoneNotice(session)
  // 运行记录：回合开始/结束与异常退出落盘（须在 attachAutoRetry 之后，链式保留它的回调）
  attachRunLog(session, options.taskId)

  // 引擎级审批档位：由对话模式映射而来（CHAT_MODE_APPROVAL_TIER）。
  //
  // 此前这里是 store 里一个独立的「工具审批」设置（带项目级覆盖），和对话模式
  // 并存成两个控件，于是「完全访问 + 写入自动」这种自相矛盾的组合很常见——
  // 用户说别问了，引擎还是每个 bash 问一次。现在合并成一个选择器。
  //
  // 会话内切模式时 ComposerBar 会改写该会话的 overlay 文件即时同步（见 switchApprovalTier）。
  const spawnApprovalMode = CHAT_MODE_APPROVAL_TIER[normalizeChatMode(session.chatMode ?? settings.chatMode)]

  const openTask: OpenTask = {
    taskId: options.taskId,
    tabId,
    title: options.title,
    workspace: options.workspace,
    ready: false,
    // 只有恢复的历史会话才用 omp 里的名称，新会话保留传入的默认名
    pendingTitle: !options.resumeId,
    // 恢复的会话若标题槽为空（调用方只能给占位名），等用户在本会话发第一条
    // 消息时补命名；omp 自己有名字的会话不置位，避免覆盖既有标题
    pendingUnnamedTitle: !!options.resumeId && !options.title.trim(),
  }
  openTasks.value.push(openTask)
  // 搜索里点「历史提问」进来的：把定位意图从「会话 id」搬到「tabId」。
  // 必须在这里（tabId 刚铸好、还没开始加载历史）——早了没有 tabId，
  // 晚了消息流已经挂载并错过唤醒。
  claimPendingJump(options.taskId, tabId)

  try {
    // 新会话：先把欢迎页预选的记忆挂到临时键上，下面拼注入文本才读得到
    if (options.taskId.startsWith('new-')) claimPendingSessionMemories(options.taskId)
    // 人格（角色覆盖）：**按会话**取——本会话记的是什么就注入什么。
    // 恢复历史会话时沿用当初那一条；新会话取欢迎态 chip 的预选（一次性：取到即清空，
    // 下次新建会话回到「无人格」重新选，不沿用上一次）。
    // 取到的立刻按 taskId 落库（此刻 omp 还没铸出会话文件 id，id 就位后迁过去）。
    // 名称快照（侧栏徽标/会话详情）由 store 一并写好，两处同源。
    const persona = resolveSessionPersona(options.taskId, !options.resumeId)
    if (persona) setSessionPersona(options.taskId, persona.id)
    // 输出语言偏好 + 本会话挂载的记忆/护栏，都走 omp 的 system prompt 追加通道：
    // 静默注入、每轮持续生效、用户消息零污染。全空时 start 会省掉该 flag。
    // Rust 侧把这段落进文件、命令行只传路径（2026-10-29 起，修 cmd /C 回落
    // 路径 8191 上限把注入长的会话拦死在启动上的事故），所以这里想多长都行。
    //
    // 分段带名字：总长与各段长度都落日志——事故复盘时「哪段把注入撑爆的」
    // 完全看不出来（命令行里是原文、日志里什么都没有）。与 Rust 侧
    // 「omp 启动命令」的参数摘要互为表里。
    const injectSegments: Array<[string, string]> = [
      ['outputLanguage', outputLanguageAppendPrompt(settings.outputLanguage)],
      ['askTool', askToolAppendPrompt(settings.outputLanguage)],
      ['challengeGate', challengeGateAppendPrompt(settings.outputLanguage)],
      ['verificationLoop', verificationLoopAppendPrompt(settings.outputLanguage)],
      ['communication', communicationAppendPrompt(settings.outputLanguage)],
      ['sessionMemory', sessionMemoryPromptFor(options.taskId, options.workspace, memoryLabel.value)],
      ['sessionGuard', sessionGuardPromptFor(options.taskId, options.workspace)],
      // 人格（角色覆盖）：本会话的人格整段进系统提示词，只对新会话生效
      ['persona', composePersonaPromptFor(persona, settings.outputLanguage)],
    ]
    const injectText = injectSegments.map(([, text]) => text).filter(Boolean).join(' ')
    logInfo('session', '会话注入分段长度', {
      taskId: options.taskId,
      total: injectText.length,
      segments: injectSegments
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
    await mcpDefaultSet.load(options.workspace)
    if (mcpDefaultSet.error.value) {
      toast(t('omp.mcpDefaultSetFailed'), { type: 'warning' })
    }
    await session.start({
      cwd: options.workspace,
      resume: options.resumeId,
      // 恢复会话不传 model / thinking：让 omp 按会话文件的记录还原（见 session-start-args）
      model: spawnModel.model,
      thinking: spawnModel.thinking,
      excludedTools: settings.disabledTools,
      // 项目的附加工作区目录 → omp --add-dir（多根）。只对**新**会话下发：
      // resume 的历史会话根集由 omp 会话文件自己还原，重复下发会让同名目录
      // 在 /dirs 里出现两次。
      extraDirs: options.resumeId ? undefined : projectsStore.projectExtraDirsOf(options.workspace),
      // 项目绑定的专家团（白名单 → Rust 反算 `task.disabledAgents`）。
      // 工作树会话按源项目算：绑定记在项目根上，worktree 目录本身不是项目。
      // resume 的会话也要带：overlay 每次启动都重写，不传等于绑定失效。
      expertAgents: projectsStore.projectExpertAgentsOf(worktreeOwnerOf(options.workspace) || options.workspace),
      mcpAllowed: resolveSessionMcpAllowed(options.resumeId ?? '', mcpDefaultSet.defaultSetFor(options.workspace)),
      appendSystemPrompt: injectText,
      // 护栏允许列表：非空时 Rust 把护栏扩展挂进这个进程，越界写入会被真拦下。
      // 文案语言随界面语言走（扩展只输出一种语言的弹窗/拦截原因）。
      guardPaths: guardSpawnArg(options.taskId, options.workspace),
      guardLocale: locale.value,
      // 引擎级审批档位：与上面按当前对话模式求的是同一个值（Rust 端写 overlay 并下发 --config）
      approvalMode: spawnApprovalMode,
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
    const initialLoad = Promise.allSettled([
      session.refreshState().then(async () => {
        // 恢复的会话用 omp 里的名称覆盖侧栏标题（新会话保持默认名等首条消息）
        const name = session.state.status.sessionName
        if (name && options.resumeId) openTask.title = name
        // 标题槽为空的会话 omp 也没有名字：占位标题留着，等用户在本会话发
        // 第一条消息时由 autoNameSession 补命名（pendingUnnamedTitle）
        // 新建会话：把 new-<ts> 临时 taskId 统一成 omp 会话文件 id（见 adoptSessionFileId）
        await adoptSessionFileId(session, openTask, options.taskId)
      }),
      session.loadHistory(),
    ]).then((results) => {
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
      const stashed = takeStashedTodos(resumeKey)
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
      if (!session.isDisposed && !session.state.status.exited) {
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
    void initialLoad.catch(() => undefined)
    // 继续上次中断的工作：历史与状态都加载完之后再下发 /retry。
    // 顺序不能反——/retry 要剥掉上次失败/中止的 assistant 回合并重发，
    // 那回合还在历史里；历史没到位时重试会作用在错误的上下文上。
    if (options.restoreInterrupted && options.resumeId) {
      void initialLoad.then(() => continueInterruptedTurn(session)).catch(() => undefined)
    }
    void session.refreshModels().catch(() => undefined)
    void session.refreshCommands().catch(() => undefined)
    void session.refreshSessionStats().catch(() => undefined)
    return { session, ready: initialLoad }
  } catch (error) {
    // 失败回收
    session.dispose()
    removeSession(tabId)
    openTasks.value = openTasks.value.filter((item) => item.tabId !== tabId)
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
    rekeyRunLog(session, sessionId)
    // 保活标记同迁：不迁的话，用户标过保活的会话在 id 就位后就掉出保护范围
    // （新会话走 new-<ts> → 文件 id；resume 会 fork 出新 id，两种都会换键）
    rekeySessionKeepAlive(currentId, sessionId)
    // 会话记忆的挂载键同迁：不迁的话新会话上勾的记忆会在 id 就位后变成孤儿
    rekeySessionMemories(currentId, sessionId)
    // 人格同迁：启动时按临时 taskId 落库（那一刻还没有正式 id），
    // 迁完按会话 id 也能查到；旧键保留不删——迁移失败重试要靠它
    rekeySessionPersona(currentId, sessionId)
    // 人格溯源（名称快照）同迁：侧栏按会话 id 也能查到；旧键保留不删——
    // 侧栏取并集，多一个命中无害，而删掉它会让「id 迁移失败重试」的路径丢掉记录
    const persona = projectsStore.sessionPersonaOf(currentId)
    if (persona) projectsStore.setSessionPersona(sessionId, persona)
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
  if (!session || session.isDisposed) return 'failed'
  // 进程已退出：自动路径没有可应用的目标（覆盖表已写，下次启动自然带上），直接放弃；
  // 交互路径保持改造前的行为——对已退出的会话 --resume 复活它，不能静默什么都不做。
  if (quiet && session.state.status.exitCode !== null) return 'failed'
  if (isSessionBusy(session)) {
    if (!quiet) toast(t('omp.sessionMemoryRestartBusy'), { type: 'warning' })
    return 'busy'
  }
  const sessionId = session.state.status.sessionId
  if (!sessionId) {
    if (!quiet) toast(t('omp.sessionMemoryRestartTooEarly'), { type: 'warning' })
    return 'busy'
  }
  session.dispose()
  removeSession(task.tabId)
  // 旧 tabId 不会再用（createSession 铸新的）：它名下的显示状态与计划联动记账
  // 一并回收，否则每次重开都留一份永不释放的孤儿（closeTask 里有同一组清理）。
  discardSessionUi(task.tabId)
  // 临时提示词同样按旧 tabId 回收：重启换新 tabId，旧键留着就是 sessionStorage 孤儿
  discardTempPrompts(task.tabId)
  planLinkPrevMode.delete(task.tabId)
  planLinkSwitching.delete(task.tabId)
  planGateOpen.delete(task.tabId)
  planSaved.delete(task.tabId)
  openTasks.value = openTasks.value.filter((item) => item.tabId !== task.tabId)
  try {
    await createSession({ taskId: sessionId, title: task.title, resumeId: sessionId, workspace: task.workspace })
    if (!quiet) toast(params ? t(reasonKey, params) : t(reasonKey), { type: 'success' })
    return 'restarted'
  } catch (error) {
    startFailedToast(error)
    return 'failed'
  }
}

const restartSessionForMemories = (): Promise<void> => restartSession('omp.sessionMemoryRestartDone')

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
  if (!session || !task) return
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
      const allowedSet = resolveSessionMcpAllowed(sessionId, mcpDefaultSet.defaultSetFor(task.workspace))
      await setSessionMcpOverlay(task.tabId, allowedSet, task.workspace)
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
 * 工具卡上的文件路径 → 展开副窗口 Git tab 并定位到该文件。
 *
 * preselectPath 只在 tab 打开那一刻有意义，所以离开 git tab 时清掉：否则
 * 下次进 tab 会重放上一次的定位——强制切到「变更」页、把旧文件的 diff 收起，
 * 文件若已提交还会弹一句误导的提示。tab 激活期间不清，连点第二个路径仍能
 * 定位（GitPanel 有对应的 watcher）。
 */
function openGitAtFile(path: string): void {
  gitPreselectPath.value = path
  sessionUi.value.sideTab = 'git'
}

watch(
  () => sessionUi.value.sideTab,
  (tab, prev) => {
    if (prev === 'git' && tab !== 'git') gitPreselectPath.value = ''
  },
)

/**
 * 项目文件预览有未保存的 md 草稿时，父级发起的切换（回树 / 换文件）先确认。
 * 组件自己的返回与关闭按钮已在 FileViewPane 内确认过，这里只管它管不到的两条。
 */
async function confirmDiscardFileDraft(): Promise<boolean> {
  if (!sessionUi.value.fileDraftDirty) return true
  return confirmDialog({
    title: t('omp.fileViewUnsavedTitle'),
    message: t('omp.fileViewUnsavedMessage'),
    confirmButtonText: t('omp.fileViewDiscard'),
    cancelButtonText: t('common.cancel'),
    type: 'warning',
  })
}

/**
 * 侧栏项目组头的「文件树」按钮 → 展开副窗口的「项目」tab。
 *
 * 不再要求先开会话：副窗口在欢迎态也渲染（只留项目文件 / Git 两个项目级 tab），
 * git 与文件查看都按当前项目打开。工作区不一致时仍要提示：树以当前项目为根，
 * 用户点的是侧栏里另一个项目，直接展开会看到错的项目内容。
 */
function onOpenFileTree(event: Event): void {
  const cwd = (event as CustomEvent<string>).detail ?? ''
  if (!currentProjectPath.value) {
    toast(t('omp.pickWorkspace'), { type: 'info' })
    return
  }
  if (cwd && !sameWorkspacePath(cwd, currentProjectHome.value)) {
    toast(t('omp.fileTreeOtherProject'), { type: 'info' })
    return
  }
  void confirmDiscardFileDraft().then((confirmed) => {
    if (!confirmed) return
    sessionUi.value.fileDraftDirty = false
    sessionUi.value.focusedFilePath = ''
    sessionUi.value.focusedFileRoot = ''
    sessionUi.value.focusedFileLine = 0
    sessionUi.value.focusedFileEndLine = 0
    sessionUi.value.sideTab = 'files'
  })
}

/**
 * 会话正文里双击文件路径 → 副窗口「项目文件」直接打开该文件。
 *
 * 路径来自 markdown 正文，可能是绝对路径（盘符 / POSIX）或工作区相对路径。
 * 绝对路径必须先归一到工作区相对——`read_project_file` 只收根内相对路径，
 * 原样传绝对路径会被当成「根内的同名段」而读不到。工作区外的路径不猜，
 * 给一句提示而不是打开一个必然失败的空白预览。
 *
 * detail 可能是字符串（旧派发方）或 `{ path, line, endLine }`；行号是 1 基，
 * 0 表示不带行号，预览据此滚动定位。
 */
function onOpenFilePreview(event: Event): void {
  if (!activeTask.value || !activeSession.value) return
  const detail = (event as CustomEvent<string | { path?: string; line?: number; endLine?: number }>)
    .detail
  const raw = (typeof detail === 'string' ? detail : String(detail?.path ?? '')).trim()
  if (!raw) return
  // 行号归一：NaN / 0 / 小数一律当不带行号（Number(undefined) 是 NaN）
  const givenLine = typeof detail === 'object' && detail ? Number(detail.line) : 0
  const givenEnd = typeof detail === 'object' && detail ? Number(detail.endLine) : 0
  const line = Number.isSafeInteger(givenLine) && givenLine > 0 ? givenLine : 0
  const endLine = Number.isSafeInteger(givenEnd) && givenEnd > 0 ? givenEnd : 0
  const cwd = activeTask.value.workspace
  if (!cwd) {
    toast(t('omp.fileTreeNeedWorkspace'), { type: 'info' })
    return
  }
  const target = previewFileTarget(cwd, projectsStore.projectExtraDirsOf(cwd), raw)
  if (!target) {
    toast(t('omp.filePreviewOutside'), { type: 'info' })
    return
  }
  // 主目录的文件仍用空串表示（FileViewPane 回落到会话工作区）；附加目录显式记住根
  const root = sameWorkspacePath(target.root, cwd) ? '' : target.root
  // 同一个文件再双击：只更新定位行并切回 tab，不弹「丢弃草稿」
  if (
    target.path === sessionUi.value.focusedFilePath &&
    root === sessionUi.value.focusedFileRoot &&
    sessionUi.value.sideTab === 'files'
  ) {
    sessionUi.value.focusedFileLine = line
    sessionUi.value.focusedFileEndLine = endLine
    return
  }
  void confirmDiscardFileDraft().then((confirmed) => {
    if (!confirmed) return
    sessionUi.value.fileDraftDirty = false
    sessionUi.value.focusedFileRoot = root
    sessionUi.value.focusedFilePath = target.path
    sessionUi.value.focusedFileLine = line
    sessionUi.value.focusedFileEndLine = endLine
    sessionUi.value.sideTab = 'files'
  })
}

/**
 * 新会话的分支意图与 worktree 开关。
 *
 * 分支选择器自己加载 / 解析默认值（上次选择 → master → main → 当前分支），
 * 这里只保存结果：当前分支直接开会话，其他分支或新分支由建会话流程放进
 * 独立 worktree，主检出目录不动。worktree 开关不持久化，每次进入新建任务
 * 都回到关闭。
 */
const newSessionBranch = ref<NewSessionBranchChoice | null>(null)
const newSessionWorktree = ref(false)

watch(currentProjectPath, () => {
  newSessionBranch.value = null
  newSessionWorktree.value = false
  // 欢迎态换项目：上一个项目的文件预览路径在新根下不存在，留着会显示读取失败。
  // 会话态由会话自己的 side state 承载，面板随会话卸载，不用在这里清。
  if (!activeTask.value) {
    sessionUi.value.focusedFilePath = ''
    sessionUi.value.focusedFileRoot = ''
    sessionUi.value.focusedFileLine = 0
    sessionUi.value.focusedFileEndLine = 0
  }
})

// 会话建好后回到欢迎态（关闭会话 / 切项目）：下次新建任务默认不隔离。
watch(
  () => activeTask.value?.taskId,
  (taskId) => {
    if (!taskId) newSessionWorktree.value = false
  },
)

/**
 * Git 面板入口（顶部 Git 按钮、文件预览「在 Git 面板中查看」、分支选择器的
 * 「Git 管理」共用）：一律切右侧 Git tab，会话态与欢迎态同一落点——git 本就是
 * 按项目看的，没有会话也一样能查看 / 初始化仓库。
 */
function openGitPanelSurface(): void {
  if (!currentProjectPath.value) {
    toast(t('omp.pickWorkspace'), { type: 'info' })
    return
  }
  sessionUi.value.sideTab = 'git'
}

/** 文件预览「变更」页空态的事件入口（见 FileViewPane） */
function onOpenGitPanel(): void {
  openGitPanelSurface()
}

/* ---------- 主副窗口分隔条：拖拽 / 键盘 / 双击复位 ----------
 *
 * 占比存 settings.sideWindowSplit（副窗口占会话区的百分比），与设置页滑杆同源，
 * 所以拖完去改滑杆不会打架，反之亦然。上下界取 store 的常量，
 * 避免「拖到 18% 滑杆却显示不出这个值」。
 *
 * 用 grid 而非双 flex：分隔条要占一列，flex 的 flex-grow 分配下多一个兄弟节点
 * 很难算准（谁该吃掉空隙会随内容变化）。
 */

/** 会话区容器：拖拽时用它量总宽，算出百分比 */
const sessionMainRef = ref<HTMLElement>()
const sideResizing = ref(false)

/**
 * grid 列宽：两侧各按自己的份数分配。
 *
 * ⚠️ `fr` 是**份额比**而不是百分比：写 `1fr` 对 `30fr` 得到的是 1:30，
 * 副窗口占 30/31 ≈ 97%，不是 70:30。所以主列必须带上互补份数 `100 - split`，
 * 两者相加才等于整体——这里曾经漏掉，把消息流压到 3%。
 */
const sideGridStyle = computed(() => ({ gridTemplateColumns: gridColumns(!!sessionUi.value.sideTab) }))

/**
 * 欢迎态（无会话）可渲染的副窗口 tab：只有项目文件与 Git。
 * 子智能体 / 终端属于某个会话进程，没有会话就无从展示。
 */
const welcomeSideTab = computed(() => {
  const tab = sessionUi.value.sideTab
  return tab === 'files' || tab === 'git' ? tab : ''
})

/** 欢迎态同一套列宽（与会话态共用拖拽状态与占比设置） */
const welcomeGridStyle = computed(() => ({ gridTemplateColumns: gridColumns(!!welcomeSideTab.value) }))

/** 副窗口是否真的在渲染：会话态任一副窗 tab，欢迎态仅项目级 tab */
const sideWindowOpen = computed(() =>
  activeTask.value && activeSession.value ? !!sessionUi.value.sideTab : !!welcomeSideTab.value,
)

function gridColumns(open: boolean): string {
  return open
    ? `minmax(0, ${100 - settings.sideWindowSplit}fr) 5px minmax(320px, ${settings.sideWindowSplit}fr)`
    : 'minmax(0, 1fr)'
}

/** 拖拽中的解绑函数：重入前先解掉上一次，避免两套监听同时改占比 */
let stopSideResize: (() => void) | null = null

function clampSplit(value: number): number {
  return Math.min(SIDE_WINDOW_SPLIT_MAX, Math.max(SIDE_WINDOW_SPLIT_MIN, Math.round(value)))
}

function startSideResize(event: MouseEvent): void {
  const container = sessionMainRef.value
  // 量不到总宽就不拖：没有基准的百分比只会跳
  if (!container) return
  stopSideResize?.()
  event.preventDefault()
  const rect = container.getBoundingClientRect()
  if (rect.width <= 0) return
  sideResizing.value = true
  // 拖拽期间压掉全局光标与选中：否则指针移出分隔条后光标变回箭头，
  // 快速拖动还会顺带选中卡片里的文字。
  const body = document.body
  const prevCursor = body.style.cursor
  const prevSelect = body.style.userSelect
  body.style.cursor = 'col-resize'
  body.style.userSelect = 'none'

  const onMove = (moveEvent: MouseEvent) => {
    // 分隔条右移 = 副窗口变宽，所以用「分隔条位置」而不是「右侧剩余」
    const sideRatio = ((rect.right - moveEvent.clientX) / rect.width) * 100
    settings.sideWindowSplit = clampSplit(sideRatio)
  }
  const onUp = () => {
    sideResizing.value = false
    body.style.cursor = prevCursor
    body.style.userSelect = prevSelect
    window.removeEventListener('mousemove', onMove)
    window.removeEventListener('mouseup', onUp)
    // blur 那个 { once: true } 监听必须显式摘掉：正常 mouseup 结束后它还armed 着，
    // 下一次无关的窗口失焦会再跑一遍 onUp，把拖拽开始时记下的 body 光标/选中状态
    // 盖回去——期间别的界面若改过这两项就被悄悄回滚。
    window.removeEventListener('blur', onUp)
    stopSideResize = null
  }

  stopSideResize = onUp
  window.addEventListener('mousemove', onMove)
  window.addEventListener('mouseup', onUp)
  // 指针在窗口外松开时 mouseup 会丢，blur 兜底解绑
  window.addEventListener('blur', onUp, { once: true })
}

/** 键盘调整：← 收窄副窗口、→ 放宽；Home/End 直达两界（对齐 ARIA slider 惯例） */
function onSideResizerKeydown(event: KeyboardEvent): void {
  const step = event.shiftKey ? 10 : 2
  let next: number | null = null
  if (event.key === 'ArrowLeft') next = settings.sideWindowSplit - step
  else if (event.key === 'ArrowRight') next = settings.sideWindowSplit + step
  // Home = 最小值、End = 最大值：本元素是 role=separator + aria-valuemin/max，
  // 读屏按 slider 惯例播报，反着来会让键盘用户拿到与播报相反的结果。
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

async function openHistoryTask(meta: SessionMeta) {
  const existing = openTasks.value.find((task) => task.taskId === meta.id)
  if (existing) {
    // 同一个任务被释放后，openTasks 仍会保留工作台条目；用新的路由意图强制 watcher 重跑。
    void router.push({ path: '/workbench', query: { task: meta.id, cwd: meta.cwd, t: String(Date.now()) } })
    return
  }
  try {
    await createSession({ taskId: meta.id, title: meta.title || t('omp.unnamedSession'), resumeId: meta.id, workspace: meta.cwd || settings.activeWorkspace })
  } catch (error) {
    startFailedToast(error)
    return
  }
  void router.push({ path: '/workbench', query: { task: meta.id, cwd: meta.cwd, t: String(Date.now()) } })
}

/** 欢迎态输入框键盘：补全菜单优先，其次 Enter 发送 */
function onWelcomeKeydown(event: KeyboardEvent) {
  if (isImeKeyEvent(event)) return
  if (handleSlashKeydown(event)) return
  // @ 文件引用菜单同权消费键盘；两个菜单经 welcomeFileMentionActive 互斥，不会双开
  if (handleWelcomeFileKeydown(event)) return
  if (event.key !== 'Enter' || event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) return
  event.preventDefault()
  void sendWelcomeMessage()
}

/**
 * 会话级 worktree 的创建（新建任务行开关打开时，或用户选了非当前分支）。
 *
 * 返回 null = 中止建会话（显式选分支但隔离失败）：在错误分支上开会话比
 * 报错更糟。开关打开但没显式选分支时保持 fail-open，回落原目录。
 */
async function prepareSessionWorktree(
  workspace: string,
  choice: NewSessionBranchChoice | null,
  isolate: boolean,
): Promise<{ workspace: string; worktreePath: string; sourceCwd: string } | null> {
  const explicit = !!choice && (choice.isNew || !choice.isCurrent)
  if (!isolate && !explicit) return { workspace, worktreePath: '', sourceCwd: '' }
  const options = choice?.isNew
    ? { newBranch: choice.name }
    : explicit
      ? { checkoutBranch: choice!.name }
      : undefined
  try {
    const created = await gitWorktreeCreate(workspace, options)
    // 对返回字段容错：mock/旧后端可能给空对象，直接取 .path 会 TypeError
    if (!created?.path) throw new Error(t('omp.worktreeCreateEmpty'))
    // 登记归属：会话侧栏归到源项目，工作树本身不作为新项目出现
    rememberWorktreeOwner(created.path, created.sourceCwd || workspace)
    toast(t('omp.worktreeCreated', { branch: created.branch }), { type: 'info' })
    // sourceCwd 一并带回：回收孤儿 worktree 时 Rust 侧的 git 命令必须在源仓库里执行
    return { workspace: created.path, worktreePath: created.path, sourceCwd: workspace }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    if (explicit) {
      toast(t('omp.worktreeCreateAborted', { reason }), { type: 'error' })
      return null
    }
    toast(t('omp.worktreeCreateFailed', { reason }), { type: 'warning' })
    return { workspace, worktreePath: '', sourceCwd: '' }
  }
}

/** 「该项目不再询问初始化」的 localStorage 键前缀（按项目路径分键，与欢迎态草稿同款） */
const PROJECT_INIT_DECLINED_PREFIX = 'omp.project-init-declined:'

/**
 * 新会话首条消息前的初始化闸门：项目还没有生效的 AGENTS.md 时询问是否先跑 /init。
 *
 * 判定走 listContextFiles（Rust 侧知道 .omp/AGENTS.md 遮蔽根目录的规则）。命令失败、
 * 远程端旧版本、浏览器预览拿不到清单时一律 fail-open，不阻断发送。
 * 用户点「不再询问」后按项目路径记下，此后该项目不再提示（手动建出 AGENTS.md 也一样）。
 */
async function shouldOfferProjectInit(workspace: string, text: string): Promise<boolean> {
  // 用户自己发斜杠命令（含 /init）：不抢在他前面再插一次初始化
  if (text.startsWith('/')) return false
  // 记忆键与文案都用源项目：worktree 路径每次都带新时间戳，用它会每次重新询问
  const projectPath = currentProjectHome.value || workspace
  const declinedKey = `${PROJECT_INIT_DECLINED_PREFIX}${projectPath}`
  if (localStorage.getItem(declinedKey) === '1') return false
  const files = await listContextFiles(workspace).catch(() => null)
  if (!Array.isArray(files)) return false
  if (files.some((file) => file.kind === 'agents' && file.scope === 'project' && file.exists)) return false
  const confirmed = await confirmDialogAction({
    title: t('omp.projectInitTitle'),
    message: t('omp.projectInitConfirm', {
      project: projectsStore.projectNameOf(projectPath),
    }),
    type: 'info',
    confirmButtonText: t('omp.projectInitAction'),
    cancelButtonText: t('omp.projectInitCancel'),
  })
  // 只有明确点「不再询问」才记忆；Esc / 点遮罩只是临时关掉，下次仍应提醒
  if (confirmed === 'cancel') localStorage.setItem(declinedKey, '1')
  return confirmed === 'confirm'
}

/** 欢迎态发送首条消息：创建会话并立即发出。queueTexts = 多段提示词里首段之后的分段。 */
async function sendWelcomeMessage(queueTexts: string[] = []) {
  const text = welcomeDraft.value.trim()
  const welcomeDraftAtSend = welcomeDraft.value
  if (!text || creating.value || extras.optimizing.value) return
  creating.value = true
  // 出发时停在哪：建会话耗时（omp 冷启动秒级），期间用户可能点了别的会话。
  // 同步读 route，晚到的 push 不把用户刚打开的会话顶回「新建任务」。
  const taskAtRoute = String(route.query.task ?? '')
  // 挂载前先摆好：输入栏随新会话挂载时会把这些分段排进队列
  pendingSequence.value = queueTexts
  try {
    let workspace = await ensureWorkspace()
    // 在已归档项目里继续开工：自动恢复该项目可用（新会话不该被旧归档标记挡住）
    if (projectsStore.restoreProjectIfArchived(workspace)) {
      toast(t('omp.projectReactivated', { project: projectsStore.projectNameOf(workspace) }), { type: 'info' })
    }
    // 分支意图与 worktree 开关在发送瞬间快照：建会话期间用户改选择不该影响这一单
    const preparedWorktree = await prepareSessionWorktree(
      workspace,
      newSessionBranch.value,
      newSessionWorktree.value,
    )
    if (!preparedWorktree) return
    workspace = preparedWorktree.workspace
    // 初始化闸门必须在 workspace 定稿（含 worktree 切换）之后问：问的是这次会话真正使用的目录
    const initBeforePrompt = await shouldOfferProjectInit(workspace, text)
    const taskId = `new-${Date.now()}`
    // 建会话时先给截取式临时名（createSession 需要标题）；首条消息发出后
    // autoNameSession 会用模型总结的标题覆盖它（斜杠命令则一直留着默认名）
    const title = text.startsWith('/') ? defaultSessionTitle() : titleFromText(text) || defaultSessionTitle()
    const { session } = await createSession({ taskId, title, workspace })
    // 用户确认初始化：先下发 /init，首条消息随后以 follow_up 排队，init 回合结束后
    // 自动执行——顺序由 omp 的队列保证，不必等 init 跑完再发。
    if (initBeforePrompt) {
      try {
        await session.prompt('/init', 'followUp')
      } catch (error) {
        toast(error instanceof Error ? error.message : t('omp.sendFailed'), { type: 'error' })
      }
    }
    const message = extras.buildMessage(text, session)
    // 模式指令记账发送成功后提交：失败回填草稿重发时，按未提交的旧签名重拼指令
    const modeCommit = extras.takeModeDirectiveCommit()
    const images = extras.buildImages()
    // 先登记首条 prompt，再切路由：它会在 OmpSession 内等待 ready，避免路由渲染后
    // 用户追加的消息抢在欢迎页首条消息之前下发。
    const firstPrompt = session.prompt(message, 'followUp', images)
    void firstPrompt.catch(() => undefined)
    // 会话建好立即切到会话态：首条消息的 RPC 要等 omp 冷启动（实测 3~8s），
    // 排在 router 前面会把欢迎页卡成「点了没反应」；会话视图自带「思考中」占位
    if (welcomeDraft.value === welcomeDraftAtSend) {
      welcomeDraft.value = ''
      // 显式清键：不依赖「清空触发的 watch」与路由切换抢时序。
      // 存稿按源项目路径落键（见 watch），开了会话级 worktree 后 workspace 已指向
      // wt 目录——用 sourceCwd 清，否则原键里的已发内容会被恢复 watch 回填复活
      // （与上方「草稿搬家」的 draftCwd 口径一致）
      saveWelcomeDraft(preparedWorktree.sourceCwd || workspace, '')
      extras.resetAfterSend()
    }
    if (String(route.query.task ?? '') === taskAtRoute) {
      await router.push({ path: '/workbench', query: { task: taskId, cwd: workspace } })
    }
    try {
      await firstPrompt
      modeCommit?.()
      void autoNameSession(session, taskId, text)
    } catch (error) {
      // 首条消息发送失败：已切到会话态，把正文回填输入栏，消息不丢
      //（已建的会话在侧栏可见、可继续）
      toast(error instanceof Error ? error.message : t('omp.sendFailed'), { type: 'error' })
      void composerRef.value?.fillDraft(text, { overwrite: false })
    }
    // 首条消息落盘后再刷侧栏：spawn 瞬间会话文件头可能尚未写完，过早扫描扫不到
    // 新会话/新项目（表现为「左侧项目栏没有刚建的项目和会话」）
    refreshTasksSoon()
  } catch (error) {
    startFailedToast(error)
  } finally {
    // 分段已随新会话交给输入栏（或会话没建起来，丢弃），别残留到下一次发送
    pendingSequence.value = []
    creating.value = false
  }
}

/** 流程库运行请求：面板写入 store，这里消费一次后按模式发送或回填。
 *  路由只带 flow id 作为触发信号；真正的文本在 store 里，避免把长正文塞进 URL。 */
watch(
  // t 是「再跑一次同一流程」的信号：task/flow 都不变时也要触发（否则第二次点运行无反应）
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

/** 欢迎态提示词优化：优化期间不允许发送 */
async function optimizeWelcomeDraft() {
  if (!welcomeDraft.value.trim() || extras.optimizing.value || creating.value) return
  const optimized = await extras.optimizeDraft(welcomeDraft.value)
  if (optimized !== null) welcomeDraft.value = optimized
}

interface ComposerSentContext {
  taskId: string
  sessionId: string
  generation: number
  session: OmpSession
}

/** 输入栏发出首条消息：按内容命名会话（仅新建会话生效），并补刷侧栏让新会话立即出现 */
function onComposerSent(text: string, context?: ComposerSentContext) {
  const session = activeSession.value
  // Composer 已做 generation 校验；宿主再核对 task/session 身份，防止旧组件事件污染当前任务。
  if (context && (context.session !== session || context.taskId !== activeTask.value?.taskId || context.sessionId !== session?.tabId)) return
  const task = openTasks.value.find((item) => item.tabId === session?.tabId)
  if (task && (task.pendingTitle || task.pendingUnnamedTitle)) {
    // 新会话的首条消息已落盘：此刻扫描必能扫到会话文件（「侧栏 + 新建」路径
    // 建会话后可能隔很久才发首条消息，spawn 后的三段补刷早已跑完）。
    // 未命名的历史会话同理：命名写回后要让侧栏尽快看到新标题
    refreshTasksSoon()
  }
  void autoNameSession(context?.session ?? session, context?.taskId ?? activeTask.value?.taskId ?? '', text)
}

function restoreWelcomeDraft() {
  if (!extras.originalPrompt.value) return
  welcomeDraft.value = extras.restoreOriginal()
}

/**
 * 快捷提示词：普通提示词只回填欢迎输入框；内容含「单独一行 enter」的多段提示词
 * 等同于自动按下回车——首段直接建会话发出，其余分段随新会话排进待提交队列。
 */
function useQuickPrompt(prompt: string) {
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

/**
 * 上下文面板快捷操作（/compact、/handoff）：直接走 RPC 方法而不是把命令当消息发出去——
 * RPC 有明确的结果/错误（能看到省了多少 token、为什么失败），发送后还会补拉用量把状态条刷新，
 * 否则本地命令不起回合、用量不刷新，看起来像「点了没反应」。
 * 其余斜杠命令仍回填输入框按正常流程发送。
 */
async function runSessionCommand(action: () => Promise<unknown>): Promise<void> {
  if (sessionCommandPending.value) return
  sessionCommandPending.value = true
  try {
    await action()
  } finally {
    sessionCommandPending.value = false
  }
}

async function runSlashCommand(command: string) {
  const session = activeSession.value
  const slash = command.trim()
  if (session && (slash === '/compact' || slash.startsWith('/compact '))) {
    await runSessionCommand(() => compactSession(session, { reason: 'manual', announce: true }))
    return
  }
  if (session && (slash === '/handoff' || slash.startsWith('/handoff '))) {
    await runSessionCommand(() => handoffSession(session))
    return
  }
  await composerRef.value?.fillDraft(command)
  await composerRef.value?.submit()
}

/* ---------- 智能计划 ↔ 对话模式联动 ----------
 *
 * 模型判定任务复杂、输出「## 实施计划」停下等确认时，把会话自动切到计划模式
 * （只读档：等待期间模型动不了文件，误判也安全）；用户点「按计划执行」后恢复
 * 进入前的档位继续执行。参考 ZCode 的交互：进出计划由模型与确认动作驱动，
 * 用户不用手动切模式。
 *
 * 边界（都是防「自动切档搅乱用户」）：
 * - 只在回合停下（非流式/非等待首帧）才切：流式期间计划标题一到判据就命中，
 *   此时切档改变不了进行中的回合，只会让模式显示跳来跳去；
 * - 待确认期间用户手动切过档位 → 本次不再自动恢复（用户已自己掌舵）；
 * - 关闭任务即清账，防止 tabId 复用串会话。 */

/** 自动切进计划前各会话的档位（tabId → 进入前模式）；无记录 = 没自动切过 */
const planLinkPrevMode = new Map<string, OmpChatMode>()
/**
 * 联动自己发起的切档记账（tabId → 该次自动切档的目标档位）。
 *
 * 不能用单个全局布尔：watcher 只凭「下一个 chatMode 变化」消费它，而
 * `activeSession` 切会话时同一 watcher 也会触发——A 会话的自动切档标记会被
 * B 会话的 watcher 回调吃掉，反过来把用户手动切档误判成自动。
 * 记「目标档位」而不是布尔，还能区分同一次切换里的重复赋值。
 */
const planLinkSwitching = new Map<string, OmpChatMode>()

/** 当前活动会话里「已停下等确认」的计划 id：流式/等待首帧期间恒为 null */
const pendingPlanAwaiting = computed(() => {
  const session = activeSession.value
  if (!session || session.isDisposed) return null
  const status = session.state.status
  if (status.streaming || status.awaitingResponse || status.exited) return null
  // exitCode 非 null = 进程已退出（被回收/停止）：计划还挂在消息流里，但会话
  // 已经不在了。此时切档改的是不存在的 overlay（switchApprovalTier 内部静默
  // 返回 false），而 toast 照弹——又是「界面说切了、引擎没人听」的一种形态。
  if (status.exitCode !== null) return null
  return findPendingPlanId(session.state.messages)
})

/**
 * 引擎 todo 续跑提醒的闸门（tabId → 当前是否关着）。
 *
 * 与 pendingPlanAwaiting 同步：计划挂在那里等确认时关掉引擎的
 * 「You stopped with N incomplete todo item(s)」自动续跑提醒，计划被批准
 * （按钮 / 用户自己回复都算）后恢复。两个方向的写入都失败容忍——写不进去只是
 * 提醒早晚一步复活，不拦用户操作，下次状态变化会再试。
 */
const planGateOpen = new Map<string, boolean>()

/**
 * 各会话「最近一次已落盘的计划正文」（tabId → 正文）。
 *
 * 按会话记账而不是单个模块级变量：切会话时不会把 A 的计划当成 B 的已存副本，
 * 否则 B 的计划永远判定为「没变化」而落不了盘。
 */
const planSaved = new Map<string, { text: string }>()
function planSavedFor(tabId: string): { text: string } {
  let entry = planSaved.get(tabId)
  if (!entry) {
    entry = { text: '' }
    planSaved.set(tabId, entry)
  }
  return entry
}

watch(pendingPlanAwaiting, (planId) => {
  const session = activeSession.value
  if (!session) return
  // 关着才写：已经是关着的（同一份计划被重新解析、或重复触发）不再下发，
  // 免得每次消息流抖动都去打一次 Rust
  if (planId && planGateOpen.get(session.tabId) !== true) {
    planGateOpen.set(session.tabId, true)
    void setPlanPending(session.tabId, true).catch((error) => {
      logWarn('plan', '关闭 todo 续跑提醒失败', { tab: session.tabId, error: String(error) })
    })
    // 计划刚停下等确认：正文此刻完整地躺在消息流里，落一份到磁盘，供上下文压缩
    // 之后、或换台设备恢复会话时取回。与上面的闸门同一时刻，不另起判定。
    void persistPlan(session.state.status.sessionId, session.state.messages, planSavedFor(session.tabId))
    return
  }
  if (!planId && planGateOpen.get(session.tabId) === true) {
    planGateOpen.set(session.tabId, false)
    void setPlanPending(session.tabId, false).catch((error) => {
      logWarn('plan', '恢复 todo 续跑提醒失败', { tab: session.tabId, error: String(error) })
    })
  }
})

watch(pendingPlanAwaiting, (planId, previous) => {
  const session = activeSession.value
  if (!session || planId === previous) return
  if (!planId) {
    // 待确认消失且消息流里这份计划已真的不在（用户新追问使其失效）：
    // 进入前档位记账一并作废——留着会在很久之后的下一次 confirm 按**陈旧档位**恢复。
    // activeSession 换人造成的 null 不动账（查的是当前会话的消息流，其计划还在）；
    // 流式忙碌造成的 null 也不动账（计划卡片仍挂在消息流里，findPendingPlanId 非 null）。
    if (previous && !findPendingPlanId(session.state.messages)) {
      planLinkPrevMode.delete(session.tabId)
    }
    return
  }
  // 记录已存在就不覆盖：重复触发（同一份计划被重新解析）不该改「进入前档位」。
  // 这条必须排在下面算 prev 之前，否则第二次触发会拿「当前已切成的 plan」当基准。
  if (planLinkPrevMode.has(session.tabId)) return
  // 已是 plan（用户手选）也记一笔：plan 档引擎是 always-ask 只读，批准后必须去
  // 可执行档位才动得了手。取 **edit**（写自动、exec 仍问）而不是 full：批准一份
  // 计划不等于授予全部权限，静默跳到 yolo 会让「计划模式」在用户眼里成了安全模式，
  // 实际执行时却按完全访问跑（2026-10-17 用户困惑的根因）。
  // 这条兜底曾经危险——切会话会误删记录，重新触发时把「已切成的 plan」当基准，
  // 于是每次离开再回来都重记一次。误删修掉后，能走到这里的只剩
  // 「用户真的手选 plan」这一种情形，兜底才成立。
  // normalizeChatMode 兜 null：会话未显式设过档位时读全局默认（与 spawn 处
  // `session.chatMode ?? settings.chatMode` 同口径，别改成裸 normalizeChatMode）。
  const current = normalizeChatMode(session.chatMode ?? settings.chatMode)
  const prev: OmpChatMode = current === 'plan' ? 'edit' : current
  planLinkPrevMode.set(session.tabId, prev)
  if (session.chatMode !== 'plan') {
    planLinkSwitching.set(session.tabId, 'plan')
    session.chatMode = 'plan'
    void session.switchApprovalTier(CHAT_MODE_APPROVAL_TIER.plan)
    toast(t('omp.planAutoEnter'), { type: 'info' })
  }
})

/**
 * 待确认期间的手动切档：取消该次的自动恢复（联动自己发起的除外）。
 *
 * 必须区分「同一会话的 chatMode 变了」与「切到了别的会话」：绑定
 * `activeSession.value?.chatMode` 时切会话同样触发，删掉的会是新进入会话的
 * 记账——计划还挂着待确认，记账却没了，批准后不恢复档位（停在只读 plan）。
 * 因此把 tabId 一起纳入依赖，tabId 变化的那次直接跳过。
 */
watch(
  [() => activeSession.value?.tabId ?? '', () => activeSession.value?.chatMode ?? ''],
  ([tabId, chatMode], [prevTabId]) => {
    if (tabId !== prevTabId) return
    const session = activeSession.value
    if (!session) return
    // 联动自己发起的那一次：消费掉标记，不算手动
    if (planLinkSwitching.get(session.tabId) === chatMode) {
      planLinkSwitching.delete(session.tabId)
      return
    }
    planLinkPrevMode.delete(session.tabId)
  },
)

/**
 * 恢复会话的进入前档位（自动切进 plan 时记下的那个）并清掉联动记账。
 *
 * 按钮批准与打字批准两条路径共用：按钮路径见 `runPlanConfirm`，打字路径见
 * `submit`。此前只有按钮路径会恢复——用户直接打字回复计划时
 * `session.chatMode` 停在 plan（引擎 always-ask 只读档），此后每个写工具
 * 都被引擎拦下弹审批，用户以为「批准了计划」实际得到「只读模式」。
 *
 * `silent` 用于打字路径：那里紧接着就发用户自己的消息，toast 会抢在它前面，
 * 两条提示叠在一起读起来像故障。
 */
async function restorePlanMode(session: OmpSession, silent = false): Promise<void> {
  const restore = planLinkPrevMode.get(session.tabId)
  if (!restore || session.chatMode === restore) return
  planLinkSwitching.set(session.tabId, restore)
  session.chatMode = restore
  // switchApprovalTier 返回 true 才提示：false = 进程不在（档位本来就无从改）
  // 或改写失败（它自己已弹原因）。两种都不该再说「已恢复」。
  const applied = await session.switchApprovalTier(CHAT_MODE_APPROVAL_TIER[restore])
  if (applied && !silent) {
    toast(t('omp.planAutoExit', { mode: t(CHAT_MODE_META[restore].labelKey) }), { type: 'success' })
  }
}

/** 计划卡片「按计划执行」：先恢复档位再下发确认，让执行回合直接落在可写档 */
async function runPlanConfirm() {
  const session = activeSession.value
  const status = session?.state.status
  // awaitingResponse 一并拦：prompt 已受理但首个流式帧未到（可达数秒）时按钮尚未禁用，
  // 快速双击会向 omp 排进两条「按计划执行」。
  // exitCode 一并拦：进程已退出（自然退出被 LRU 回收、手动停止都走这条），
  // 此时 switchApprovalTier 内部静默返回 false，而 prompt 必然失败——
  // 不拦就是「已恢复到 X 模式」+「发送失败」两条互相矛盾的提示。
  if (!session || !status || status.streaming || status.awaitingResponse || status.exited || sessionCommandPending.value) return
  if (status.exitCode !== null) return
  // pending 必须在**任何 await 之前**置位：下面的 switchApprovalTier 会 await，
  // 让出事件循环的窗口里快速双击能穿过上面的守卫重入（本函数注释防的就是它）。
  sessionCommandPending.value = true
  try {
    await restorePlanMode(session)
    planLinkPrevMode.delete(session.tabId)
    planLinkSwitching.delete(session.tabId)
    // 引擎 todo 续跑提醒的恢复交给 planGateOpen watcher：它盯着 pendingPlanAwaiting，
    // 这里的 prompt 一发出去计划就不再是「末尾最后一条」，watcher 随即翻假并恢复提醒。
    // 确认消息不走 buildMessage 的常规路径：宿主 extras 可能残留欢迎页附件（会被拼进正文），
    // 且确认本身不该触发模式指令记账。**但档位指令必须重发**：模型上下文里留着的
    // 仍是刚才的 plan 档指令，不重发的话「执行阶段不再提问」这条边界不会生效——
    // 恢复的是引擎档位（overlay），恢复不了模型收到的指令。
    // forceModeDirective 绕开签名判定（签名没变，但上下文里的指令是旧的）。
    const confirmText = extras.buildMessage(t('omp.planRun'), session, {
      attachments: [],
      forceModeDirective: true,
    })
    // 记账闭包先取走、发送成功后再提交：取晚了会被下一次 buildMessage 覆盖
    // （用户在 await 窗口里发新消息就会覆盖），提交早了则失败重发时丢指令。
    const modeCommit = extras.takeModeDirectiveCommit()
    await session.prompt(confirmText, 'followUp')
    modeCommit?.()
  } catch (error) {
    toast(error instanceof Error ? error.message : t('omp.sendFailed'), { type: 'error' })
  } finally {
    sessionCommandPending.value = false
  }
}

/**
 * 计划批注草稿写回（MessageRow → 会话显示状态）。
 *
 * 草稿按**计划消息 id** 记账而不是按会话：同一会话可能先后产出多份计划，
 * 各份的批注互不覆盖（与 side/recycle 的 viewedPlans 同一理由）。
 */
function onPlanNotesChange(planId: string, draft: PlanAnnotationDraft | null): void {
  writePlanNotes(sessionUi.value.planNotes, planId, draft)
}

/**
 * 「按批注修订」：把批注拼成结构化反馈发回模型，让它重出一版计划。
 *
 * 与 runPlanConfirm 的分工：
 * - **不恢复档位**——批注是「要下一版计划」，会话必须留在 plan 档（退出档位由
 *   后续真正的「按计划执行」负责，planLinkPrevMode 记录因此原样保留）；
 * - **不走 buildMessage**——plan 档指令已按签名下发过，重发只会让模型再答一段
 *   模式确认；批注正文本身就是要说的话。
 * 守卫与 runPlanConfirm 逐条对齐（busy/exited/exitCode 都要拦）：差异只在恢复档位那步。
 */
async function runPlanAnnotate(planId: string) {
  const session = activeSession.value
  const status = session?.state.status
  if (!session || !status || status.streaming || status.awaitingResponse || status.exited || sessionCommandPending.value) return
  if (status.exitCode !== null) return
  const draft = sessionUi.value.planNotes[planId]
  if (!draft) return
  const feedback = buildPlanFeedback({
    notes: Object.values(draft.blocks),
    global: draft.global,
    t,
  })
  if (!feedback) return
  sessionCommandPending.value = true
  try {
    await session.prompt(feedback, 'followUp')
    // 发送成功才清账：失败时批注原样留着，用户可以改完再发（不该丢他刚写的内容）
    writePlanNotes(sessionUi.value.planNotes, planId, null)
    toast(t('omp.planAnnotateSent'), { type: 'success' })
  } catch (error) {
    toast(error instanceof Error ? error.message : t('omp.sendFailed'), { type: 'error' })
  } finally {
    sessionCommandPending.value = false
  }
}

/**
 * 打字批准计划的宿主钩子（ComposerBar `onBeforeSend`）。
 *
 * 两条路径的分工：点「按计划执行」走 `runPlanConfirm`，打字走这里。返回 true
 * 表示宿主已把会话恢复成执行档，输入框据此改用执行档指令拼装。
 *
 * 判定条件是两个同时成立：
 * - 消息流末尾挂着待确认的计划（`findPendingPlanId` 非空）；
 * - 用户这句话是指名批准（`isPlanApprovalText`）——说「这里改成 X」是调整计划，
 *   那种情况留在 plan 档是对的，让模型重新出计划。
 *
 * 未命中时返回 false，输入框按常规路径拼装（此时仍是 plan 档指令）。
 */
async function approvePlanByTyping(text: string): Promise<boolean> {
  const session = activeSession.value
  if (!session || session.isDisposed) return false
  if (session.state.status.exitCode !== null) return false
  if (findPendingPlanId(session.state.messages) === null) return false
  if (!isPlanApprovalText(text)) return false
  // 恢复档位会写 overlay 文件（await），与发送排在同一把 sessionCommandPending
  // 锁外——这里先占锁再恢复，防止恢复期间用户又点了一次「按计划执行」重入。
  if (sessionCommandPending.value) return false
  sessionCommandPending.value = true
  try {
    await restorePlanMode(session, true)
    planLinkPrevMode.delete(session.tabId)
    planLinkSwitching.delete(session.tabId)
  } finally {
    sessionCommandPending.value = false
  }
  return true
}

/** 路由 query 驱动：打开历史任务；t 是同任务重新打开的意图令牌，必须显式监听 */
watch(
  () => [route.query.task, route.query.cwd, route.query.t, route.query.restore],
  async ([task, cwd, , restore]) => {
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
    if (existing) {
      const session = getSession(existing.tabId)
      // 释放只回收 omp 进程，工作台条目可能还在；仅当会话仍存活时才复用。
      const live = !!session && !session.isDisposed && !session.state.status.exited && session.state.status.exitCode === null
      if (live) {
        // 会话已开着（搜索里点的正是当前会话）：意图直接搬到它的 tabId
        claimPendingJump(taskId, existing.tabId)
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
      })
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
        // restore=1：把「继续上次中断的工作」的意图带进本次恢复（会话起来后下发 /retry）。
        // 消费后立刻从 URL 抹掉：它是**一次性**意图，刷新页面不该再续跑一回
        // （会重复产生费用）。
        const wantsRestore = restore === '1'
        if (wantsRestore) {
          void router.replace({ path: '/workbench', query: { task: taskId, cwd: String(cwd || '') } })
        }
        await createSession({
          taskId,
          title: meta.title,
          resumeId: meta.id,
          workspace: meta.cwd,
          restoreInterrupted: wantsRestore,
        })
      } catch (error) {
        startFailedToast(error)
      }
    }
  },
  { immediate: true },
)

/**
 * 启动时的「打开哪个会话？」清单：异常会话 + 最近会话，一个弹窗。
 *
 * 异常段来自持久化的运行记录（侧栏红点同源：失败 + 未过期 + 未看过），置顶且
 * 不受数量限制；普通段按最后活跃时间倒序补足 `RECENT_SESSION_PICK_LIMIT` 个
 * （`list_sessions` 已按 mtime 倒序返回，取前 N 即最近 N 个）。
 *
 * 依据运行记录判定「异常」，不是会话文件内容——「异常」指上一次回合没跑完，
 * 与会话是否还能打开无关。会话文件已消失 / 已归档 / 子代理的条目不列：
 * 点「打开」必然失败的动作不该出现在选择列表里（侧栏也看不到它们）。
 */
const RECENT_SESSION_PICK_LIMIT = 5

const abnormalItems = ref<AbnormalSessionItem[]>([])
const abnormalOpen = ref(false)

async function promptAbnormalSessions(): Promise<void> {
  if (!settings.startupSessionPickerEnabled) return
  // 记录收成最终态（幂等；侧栏也调，谁先挂载谁生效）
  reconcileOnStart()
  const failures = failedRunRecords()
  // 标题 / cwd 来自会话列表：冷启动时扫描可能还没回来，等它 settle 再列。
  // 拿不到列表就不弹——没有 cwd 的会话起不来，弹了只会让人点出一个错误。
  await tasksStore.loadTasks(true).catch(() => undefined)
  const deadline = Date.now() + 5000
  while (!tasksStore.tasks.length && (tasksStore.loading || tasksStore.refreshing) && Date.now() < deadline) {
    await new Promise((resolve) => window.setTimeout(resolve, 120))
  }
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
 * 逐个打开勾选的会话：异常会话恢复后各发一条「继续」接着跑，普通会话只打开、不发消息。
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
      // 只有异常会话发「继续」接着跑；普通会话只是打开，发消息会打断用户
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

function closeTask(taskId: string) {
  const task = openTasks.value.find((item) => item.taskId === taskId)
  if (task) {
    // 主动关闭标签 = 一并结束后台进程（释放内存）；会话记录保留，可从侧栏再次恢复
    killTaskSession(taskId)
    // 该会话名下开的终端整批回收：终端跟会话绑定，会话关了终端不该继续跑
    // （关 tab 走 TerminalView 卸载 → stopPty，Rust 侧 Job 连根终止，dev server
    // 之类的后代一并带走）。终端里想保长任务的用户会在关闭前看到面板还在，自行取舍。
    const closedTerminals = terminalStore.terminateOwner(taskId)
    if (closedTerminals.length > 0) {
      toast(t('omp.terminalClosedWithSession', { n: closedTerminals.length }), { type: 'info' })
    }
    // 已关会话的未发送草稿一并作废（ ComposerBar 卸载保存会因 dispose 跳过，
    // 这里兜住关闭后台会话的情况，防快照泄漏与恢复时串稿）。快照键是 tabId。
    discardComposerState(composerStateKey(task.tabId))
    discardSessionUi(task.tabId)
    // 临时提示词同批回收：会话已关，「仅本次有效」的条目不该留在 sessionStorage 里
    discardTempPrompts(task.tabId)
    // 待发送队列的存档桶一并丢弃：会话已关，留着就是永不回收的孤儿条目
    useOmpQueueStore().discardScope(task.taskId)
    // 完成通知的记账同样按 tabId 存：不清理的话 Map 会随开过的会话数无限增长
    // （与上面几处同类孤儿状态同点回收）
    notifiedBackgroundAgents.delete(task.tabId)
    backgroundRunningSnapshot.delete(task.tabId)
    // 计划联动的档位记录同批回收：会话已关，防 tabId 复用串档
    planLinkPrevMode.delete(task.tabId)
    planLinkSwitching.delete(task.tabId)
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
    // 闸门记账同批回收：会话已关（overlay 随进程消失），留着会让下次同 tabId
    // 复用时误判「闸门已关」而跳过下发
    planGateOpen.delete(task.tabId)
    planSaved.delete(task.tabId)
    openTasks.value = openTasks.value.filter((item) => item.taskId !== taskId)
    if (activeTaskId.value === taskId) {
      // 显式跳到欢迎态（task=new），否则 onActivated 的「恢复最近会话」会把刚关的任务又拉回来
      void router.push({ path: '/workbench', query: { task: 'new' } })
    }
  }
}

/* ---------- 文件拖入（图片 → 多模态；其余 → 附件） ---------- */

/** 拖拽悬停提示：Tauri 原生 drag-drop 事件驱动；浏览器预览走 HTML5 事件回退 */
const dragOver = ref(false)
let unlistenDragDrop: (() => void) | null = null
let unlistenMirror: (() => void) | null = null

/**
 * 拖入路径分流：图片进图片通道（走 `prompt.images` 的真多模态），其余进附件清单。
 * 会话态转交 ComposerBar，欢迎态直接进共享 extras。
 *
 * 分流是必须的：此前无论拖什么都只进附件，模型收到的是一行文件路径文本、
 * 得自己再去读文件 —— 于是「模型配了图像识别」却始终没有图像真正进对话。
 */
async function addDroppedPaths(paths: string[]): Promise<void> {
  const composer = composerRef.value
  const added = composer
    ? await composer.addDroppedPathsSplit(paths)
    : await extras.addDroppedPathsSplit(paths)
  if (added.images > 0) toast(t('omp.imageAttached', { n: added.images }), { type: 'success' })
  if (added.files > 0) toast(t('omp.attachmentsAdded', { n: added.files }), { type: 'success' })
}

/** 浏览器预览回退：Tauri 的 dragDropEnabled 会拦截 HTML5 drop，此分支只在浏览器生效 */
function onHtmlDragOver(event: DragEvent): void {
  if (isTauriRuntime()) return
  event.preventDefault()
  dragOver.value = true
}

async function onHtmlDrop(event: DragEvent): Promise<void> {
  if (isTauriRuntime()) return
  event.preventDefault()
  dragOver.value = false
  // 浏览器拿不到文件绝对路径，仅支持图片（base64 多模态）
  const files = Array.from(event.dataTransfer?.files ?? []).filter((file) => file.type.startsWith('image/'))
  const added = await extras.addImageFiles(files)
  if (added > 0) toast(t('omp.imageAttached', { n: added }), { type: 'success' })
}

onMounted(async () => {
  // 侧栏项目组头「文件树」按钮：副窗口只活在会话态，判定与提示都在这里做
  // （见 onOpenFileTree）。挂 window 而不是 prop：侧栏与工作台是兄弟组件，
  // 且按钮的目标 tabId 只有会话态才存在。
  window.addEventListener(FILE_TREE_OPEN_EVENT, onOpenFileTree)
  window.addEventListener(FILE_PREVIEW_OPEN_EVENT, onOpenFilePreview)
  // 文件预览「变更」页 → 打开 Git 面板（见 onOpenGitPanel）
  window.addEventListener(GIT_PANEL_OPEN_EVENT, onOpenGitPanel)
  // 欢迎页模型候选按声明清单过滤，models.yml 需要先读进来
  void settings.ensureProviders()
  void tasksStore.loadTasks()
  // 启动提示：挑这次要打开的会话（异常会话 + 最近会话；不落 keep-alive 失活再激活，
  // 只在首次挂载问一次；用户关掉后本进程内不再打扰）
  void promptAbnormalSessions()
  // 欢迎态 `/` 补全的技能兜底：拉一次能力清单（幂等，失败静默，会话建立后以上报为准）
  void loadSkillCommands(settings.activeWorkspace || undefined)
  // 空闲自动压缩评估循环（设置里默认关闭，开启后对本页全部在册会话生效）
  // 工作台是 keep-alive 缓存路由：离开只触发失活不卸载，所以循环的
  // 停/起必须挂 onDeactivated / onActivated，挂在 onBeforeUnmount 上等于不起作用。
  startAutoCompact()

  // 远程镜像会话（手机/浏览器端经命令代理起的会话）：桌面只补一条侧栏可见的
  // 条目，不切路由、不抢焦点——桌面用户可能正在别的会话干活。条目点开即同步
  // （注册表里已是 live 会话，路由 watcher 走 openTasks 命中复用，不会 resume）。
  unlistenMirror = await listenChannel(REMOTE_SESSION_STARTED_EVENT, (payload) => {
    const tabId = String(payload.tabId ?? '')
    const taskId = String(payload.taskId ?? '') || tabId
    if (!tabId) return
    if (openTasks.value.some((task) => task.tabId === tabId)) return
    openTasks.value.push({
      taskId,
      tabId,
      title: String(payload.title ?? '') || t('omp.unnamedSession'),
      workspace: String(payload.workspace ?? ''),
      ready: true,
      pendingTitle: false,
      // 标题槽为空（omp 在 rpc 模式下不写标题）：等用户在本会话发第一条消息补命名
      pendingUnnamedTitle: true,
    })
  })

  // Tauri 原生文件拖入：整个工作台作为投放区
  if (isTauriRuntime()) {
    try {
      const { getCurrentWebview } = await import('@tauri-apps/api/webview')
      unlistenDragDrop = await getCurrentWebview().onDragDropEvent((event) => {
        const payload = event.payload
        if (payload.type === 'enter' || payload.type === 'over') {
          dragOver.value = true
        } else if (payload.type === 'leave') {
          dragOver.value = false
        } else if (payload.type === 'drop') {
          dragOver.value = false
          if (payload.paths.length) void addDroppedPaths(payload.paths)
        }
      })
    } catch {
      // 拖拽事件不可用（低版本运行时）：静默降级
    }
  }
})

onBeforeUnmount(() => {
  window.removeEventListener(FILE_TREE_OPEN_EVENT, onOpenFileTree)
  window.removeEventListener(FILE_PREVIEW_OPEN_EVENT, onOpenFilePreview)
  window.removeEventListener(GIT_PANEL_OPEN_EVENT, onOpenGitPanel)
  unlistenDragDrop?.()
  unlistenDragDrop = null
  unlistenMirror?.()
  unlistenMirror = null
  // 卸载兜底（正常路径是下面的 onDeactivated）
  stopAutoCompact()
  stopMcpPendingTimer()
})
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
        :current-path="currentProjectPath"
        placement="bottom-start"
        @select="switchProject"
        @create="onCreateProject"
      >
        <button type="button" class="project-picker" :title="currentProjectTitle">
          <ProjectTypeBadge v-if="currentProjectPath" :type="currentProjectType" />
          <MyIcon :name="currentProjectPath ? 'Folder' : 'FolderAdd'" class="project-picker-icon" />
          <span class="project-picker-name">{{ currentProjectName }}</span>
          <MyIcon name="ChevronDown" class="project-picker-arrow" />
        </button>
      </ProjectMenu>
      <button
        v-else
        type="button"
        class="project-picker is-locked"
        :title="`${currentProjectTitle} · ${t('omp.gitBranchLockedHint')}`"
      >
        <ProjectTypeBadge v-if="currentProjectPath" :type="currentProjectType" />
        <MyIcon :name="currentProjectPath ? 'Folder' : 'FolderAdd'" class="project-picker-icon" />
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
        <button type="button" class="project-tool-btn" :title="t('omp.openWith')">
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
          :disabled="!currentProjectPath"
          @click="openGitPanelSurface"
        >
          <MyIcon name="Share" />
        </button>
      </MyTooltip>

      <!-- 底部终端面板开关：按钮常驻（它的职责是开关面板），PTY 活着时叠一个运行态点 -->
      <MyTooltip
        :content="terminalStore.runningCount > 0 ? t('omp.terminalRunning') : t('omp.terminal')"
        placement="bottom"
      >
        <button
          type="button"
          class="project-tool-btn"
          :class="{ active: terminalStore.open, 'is-running': terminalStore.runningCount > 0 }"
          @click="toggleTerminal"
        >
          <MyIcon name="Terminal" />
          <span
            v-if="terminalStore.runningCount > 0"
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
        v-model="workflowCenterOpen"
        :workspace="currentProjectPath"
        :session-tab-id="activeSession?.tabId"
      />

    <!-- 会话态：头部已并入消息流状态条（会话名称交互 + 详情面板），不再单独占一行 -->
    <template v-if="activeTask && activeSession">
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
            :live-mcp-reload="mcpLiveReload"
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
            @toggle-session-mcp="onToggleSessionMcp"
            @status-bar-height="statusBarHeightPx = $event"
          />
            <!-- 任务面板概览仍在右上角浮着（原位不动）：只收计数与清单，详情进右侧窗口 -->
            <div class="session-hud-rail">
              <TaskHudPanel
                :tab-id="activeSession.tabId"
                :phases="activeSession.state.todos"
                :tools="hudTools"
                :subagents="activeSession.state.subagents"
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
              :ready="activeTask.ready"
              :menu-ceiling="projectBarEl"
              :pending-sequence="pendingSequence"
              :rule-count="attachedRuleCount"
              :my-terminal-running="myTerminalRunning"
              :on-before-send="approvePlanByTyping"
              @sent="onComposerSent"
              @open-memories="sessionUi.memoriesOpen = true"
              @manage-models="openModelSettings"
              @open-terminal="openMyTerminal"
              @save-flow="onSaveFlow"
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
            v-if="sessionUi.sideTab"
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
          <!-- 右侧详情窗口（子智能体 / 终端 两 tab）：两者全关时不渲染。
               侧问不在这儿——它是往会话发消息的写操作，已改为居中对话框
               （见下方 MyDialog）；两个窗口同时操作同一个会话更难排查。 -->
          <TaskSidePanel
            v-if="sessionUi.sideTab"
            :tab-id="activeSession.tabId"
            :agents="hudAgents"
            :runs="hudRuns"
            :detached="activeSession.state.subagents"
            :session="activeSession"
            :workspace="activeTask.workspace"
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
        v-model="sessionUi.memoriesOpen"
        :session-id="activeTask.taskId"
        :project-path="activeTask.workspace"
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
      <div class="welcome">
        <h1 class="welcome-greeting">{{ greeting }}</h1>

        <QuickPromptBar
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
            <ProjectMenu
              :options="projectOptions"
              :current-path="currentProjectPath"
              placement="top-start"
              @select="switchProject"
              @create="onCreateProject"
            >
              <button type="button" class="workspace-chip" :title="currentProjectTitle">
                <MyIcon name="FolderOpened" />
                <span class="workspace-chip-name">{{ currentProjectName }}</span>
                <MyIcon name="ChevronDown" class="workspace-chip-arrow" />
              </button>
            </ProjectMenu>

            <!-- 新建任务的分支与隔离：分支决定会话从哪起步，worktree 决定是否
                 另开一份工作树。开关不持久化，每次进入新建任务都回到关闭。 -->
            <GitBranchPicker
              v-model="newSessionBranch"
              :workspace="currentProjectPath"
              :prompt-text="welcomeDraft"
              @manage="openGitPanelSurface"
            />

            <span class="welcome-project-flex" />

            <MyTooltip :content="t('omp.newSessionWorktreeHint')" placement="top">
              <span class="worktree-switch">
                <MyIcon name="CopyDocument" class="worktree-switch-icon" />
                <span class="worktree-switch-label">{{ t('omp.newSessionWorktreeLabel') }}</span>
                <MyToggle v-model="newSessionWorktree" :aria-label="t('omp.newSessionWorktreeLabel')" />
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
              <button type="button" class="attach-remove" @click="extras.removeAttachment(index)">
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
                @click="openWelcomeImagePreview(index)"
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
            @close="welcomePreviewOpen = false"
          />

          <ComposerTextarea
            ref="welcomeInputRef"
            v-model="welcomeDraft"
            class="welcome-input"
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
            @paste="extras.handlePaste"
          />

          <div
            ref="welcomeFooterRef"
            class="welcome-composer-footer"
            :class="{ 'is-collapsed': welcomeCollapsed }"
          >
            <MyTooltip :content="t('omp.attachFiles')" placement="top">
              <button type="button" class="footer-tool-btn" :disabled="extras.optimizing.value" @click="extras.attach">
                <MyIcon name="Plus" />
              </button>
            </MyTooltip>

            <!-- 对话模式（ZCode 四档）：与会话内输入栏同一套富下拉 -->
            <MyTooltip :content="welcomeModeMeta ? t(welcomeModeMeta.tipKey) : ''" :disabled="!welcomeModeMeta" placement="top">
              <MyDropdown
                :items="welcomeModeMenuItems as unknown as MyDropdownItem[]"
                trigger="click"
                placement="top-start"
                @command="onWelcomeModeCommand"
              >
                <button type="button" class="footer-tool-btn mode-btn">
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
            <MyTooltip :content="t('omp.personaSwitchTip')" placement="top">
              <PersonaChip :on-manage="openPersonaSettings" />
            </MyTooltip>

            <!-- 次要簇（优化提示词 / 还原 / 会话记忆）：底栏恒为一行，放不下时整组
                 收进行尾「更多」，与会话输入栏同一套判定（见 use-collapsible-row） -->
            <span v-if="!welcomeCollapsed" ref="welcomeSecondaryRef" class="welcome-secondary">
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
                <button type="button" class="footer-tool-btn accent" @click="restoreWelcomeDraft">
                  <MyIcon name="RefreshLeft" />
                </button>
              </MyTooltip>

              <!-- 会话记忆（欢迎页入口）：预选给接下来新建的会话，首个进程就带着它起来 -->
              <MyTooltip :content="t('omp.sessionRulePanelTitle')" placement="top">
                <button type="button" class="footer-tool-btn welcome-memory-btn" :class="{ accent: pendingRuleCount > 0 }" @click="sessionUi.memoriesOpen = true">
                  <MyIcon name="Collection" />
                  <span v-if="pendingRuleCount > 0" class="welcome-memory-count">{{ pendingRuleCount }}</span>
                </button>
              </MyTooltip>
            </span>
            <ComposerMore
              v-else
              :items="welcomeMoreItems"
              :label="t('omp.composerMore')"
              @action="onWelcomeMoreAction"
            />

            <span class="welcome-flex" />

            <!-- 模型 + 思考：合并成一只参数胶囊（与会话输入栏同构） -->
            <span class="welcome-params">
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

              <div v-if="welcomeThinkingOptions.length" class="welcome-level-select">
                <MySelect
                  v-model="welcomeThinkingValue"
                  :options="welcomeThinkingOptions"
                  size="small"
                  :filterable="false"
                  :clearable="false"
                  :placeholder="t('omp.thinking')"
                />
              </div>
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
        />
      </div>
    </template>
    </div>

    <!-- 底部内嵌终端：常挂（v-show 开关）。关面板只收起，非活动 tab 的 PTY 与
         xterm 滚动缓冲全部保留，重开原样恢复多终端。cwd 是「+」新建时的默认目录，
         已开的 tab 目录定格在自己的记录里。 -->
    <TerminalDock v-show="terminalStore.open" :cwd="currentProjectPath" :owner-key="terminalOwnerKey" />

    <!-- 文件拖入投放提示：Tauri drag-drop / 浏览器 dragover 触发 -->
    <div v-if="dragOver" class="drop-overlay" aria-hidden="true">
      <MyIcon name="Plus" />
      <span>{{ t('omp.dropToAttach') }}</span>
    </div>

    <!-- 会话统计：当前项目的上下文 token 汇总（顶部项目名旁按钮） -->
    <SessionStatsDialog v-model="statsOpen" :project-path="currentProjectPath" :project-name="currentProjectName" />

    <!-- 启动时的「打开哪个会话？」：勾选要打开的会话，确认后逐个打开；
         异常会话（上次未正常结束）恢复后各发一条「继续」接着跑，普通会话只打开 -->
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

  &:hover:not(:disabled) {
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
  color: #fff;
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

  .project-tool-btn {
    justify-content: center;
    min-width: 36px;
    height: 36px;
  }

  /* flex-shrink: 0 必需：顶排八个控件合计已接近可用宽度，默认的收缩会把
     「新建任务」从 36px 压到 27px（实测），比它本该有的触控目标还小。 */
  .project-action {
    flex-shrink: 0;
    width: 36px;
    height: 36px;
  }
}
</style>
