<script setup lang="ts">
/**
 * 会话输入栏：待提交队列 + 图片/附件 + 对话模式 + 提示词优化 + 模型/思考等级/排队模式/极速开关。
 *
 * - 队列：流式输出中回车不再丢消息，先排进本地队列（可拖动排序 / 编辑 / 立即执行 / 删除），
 *   回合结束后按顺序自动发送；Ctrl+Enter 直接打断当前回合发送（omp abort_and_prompt）。
 * - 图片：粘贴或选择后压缩成 base64，随 prompt 的 images 字段下发（多模态）。
 * - 斜杠命令走 omp 原生解析（原样下发，不加模式前缀）：输入 / 弹出补全（Tab/Enter 接受、Esc 关闭），
 *   菜单按来源分组（内置 / 技能 / MCP 提示词 / 扩展 / 自定义 / 项目文件）。
 * - 模型与思考等级的修改即时下发到 omp（set_model / set_thinking_level）。
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, useTemplateRef, watch } from 'vue'
import { useLocale } from '@/composables/useLocale'
import {
  MyButton,
  MyDraggableList,
  MyCommandPalette,
  MyDropdown,
  MyIcon,
  MySelect,
  MyToggle,
  MyTooltip,
  confirmDialog,
  promptDialog,
  toast,
  isImeKeyEvent,
} from '@/components/MyUI'
import type { CommandItem, MyDropdownItem, SelectOption } from '@/components/MyUI'
import { useOmpSettingsStore } from '@/stores/modules/omp-settings'
import { toOmpImages, useOmpQueueStore } from '@/stores/modules/omp-queue'
import type { QueuedMessage } from '@/stores/modules/omp-queue'
import { compactIfModelOverflow } from '@/services/omp/context-guard'
import { logError, logInfo } from '@/services/logger'
import { defaultLevelOf, carryThinkingLevelAfterSwitch, leanThinkingSwitchOf, type LeanThinkingSwitch } from '@/services/omp/thinking-levels'
import { filterDeclaredModels, filterDisabledModels, mergeDeclaredMissing } from '@/config/ompProviders'
import { catalogToModelInfos } from '@/services/omp/model-catalog'
import { supportsFastMode } from '@/services/omp/fast-mode'
import {
  CHAT_MODE_APPROVAL_TIER,
  CHAT_MODE_DOT_COLORS,
  CHAT_MODE_META,
  CHAT_MODES,
  normalizeChatMode,
  type OmpChatMode,
} from '@/config/ompPrompts'
import { parsePromptSequence } from '@/utils/prompt-sequence'
import { QueueConsolidationError, mergedQueueText, type ConsolidationGroup } from '@/utils/queue-consolidation'
import { QueueBtwBusyError, consolidateQueueTasks, consolidateQueueTasksViaBtw } from '@/services/omp/queue-consolidator'
import { isUnknownCommandError } from '@/services/omp/rpc-client'
import { isTauriRuntime } from '@/api/omp/bridge'
import { insertDictationText } from '@/services/omp/dictation'
import { useDictation } from './use-dictation'
import { OneshotError } from '@/services/omp/oneshot'
import { fallbackSlashCommands } from '@/services/omp/skill-commands'
import { useNow } from '@/composables/useNow'
import { currentTurnTools, summarizeTools, workflowAgentRuns } from './task-hud'
import { useSticky } from '@/composables/useSticky'
import { useViewActive } from '@/composables/useViewActive'
import { formatDurationLong } from '@/services/omp/turn-stats'
import type { OmpSession, StreamBehavior } from '@/services/omp/rpc-client'
import { hasLiveWork, isSessionBusy } from '@/services/omp/session-registry'
import AppImageViewer from '@/components/AppImageViewer.vue'
import SlashCommandMenu from './SlashCommandMenu.vue'
import ComposerTextarea from './ComposerTextarea.vue'
import FileMentionMenu from './FileMentionMenu.vue'
import SessionChangesPill from './SessionChangesPill.vue'
import { fileMentionListboxId, fileMentionOptionId, useFileMentions } from './use-file-mentions'
import QueueEditDialog from './QueueEditDialog.vue'
import QueueConsolidationDialog from './QueueConsolidationDialog.vue'
import ModelPicker from './ModelPicker.vue'
import ComposerMore from './ComposerMore.vue'
import type { ComposerMoreItem } from './composer-more'
import { useCollapsibleRow } from './use-collapsible-row'
import GoalChip from './GoalChip.vue'
import LoopChip from './LoopChip.vue'
import {
  clearSubmittedComposerState,
  composerStateKey,
  saveComposerState,
  takeComposerState,
  useComposerExtras,
  type ComposerStateSnapshot,
} from './composer-extras'
import { slashCommandListboxId, slashCommandOptionId, useSlashCommands } from './use-slash-commands'
import { buildDropText, INSERT_DRAFT_EVENT, insertDraftText, type DraftDropPayload } from './use-text-drag'
import type { RemoteFileScope } from '@/services/omp/remote-dev'
import {
  exitPromptHistory,
  pushPromptHistory,
  resetPromptHistoryCursor,
  seedPromptHistory,
  stepPromptHistory,
  stripInjectedPrompt,
  usePromptHistoryList,
} from './prompt-history'


const props = defineProps<{
  session: OmpSession | null
  taskId?: string
  /** 远端会话的文件域；有值时 @ 搜索只查服务器。 */
  remoteScope?: RemoteFileScope
  /** 工作台共享的会话变更统计；胶囊与副窗口读同一份结果。 */
  sessionChanges?: import('../composables/use-session-changes').SessionChangesView
  ready?: boolean
  /** 会话级精简模式：切模型时保持归一化中档，不拉满最高档 */
  lean?: boolean
  /** 斜杠命令面板的高度天花板（会话态传顶部项目行），透传给 SlashCommandMenu */
  menuCeiling?: HTMLElement | null
  /**
   * 挂载时排进待提交队列的提示词分段（欢迎页选中多段提示词、首条消息建会话后，
   * 由宿主随新会话一起传进来；队列归属在本组件的 ensureScope 之后才写入，不会被清掉）。
   */
  pendingSequence?: string[]
  /**
   * 本会话挂载的规则条数：控制条上「会话规则」按钮的角标（0 条不显示角标）。
   * 入口原本挂在消息流状态条上，与优化提示词这类「对当前输入动手」的操作隔着一整个消息区；
   * 挪到输入框旁边后，两者同属「这轮要怎么发出去」的一组。
   */
  ruleCount?: number
  /**
   * 我自己打开的终端（PTY）里正在运行的数量（按当前归属算：会话态 = 本会话，
   * 欢迎态 = 当前项目）。与 liveRunCounts.terminal 分开：那是 agent 本轮跑的
   * bash 命令数，这是用户手动开的终端，混在一个数字里对不上任何一边。
   */
  myTerminalRunning?: number
  /**
   * 发送前的宿主钩子：返回 true 表示「本条是批准待确认的计划」，宿主已把会话
   * 档位恢复成执行档（`restorePlanMode`），本组件据此改用执行档指令拼装
   * （`planApproval`）——plan 档指令写着「在此之前不要创建、修改或删除任何
   * 文件」，与执行意图直接矛盾。
   *
   * 为什么必须由宿主做：恢复档位要动 `planLinkPrevMode` / overlay 写锁这些
   * 属于工作台的状态，输入框不该知道它们的存在。异步是因为恢复要写 overlay。
   */
  onBeforeSend?: (text: string) => Promise<boolean> | boolean
  /** 应用本会话费用上限（undefined = 不限制）；由宿主重开会话使其生效 */
  onApplyMaxCost?: (value: number | undefined) => Promise<boolean>
}>()

interface ComposerSendContext {
  taskId: string
  sessionId: string
  generation: number
  session: OmpSession
}

/** 发送成功（会话名自动生成等宿主逻辑需要拿到原始正文）；open-agent：打开子智能体详情；manage-models：去设置页模型管理 */
const emit = defineEmits<{
  sent: [text: string, context?: ComposerSendContext]
  /** 打开「会话规则」面板（原先由消息流状态条上的按钮触发，现挪到输入框控制条） */
  'open-memories': []
  'manage-models': []
  /** 展开底部终端面板（「我的终端」计数芯片；面板已开着则由宿主聚焦） */
  'open-terminal': []
  'open-session-changes': []
  'open-session-change': [root: string, path: string]
  /** 把当前会话存成流程（宿主打开流程库并预填编辑器） */
  'save-flow': []
}>()
const { t, locale } = useLocale()

/**
 * 运行指示的粘性窗口：轮内两次工具调用之间 turnRunning 会瞬间翻假，
 * 5 秒内恢复就不断表（与 TranscriptPane 的 LIVE_TURN_HOLD_MS 同值同义）。
 */
const TURN_HOLD_MS = 5_000

const settings = useOmpSettingsStore()
const queue = useOmpQueueStore()
const extras = useComposerExtras()
/** 远端会话的模型与协议属于服务器；本机偏好、指令与文件路径不跨域生效。 */
const remoteSession = computed(() => !!props.session?.remoteHostId || props.session?.backend === 'hermes')

const draft = ref('')

/* ---------- 语音听写（omp 采麦克风，识别文本只落草稿） ---------- */

/**
 * 只在桌面端的本地 omp 会话上出现：omp 采的是它所在机器的麦克风，远程端 / SSH 远端
 * 会话上开听写，录到的是另一台设备的声音。
 */
const dictationAvailable = computed(() => !remoteSession.value && props.session?.backend === 'omp' && isTauriRuntime())
const dictation = useDictation({
  session: () => props.session,
  applyText: (text) => {
    const at = Math.min(Math.max(0, cursorPos.value ?? draft.value.length), draft.value.length)
    const next = insertDictationText(draft.value, at, text)
    draft.value = next.draft
    cursorPos.value = next.caret
    void nextTick(() => {
      inputRef.value?.focus()
      inputRef.value?.setCaret(next.caret)
    })
  },
})
const dictationPreparing = computed(() => dictation.state.value.phase === 'starting')
const dictationTip = computed(() => {
  if (dictationPreparing.value) return dictation.preparingText.value
  return dictation.active.value ? t('omp.dictationStop') : t('omp.dictationStart')
})
/** 录制中才显示电平条（dictation_levels 帧只在 recording 期间下发） */
const dictationRecording = computed(() => dictation.state.value.phase === 'recording')
/** 电平条高度比例：留 15% 底高，静音时也看得见一条细线 */
const dictationLevelScale = computed(() => 0.15 + 0.85 * (dictation.state.value.level ?? 0))

/* ---------- prompt 历史（↑/↓ 召回，Ctrl+↑ 选择器） ---------- */

const historyPickerOpen = ref(false)
/** 上限内的历史，倒序（最新的在前）。过滤与键盘导航交给 MyCommandPalette——
 *  与 Ctrl+K 全局搜索同一套交互，不为同一个动作另造一个弹窗。 */
const promptHistoryEntries = usePromptHistoryList(
  () => props.session?.tabId,
  () => settings.promptHistoryLimit,
)
const historyItems = computed<CommandItem[]>(() =>
  promptHistoryEntries.value.map((text, index) => ({
    id: `p${index}`,
    label: text.length > 120 ? `${text.slice(0, 120)}…` : text,
    run: () => applyHistoryPick(text),
  })),
)
const sending = ref(false)

/* ---------- 历史会话回填：打开历史会话后 ↑ 要能召回它自己的提问 ---------- */

/**
 * GUI 拼进正文的段落（模式指令）候选文本：与 `buildMessage` 用的是同一批 i18n 词条。
 * 回填历史提问时按它们剥掉前缀，否则 ↑ 召回的是「【完全访问】以下为对话模式设定…」。
 */
const injectedDirectiveTexts = computed(() => {
  const modes = Object.keys(CHAT_MODE_META) as OmpChatMode[]
  return [
    ...modes.map((mode) => t(CHAT_MODE_META[mode].labelKey)),
    ...modes.map((mode) => t('omp.smartPlanDirective', { mode: t(CHAT_MODE_META[mode].labelKey) })),
    t('omp.modePlanDirective'),
    t('omp.modeConfirmDirective'),
    t('omp.modeFullDirective'),
    t('omp.modeEditDirective'),
  ]
})

/** 已回填过的会话对象：每个会话只回填一次（WeakSet 随会话对象回收，不积内存） */
const seededHistorySessions = new WeakSet<object>()

/**
 * 会话消息首次就位时，把这个会话已有的用户提问回填进 ↑/↓ 历史。
 *
 * 打开历史会话（--resume）会铸新 tabId，而 prompt 历史只存在内存 Map 里——
 * 不回填的话，用户在恢复的会话里按 ↑ 永远没有反应。只认 role=user 的消息，
 * 并用 `stripInjectedPrompt` 剥掉模式指令与附件清单，召回的是当初打的正文。
 */
watch(
  () => [props.session, props.session?.state.messages?.length ?? 0] as const,
  ([session, count]) => {
    if (!session || !count) return
    if (seededHistorySessions.has(session)) return
    seededHistorySessions.add(session)
    const directives = injectedDirectiveTexts.value
    const attachLabel = t('omp.attachLabel')
    const prompts: string[] = []
    for (const message of session.state.messages ?? []) {
      if (message.role !== 'user') continue
      const text = stripInjectedPrompt(message.text, directives, attachLabel)
      if (text) prompts.push(text)
    }
    seedPromptHistory(session.tabId, prompts)
  },
  { immediate: true },
)

/** 组件是否还挂着：发送成功时要靠它区分「清理当前输入框」还是「回写会话快照」 */
let alive = true
/** 停止（撤回队列 + 打断）进行中：连点会重复回填同一批撤回文本 */
const stopping = ref(false)
const inputRef = ref<InstanceType<typeof ComposerTextarea> | null>(null)
/**
 * 输入框光标位置（textarea.selectionStart）。斜杠补全以光标为锚点，
 * 所以每次按键/点击/选择都要同步；null = 尚未拿到（composable 按末尾处理）。
 */
const cursorPos = ref<number | null>(null)
/** 编辑中的队列项正文（不含模式指令与附件清单）：对话框打开期间由它持有。
 *  声明在顶部：切会话的同步 watch（immediate）里会清它，放后段会踩 TDZ */
const editBody = ref('')
/** 编辑对话框是否打开 */
const queueEditOpen = ref(false)
const queueMerging = ref(false)
const queueMergeOpen = ref(false)
const queueMergeGroups = ref<ConsolidationGroup[]>([])
const queueMergeSnapshot = ref<QueuedMessage[]>([])
const queueMergeRevision = ref(0)
const queueMergeController = ref<AbortController | null>(null)
/** 只有本地 omp 会话能读取当前项目；远端与浏览器预览不提供整合。 */
const queueMergeAvailable = computed(() => !!props.session && !remoteSession.value && !props.session?.isDisposed)

const streaming = computed(() => props.session?.state.status.streaming ?? false)
const sessionReady = computed(() => props.ready ?? true)
/**
 * 模型候选按 models.yml 声明清单收紧（omp 会把内置目录其余模型同名追加进来，
 * 模型管理里只配 2 个智谱模型时选择器会多出十几个没人要的）。providers 异步
 * 加载，就位后本 computed 自动重算。
 *
 * 会话上报的清单（get_available_models）要等 omp 子进程握手后才到——新建/恢复会话
 * 的头几秒里它是空的，此时**回落应用启动预热好的目录快照**：同一条选择器不该因为
 * 「进程刚起」就变成空列表。会话清单就位后自动切回（它是权威，含运行时鉴权结论）。
 *
 * 收紧后再把「声明了但 omp 还没上报」的模型并进去：模型管理保存供应商只落盘
 * models.yml，在跑的 omp 不重读该文件（实测探针），不补齐的话新模型要重启才可见。
 *
 * 最后剔除被禁用的供应商（模型管理里的启用开关）：禁用后各选择界面都查不到它。
 */
const models = computed(() => {
  if (remoteSession.value) return props.session?.state.models ?? []
  const sessionModels = filterDeclaredModels(props.session?.state.models ?? [], settings.providers)
  const base =
    sessionModels.length > 0
      ? sessionModels
      : filterDeclaredModels(catalogToModelInfos(settings.modelCatalog), settings.providers)
  const merged = mergeDeclaredMissing(base, settings.providers, (seed) => ({
    id: seed.id,
    provider: seed.provider,
    name: seed.name,
    input: ['text'],
  }))
  return filterDisabledModels(merged, settings.disabledProviders)
})
/** 清单仍在加载：无候选且目录拉取在途（仅冷启动窗口内为真，拉完仍空就是真的空） */
const modelsLoading = computed(() => !remoteSession.value && models.value.length === 0 && settings.modelCatalogLoading)
/**
 * 「不能直发、只能排队」的忙态：本地有在途操作（优化提示词 / 发送在途 / 出队在途）。
 *
 * 刻意**不含** `awaitingResponse`：那不是本地锁，而是 omp 侧「prompt 已发出、等首个
 * 回应帧」的窗口。这段窗口里模型往往一个字都还没吐（用户报的正是这个），把草稿
 * 弹回去等于让用户在回合刚开始、看到任何输出之前就无法再输入。
 */
const busy = computed(() => optimizing.value || sending.value)

/**
 * 「这一轮已经起来了」：正在流式输出，或已发出 prompt 但首个回应帧未到。
 *
 * 两者都要——回合起始的空窗期（awaitingResponse）里用户看到的界面与流式中毫无区别，
 * 此时回车就该排队；只认 streaming 会在那段窗口里把消息并发直发出去，和正在
 * 起步的回合抢同一个回合槽。真正的排队出口在 awaitTurnEnd：出队 watcher 盯着
 * streaming 与 awaitingResponse 两项，首个回应帧到达（awaitingResponse 转 false）
 * 就会把队首发出去。
 */
const turnInFlight = computed(
  () =>
    (props.session?.state.status.streaming ?? false) ||
    (props.session?.state.status.awaitingResponse ?? false),
)
/** omp 自身队列长度（用 steer/followUp 直发时 omp 侧排队） */
const sessionQueued = computed(() => props.session?.state.status.queuedMessageCount ?? 0)

/**
 * omp 原生队列的只读条目（steering 排前、followUp 随后，与引擎的出队顺序一致）。
 *
 * `liveSteered` 是「已经插进流里的引导条数」：它们属于本轮、下一轮就不再出现，
 * 标出来免得用户以为还有那么多条没跑。
 */
const nativeQueueRows = computed(() => {
  const native = props.session?.state.status.nativeQueue
  if (!native) return []
  const clip = (text: string) => (text.length > 120 ? `${text.slice(0, 120)}…` : text)
  const steering = native.steering.map((text, index) => ({
    kind: 'steering' as const,
    text: clip(text),
    live: index < native.liveSteered,
  }))
  const followUp = native.followUp.map((text: string) => ({ kind: 'followUp' as const, text: clip(text), live: false }))
  return [...steering, ...followUp]
})

/**
 * 目标管理对话框开关。
 * 无目标时由控件行的目标按钮打开（新建），有目标时点芯片打开（管理）。
 * 挂在 ComposerBar 而不是芯片内部：芯片只在有目标时渲染，拿不到「无目标时新建」的入口。
 */
const goalOpen = ref(false)

/**
 * 供应商 id → 展示名：传给 ModelPicker 让级联一级 / 触发按钮用同一个名字。
 * 数据来自 store 的统一映射（models.yml 的 alias），自定义没覆盖的（内置 omp）
 * 由 ModelPicker 按品牌名兜底——不再一处别名一处 id。
 */
const providerAliases = computed<Record<string, string>>(() => settings.providerAliasMap)

/** 供应商展示顺序：模型管理页拖拽排好的清单原样传给选择器，分组序保持一致 */
const providerOrderList = computed(() => settings.providerOrder)

/**
 * 对话模式（ZCode 四档）：会话级——只改本会话，全局默认在设置页/欢迎页调整。
 *
 * 一个选择器同时决定两个维度：提示词（指令前缀）与引擎级审批档位
 * （CHAT_MODE_APPROVAL_TIER）。后者在会话运行中直接改 overlay 文件即时生效，
 * 不必重启会话——所以这里没有任何「重启中」的中间态。
 */
const chatModeValue = computed({
  get: () => normalizeChatMode(props.session?.chatMode ?? settings.chatMode),
  set: (value: OmpChatMode) => {
    if (props.session) {
      props.session.chatMode = value
      void props.session.switchApprovalTier(CHAT_MODE_APPROVAL_TIER[value])
    } else {
      settings.chatMode = value
    }
  },
})

/**
 * 会话模式的**本地镜像**：切换后立刻更新。
 *
 * `props.session.chatMode` 是不是响应式取决于会话对象本身——真实 OmpSession 用
 * ref 存（响应式），但会话对象一旦来自非响应式来源（快照、mock、跨窗口
 * 结构化克隆），computed 就不会重算，按钮上的档位名会停在旧值（点了「完全访问」
 * 仍显示「自动编辑」）。镜像 + 监听保证显示与实际档位一致。
 */
const chatModeMirror = ref<OmpChatMode | null>(null)
const displayedChatMode = computed(() => chatModeMirror.value ?? chatModeValue.value)
watch(
  () => props.session?.chatMode ?? settings.chatMode,
  (value) => {
    chatModeMirror.value = normalizeChatMode(value)
  },
  { immediate: true },
)
watch(
  () => props.session,
  () => {
    chatModeMirror.value = null
  },
)

const currentModeMeta = computed(() => CHAT_MODE_META[displayedChatMode.value])

/** 模式状态点配色：一颗点表示「放手的程度」（计划蓝/确认黄/编辑绿/完全访问红） */
const modeDotColor = computed(() => CHAT_MODE_DOT_COLORS[displayedChatMode.value] ?? 'var(--text-tertiary)')

/** 富下拉选项：在 MyDropdownItem 基础上携带 command/tip/selected */
type ModeMenuOption = Omit<MyDropdownItem, 'icon'> & { command: OmpChatMode; tip: string; selected?: boolean }

const modeMenuItems = computed<ModeMenuOption[]>(() =>
  CHAT_MODES.map((mode) => ({
    command: mode,
    label: t(CHAT_MODE_META[mode].labelKey),
    tip: t(CHAT_MODE_META[mode].tipKey),
    selected: mode === displayedChatMode.value,
  })),
)

function onModeCommand(item: MyDropdownItem): void {
  chatModeValue.value = item.command as OmpChatMode
  // 镜像立刻跟上：会话对象的 chatMode 未必是响应式的（见 chatModeMirror 注释）。
  chatModeMirror.value = normalizeChatMode(item.command as OmpChatMode)
}

/**
 * 模型选择：交给 ModelPicker（搜索优先 + 供应商分组下钻 + 管理模型入口）。
 * omp 的可用模型清单里同一模型可能来自多个供应商（官网 / 网关 / 编码套餐），
 * 平铺一列根本分不清；按 provider 分组后先认供应商再挑模型。
 */

/** 触发按钮上的模型显示名：优先友好名，取不到退回选择器原文 */
const modelPickerLabel = computed(() => {
  const selector = modelValue.value
  if (!selector) return ''
  const model = currentModel.value
  if (!model) return selector
  const name = model.name?.trim()
  return name && name !== model.id ? name : model.id
})

/**
 * 当前模型可选思考等级：直接取 omp `get_state.thinkingLevels` 的权威清单。
 * 顺序与内容由引擎决定（off/auto + 当前模型的 efforts），不再按模型名猜；
 * 空数组 → 选择器整体隐藏。
 */
const thinkingLevels = computed(() => props.session?.state.status.thinkingLevels ?? [])

/** omp 认为的该模型默认等级（提示用；glm-5.3 家族为 max） */
const modelDefaultLevel = computed(() => defaultLevelOf(currentModel.value))

/** 思考选择器的悬停说明：可选档位由 omp 上报，顺带给出模型自己的默认档 */
const thinkingTip = computed(() => {
  const levels = thinkingLevels.value
  if (!levels.length) return t('omp.thinking')
  const base = t('omp.thinkingLevelsTip', { levels: levels.join(' / ') })
  const preset = modelDefaultLevel.value
  return preset ? `${base}\n${t('omp.thinkingModelDefault', { level: preset })}` : base
})

const thinkingOptions = computed<SelectOption[]>(() => {
  if (props.session?.backend === 'hermes') return []
  const levels = [...thinkingLevels.value]
  // 当前生效等级永远可见：即使不在模型收敛清单里，也插到首位，避免下拉显示成空壳
  const current = props.session?.state.status.thinkingLevel || (remoteSession.value ? '' : settings.defaultThinking)
  if (current && !levels.includes(current as (typeof levels)[number])) {
    levels.unshift(current as (typeof levels)[number])
  }
  return levels.map((level) => ({
    value: level,
    label: `${t('omp.thinking')}: ${level}`,
  }))
})

const modelValue = computed({
  get: () => props.session?.state.status.model || (remoteSession.value ? '' : settings.resolvedModel || ''),
  set: async (value: string) => {
    // 会话内切换只改本会话（omp set_model）；全局默认在设置页/欢迎页调整
    if (!props.session || !value) return
    const session = props.session
    // 精简会话：必须在 setModel **之前**取旧模型与旧档位——setModel 会触发
    // get_state 补拉，成功后再读到的已是新模型的档位，手调判断会随刷新时序漂移
    const lean = leanThinkingSwitchOf(
      { lean: props.lean === true, state: session.state },
      models.value,
      session.state.status.model || (remoteSession.value ? '' : settings.resolvedModel || ''),
    )
    // 切换失败必须让用户看见：此前 catch 成空吞掉错误，界面看起来「点了没反应、
    // 还是原来的模型」——正是 omp 报 Model not found 时的表现
    try {
      await session.setModel(value)
    } catch (error) {
      toast(error instanceof Error ? error.message : t('omp.modelSwitchFailed', { model: value }), { type: 'error' })
      return
    }
    // 新模型可能不接受当前思考等级（实测 glm-5.2 只吃 high/max、minimal 会被拒）：
    // 按 omp 上报的清单就近迁移，避免切换后每次提交都撞「等级不受支持」
    await carryThinkingLevelTo(value, lean)
    // 新模型窗口可能装不下当前上下文（切到小窗口模型）：主动压缩，否则本轮请求会被拒
    void compactIfModelOverflow(session)
  },
})

/**
 * 切模型后把思考等级对齐到新模型。逻辑在 thinking-levels.ts 的共享函数里
 * （手机端远程切模型走同一条路，单一实现防止两端口径漂移），这里只喂参。
 */
async function carryThinkingLevelTo(selector: string, snapshot: LeanThinkingSwitch): Promise<void> {
  const session = props.session
  if (!session || remoteSession.value) return
  await carryThinkingLevelAfterSwitch(session, selector, snapshot, {
    available: models.value,
    touched: thinkingTouched.value,
    defaultThinking: settings.defaultThinking,
    profiles: settings.modelProfiles,
  })
}

/** 用户是否手动选过思考等级：选过才在切模型时就近迁移，否则切模型默认拉满最高档 */
const thinkingTouched = ref(false)

const thinkingValue = computed({
  get: () => props.session?.state.status.thinkingLevel || (remoteSession.value ? '' : settings.defaultThinking),
  set: async (value: string) => {
    thinkingTouched.value = true
    // 会话内调整只改本会话（omp set_thinking_level）；全局默认在设置页/欢迎页调整
    const session = props.session
    if (!session || !value) return
    const previous = session.state.status.thinkingLevel || (remoteSession.value ? '' : settings.defaultThinking)
    // 就地乐观更新显示（omp 的状态回报有延迟），失败回滚
    session.state.status.thinkingLevel = value
    try {
      await session.setThinkingLevel(value)
    } catch {
      session.state.status.thinkingLevel = previous
      toast(t('omp.thinkingUnsupported', { level: value }), { type: 'warning' })
    }
  },
})

/**
 * omp 侧切模型（输入 /model、/fast 家族切换、外部改配置）也会让窗口变小：
 * 模型上报值一变就检查一次上下文是否装得下（与输入栏选择器同一道检查，内部有并发保护）
 */
watch(
  () => props.session?.state.status.model,
  (model, previous) => {
    if (!model || model === previous || !props.session || remoteSession.value) return
    void compactIfModelOverflow(props.session)
  },
)

/** 当前模型元数据：status.model 是 `provider/id` 选择器（get_state 归一后），兼容裸 id */
const currentModel = computed(() => {
  const current = props.session?.state.status.model ?? ''
  if (!current) return undefined
  const bare = current.includes('/') ? current.slice(current.indexOf('/') + 1) : current
  return (
    models.value.find((item) => item.id === current || item.id === bare) ??
    models.value.find((item) => `${item.provider ?? ''}/${item.id}` === current)
  )
})

/**
 * 实际用过的模型也计入偏好：`/model`、自动切换、会话恢复都不经过选择器的 `pick`，
 * 只统计点击会让顶部长期空着（刚升级、或习惯用命令切模型时最明显）。
 * 裸 id 原样记录，选择器按模型 id 兜底匹配。
 */
watch(
  () => props.session?.state.status.model,
  (model) => {
    if (model && !remoteSession.value) settings.noteModelChoice(model)
  },
  { immediate: true },
)

/** set_fast_mode 的请求序号：快速连点时只有最新请求的失败才允许回滚 */
let fastRequestId = 0
/**
 * 极速模式开关的可见性：设置里的功能门 + 当前模型真的能切服务层级，两道门都过才出现。
 *
 * 功能门默认关闭（设置 → 新建会话默认 → 极速模式功能），关着就不提供这个能力；
 * 开启后再走 services/omp/fast-mode（对齐 omp 内部 serviceTierFamily），未知一律隐藏 ——
 * 与慢速模式同一条原则：常驻一个必然报错的开关只会让人反复试。
 *
 * 目录未就绪 / 会话模型不在目录里时，currentModel 为空，回落到会话模型选择器字符串
 * （`provider/id` 写法本身带供应商线索，serviceTierFamily 会据前缀归类），
 * 避免冷启动那十几秒里把开关先藏掉、加载完再凭空冒出来。
 */
const fastSupported = computed(() => {
  if (remoteSession.value) return false
  const session = props.session
  if (!session || !settings.fastModeFeatureEnabled) return false
  // 引擎上报优先（omp 19.8.3+ 的 get_state.fastModeSupported）：能否切服务层级要看
  // 账号类型与模型 serviceTier 组合，前端按模型族猜只是老版本的兜底。
  const reported = session.state.status.fastModeSupported
  if (typeof reported === 'boolean') return reported
  return supportsFastMode(currentModel.value ?? { id: session.state.status.model ?? '' })
})
/**
 * 极速模式开关的读值。
 *
 * 不能写成 `status.fastMode ?? settings.fastMode`：status 里 fastMode 硬初始化为
 * false（不是 undefined），`??` 永远短路到 false，settings 的初值成了死代码，
 * 于是乐观写入 settings 立刻被读值忽略 —— 表现为「点了没反应」。
 * 这里显式判 undefined，没拿到会话状态时才回落到全局偏好。
 */
const fastEnabled = computed(() => {
  const sessionFast = props.session?.state.status.fastMode
  return sessionFast === undefined ? settings.fastMode : sessionFast
})
/**
 * 可见性由 fastSupported 门控（判定失败即隐藏），这里仍保留运行时兜底：
 * 前端只能判「这族有没有层级旋钮」，服务商侧是否真接受（配额、账号类型、
 * 特定模型不支持 fast SKU）仍由 omp 回答，失败就回滚开关并 toast。
 */
const fastValue = computed({
  get: () => fastEnabled.value,
  set: async (value: boolean) => {
    const session = props.session
    const previous = fastEnabled.value
    // 无会话（欢迎态）时改的是「新会话起步值」，写全局；有会话时**只**写该会话的
    // 状态——此前无条件写 settings.fastMode，会话里点一下就把全局默认改了，
    // 之后每个新会话都带着极速模式起来（会话隔离泄漏）。
    if (!session) {
      settings.fastMode = value
      return
    }
    // 乐观更新必须写到会话状态本身（读值看的就是它）
    session.state.status.fastMode = value
    // 快速连点会产生重叠的 RPC：晚到的失败不得回滚更新的、已被服务端确认的状态，
    // 所以每次请求领一个序号，只有仍是最新请求的失败才允许回滚。
    const requestId = ++fastRequestId
    try {
      await session.setFastMode(value)
    } catch (error) {
      if (requestId !== fastRequestId) return
      // 模型不支持或服务商拒绝：回滚开关，避免界面显示成已开启
      session.state.status.fastMode = previous
      toast(t('omp.fastModeUnsupported'), { type: 'warning' })
      console.warn('[omp] set_fast_mode 失败', error)
    }
  },
})

const { attachments, images, optimizing, originalPrompt } = extras

/**
 * 低优先级服务层（omp `/slow`）开关。
 *
 * 与极速模式的关键差别：**必须按能力门控**。omp 只对 anthropic 账号（走账号级
 * 开关）与带 flex 层的模型（按会话切）支持，其余模型调用即报错
 * （`Slow mode is unavailable for the current model.`）。而「支持与否」是 omp 按
 * 当前模型算出来的，前端无从推断（要看账号类型与模型 serviceTiers），
 * 所以读 omp 上报的 slowModeSupported —— 它是唯一权威判据，未知一律不显示。
 */
let slowRequestId = 0
const slowSupported = computed(() => !remoteSession.value && props.session?.state.status.slowModeSupported === true)
const slowEnabled = computed(() => props.session?.state.status.slowModeEnabled === true)
/** 账号级开关会波及其它会话，提示里要讲清楚，别让用户以为只影响当前会话 */
const slowTip = computed(() => {
  const scope =
    props.session?.state.status.slowModeScope === 'global' ? t('omp.slowModeScopeGlobal') : t('omp.slowModeScopeSession')
  return `${t('omp.slowMode')} · ${scope}`
})
const slowValue = computed({
  get: () => slowEnabled.value,
  set: async (value: boolean) => {
    const session = props.session
    if (!session) return
    const previous = slowEnabled.value
    // 乐观更新写到会话状态本身（读值看的就是它），与 fastValue 同构
    session.state.status.slowModeEnabled = value
    const requestId = ++slowRequestId
    try {
      // omp 回的是生效后的真实值：以它为准，避免乐观值与服务端不一致
      const applied = await session.setSlowMode(value)
      if (requestId === slowRequestId) session.state.status.slowModeEnabled = applied
    } catch (error) {
      if (requestId !== slowRequestId) return
      session.state.status.slowModeEnabled = previous
      toast(t('omp.slowModeUnsupported'), { type: 'warning' })
      console.warn('[omp] set_slow_mode 失败', error)
    }
  },
})

/* ---------- 斜杠命令补全（对齐 omp：输入 / 打开、Tab/Enter 接受、Esc 关闭） ---------- */
/** 命令清单：以 omp 上报为准（实测 120+ 条，含技能与扩展），未上报时用内置 + 技能命令兜底 */
const commands = computed(() => {
  const live = props.session?.state.commands ?? []
  if (remoteSession.value) return live
  return live.length ? live : fallbackSlashCommands()
})

/* ---------- 运行指示（底部工具条左侧，紧跟模式/工具图标） ---------- */

const viewActive = useViewActive()

/**
 * 「正在跑」的判据与消息流一致（统一走 hasLiveWork，见其注释里的判据排序）。
 * 只认 streaming 会漏掉两段最需要安抚的窗口：发出问题到收到第一个字之间
 * （streaming 还是 false，只有 awaitingResponse），以及 detached 子智能体在跑
 * 而父回合早已 agent_end 的那段静默（实测可达十几分钟）。
 */
const turnRunning = computed(() => hasLiveWork(props.session))

/** 手动 /reload 的禁用口径：与自动路径一致，忙碌、等待自动重试或已退出的会话都跳过 */
const refreshConfigBlocked = computed(() => {
  const session = props.session
  if (!session || session.isDisposed) return true
  const status = session.state.status
  return status.exitCode != null || isSessionBusy(session) || status.lastRunFailed === true
})

/**
 * 粘性：轮与轮之间有工具调用间隙，turnRunning 会瞬间翻假。
 * 直接绑 useNow 会让计时器在间隙里停表、恢复时又跳一下（见 useNow 的宽限期说明），
 * 所以累计标记与刷新必须同一个来源 —— 这与 TranscriptPane 的 isLiveTurn 同一套做法。
 */
const liveTurn = useSticky(() => turnRunning.value, TURN_HOLD_MS)

/** 时钟只在真的在跑时走；holdMs 传 0，宽限窗口已由 liveTurn 提供（两者串联会叠成两倍） */
const now = useNow(1000, () => viewActive.value && liveTurn.value, 0)

/**
 * 本轮已跑时长：从**最后一条用户消息的时间戳**起算（从尾部倒扫，O(k)）。
 *
 * 不能用 computeTurnSummaries 的最后一轮 durationMs：flush 会丢弃「只有提问、
 * 还没有任何回应」的轮次（turn-stats 里防挂空行的那条规则），于是 awaitingResponse
 * 窗口里 turns 的末位是上一轮**已完成**的小结——表盘转着，秒数却冻结在旧值，
 * 首帧到达后猛跳。直接扫到最后一条 user 消息就没有这个洞。
 * 也因此不必在这里整段重算轮次（那是 TranscriptPane 已在做的事），流式期间省一份 O(N)。
 */
const liveElapsedMs = computed(() => {
  const list = props.session?.state?.messages ?? []
  for (let index = list.length - 1; index >= 0; index -= 1) {
    const message = list[index]
    if (message.role === 'user') return Math.max(0, now.value - (message.timestamp ?? 0))
  }
  return 0
})

const liveElapsedText = computed(() =>
  liveElapsedMs.value >= 1000 ? formatDurationLong(liveElapsedMs.value, t) : '',
)

/**
 * 本轮运行中的子智能体数与终端调用数（图标 + 数字，画在运行时长右边）。
 *
 * 口径与任务面板一致（summarizeTools），但只看**当前轮**：芯片要回答的是
 * 「现在这一轮在跑什么」，混入上一轮的记录会一直挂着不消。
 * idle 时 running 全被降级为 interrupted，数字自然归零——回合结束就该灭。
 * 两侧（工具调用型 + detached 后台）去重，同一只不会算两次。
 *
 * idle 直接取 turnRunning 的反面：summarizeTools 会把 running 降级成 interrupted，
 * 判据若与 turnRunning 各写一遍必然走偏——上一轮就因为多了一个 hasPendingAsyncWork
 * 条件而出现「指示器亮着、子智能体数却是 0」。
 */
const liveRunCounts = computed(() => {
  const session = props.session
  if (!session) return { agents: 0, terminal: 0 }
  // 带子智能体快照：批量/后台派发的 task 工具派发即返回 success，工具态恒为「已完成」，
  // 不接快照的话这里数出来永远是 0（子智能体明明在跑）。
  const tools = currentTurnTools(session.state.messages ?? [])
  const summary = summarizeTools(tools, {
    idle: !turnRunning.value,
    subagents: session.state.subagents ?? [],
  })
  // detached 快照与工具条目必须按**快照 id**去重（agent.subagentId vs item.id），
  // 不是工具调用 id：两者不同域（工具侧是 `call_xxx` / `call_xxx#0`，快照侧是
  // 子智能体自己的 id，如 `SplitPane` / `bg_14`）。拿工具 id 去比永远不中，
  // 于是每只已被工具条目覆盖的后台子智能体都被再算一次 —— 实测 1 只在跑显示 2。
  // 口径与 TaskSidePanel 的 seenSnapshotIds 同一份依据。
  const detached = (session.state.subagents ?? []).filter((item) => item.status === 'running')
  const seenSnapshotIds = new Set(summary.agents.map((agent) => agent.subagentId).filter(Boolean))
  // 快照是**整棵会话树**的（孙代理也推送到同一个 subagentEventBus），而面板只列
  // 本轮的 task 工具调用。孙代理的 parentToolCallId 指向的是它父代理自己会话里的
  // 工具调用，本轮工具切片里没有这个 id —— 照单全收就会出现「面板 0/5、输入栏 16」
  // （实测 5 只直属 + 7 只孙代理 + 5 只重复计）。只认两类：被本轮工具条目命中的，
  // 和压根没有父关联的（eval / IRC 起的后台作业，它们脱离回合独立跑）。
  const turnToolIds = new Set(tools.map((tool) => tool.id))
  const detachedExtra = detached.filter(
    (item) =>
      !seenSnapshotIds.has(item.id) &&
      (item.parentToolCallId === undefined || turnToolIds.has(item.parentToolCallId)),
  ).length
  // 会话内后台工作流（pi-dynamic-workflows 插件）的智能体不是 task 工具调用，也不在
  // subagents 快照里：单独投影后并入计数，否则工作流在跑时输入栏会显示 0 个智能体。
  const workflowExited = session.isDisposed || session.state.status.exited === true
  const workflowExtra = workflowAgentRuns(
    session.state.workflowRuns ?? [],
    session.processStartedAt,
    Date.now(),
    workflowExited,
  ).filter((agent) => agent.state === 'running').length
  return {
    agents: summary.agents.filter((agent) => agent.state === 'running').length + detachedExtra + workflowExtra,
    terminal: summary.terminal.running,
  }
})

/** 本会话挂载的规则条数（0 时不显示角标） */
const attachedRuleCount = computed(() => props.ruleCount ?? 0)

/**
 * 我自己打开的终端运行数（独立于 liveRunCounts.terminal：那个是 agent 本轮的
 * bash 调用，这个与 agent 无关，agent 没在跑也该亮）。
 */
const myTerminalRunning = computed(() => props.myTerminalRunning ?? 0)

/* ---------- 底栏收纳：一行放不下时把次要控件收进「更多」 ---------- */

const controlsRef = ref<HTMLElement | null>(null)
/** 左侧次要图标簇（优化 / 规则 / 目标 / 还原） */
const secondaryRef = ref<HTMLElement | null>(null)
/** 尾部组（思考档位 / 极速 / 低优先级）：与左侧簇同一个开关位一起收纳 */
const tailRef = ref<HTMLElement | null>(null)

const { collapsed: controlsCollapsed } = useCollapsibleRow({
  rowRef: () => controlsRef.value,
  groups: () => [secondaryRef.value, tailRef.value],
  // 行宽需求会随这些内容变：模型名/思考档位文案、运行时长每秒变长、计数出现、
  // 开关是否渲染。ResizeObserver 只看得到行宽（不变），所以必须靠签名驱动重测。
  signature: () =>
    [
      modelValue.value,
      thinkingValue.value,
      liveElapsedText.value,
      String(liveRunCounts.value.agents),
      String(liveRunCounts.value.terminal),
      String(myTerminalRunning.value),
      String(streaming.value),
      String(fastSupported.value),
      String(slowSupported.value),
      String(!!originalPrompt.value),
      String(!!draft.value.trim()),
    ].join('|'),
})

/** 「更多」弹层条目：与行内控件同一批动作，只是换了个位置 */
const moreItems = computed<ComposerMoreItem[]>(() => {
  if (remoteSession.value) return []
  const items: ComposerMoreItem[] = [
    {
      key: 'optimize',
      label: originalPrompt.value ? t('omp.restoreOriginal') : t('omp.optimizePrompt'),
      icon: originalPrompt.value ? 'RefreshLeft' : 'MagicStick',
      disabled: !draft.value.trim() || sending.value || optimizing.value || draft.value.trimStart().startsWith('/'),
    },
    { key: 'memories', label: t('omp.sessionRulePanelTitle'), icon: 'Collection', badge: attachedRuleCount.value || undefined },
    { key: 'save-flow', label: t('omp.flowSaveCurrent'), icon: 'Star' },
    {
      key: 'refresh-config',
      label: t('omp.applyHeldConfig'),
      icon: 'Refresh',
      disabled: refreshConfigBlocked.value,
    },
    {
      key: 'max-cost',
      label: t('omp.maxCostTitle'),
      icon: 'Histogram',
      badge: props.session?.maxCost === undefined ? t('omp.maxCostUnlimitedShort') : `$${props.session.maxCost}`,
      disabled: !props.session || !props.onApplyMaxCost || hasLiveWork(props.session),
    },
    { key: 'goal', label: t('omp.goalTitle'), icon: 'Aim' },
  ]
  if (thinkingOptions.value.length) {
    items.push({
      key: 'thinking',
      label: t('omp.thinking'),
      icon: 'Thinking',
      kind: 'segment',
      // 行内下拉的标签是「思考: high」，弹层行首已有「思考」，这里只留档位名
      options: thinkingOptions.value.map((option) => ({ value: String(option.value), label: String(option.value) })),
      value: thinkingValue.value as string,
    })
  }
  if (fastSupported.value) items.push({ key: 'fast', label: t('omp.fastMode'), kind: 'switch', checked: fastEnabled.value })
  if (slowSupported.value) items.push({ key: 'slow', label: t('omp.slowMode'), kind: 'switch', checked: slowEnabled.value })
  return items
})

function onMoreAction(key: string): void {
  if (key === 'optimize') {
    if (originalPrompt.value) restore()
    else void optimize()
  } else if (key === 'memories') {
    emit('open-memories')
  } else if (key === 'save-flow') {
    emit('save-flow')
  } else if (key === 'refresh-config') {
    void refreshHeldConfig()
  } else if (key === 'max-cost') {
    void changeMaxCost()
  } else if (key === 'goal') {
    goalOpen.value = true
  }
}

/**
 * 手动应用挂起的设置变更（omp 19.7.1 的 `/reload`）：命令结果留在消息流里，不静默，
 * 「没有需要应用的变更」也要让用户看见。旧版 omp 不认这条命令，提示而不是报错。
 */
async function refreshHeldConfig(): Promise<void> {
  const session = props.session
  if (!session || refreshConfigBlocked.value) return
  try {
    await session.prompt('/reload', 'followUp')
  } catch (error) {
    if (isUnknownCommandError(error)) {
      toast(t('omp.applyHeldConfigUnsupported'), { type: 'warning' })
      return
    }
    toast(t('common.actionFailed', { reason: error instanceof Error ? error.message : String(error) }), { type: 'error' })
  }
}

function onMoreToggle(key: string, value: boolean): void {
  if (key === 'fast') fastValue.value = value
  else if (key === 'slow') slowValue.value = value
}

/** 费用上限是启动参数：确认后由宿主重开本会话，不在运行中的进程上伪造热设置。 */
async function changeMaxCost(): Promise<void> {
  if (!props.session || remoteSession.value || !props.onApplyMaxCost) return
  const input = await promptDialog({
    title: t('omp.maxCostTitle'),
    message: t('omp.maxCostHint'),
    inputValue: props.session.maxCost === undefined ? '' : String(props.session.maxCost),
    inputPlaceholder: t('omp.maxCostUnlimited'),
    inputValidator: (value) => {
      if (!value.trim()) return true
      const amount = Number(value)
      return Number.isFinite(amount) && amount > 0 ? true : t('omp.maxCostInvalid')
    },
  })
  if (input === null) return
  const text = input.trim()
  const value = text ? Number(text) : undefined
  const confirmed = await confirmDialog({
    title: t('omp.maxCostTitle'),
    message: value === undefined ? t('omp.maxCostRestartUnlimited') : t('omp.maxCostRestartConfirm', { amount: value }),
    type: 'warning',
    confirmButtonText: t('common.confirm'),
  })
  if (!confirmed) return
  await props.onApplyMaxCost(value)
}

/** 弹层里的分段单选（思考档位）：与行内下拉同一个写入口 */
function onMoreChoose(key: string, value: string): void {
  if (key === 'thinking') thinkingValue.value = value
}

/**
 * 输入法组合态：textarea 的 composition 事件维护。
 * slash 的「行首顿号纠正」在组合期改写草稿会被 IME 提交覆盖，留下「/、」。
 */
const composing = ref(false)

const {
  matches: slashMatches,
  matchCount: slashMatchCount,
  index: slashIndex,
  visible: slashVisible,
  sub: slashSub,
  accept: acceptSlash,
  handleKeydown: handleSlashKeydown,
  caretAfterAccept,
} = useSlashCommands(draft, commands, cursorPos, composing)

/**
 * 补全回填后把光标放回 token 之后：v-model 回写是异步的，必须等下一帧。
 * 不设的话光标会停在末尾——在「先写问题、再回开头补 /」的场景里，
 * 用户接着打字会插到问题结尾而不是命令参数处。
 */
watch(caretAfterAccept, (position) => {
  if (position === null) return
  caretAfterAccept.value = null
  void nextTick(() => inputRef.value?.setCaret(position))
})

/* ---------- @ 文件引用补全（use-file-mentions；行为对齐 slash 补全） ---------- */

const sessionCwd = computed(() => props.session?.cwd ?? '')
const fileMentionScope = computed(() => props.remoteScope)
const {
  matches: fileMentionMatches,
  index: fileMentionIndex,
  visible: fileMentionVisible,
  accept: acceptFileMention,
  handleKeydown: handleFileMentionKeydown,
  caretAfterAccept: fileMentionCaret,
} = useFileMentions(draft, sessionCwd, cursorPos, fileMentionScope)

// 「/@命令」这类输入两个 token 都能命中：slash 优先，@ 菜单让位（keydown 亦按此顺序）
const fileMentionActive = computed(() => fileMentionVisible.value && !slashVisible.value)

watch(fileMentionCaret, (position) => {
  if (position === null) return
  fileMentionCaret.value = null
  void nextTick(() => inputRef.value?.setCaret(position))
})

const fileMentionListbox = fileMentionListboxId('composer-file-mentions')
const fileMentionActiveOptionId = computed(() =>
  fileMentionActive.value ? fileMentionOptionId(fileMentionListbox, fileMentionIndex.value) : undefined,
)

/** 同步 textarea 光标：keyup/click/select 都会改变它，input 按键不足以覆盖鼠标移动 */
function syncCursor(event: Event): void {
  const target = event.target as HTMLTextAreaElement | null
  if (!target || typeof target.selectionStart !== 'number') return
  cursorPos.value = target.selectionStart
}
const slashListboxId = slashCommandListboxId('composer-slash-commands')
const slashActiveOptionId = computed(() =>
  slashVisible.value ? slashCommandOptionId(slashListboxId, slashIndex.value) : undefined,
)

/* ---------- 待提交队列 ---------- */

/** 队列按会话隔离：切换到别的任务时清空，避免消息发错会话 */
let composerGeneration = 0
/**
 * 本实例是否持有出队锁。queue 是跨组件存活的 store，`draining` 为真时
 * drainQueue / runQueuedNow 都会拒绝入队。
 * 卸载时必须把「自己搁置的锁」捡回来：在途请求回来时 isCurrentBinding 已为假，
 * finally 不会复位，同 taskId 重挂后 draining 永远是 true，队列彻底死掉。
 */
let holdsDrain = false

function acquireDrain(): void {
  queue.draining = true
  holdsDrain = true
}

function releaseDrain(): void {
  if (!holdsDrain) return
  holdsDrain = false
  queue.draining = false
}

/**
 * 绑定切换（切会话/切任务）时与 store 的出队锁对齐。
 *
 * `queue.ensureScope` 在 scope 变化时会把 `draining` 复位成 false，而本实例的
 * `holdsDrain` 还留着 true —— 之后任意一次 releaseDrain 都会去清一把**不属于自己的**锁，
 * 恰好可能放走另一个正在出队的实例。绑定一变就把自己记的持锁状态丢掉。
 */
watch(
  () => (props.taskId ?? '') + '|' + (props.session?.tabId ?? ''),
  () => {
    holdsDrain = false
    queueMergeController.value?.abort()
    queueMergeController.value = null
    queueMerging.value = false
    queueMergeOpen.value = false
    queueMergeGroups.value = []
    queueMergeSnapshot.value = []
  },
)

function currentBinding(): ComposerSendContext | null {
  const session = props.session
  if (!session) return null
  return {
    taskId: props.taskId ?? '',
    sessionId: session.tabId ?? '',
    generation: composerGeneration,
    session,
  }
}

function isCurrentBinding(binding: ComposerSendContext | null): binding is ComposerSendContext {
  return !!binding && composerGeneration === binding.generation && (props.taskId ?? '') === binding.taskId && props.session === binding.session && (props.session?.tabId ?? '') === binding.sessionId
}

function logComposerError(binding: ComposerSendContext, action: string, error?: unknown): void {
  logError('composer', '消息操作失败', { action, tabId: binding.sessionId, sessionId: binding.sessionId, message: error instanceof Error ? error.message.slice(0, 400) : error === undefined ? '操作未完成' : String(error).slice(0, 400) })
}

function logComposerSuccess(binding: ComposerSendContext, action: string, startedAt: number): void {
  logInfo('composer', '消息操作成功', { action, tabId: binding.sessionId, sessionId: binding.sessionId, durationMs: Math.round(performance.now() - startedAt) })
}

/**
 * 稳定会话身份（session 对象 + tabId）：新建会话的 taskId 会从 new-<ts> 迁移成 omp 文件
 * id（adoptSessionFileId），那是**同一个会话**——按 isCurrentBinding（含 taskId/generation）
 * 判定会把迁移窗口误判成「切了会话」，丢掉在途发送的后续分段/清理。
 * 「成功后的清理与提交」类守卫用这个；「失败提示」类守卫仍用 isCurrentBinding
 * （卸载后的旧实例不该再弹全局 toast）。
 */
function isCurrentConversation(binding: ComposerSendContext | null): boolean {
  return !!binding && props.session === binding.session && (props.session?.tabId ?? '') === binding.sessionId
}

/** 当前输入状态快照（草稿 + 附件 + 图片 + 优化原文）：切走会话时存，防未发送内容串会话 */
function currentComposerSnapshot(isRemote = remoteSession.value): ComposerStateSnapshot {
  return {
    draft: draft.value,
    attachments: isRemote ? [] : [...extras.attachments.value],
    // 快照只留可重建的最小字段：preview 由 mimeType+data 重建，驻留内存省一半
    images: isRemote ? [] : extras.images.value.map(({ id, name, mimeType, data }) => ({ id, name, mimeType, data })),
    originalPrompt: isRemote ? '' : extras.originalPrompt.value,
  }
}

/** 把快照铺回输入框；无快照（新会话/欢迎态回来首次进入）铺成空白，顺带收掉行内编辑态 */
function applyComposerSnapshot(snapshot: ComposerStateSnapshot | null): void {
  draft.value = snapshot?.draft ?? ''
  extras.attachments.value = snapshot && !remoteSession.value ? [...snapshot.attachments] : []
  extras.images.value = snapshot && !remoteSession.value
    ? snapshot.images.map((image) => ({ ...image, preview: `data:${image.mimeType};base64,${image.data}` }))
    : []
  extras.originalPrompt.value = snapshot && !remoteSession.value ? snapshot.originalPrompt : ''
  queueEditOpen.value = false
  editBody.value = ''
}

watch(
  () => [props.taskId ?? '', props.session?.tabId ?? '', props.session] as const,
  (next, previous) => {
    const taskChanged = !previous || previous[0] !== next[0]
    const sessionChanged = !previous || previous[1] !== next[1] || previous[2] !== next[2]
    if (!taskChanged && !sessionChanged) return
    composerGeneration += 1
    // 旧发送的 finally 不得把新任务的锁/草稿状态改回去。
    sending.value = false
    // 草稿/附件按会话隔离：watch 回调时 props 已换成新会话，但 draft/extras 还挂着
    // 旧会话的值 —— 必须先存旧的、再铺新的，顺序不能反。快照键用 tabId（会话进程
    // 唯一且稳定）：taskId 会中途迁移（new-<ts> → 文件 id），带 taskId 会在迁移瞬间
    // 换键清空启动期间输入的草稿。恢复放队列换 scope 之后，这样清编辑态触发的
    // 补出队看到的是新会话自己的队列。已 dispose 的旧会话（closeTask 先 kill 再切走/
    // 重开）不留快照，否则 closeTask 侧的 discard 会被这里复活成孤儿条目。
    const previousRemote = !!previous?.[2]?.remoteHostId || previous?.[2]?.backend === 'hermes'
    if (previous && !previous[2]?.isDisposed) saveComposerState(composerStateKey(previous[1]), currentComposerSnapshot(previousRemote))
    // 队列不再在切会话时清空：待发送的消息（含图片与附件）可能已攒很久，
    // 随切走凭空消失就是用户输入丢失。ensureScope 内部按 scope 存档/取回，
    // 各会话的队列互不干扰；只有显式「清空」按钮或会话关闭才真的丢弃。
    queue.ensureScope(next[0])
    applyComposerSnapshot(takeComposerState(composerStateKey(next[1])))
  },
  { immediate: true, flush: 'sync' },
)

/**
 * 文本入队（当前草稿，或提示词的后续分段）。
 * withAttachments=false 用于提示词后续分段：附件/图片归首段消息，不重复带。
 */
function enqueueText(text: string, options: { withAttachments?: boolean } = {}): boolean {
  const session = props.session
  const body = text.trim()
  if (!body || !session) return false
  const withAttachments = options.withAttachments !== false
  // 附件清单随项快照：入队后输入框会清空附件，行内编辑要靠它把清单原样重建回来
  const itemAttachments = withAttachments ? extras.attachmentPaths() : []
  queue.enqueue({
    text: extras.buildMessage(body, session, { attachments: itemAttachments }),
    // 模式指令记账随队列项快照：出队发送成功才提交，项被删除则随项丢弃
    modeCommit: extras.takeModeDirectiveCommit() ?? undefined,
    preview: body,
    behavior: 'followUp',
    images: withAttachments ? extras.buildQueuedImages() : [],
    attachments: itemAttachments,
    summary: withAttachments ? extras.attachmentSummary() : '',
  })
  return true
}

/** 当前草稿入队（流式输出中回车 / 队列模式下发送） */
function enqueueCurrent(): boolean {
  if (busy.value || !enqueueText(draft.value)) return false
  draft.value = ''
  extras.resetAfterSend()
  toast(t('omp.queueAdded'), { type: 'success' })
  return true
}

/**
 * 停止按钮：先撤回 omp 队列里用户排的消息，再打断（omp 18.13.2+ 的 Esc 同款语义）。
 *
 * 为什么不是直接 abort：omp 侧 steering / followUp 队列里的消息（session.steer() 等
 * 直发路径排上去的）没有桌面端本地副本，只发 abort 会随回合一起丢掉。撤回后按原顺序
 * 回填本地队列，用户随时可以再发。
 *
 * 回填走 queue.enqueue 而不是 enqueueText：撤回的文本是 omp 队列 chip 原文，
 * 已经含模式指令与附件清单，再过一遍 buildMessage 会二次拼接。
 *
 * shortcut: 撤回只回填文本（omp 会随撤回返回 images，这里丢弃）；桌面端没有「带图直发 omp 队列」的入口，实际触发面接近零
 * 老版本 omp（无此命令）由 abortAndRestoreQueue 内部退回裸 abort，这里看不到差别。
 */
async function stopTurn(): Promise<void> {
  const session = props.session
  const binding = currentBinding()
  if (!session || !binding) return
  stopping.value = true
  try {
    const restored = await session.abortAndRestoreQueue()
    if (!restored) return
    // await 窗口里可能已经切到别的会话：撤回文本属于旧会话，不能写进新会话的队列
    if (!isCurrentBinding(binding)) return
    const texts = [...restored.steering, ...restored.followUp]
    if (!texts.length) return
    for (const text of texts) {
      queue.enqueue({
        text,
        preview: text,
        behavior: 'followUp',
        images: [],
        attachments: [],
        summary: '',
      })
    }
    toast(t('omp.stopRestoredQueue', { n: texts.length }), { type: 'success' })
  } catch (error) {
    toast(`${t('omp.stopFailed')}${error instanceof Error ? error.message : String(error)}`, { type: 'error' })
  } finally {
    stopping.value = false
  }
}

/**
 * 回合结束后按序出队：此时已无进行中的回合，统一按 followUp 下发
 * （omp 只在流式期要求 streamingBehavior，非流式下带 steer 无意义）。
 */
async function drainQueue(): Promise<void> {
  const session = props.session
  const binding = currentBinding()
  if (!session || !binding || !isCurrentBinding(binding) || queue.draining || !queue.items.length) return
  if (session.state.status.streaming || session.state.status.exited || session.state.status.exitCode !== null) return
  if (session.state.status.awaitingResponse) return
  // 直发（sending）在途时不能让出队再插一脚，否则两条消息并发进同一个回合
  if (sending.value) return
  // 编辑对话框打开时不出队：出队会把用户正在改的那条摘走，
  // 对话框随即指向一个不存在的项，改到一半的正文无声丢失
  if (queueEditOpen.value || queueMerging.value || queueMergeOpen.value) return
  acquireDrain()
  const item = queue.take()
  if (!item) {
    releaseDrain()
    return
  }
  const startedAt = performance.now()
  try {
    await session.prompt(item.text, 'followUp', toOmpImages(item.images))
    if (!isCurrentBinding(binding)) return
    item.modeCommit?.()
    logComposerSuccess(binding, 'drainQueue', startedAt)
  } catch (error) {
    logComposerError(binding, 'drainQueue', error)
    if (isCurrentBinding(binding)) {
      queue.restore(item) // 发送失败插回队首，消息不丢（记账也随项保留，重发成功再提交）
      toast(error instanceof Error ? error.message : t('omp.sendFailed'), { type: 'error' })
    }
  } finally {
    if (isCurrentBinding(binding)) releaseDrain()
  }
}

/** 队列项「立即执行」：流式中打断当前回合（abort_and_prompt），空闲则直发 */
async function runQueuedNow(id: string): Promise<void> {
  const session = props.session
  const binding = currentBinding()
  const item = queue.items.find((entry) => entry.id === id)
  if (
    !session ||
    !binding ||
    !isCurrentBinding(binding) ||
    !item ||
    queue.draining ||
    sending.value ||
    optimizing.value ||
    queueMerging.value ||
    queueMergeOpen.value ||
    session.state.status.exited ||
    session.state.status.exitCode !== null ||
    session.state.status.awaitingResponse
  ) return
  acquireDrain()
  const startedAt = performance.now()
  try {
    if (session.state.status.streaming) await session.abortAndPrompt(item.text, toOmpImages(item.images))
    else await session.prompt(item.text, 'followUp', toOmpImages(item.images))
    if (!isCurrentBinding(binding)) return
    item.modeCommit?.()
    queue.remove(id) // 成功才出队：失败时消息留在队列里
    logComposerSuccess(binding, 'runQueuedNow', startedAt)
  } catch (error) {
    logComposerError(binding, 'runQueuedNow', error)
    if (isCurrentBinding(binding)) toast(error instanceof Error ? error.message : t('omp.sendFailed'), { type: 'error' })
  } finally {
    if (isCurrentBinding(binding)) releaseDrain()
  }
}

// 回合结束 → 出队下一条
watch(
  [streaming, () => queue.items.length, () => props.session?.state.status.awaitingResponse],
  () => {
    void drainQueue()
  },
)

/* ---------- 悬浮态：把本卡实际高度写给消息流 ----------
 *
 * 输入栏悬浮在消息流之上（见 .composer-bar 的 position: sticky），消息流必须
 * 在底部留出等高的内边距，否则最后一条消息被压在卡下、滚不到底。
 *
 * 高度不能用静态 CSS 表达：待提交队列展开、图片缩略图、附件、快捷提示词条
 * 都会把这张卡撑高，且 textarea 的 autosize 随输入行数持续变化。所以用
 * ResizeObserver 实测本卡高度，写进 CSS 变量 --composer-h，消息流的
 * padding-bottom 直接引用它。
 *
 * 变量写在本卡自身上（而不是 :root 或 .session-stream）：会话态与欢迎态各有一张
 * 输入卡，写在卡上天然按实例隔离，切会话 / 回欢迎态不会互相污染。消息流是
 * 这张卡的兄弟节点，取不到卡上的变量——所以由 workbench/index.vue 的
 * .session-stream 读到本卡高度后再转发（见该文件的 useComposerHeight）。 */
const rootRef = useTemplateRef<HTMLElement>('root')
const composerHeight = ref(0)
let heightObserver: ResizeObserver | null = null

function syncComposerHeight(): void {
  const el = rootRef.value
  if (!el) return
  // offsetHeight 取整：小数高度会让 padding-bottom 与卡片实际高度差出亚像素，
  // 滚动到底时最后一条消息仍会露出一线被压住的边
  const h = el.offsetHeight
  if (h > 0 && h !== composerHeight.value) composerHeight.value = h
}

onMounted(() => {
  // 悬浮态：先量一次卡片高度，再接 ResizeObserver 持续跟踪（队列展开/autosize 都会改高）
  syncComposerHeight()
  if (typeof ResizeObserver !== 'undefined' && rootRef.value) {
    heightObserver = new ResizeObserver(() => syncComposerHeight())
    heightObserver.observe(rootRef.value)
  }
  // 过滤模型候选需要 models.yml 的声明清单（工作台此前只在打开模型管理时才读）
  void settings.ensureProviders()
  // 会话清单未就位时的兜底（见 models 的说明）：应用启动已预热，这里只兜
  // 「预热失败 / 目录过期」——ensureModelCatalogFresh 先做 TTL 判定，新鲜时零成本返回
  void import('@/services/omp/model-catalog')
    .then(({ ensureModelCatalogFresh }) => ensureModelCatalogFresh())
    .catch(() => undefined)
  // 欢迎页多段提示词：首条消息已随新会话发出，剩余分段在这里按序排进队列
  // （此时 ensureScope 已在本组件 setup 里按新任务 id 跑过，入队不会被清掉）
  for (const text of props.pendingSequence ?? []) enqueueText(text, { withAttachments: false })
  void drainQueue()
  // 技能兜底由工作台按当前项目加载（loadSkillCommands(cwd)）；不在这里再调：
  // 不带 cwd 的一次会覆盖按项目的清单（项目级技能丢失）
})

onBeforeUnmount(() => {
  alive = false
  heightObserver?.disconnect()
  heightObserver = null
  // 切到欢迎态等卸载场景也要留住未发送内容（再进会话时恢复）；
  // 会话已被主动关闭（dispose 同步先于卸载）则不留，closeTask 侧也会显式清理
  if (!props.session?.isDisposed) {
    saveComposerState(composerStateKey(props.session?.tabId), currentComposerSnapshot())
  }
  // 让所有尚未 settle 的发送/出队回调失效；不触碰共享 queue 的内容，只把自己持有的锁还回去
  composerGeneration += 1
  sending.value = false
  queueMergeController.value?.abort()
  queueMergeController.value = null
  queueMerging.value = false
  queueMergeOpen.value = false
  queueMergeGroups.value = []
  releaseDrain()
})

async function consolidateQueue(): Promise<void> {
  const session = props.session
  const binding = currentBinding()
  if (
    !session || !binding || !isCurrentBinding(binding) || !queueMergeAvailable.value ||
        queue.items.length < 2 || queue.draining || sending.value || queueEditOpen.value ||
    queueMerging.value || queueMergeOpen.value || session.state.status.exited
  ) return
  queueMerging.value = true
  queueMergeRevision.value = queue.revision
  queueMergeSnapshot.value = [...queue.items]
  const controller = new AbortController()
  queueMergeController.value = controller
  try {
    const tasks = queueMergeSnapshot.value.map((item) => ({
      id: item.id,
      text: item.preview,
      attachments: item.attachments,
    }))
    const options = {
      cwd: session.cwd || settings.activeWorkspace,
      model: session.state.status.model || settings.resolvedModel,
      locale: locale.value,
      signal: controller.signal,
    }
    let groups: ConsolidationGroup[]
    try {
      groups = await consolidateQueueTasksViaBtw(session, tasks, options)
    } catch (error) {
      // 用户的侧问正忙或旧版 omp 不支持 btw 时回落只读一次性会话。
      if (error instanceof QueueBtwBusyError || isUnknownCommandError(error)) {
        groups = await consolidateQueueTasks(tasks, options)
      } else {
        throw error
      }
    }
    if (controller.signal.aborted || !isCurrentBinding(binding)) return
    queueMergeGroups.value = groups
    queueMergeOpen.value = true
  } catch (error) {
    if (controller.signal.aborted || !isCurrentBinding(binding)) return
    const reason = error instanceof OneshotError
      ? error.reason === 'timeout' ? t('omp.queueMergeTimeout') : t('omp.queueMergeFailed')
      : error instanceof QueueConsolidationError && error.reason === 'too-large'
        ? t('omp.queueMergeTooLarge')
        : t('omp.queueMergeFailed')
    toast(reason, { type: 'error' })
  } finally {
    if (queueMergeController.value === controller) {
      queueMergeController.value = null
      queueMerging.value = false
      // 分析失败或取消后主动补出队；只看队列长度不会因锁释放而变化。
      void drainQueue()
    }
  }
}

function cancelQueueMerge(): void {
  queueMergeController.value?.abort()
  queueMergeController.value = null
  queueMerging.value = false
  queueMergeSnapshot.value = []
  void drainQueue()
}

function onQueueMergeOpen(open: boolean): void {
  queueMergeOpen.value = open
  if (!open) {
    queueMergeGroups.value = []
    queueMergeSnapshot.value = []
    void drainQueue()
  }
}

function applyQueueMerge(groups: ConsolidationGroup[]): void {
  const session = props.session
  if (!session || queueMerging.value) return
  const sourceIds = queueMergeSnapshot.value.map((item) => item.id)
  // 用户可在确认页调整展示顺序，但依赖约束不能被手动移动破坏。
  const pending = new Map(groups.map((group) => [group.id, new Set(group.after)]))
  const ordered: ConsolidationGroup[] = []
  while (pending.size) {
    const group = groups.find((entry) => pending.has(entry.id) && pending.get(entry.id)?.size === 0)
    if (!group) {
      toast(t('omp.queueMergeFailed'), { type: 'error' })
      return
    }
    ordered.push(group)
    pending.delete(group.id)
    for (const deps of pending.values()) deps.delete(group.id)
  }
  let position = 0
  const payloads = ordered.map((group) => {
    const members = group.itemIds.map((id) => queueMergeSnapshot.value.find((item) => item.id === id))
      .filter((item): item is QueuedMessage => !!item)
    position += 1
    if (members.length === 1) {
      return {
        itemIds: group.itemIds,
        text: members[0].text,
        preview: members[0].preview,
        summary: members[0].summary,
        modeCommit: members[0].modeCommit,
      }
    }
    const preview = group.title ? `${position}. ${group.title}\n${mergedQueueText(members)}` : mergedQueueText(members)
    const text = extras.buildMessage(preview, session, {
      attachments: [...new Set(members.flatMap((item) => item.attachments))],
      forceModeDirective: position === 1,
    })
    const modeCommit = extras.takeModeDirectiveCommit() ?? undefined
    const images = [...new Map(members.flatMap((item) => item.images).map((image) => [image.id, image])).values()]
    const summary = queueEditSummary(images.length, [...new Set(members.flatMap((item) => item.attachments))].length)
    return { itemIds: group.itemIds, text, preview, summary, modeCommit }
  })
  const applied = queue.replaceConsolidated(queueMergeRevision.value, sourceIds, payloads)
  queueMergeOpen.value = false
  queueMergeGroups.value = []
  queueMergeSnapshot.value = []
  if (applied) toast(t('omp.queueMergeDone', { n: payloads.length }), { type: 'success' })
  else toast(t('omp.queueMergeStale'), { type: 'warning' })
  void drainQueue()
}

/** 队列拖动重排：直接把新顺序写回 store（拖拽即改发送顺序） */
function onQueueReorder(items: QueuedMessage[]): void {
  if (queueMerging.value || queueMergeOpen.value) return
  queue.replaceItems(items)
}

/** 队列项预览：单行截断 */
function queuePreview(item: QueuedMessage): string {
  return item.preview.length > 80 ? `${item.preview.slice(0, 80)}…` : item.preview
}

/**
 * 队列项编辑：走独立对话框（QueueEditDialog），不再行内编辑。
 *
 * 行内编辑的三个硬伤：窄面板里只有两行高、图片与附件只能看不能删、
 * 想改一段长文本得在几像素高的框里挪光标。队列项的 images / attachments
 * 快照本来就在（入队后输入框已清空），缺的只是编辑 UI。
 */
const editingItem = ref<QueuedMessage | null>(null)

/** 进入编辑：正文取原始输入（不含模式指令与附件清单） */
function startQueueEdit(item: QueuedMessage): void {
  editingItem.value = item
  editBody.value = item.preview
  queueEditOpen.value = true
}

/** 退出编辑且不落盘 */
function cancelQueueEdit(): void {
  queueEditOpen.value = false
  editingItem.value = null
  editBody.value = ''
}

/**
 * 保存编辑：用改后的正文与附件重建下发载荷（与入队走同一条 buildMessage），
 * preview 同步成用户写的内容。附件清单传回本项自己那份 —— 输入框此刻的附件
 * 属于下一条消息，拿它重建会把本项的文件名抹掉。
 *
 * 图片与附件被删改后必须**连带重建 text**：正文的附件清单是从 attachments
 * 生成的，两者不同步会让模型收到「说了要传哪些文件、实际一个都没带」的载荷。
 */
function commitQueueEdit(payload: {
  text: string
  images: QueuedMessage['images']
  attachments: string[]
}): void {
  const session = props.session
  const item = editingItem.value
  const body = payload.text.trim()
  if (!session || !item || !body) {
    cancelQueueEdit()
    return
  }
  // 附件清单传本项自己那份：输入框此刻的附件属于下一条消息，
  // 拿它重建会把本项的文件名抹掉。
  const text = extras.buildMessage(body, session, { attachments: payload.attachments })
  queue.replaceAttachments(item.id, {
    images: payload.images,
    attachments: payload.attachments,
    text,
    summary: queueEditSummary(payload.images.length, payload.attachments.length),
  })
  queue.updateText(item.id, {
    text,
    preview: body,
    modeCommit: extras.takeModeDirectiveCommit() ?? undefined,
  })
  cancelQueueEdit()
}

/** 队列项副标题：附件与图片数量摘要（与 composer-extras.attachmentSummary 同一口径） */
function queueEditSummary(imageCount: number, fileCount: number): string {
  const parts: string[] = []
  if (fileCount) parts.push(t('omp.queueFiles', { n: fileCount }))
  if (imageCount) parts.push(t('omp.queueImages', { n: imageCount }))
  return parts.join(' · ')
}

// 正在编辑的项被出队 / 清空 / 删掉时不能让编辑态悬空（否则对话框指向一个不存在的项）
watch(
  () => queue.items.map((item) => item.id).join(','),
  () => {
    if (editingItem.value && !queue.items.some((item) => item.id === editingItem.value?.id)) cancelQueueEdit()
  },
)

// 收起的闸门放下后要主动补一次出队：编辑期间 drainQueue 是提前返回的，
// 而上面的 watcher 只盯着 streaming / 队列长度，不看编辑态——
// 不补这一下，用户存完或放弃编辑后消息会一直卡在队列里发不出去。
watch(editingItem, (item, previous) => {
  if (previous && !item) void drainQueue()
})

async function optimize() {
  if (remoteSession.value || !draft.value.trim() || optimizing.value || sending.value) return
  const binding = currentBinding()
  const draftAtStart = draft.value
  // staleness 谓词传进 optimizeDraft：originalPrompt 的写入本身带守卫，
  // 不再依赖切走后清理（清理够不到已被换掉的新会话回退原文，只能把被砸的值再清掉）
  const optimized = await extras.optimizeDraft(draftAtStart, { isStale: () => !isCurrentConversation(binding) })
  if (optimized === null) return
  // 优化在途时切了会话：结果属于旧会话，不写进新会话的草稿
  if (!isCurrentConversation(binding)) return
  draft.value = optimized
}

function restore() {
  if (!originalPrompt.value) return
  draft.value = extras.restoreOriginal()
}

/** Ctrl+↑：打开可搜索的 prompt 历史选择器 */
function openHistoryPicker(): void {
  if (!historyItems.value.length) return
  historyPickerOpen.value = true
}


/**
 * 历史召回是**程序写** draft，与用户手打同为一次 watch 触发。
 * 不做标记的话下面那个 watch 会在召回的同一拍把游标重置，↑ 只能生效一次。
 */
let historyWriteGuard = false
watch(draft, () => {
  if (historyWriteGuard) {
    historyWriteGuard = false
    return
  }
  exitPromptHistory(props.session?.tabId)
})

/**
 * ↑/↓ 召回历史。
 *
 * 只在**光标停在首行（↑）/ 末行（↓）且没有选区**时才接管：多行草稿的中间
 * 位置必须仍然能移动光标，否则用户就没法编辑草稿的第 2 行。
 */
function handleHistoryKeydown(event: KeyboardEvent): boolean {
  const limit = settings.promptHistoryLimit
  if (limit <= 0) return false
  if (event.key === 'ArrowUp' && (event.ctrlKey || event.metaKey)) {
    event.preventDefault()
    openHistoryPicker()
    return true
  }
  if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return false
  // Ctrl/Alt/Shift 加持的方向键另有语义（选词、单词跳转），一律不碰
  if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return false

  const el = event.target as HTMLTextAreaElement | null
  if (!el || typeof el.selectionStart !== 'number') return false
  // 有选区说明用户正在选文本：方向键是「扩展选区」的原生行为，不该被劫持
  if (el.selectionStart !== el.selectionEnd) return false
  // 到达文本边界才接管：↑ 只在光标前没有换行（即处于首行）时召回，
  // ↓ 只在光标后没有换行（即处于末行）时回退草稿。
  // 中间位置一律放行——否则用户没法把光标移到草稿的第 2 行去编辑。
  const before = el.value.slice(0, el.selectionStart)
  const after = el.value.slice(el.selectionEnd)
  const atEdge = event.key === 'ArrowUp' ? !before.includes('\n') : !after.includes('\n')
  if (!atEdge) return false

  const next = stepPromptHistory(props.session?.tabId, event.key === 'ArrowUp' ? -1 : 1, draft.value, limit)
  if (next === null) return false
  event.preventDefault()
  historyWriteGuard = true
  draft.value = next
  // 召回的内容要把光标推到末尾，否则接着打会插到中间
  void nextTick(() => {
    el.setSelectionRange(next.length, next.length)
  })
  return true
}

/** 选择器里选中一条：填进输入框并聚焦，光标在末尾 */
function applyHistoryPick(text: string): void {
  historyPickerOpen.value = false
  resetPromptHistoryCursor(props.session?.tabId)
  historyWriteGuard = true
  draft.value = text
  void nextTick(() => {
    inputRef.value?.focus()
  })
}



function onKeydown(event: KeyboardEvent) {
  if (isImeKeyEvent(event)) return
  // 补全菜单打开时，方向键/Tab/Enter/Esc 归菜单，避免直接发送未补全的命令
  if (handleSlashKeydown(event)) return
  // @ 文件引用菜单同权消费键盘；两个菜单经 fileMentionActive 互斥，不会双开
  if (handleFileMentionKeydown(event)) return

  // prompt 历史：Ctrl+↑ 开选择器，↑/↓ 逐条召回。
  // 必须在斜杠菜单判断之后——菜单打开时方向键归菜单，否则在补全途中会被历史抢走。
  if (handleHistoryKeydown(event)) return
  if (event.key !== 'Enter') return
  // Ctrl/Cmd+Enter：立即执行（打断当前回合并发送）
  if (event.ctrlKey || event.metaKey) {
    event.preventDefault()
    void submitInterrupt()
    return
  }
  if (event.shiftKey) return
  event.preventDefault()
  void submit()
}

/** 只移除本次已发送的附件/图片，等待启动期间用户新加的内容保留。 */
function clearSubmittedExtras(attachmentPaths: string[], imageIds: string[]): void {
  for (let index = extras.attachments.value.length - 1; index >= 0; index -= 1) {
    if (attachmentPaths.includes(extras.attachments.value[index]?.path ?? '')) extras.removeAttachment(index)
  }
  for (let index = extras.images.value.length - 1; index >= 0; index -= 1) {
    if (imageIds.includes(extras.images.value[index]?.id ?? '')) extras.removeImage(index)
  }
}

/**
 * 已发出内容的清理按**会话键**定位，而不是「视图还停在哪个会话」。
 *
 * 成功清理在 await 之后，用户在等回包期间切走（或切到欢迎态导致本组件卸载）时，
 * props.session 已经是别的会话；只改当前 draft/extras 等于哪儿都没擦，
 * 旧会话快照里的草稿/附件会在切回时被原样铺回输入框——看起来没发出去，
 * 再按一次回车就是重复发送。前台情形仍走原路径（清理当前 ref）。
 */
function clearSubmittedState(sessionId: string, submittedDraft: string, attachmentPaths: string[], imageIds: string[]): void {
  if (alive && (props.session?.tabId ?? '') === sessionId) {
    clearSubmittedExtras(attachmentPaths, imageIds)
    if (draft.value === submittedDraft) {
      draft.value = ''
      extras.originalPrompt.value = ''
    }
    return
  }
  clearSubmittedComposerState(composerStateKey(sessionId), { draft: submittedDraft, attachmentPaths, imageIds })
}

/** 发送草稿；流式输出中自动转为入队，避免消息被吞掉 */
async function submit() {
  const text = draft.value.trim()
  const session = props.session
  const binding = currentBinding()
  if (!text || !session || !binding || !isCurrentBinding(binding) || session.state.status.exited || busy.value) return
  if (turnInFlight.value) {
    enqueueCurrent()
    return
  }
  // 启动期间 prompt 会在 OmpSession 内等待 ready；这里先记住快照，
  // 用户等待期间继续输入的新草稿/附件不能被成功回调一起清掉。
  const attachmentPaths = extras.attachments.value.map((item) => item.path)
  const imageIds = extras.images.value.map((item) => item.id)
  const draftAtSubmit = draft.value
  sending.value = true
  const startedAt = performance.now()
  try {
    // 打字批准计划：宿主先恢复会话档位（引擎 overlay + 模式记账），再按执行档
    // 拼装指令。按钮路径走 runPlanConfirm，打字路径没有等价物——不恢复的话
    // session.chatMode 停在 plan，引擎 always-ask 会把每个写工具拦下弹审批。
    const planApproval = (await props.onBeforeSend?.(text)) === true
    const message = extras.buildMessage(text, session, { planApproval })
    // 记账发送成功后提交：失败不提交（草稿保留，重发时按旧签名重拼指令）
    const modeCommit = extras.takeModeDirectiveCommit()
    await session.prompt(message, 'followUp', extras.buildImages())
    // 草稿/附件按会话键清理（切走也要落到它自己的快照上），记账仍按稳定会话身份：
    // taskId 迁移（new-<ts> → 文件 id）是同一会话，不能因为 taskId 变了就跳过
    clearSubmittedState(binding.sessionId, draftAtSubmit, attachmentPaths, imageIds)
    if (isCurrentConversation(binding)) {
      modeCommit?.()
      emit('sent', text, binding)
      // 已发送的正文进 prompt 历史（失败不入栈：重发时草稿还在，不该记两次）
      pushPromptHistory(props.session?.tabId, text)
    }
    logComposerSuccess(binding, 'submit', startedAt)
  } catch (error) {
    logComposerError(binding, 'submit', error)
    if (isCurrentBinding(binding)) toast(error instanceof Error ? error.message : t('omp.sendFailed'), { type: 'error' })
  } finally {
    if (isCurrentBinding(binding)) sending.value = false
  }
}

/** Ctrl+Enter：有草稿发草稿，否则发队首；流式中打断当前回合立即执行 */
async function submitInterrupt() {
  const session = props.session
  const binding = currentBinding()
  // queue.draining 必须一起看：出队/插话/立即执行三条路径都持这把锁，
  // 只判 sending 的话，abort 的 await 窗口里 watcher 也能把同一个队首取走 → 发两次
  // awaitingResponse 要单独挡回来：它不是本地忙态（busy 已不含它），但此刻回合还没
  // 真正开跑，既打断不了也没有第二个回合槽可插 —— 直发 prompt 会和正在起步的
  // 回合并发抢槽。这条窗口里用户仍可照常用回车把消息排进队列。
  if (
    !session ||
    !binding ||
    !isCurrentBinding(binding) ||
    session.state.status.exited ||
    busy.value ||
    sending.value ||
    queue.draining ||
    (session.state.status.streaming ? false : session.state.status.awaitingResponse)
  ) return
  const text = draft.value.trim()
  const draftAtSubmit = draft.value
  // 单独取键：await 之后 binding 会被 isCurrentBinding 的否定分支窄化成 never
  const boundSessionId = binding.sessionId
  const attachmentPaths = extras.attachments.value.map((item) => item.path)
  const imageIds = extras.images.value.map((item) => item.id)
  const head = queue.head

  let payload: { text: string; images: QueuedMessage['images']; behavior: StreamBehavior } | null = null
  let modeCommit: (() => void) | null = null
  if (text) {
    // 入队保留 UI 字段（id/name/preview）：队列项与编辑对话框靠它们认人与展示，
    // 真正下发前再由 toOmpImages 剥成线格式。
    payload = { text: extras.buildMessage(text, session), images: extras.buildQueuedImages(), behavior: 'followUp' }
    modeCommit = extras.takeModeDirectiveCommit()
  } else if (head) {
    payload = { text: head.text, images: head.images, behavior: head.behavior }
  }
  if (!payload) return
  // 线格式在真正下发前剥一次：payload.images 仍带 UI 字段（供删图与记账），
  // 发给 omp 的只该有 type/data/mimeType。
  const wireImages = toOmpImages(payload.images)

  sending.value = true
  acquireDrain()
  const startedAt = performance.now()
  try {
    if (session.state.status.streaming) {
      await session.abortAndPrompt(payload.text, wireImages)
    } else {
      await session.prompt(payload.text, payload.behavior, wireImages)
    }
    // 切走/卸载时仍要把已发出的正文从它自己的会话快照里摘掉（否则切回来就是重发源），
    // 记账/出队只对「仍绑着该会话」的实例做
    if (!isCurrentBinding(binding)) {
      if (text) clearSubmittedState(boundSessionId, draftAtSubmit, attachmentPaths, imageIds)
      return
    }
    modeCommit?.()
    // 成功后才清草稿/出队：失败时内容原样保留，且 sending 防护避免 Ctrl+Enter 重复触发并发下发
    if (text) {
      emit('sent', text, binding)
      clearSubmittedState(boundSessionId, draftAtSubmit, attachmentPaths, imageIds)
    } else if (head) {
      head.modeCommit?.()
      queue.remove(head.id)
    }
    logComposerSuccess(binding, 'submitInterrupt', startedAt)
  } catch (error) {
    logComposerError(binding, 'submitInterrupt', error)
    if (isCurrentBinding(binding)) toast(error instanceof Error ? error.message : t('omp.sendFailed'), { type: 'error' })
  } finally {
    if (isCurrentBinding(binding)) sending.value = false
    releaseDrain()
  }
}

/* ---------- 图片（多模态 images 字段）：粘贴 / 拖入，不再提供独立选图入口 ---------- */

/** 大图预览：点击缩略图打开 AppImageViewer（按应用窗口适配，可缩放 / 平移 / 关闭） */
const previewOpen = ref(false)
const previewIndex = ref(0)
const previewTrigger = shallowRef<HTMLElement | null>(null)
const previewUrls = computed(() => images.value.map((image) => image.preview))
const previewCaption = computed(() => images.value[previewIndex.value]?.name ?? '')
function openImagePreview(index: number, trigger: EventTarget | null): void {
  if (!(trigger instanceof HTMLElement)) return
  previewIndex.value = index
  previewTrigger.value = trigger
  previewOpen.value = true
}

async function onPaste(event: ClipboardEvent) {
  if (!remoteSession.value) {
    await extras.handlePaste(event)
    return
  }
  const data = event.clipboardData
  if (!data || data.getData('text/plain')) return
  const hasFile = Array.from(data.items ?? []).some((item) => item.kind === 'file')
  if (!hasFile) return
  event.preventDefault()
  toast(t('omp.remoteDev.attachmentsLocalOnly'), { type: 'info' })
}

/**
 * 切会话时收掉输入栏自己的瞬时 UI 状态。
 *
 * 工作台是「单个 ComposerBar 换 activeSession」的架构，这些 ref 挂在组件实例上，
 * 不重置的话：会话 A 打开的历史面板 / 目标弹窗 / 大图预览会原样留在会话 B，
 * 「思考档手动选过」的标记还会让 B 的切模型逻辑按 A 的选择走——都是显示状态串会话。
 * 与 composerSnapshots、session-ui-state 同一思路：会话级 UI 随绑定清。
 * 草稿 / 附件 / 图片那类**内容**不在此列：它们在另一个 watch 里按 tabId 存取，
 * 切回来要还原（见 applyComposerSnapshot）。
 */
watch(
  () => props.session?.tabId ?? '',
  () => {
    historyPickerOpen.value = false
    goalOpen.value = false
    thinkingTouched.value = false
    editingItem.value = null
    previewOpen.value = false
    previewIndex.value = 0
  },
)

/* 快捷键说明已搬到侧栏顶排（WorkbenchSidebar）：里面一半是全局键，
   只在会话里露出来等于让全局能力在没开会话时不可见。 */

/** 快捷提示词回填；错误恢复可用 overwrite:false，避免覆盖等待期间的新输入。返回是否真的回填了。 */
async function fillDraft(text: string, options: { overwrite?: boolean } = {}): Promise<boolean> {
  if (options.overwrite === false && draft.value.trim()) return false
  const binding = currentBinding()
  draft.value = text
  originalPrompt.value = ''
  await nextTick()
  // 回填在途时切了会话：正文已随快照留在旧会话，focus 和成功返回不再给新会话
  // （用稳定会话身份判定：taskId 迁移是同一会话，不算切换）
  if (!isCurrentConversation(binding)) return false
  // v0.16.0 起 MyTextArea expose focus()
  inputRef.value?.focus()
  return true
}

/* ---------- 从文件树 / 文件预览拖进来的引用 ---------- */

/**
 * 落点插入：把拖进来的文件引用拼到光标处。
 *
 * 光标位置取 `cursorPos`（textarea 的 keyup/click/select 都在同步它），
 * 取不到时落到末尾——与 `use-file-mentions` 的 accept 同一套「替换区间 +
 * nextTick 写回光标」写法，只是这里没有 token 区间可替换，只做插入。
 *
 * 三种 payload（见 services/omp/file-reference.ts）：
 * - 只带 path → `@路径 `（整份引用，omp 自己去读）；
 * - 带行区间与文本 → `@路径#L起-L止` + 选中原文的引用块。
 */
function onInsertDraft(event: Event): void {
  const payload = (event as CustomEvent<DraftDropPayload>).detail
  if (!payload?.path) return
  const inserted = insertDraftText(draft.value, buildDropText(payload), cursorPos.value)
  draft.value = inserted.draft
  // 回写光标位置：连续拖入第二项时要从上一项之后接着插，不能落回旧位置
  cursorPos.value = inserted.caret
  void nextTick(() => {
    inputRef.value?.focus()
    inputRef.value?.setCaret(inserted.caret)
  })
}

onMounted(() => {
  window.addEventListener(INSERT_DRAFT_EVENT, onInsertDraft)
})
onBeforeUnmount(() => {
  window.removeEventListener(INSERT_DRAFT_EVENT, onInsertDraft)
})

/* ---------- 扩展预填输入框（omp UI 子协议 set_editor_text） ---------- */
/**
 * 采纳扩展请求的输入框预填。
 *
 * 观察的是**当前会话**的 state（ComposerBar 只绑 activeSession），所以后台会话
 * 发的预填不会流进用户眼前的草稿：它留在各自会话上，等用户切回该会话时才被采纳。
 *
 * 两条约束，缺一条就是「界面行为与用户预期错位」：
 * 1. 草稿非空一律跳过：用户正在写的内容不能被预填覆盖（扩展下次再发即可）；
 * 2. 无论采纳与否都清掉 state.editorPrefill：否则「先写草稿 → 切走 → 回来」会
 *    看到一帧迟到的预填，突然盖住刚敲的内容。
 */
watch(
  () => props.session?.state.editorPrefill,
  (prefill) => {
    if (!prefill) return
    const target = props.session?.state
    if (!target) return
    // 无论采纳与否都消费掉这帧（见约束 2）
    target.editorPrefill = null
    if (draft.value.trim()) return
    void fillDraft(prefill.text)
  },
  { deep: false },
)

/**
 * 应用一条提示词（输入区上沿的提示词 chip）。
 * - 内容含「单独一行 enter」→ 等同于自动按下回车：首段直接发出，其余分段按顺序排进
 *   待提交队列，上一段回合结束后再发下一段（顺序可继续在队列里调整/删除）；
 * - 不含 enter 行 → 只回填草稿，等用户自己回车（保持原有行为）。
 */
async function applyPrompt(text: string): Promise<void> {
  const binding = currentBinding()
  const { segments, autoSend } = parsePromptSequence(text)
  if (!autoSend) {
    await fillDraft(text)
    return
  }
  // 草稿非空：不覆盖也不自动发送，别把用户正在写的内容冲掉
  if (!(await fillDraft(segments[0], { overwrite: false }))) return
  const draftAtSend = draft.value
  await submit()
  // 发送在途时切了会话：首段随快照留在旧会话，剩余分段不能再排进新会话的队列。
  // 稳定会话身份判定：taskId 迁移（new-<ts> → 文件 id）是同一会话，迁移期间
  // submit 在途不能丢掉后续分段（isCurrentBinding 会误判成切换）
  if (!isCurrentConversation(binding)) return
  // 草稿没被消费 = submit 中途早退（会话忙/已退出/无会话）：整条序列按序入队，避免首段留在草稿里反而排在最后
  if (draft.value === draftAtSend) {
    draft.value = ''
    extras.resetAfterSend()
    segments.forEach((item, index) => enqueueText(item, { withAttachments: index === 0 }))
    return
  }
  // 附件与图片归首段消息，后续分段不重复携带
  for (const item of segments.slice(1)) enqueueText(item, { withAttachments: false })
}

defineExpose({
  submit,
  fillDraft,
  applyPrompt,
  /** 悬浮态下消息流要靠它留底部内边距：本卡实测高度（px，ResizeObserver 持续更新）。
   *  取 0 表示尚未量到（挂载前/已卸载），宿主此时应回落静态兜底值。 */
  height: computed(() => composerHeight.value),
  focus: () => inputRef.value?.focus(),
  /** 宿主把拖入的文件路径转交进来（Tauri drag-drop 事件在页面层统一接管）。
   *  内部按扩展名分流：图片进图片通道（真多模态），其余进附件清单。 */
  addDroppedPathsSplit: (paths: string[]) => remoteSession.value ? Promise.resolve({ images: 0, files: 0 }) : extras.addDroppedPathsSplit(paths),
})
</script>

<template>
  <div ref="root" class="composer-bar" :aria-busy="!sessionReady">
    <!-- 本次会话变更胶囊：固定锚在输入卡正上方居中，不占输入卡内部高度，不随消息流滚动。 -->
    <div
      v-if="sessionChanges && sessionChanges.changes.changes.length"
      class="composer-changes-anchor"
    >
      <SessionChangesPill
        :changes="sessionChanges"
        :workspace="remoteScope?.workspace ?? session?.cwd"
        @open-all="emit('open-session-changes')"
        @open-file="(root, path) => emit('open-session-change', root, path)"
      />
    </div>

    <!-- 快捷提示词条：宿主以 prompts 插槽传入，收进输入卡顶部（embed 形态去自带内边距）。
         下边框与控件行上方那条同款：把「选提示词 / 写内容 / 调参数」分开。 -->
    <div v-if="$slots.prompts" class="composer-prompts">
      <slot name="prompts" />
    </div>

    <!-- 目标模式（goal）：常驻挂载（内部仅在已有目标时渲染芯片）；
         无目标时点下方控件行的目标按钮即可新建。 -->
    <div v-if="session && !remoteSession" class="composer-goal">
      <GoalChip v-model="goalOpen" :session="session" />
      <LoopChip :session="session" />
    </div>

    <!-- 待提交队列：流式中回车排到这里，可拖动排序 / 编辑 / 立即执行 / 删除 -->
    <div v-if="queue.items.length" class="composer-queue">      <div class="queue-head">
        <MyIcon name="List" class="queue-icon" />
        <span class="queue-title">{{ t('omp.queueTitle', { n: queue.items.length }) }}</span>
        <span class="queue-hint">{{ t('omp.queueHint') }}</span>
        <span class="queue-flex" />
        <button
          v-if="queueMergeAvailable && queue.items.length > 1"
          type="button"
          class="queue-btn queue-merge-btn"
          :disabled="queue.draining || sending || queueMergeOpen || !!editingItem"
          :aria-busy="queueMerging"
          @click="queueMerging ? cancelQueueMerge() : consolidateQueue()"
        >
          <MyIcon name="Connection" />
          {{ queueMerging ? t('omp.queueMergeCancel') : t('omp.queueMerge') }}
        </button>
        <button type="button" class="queue-btn" @click="queue.clear()">{{ t('omp.queueClear') }}</button>
      </div>
      <!-- 排序走拖动手柄；keyboard 让整行可聚焦，↑/↓/Home/End 同样能改顺序（键盘可达）。
           该 prop 的默认值本就是 true，这里显式写出：依赖库默认值等于把「键盘可达」
           这条不变量寄托在别人身上，myui 一改默认就静默失效。 -->
      <MyDraggableList
        :model-value="queue.items"
        item-key="id"
        handle-only
        keyboard
        class="queue-list"
        @update:model-value="onQueueReorder"
      >
        <template #default="{ item, index, dragging, handleProps }">
          <div class="queue-item" :class="{ 'is-head': index === 0, 'is-dragging': dragging }">
            <span class="drag-grip" :title="t('omp.dragToReorder')" v-bind="handleProps" />
            <span class="queue-index">{{ index + 1 }}</span>
            <span class="queue-text" :title="item.text">{{ queuePreview(item) }}</span>
            <span v-if="item.summary" class="queue-summary">{{ item.summary }}</span>
            <MyTooltip :content="t('omp.queueEdit')" placement="top">
              <button
                type="button"
                class="queue-btn"
                :aria-label="`${t('omp.queueEdit')}: ${queuePreview(item)}`"
                @click="startQueueEdit(item)"
              >
                <MyIcon name="EditPen" />
              </button>
            </MyTooltip>
            <MyTooltip :content="t('omp.queueRunNow')" placement="top">
              <button type="button" class="queue-btn queue-run" @click="runQueuedNow(item.id)">
                <MyIcon name="VideoPlay" />
              </button>
            </MyTooltip>
            <MyTooltip :content="t('omp.queueRemove')" placement="top">
              <button type="button" class="queue-btn" @click="queue.remove(item.id)">
                <MyIcon name="Close" />
              </button>
            </MyTooltip>
          </div>
        </template>
      </MyDraggableList>
      <div v-if="sessionQueued" class="queue-omp">{{ t('omp.queueOmpCount', { n: sessionQueued }) }}</div>
      <!-- omp 原生队列（只读）：本地队列空、但 omp 侧排了消息时给出内容而不只是个数。
           不可编辑——omp 的 promote / remove 按消息文本寻址，重名即误操作。 -->
      <div v-if="nativeQueueRows.length" class="queue-native">
        <div class="queue-native-head">{{ t('omp.queueNativeTitle') }}</div>
        <div v-for="(row, index) in nativeQueueRows" :key="`${row.kind}-${index}`" class="queue-native-row">
          <span class="queue-native-kind">{{ row.kind === 'steering' ? t('omp.queueNativeSteer') : t('omp.queueNativeFollow') }}</span>
          <span class="queue-native-text">{{ row.text }}</span>
          <span v-if="row.live" class="queue-native-live">{{ t('omp.queueNativeLive') }}</span>
        </div>
      </div>
    </div>

    <!-- 队列项编辑对话框：独立窗口宽度够写长文本，也能删图/删附件
         （行内编辑只有两行高、附件只能看不能删） -->
    <QueueEditDialog
      v-model:open="queueEditOpen"
      :item="editingItem"
      :body="editBody"
      @save="commitQueueEdit"
    />
    <QueueConsolidationDialog
      :open="queueMergeOpen"
      :groups="queueMergeGroups"
      :items="queueMergeSnapshot"
      :stale="queue.revision !== queueMergeRevision"
      @update:open="onQueueMergeOpen"
      @update:groups="queueMergeGroups = $event"
      @confirm="applyQueueMerge"
    />

    <!-- 图片缩略图：点击打开大图查看器（AppImageViewer，按应用窗口适配） -->
    <div v-if="images.length" class="composer-images">
      <span v-for="(image, index) in images" :key="image.id" class="image-chip">
        <button
          type="button"
          class="image-thumb"
          :title="t('omp.messageImageZoom')"
          :aria-label="`${t('omp.messageImageZoom')}: ${image.name}`"
          @click="openImagePreview(index, $event.currentTarget)"
        >
          <img :src="image.preview" :alt="image.name" />
        </button>
        <button
          type="button"
          class="image-remove"
          :title="t('omp.imageRemove')"
          @click="extras.removeImage(index)"
        >
          <MyIcon name="Close" />
        </button>
      </span>
    </div>

    <div v-if="attachments.length" class="composer-attachments">
      <span v-for="(item, index) in attachments" :key="item.path" class="attach-chip" :title="item.path">
        <MyIcon name="Document" />
        <span class="attach-name">{{ item.name }}</span>
        <button type="button" class="attach-remove" :title="t('omp.attachmentRemove')" @click="extras.removeAttachment(index)">
          <MyIcon name="Close" />
        </button>
      </span>
    </div>

    <SlashCommandMenu
      v-if="slashVisible"
      :commands="slashMatches"
      :active-index="slashIndex"
      :total="slashMatchCount"
      :sub="slashSub"
      :id="slashListboxId"
      :ceiling="menuCeiling"
      :aria-label="t('omp.inputPlaceholder')"
      @accept="acceptSlash"
      @hover="slashIndex = $event"
    />

    <FileMentionMenu
      v-if="fileMentionActive"
      :hits="fileMentionMatches"
      :active-index="fileMentionIndex"
      :id="fileMentionListbox"
      :ceiling="menuCeiling"
      @accept="acceptFileMention"
      @hover="fileMentionIndex = $event"
    />

    <!-- 输入面：iOS 浮层语言的内嵌玻璃槽（见 .composer-input）。
         槽是 div 而不是给 textarea 加背景——autosize 会把行内 min-height 写在
         textarea 上，直接改它会在长高时把背景一起撑出圆角外。
         data-text-drop：文件树/预览拖拽的合法落点（use-text-drag 的 elementFromPoint
         向上找带这个属性的祖先，命中即高亮；松手在 ComposerBar 里插入引用）。 -->
    <div class="composer-input" data-text-drop>
      <ComposerTextarea
        ref="inputRef"
        v-model="draft"
        role="combobox"
        aria-autocomplete="list"
        :aria-expanded="slashVisible || fileMentionActive"
        :aria-controls="fileMentionActive ? fileMentionListbox : slashListboxId"
        :aria-activedescendant="fileMentionActiveOptionId ?? slashActiveOptionId"
        :aria-label="t('omp.inputPlaceholder')"
        :autosize="{ minRows: 3, maxRows: 14 }"
        :placeholder="t('omp.inputPlaceholder')"
        :disabled="!props.session || props.session.state.status.exited || optimizing"
        @keydown="onKeydown"
        @keyup="syncCursor"
        @input="syncCursor"
        @click="syncCursor"
        @select="syncCursor"
        @compositionstart="composing = true"
        @compositionend="composing = false"
        @paste="onPaste"
      />
    </div>

    <div v-if="dictation.active.value" class="dictation-preview" aria-live="polite">
      <span v-if="dictationRecording" class="dictation-level" aria-hidden="true">
        <span class="dictation-level-bar" :style="{ transform: `scaleY(${dictationLevelScale})` }" />
      </span>
      <span class="dictation-preview-text">
        {{
          dictationPreparing
            ? dictation.preparingText.value
            : dictation.state.value.preview || t('omp.dictationListening')
        }}
      </span>
      <button
        v-if="dictationPreparing"
        type="button"
        class="dictation-cancel"
        @click="dictation.stop()"
      >
        {{ t('common.cancel') }}
      </button>
    </div>

    <div ref="controlsRef" class="composer-controls" :class="{ 'is-collapsed': controlsCollapsed }">
      <MyTooltip v-if="!remoteSession" :content="t('omp.attachFiles')" placement="top">
        <button type="button" class="tool-btn" :aria-label="t('omp.attachFiles')" :disabled="optimizing" @click="extras.attach">
          <MyIcon name="Plus" />
        </button>
      </MyTooltip>

      <MyTooltip v-if="dictationAvailable" :content="dictationTip" placement="top">
        <button
          type="button"
          class="tool-btn dictation-btn"
          :class="{ 'is-dictating': dictation.active.value && !dictationPreparing, 'is-preparing': dictationPreparing }"
          :aria-label="dictationTip"
          :aria-pressed="dictation.active.value"
          :aria-disabled="dictationPreparing ? 'true' : undefined"
          :disabled="!props.session || props.session.state.status.exited || optimizing"
          @click="dictation.toggle"
        >
          <MyIcon name="VoiceWave" />
        </button>
      </MyTooltip>

      <!-- 对话模式（ZCode 四档）：图标 + 名称 + 说明的富下拉 -->
      <MyTooltip v-if="!remoteSession" :content="currentModeMeta ? t(currentModeMeta.tipKey) : ''" :disabled="!currentModeMeta" placement="top">
        <MyDropdown
          :items="modeMenuItems as unknown as MyDropdownItem[]"
          trigger="click"
          placement="top-start"
          @command="onModeCommand"
        >
          <button
            type="button"
            class="tool-btn mode-btn"
            :aria-label="currentModeMeta ? t(currentModeMeta.labelKey) : t('omp.chatModeLabel')"
          >
            <span class="mode-dot" :style="{ background: modeDotColor }" />
            <span class="mode-btn-label">{{ currentModeMeta ? t(currentModeMeta.labelKey) : '' }}</span>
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

      <!-- 次要图标簇（优化 / 会话规则 / 目标 / 还原）：一行放不下时整组收进行尾
           「更多」弹层。收纳与否由 use-collapsible-row 按实测行宽判定，不写断点：
           模型名长短、运行指示出现与否都会改行宽，断点猜不准。 -->
      <span v-if="!controlsCollapsed && !remoteSession" ref="secondaryRef" class="composer-secondary">
        <MyTooltip
          :content="optimizing ? t('omp.optimizing') : originalPrompt ? t('omp.optimizeRestoreHint') : t('omp.optimizePrompt')"
          placement="top"
        >
          <button
            type="button"
            class="tool-btn optimize-btn"
            :aria-label="optimizing ? t('omp.optimizing') : t('omp.optimizePrompt')"
            :disabled="!draft.trim() || sending || optimizing || draft.trimStart().startsWith('/')"
            @click="optimize"
          >
            <!-- 呼吸而非旋转：优化提示词是一次性的本地动作，期间不产出、也不确定成败；
                 转圈会把它读成排在队里的持续任务。与侧栏存活灯同一档 .is-pulse，
                 节奏与曲线完全一致；scale 是 transform，不影响按钮尺寸与布局。 -->
            <MyIcon name="MagicStick" :class="{ 'is-busy': optimizing, 'is-pulse': optimizing }" />
          </button>
        </MyTooltip>

        <MyTooltip :content="t('omp.flowSaveCurrent')" placement="top">
          <button type="button" class="tool-btn flow-save-btn" :aria-label="t('omp.flowSaveCurrent')" @click="emit('save-flow')">
            <MyIcon name="Star" />
          </button>
        </MyTooltip>

        <!-- 会话规则：紧挨优化提示词。挂载条数角标（0 条不显示） -->
        <MyTooltip :content="t('omp.sessionRulePanelTitle')" placement="top">
          <button
            type="button"
            class="tool-btn rule-btn"
            :class="{ 'is-active': attachedRuleCount > 0 }"
            :aria-label="t('omp.sessionRulePanelTitle')"
            @click="emit('open-memories')"
          >
            <MyIcon name="Collection" />
            <span v-if="attachedRuleCount > 0" class="rule-btn-count">{{ attachedRuleCount }}</span>
          </button>
        </MyTooltip>

        <!-- 目标模式（goal）：有目标时高亮，点开管理；无目标时点开新建 -->
        <MyTooltip :content="t('omp.goalTitle')" placement="top">
          <button
            type="button"
            class="tool-btn goal-btn"
            :class="{ 'is-active': !!session?.state.goal }"
            :aria-label="t('omp.goalTitle')"
            @click="goalOpen = true"
          >
            <MyIcon name="Aim" />
          </button>
        </MyTooltip>

        <MyTooltip v-if="originalPrompt" :content="t('omp.restoreOriginal')" placement="top">
          <button type="button" class="tool-btn restore-btn" :aria-label="t('omp.restoreOriginal')" @click="restore">
            <MyIcon name="RefreshLeft" />
          </button>
        </MyTooltip>
      </span>
      <ComposerMore
        v-else-if="!remoteSession"
        :items="moreItems"
        :label="t('omp.composerMore')"
        @action="onMoreAction"
        @toggle="onMoreToggle"
        @choose="onMoreChoose"
      />

      <!-- 运行指示：贴着左侧工具图标的一枚小胶囊（表盘 + 已跑时长）。
           此前这轮耗时只出现在每问小结行，而小结行要等该轮**结束**才渲染——
           正在跑的时候那里是空的，长任务期间输入栏毫无反馈（用户反馈「偶尔消失」）。
           挂在 liveTurn 上，跑完即隐；宽限期让它扛过工具调用间隙不闪断。
           位置随参考图放在工具条左侧而非正中：那里是「这轮在发生什么」的语义区，
           正中那段空白留给弹性占位，视觉上更安静。 -->
      <span v-if="!remoteSession && liveTurn" class="turn-running">
        <!-- role=status 只套在**不变**的标签上：套在整枚胶囊上会让读屏器每秒
             把「运行中 42秒」整句重报一遍（aria-live 按 text 变化触发）。
             标签挂载时播报一次「运行中」，表盘与秒数对读屏隐藏（视觉信息，无增量语义）。 -->
        <span class="turn-running-dial" aria-hidden="true">
          <MyIcon name="Loading" class="is-busy is-spin" />
        </span>
        <span class="turn-running-label" role="status">{{ t('omp.turnRunning') }}</span>
        <span v-if="liveElapsedText" class="turn-running-time" aria-hidden="true">{{ liveElapsedText }}</span>
      </span>

      <!-- 本轮运行中的子智能体 / 终端：只有「图标 + 数字」，紧跟运行时长。
           从每问小结行搬到这里：那里一回合结束就定格，数字会变成上一轮的历史读数；
           输入栏才是「这一轮还在跑」的现场。数字随 liveTurn 一起隐现。 -->
      <template v-if="!remoteSession && liveTurn">
        <span v-if="liveRunCounts.agents > 0" class="live-count" :title="t('omp.hudAgentsTitle')">
          <MyIcon name="Robot" class="live-count-icon is-busy is-pulse" />
          <span class="live-count-num">{{ liveRunCounts.agents }}</span>
        </span>
        <span v-if="liveRunCounts.terminal > 0" class="live-count" :title="t('omp.hudTerminalTitle')">
          <MyIcon name="Terminal" class="live-count-icon is-busy is-pulse" />
          <span class="live-count-num">{{ liveRunCounts.terminal }}</span>
        </span>
      </template>

      <!-- 我自己打开的终端（PTY）运行数：与上面的 agent 终端计数分开，且不随
           liveTurn 隐现——agent 没在跑时终端里照样有东西在跑。点它展开底部面板。 -->
      <span
        v-if="!remoteSession && myTerminalRunning > 0"
        class="live-count"
        :title="t('omp.hudMyTerminalTitle')"
        role="button"
        tabindex="0"
        @click="emit('open-terminal')"
        @keydown.enter.prevent="emit('open-terminal')"
        @keydown.space.prevent="emit('open-terminal')"
      >
        <MyIcon name="Monitor" class="live-count-icon is-busy is-pulse" />
        <span class="live-count-num">{{ myTerminalRunning }}</span>
      </span>

      <span class="composer-flex" />

      <!-- 模型选择：搜索优先 + 供应商分组下钻（上百条模型平铺滚不动）。
             核心四项之一，永不收纳；行宽实在不够时只有它的名字走省略号
             （完整名由 title 与下拉面板承担） -->
      <span v-if="!remoteSession && controlsCollapsed" class="composer-params">
        <ModelPicker
          v-model="modelValue"
          :models="models"
          :label="modelPickerLabel"
          :provider-aliases="providerAliases"
          :provider-order="providerOrderList"
          :model-order="settings.declaredModelOrder"
          :loading="modelsLoading"
          @manage="emit('manage-models')"
        />
      </span>
      <span v-else class="composer-params">
        <ModelPicker
          v-model="modelValue"
          :models="models"
          :label="modelPickerLabel"
          :provider-aliases="providerAliases"
          :provider-order="providerOrderList"
          :model-order="settings.declaredModelOrder"
          :loading="modelsLoading"
          :disabled="!props.session || !models.length || props.session.backend === 'hermes'"
          :can-manage="!remoteSession"
          @manage="emit('manage-models')"
        />
      </span>

      <!-- 尾部可收纳组：思考档位 + 服务层级开关（极速 / 低优先级）。
           与左侧图标簇同一个开关位：放不下就一起收进「更多」，
           收完整行只剩核心四项，模型名才不必被截到读不出来。 -->
      <span
        v-if="!controlsCollapsed"
        ref="tailRef"
        class="composer-tail"
      >
        <!-- 思考等级：可选档位来自 omp 逐模型上报的 thinking.efforts。
             filterable 必须关：EP 筛选输入框默认占位约 150px（size=20），
             不关的话 width:auto 的 trigger 永远比选中文字宽一截。 -->
        <MyTooltip :content="thinkingTip" placement="top">
          <div v-if="thinkingOptions.length" class="level-select">
            <MySelect
              v-model="thinkingValue"
              :options="thinkingOptions"
              size="small"
              :filterable="false"
              :clearable="false"
              style="width: auto"
              :placeholder="t('omp.thinking')"
              :aria-label="t('omp.thinking')"
            />
          </div>
        </MyTooltip>

        <!-- 极速模式：只在当前模型能切服务层级时出现（同 slowSupported 的门控原则） -->
        <MyTooltip v-if="!remoteSession && fastSupported" :content="t('omp.fastMode')" placement="top">
          <MyToggle v-model="fastValue" size="small" :aria-label="t('omp.fastMode')" />
        </MyTooltip>

        <!-- 低优先级模式：只在 omp 上报支持时出现（不支持时 omp 会直接报错，
             常驻一个必然失败的开关只会让人反复试）。 -->
        <MyTooltip v-if="!remoteSession && slowSupported" :content="slowTip" placement="top">
          <MyToggle v-model="slowValue" size="small" :aria-label="t('omp.slowMode')" />
        </MyTooltip>
      </span>

      <MyButton
        v-if="streaming"
        class="send-btn"
        size="small"
        variant="danger"
        outline
        :disabled="stopping"
        @click="stopTurn()"
      >
        {{ t('omp.stop') }}
      </MyButton>
      <MyButton
        v-else
        class="send-btn"
        size="small"
        variant="primary"
        :disabled="!draft.trim() || !props.session || optimizing || sending"
        :loading="sending"
        :aria-label="t('omp.send')"
        @click="submit"
      >
        <span class="send-btn-label">{{ t('omp.send') }}</span>
        <!-- 纸飞机 = 库内 Promotion（v1.48.10 起映射到 lucide send；此前误映射成喇叭）；
             文字标签被 .send-btn-label 藏了，只留图形。 -->
        <MyIcon name="Promotion" class="send-btn-icon" />
      </MyButton>
    </div>

    <!-- 图片大图查看器：铺满应用窗口，Esc / 关闭按钮 / 点空白处退出 -->
    <AppImageViewer
      v-if="previewOpen && previewUrls.length"
      :urls="previewUrls"
      :initial-index="previewIndex"
      :caption="previewCaption"
      :opener="previewTrigger"
      @close="previewOpen = false"
    />

    <!-- prompt 历史选择器（Ctrl+↑）：复用 MyCommandPalette，与 Ctrl+K 全局搜索同一套
         过滤与键盘导航。hotkey=false：热键由输入框自己拦（方向键要先让给斜杠菜单）。 -->
    <MyCommandPalette
      :model-value="historyPickerOpen"
      :items="historyItems"
      :placeholder="t('omp.promptHistoryPlaceholder')"
      :max-visible="30"
      :hotkey="false"
      @update:model-value="historyPickerOpen = $event"
    />
  </div>
</template>

<style scoped lang="scss">
.composer-bar {
  /* 悬浮：贴在消息流列底。absolute 而非 sticky——
     sticky 仍占布局高度，而消息流又叠加了 --composer-h 的 padding-bottom，
     两边重复抵消，滚到底时底部会空出两倍卡高（实测 444px）；同时
     ResizeObserver 改高度 → padding 变 → 卡片尺寸变 → 再触发 RO，互相喂。
     absolute 让本卡完全脱离文档流，消息流 flex:1 撑满整列（不再被它挤短），
     滚动时消息从卡下方滑过、玻璃模糊糊的是正在滚动的正文；静置贴底时
     由消息流的 padding-bottom 保证最后一条停在卡上方。
     定位基准是 .session-stream（它已有 position: relative）。 */
  position: absolute;
  left: 0;
  /* 右边界与状态条 / 正文 / 右上角任务面板同一条线：自身留白 + $space-4
     （正文右内边距 10px + 滚动条槽 6px 恒等于它）。大于槽宽，卡不会压住
     滚动条（用户 2026-11-25 报过遮挡）。
     不写 SCSS 插值：$space-4 在 calc() 里由 Dart Sass 直接求值，
     块内出现花括号会截断 tests/ 里的规则块切片。 */
  right: calc(var(--stream-pad-right, 0px) + $space-4);
  bottom: 0;
  z-index: 8;
  display: flex;
  flex-direction: column;
  /* 层间距统一 3px（用户拍板：提示词条 / 输入面 / 操作条每一层等距；
     不在 $space 阶梯上，勿“顺手规范”成 4px/8px） */
  gap: 3px;
  /* 与顶栏状态条同构（见 motion-switch 契约测试）：两张卡内边距必须一致，
     2026-10-05 按用户反馈一起从 $space-3 收薄到 $space-2 */
  padding: $space-2 $space-4;
  /* 底边单独让出安全区：手势条机型 env() 约 34px，不给让位时输入面与发送键
     落在系统手势区里点不到。桌面 env() 为 0，取值回落到 $space-2 不变。 */
  padding-bottom: max($space-2, env(safe-area-inset-bottom, 0px));
  /* 四角全圆的浮卡（与欢迎页输入卡同语言）：外层内容框自带 $space-2 内边距，
     四角圆得开、底角露出的是框面而不是窗口边。
     与顶部状态条同构（契约见 tests/motion-switch.test.ts）：同圆角、同描边、
     同投影、同内边距——两张卡是同一屏的一对，圆角必须一致。 */
  border: 1px solid var(--border-subtle);
  border-radius: $radius-lg;
  /* 悬浮卡族玻璃底：与顶部状态条共用 --glass-bg-float（见 tokens.scss）。
     它比 strong 档（基线 0.7）更透——本卡此刻压在滚动的消息流之上，
     背后就是正文，模糊要能透出内容才有「悬浮」的层次感（对齐参考图的输入栏观感）。
     仍跟随「界面不透明度」滑杆，滑到最实时与其它壳层一样变实底。 */
  background: var(--glass-bg-float);
  backdrop-filter: blur(var(--glass-blur)) saturate(var(--glass-saturation));
  box-shadow: var(--glass-highlight), 0 10px 28px oklch(0.03 0 0 / 0.5);
}

/* ---------- 输入面 ----------
 * 输入区不再套第二层玻璃槽：整张卡就是输入面的框（用户 2026-11-26 按参考图改版）。
 * textarea 自身的边框 / 底色 / 聚焦描边由 ComposerTextarea 的共享规则清掉；
 * 本 div 只保留拖拽落点语义（data-text-drop），无视觉样式。 */

/* 本次会话变更胶囊锚点：贴在输入卡正上方居中，外层不拦截两侧消息流点击。 */
.composer-changes-anchor {
  position: absolute;
  bottom: calc(100% + $space-2);
  left: 50%;
  transform: translateX(-50%);
  z-index: 1;
  display: flex;
  justify-content: center;
  max-width: 100%;
  pointer-events: none;
}

/* 提示词条行：下边框与控件行上方那条同款，把「选提示词 / 写内容 / 调参数」
   三层分开（用户 2026-11-26 报「项目提示词按钮下面缺横线」）。 */
.composer-prompts {
  padding-bottom: $space-2;
  border-bottom: 1px solid var(--border-subtle);
}

/* ---------- 目标模式（goal） ---------- */
/* 芯片行：只在有目标时由 GoalChip 自己渲染内容；容器常驻（高度为 0 不占位） */
.composer-goal {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: $space-2;
  min-width: 0;
}

/* 控件行的目标按钮：有目标时点亮，提示「本会话正在跟踪一个目标」 */
.tool-btn.goal-btn.is-active {
  color: var(--accent);
}

/* ---------- 待提交队列 ---------- */
.composer-queue {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: $space-2;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-md;
  background: var(--bg-elevated);
}

.queue-head {
  display: flex;
  align-items: center;
  gap: $space-2;
  padding-bottom: $space-1;
  font-size: $fs-xs;
  color: var(--text-secondary);
}

.queue-icon {
  display: inline-flex;
  color: var(--accent);
}

.queue-title {
  font-weight: 600;
}

.queue-hint,
.queue-omp {
  font-size: 10px;
  color: var(--text-tertiary);
}

.queue-omp {
  padding-top: $space-1;
}

/* omp 原生队列（只读）：与本地队列视觉区分——它是引擎侧状态，用户改不了 */
.queue-native {
  padding-top: $space-1;
  border-top: 1px solid var(--border-subtle);
  margin-top: $space-1;
}

.queue-native-head {
  font-size: 10px;
  color: var(--text-tertiary);
  padding-bottom: 2px;
}

.queue-native-row {
  display: flex;
  align-items: baseline;
  gap: $space-1;
  font-size: 10px;
  line-height: 1.5;
  color: var(--text-secondary);
}

.queue-native-kind {
  flex-shrink: 0;
  color: var(--text-tertiary);
}

.queue-native-text {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.queue-native-live {
  flex-shrink: 0;
  color: var(--success);
}

.queue-flex {
  flex: 1;
}

/* MyDraggableList 自带 flex 纵向布局，这里只收紧间距并撑满项宽 */
.queue-list {
  gap: 2px;
}

.queue-list :deep(.my-draggable-list__item) {
  flex-shrink: 0;
  width: 100%;
}

.queue-item {
  display: flex;
  align-items: center;
  gap: $space-1;
  padding: 2px $space-2;
  border-radius: $radius-sm;

  &.is-head {
    background: var(--accent-subtle);
  }

  &.is-dragging {
    opacity: 0.4;
  }

  /* 编辑态：整行变成输入面，文本左对齐更好改；圆角沿用行高，光标不再上下跳 */
  &.is-editing {
    background: var(--bg-surface);
  }
}

.queue-index {
  flex-shrink: 0;
  width: 16px;
  font-family: $font-mono;
  font-size: 10px;
  color: var(--text-disabled);
}

.queue-text {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: $fs-xs;
  color: var(--text-primary);
}

.queue-summary {
  flex-shrink: 0;
  font-size: 10px;
  color: var(--text-tertiary);
}

.queue-btn {
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: $space-1;
  min-width: 24px;
  height: 24px;
  padding: 0 $space-1;
  border: none;
  border-radius: $radius-sm;
  background: transparent;
  color: var(--text-tertiary);
  font-size: $fs-xs;
  cursor: pointer;

  &:hover:not(:disabled) {
    background: var(--bg-surface);
    color: var(--text-primary);
  }

  &:disabled {
    color: var(--text-disabled);
    cursor: not-allowed;
  }
}

.queue-run:hover:not(:disabled) {
  color: var(--accent);
}

/* ---------- 图片 / 附件 ---------- */
.composer-images {
  display: flex;
  gap: $space-2;
  flex-wrap: wrap;
}

.image-chip {
  position: relative;
  display: inline-flex;
  width: 56px;
  height: 56px;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-md;
  overflow: hidden;
}

/* 点击整块缩略图打开大图查看器（原悬停 320px 弹层看不清，已移除） */
.image-thumb {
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

.image-remove {
  position: absolute;
  top: 2px;
  right: 2px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 16px;
  height: 16px;
  border: none;
  border-radius: 50%;
  background: rgba(0, 0, 0, 0.55);
  color: #fff;
  font-size: 10px;
  cursor: pointer;
}

.composer-attachments {
  display: flex;
  gap: $space-2;
  flex-wrap: wrap;
}

.attach-chip {
  display: inline-flex;
  align-items: center;
  gap: $space-1;
  max-width: 260px;
  padding: $space-1 $space-2;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-md;
  background: var(--bg-elevated);
  color: var(--text-secondary);
  font-size: $fs-xs;
}

.attach-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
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

/* 子智能体角标样式已随角标一起挪到 MessageRow（.agent-chip 等）。 */

/* ---------- 控制条 ---------- */
/* 无框图标按钮：底栏有九个控件，全带描边会让它们等重、谁都不突出。
   平时只有图标（tertiary 灰），悬停浮出一层底 —— 视觉重量让给发送按钮。 */
.tool-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  min-width: 28px;
  height: 26px;
  padding: 0 $space-1;
  border: 1px solid transparent;
  border-radius: $radius-md;
  background: transparent;
  color: var(--text-tertiary);
  font-size: $fs-sm;
  cursor: pointer;
  transition: border-color 0.15s ease, color 0.15s ease, background-color 0.15s ease;

  &:hover:not(:disabled):not(.is-preparing) {
    background: var(--bg-elevated);
    color: var(--text-primary);
  }

  &:disabled {
    color: var(--text-disabled);
    cursor: not-allowed;
  }
}

/* 语音听写进行中：按钮点亮主题色（同 goal-btn.is-active），输入框下方一行实时预览 */
.tool-btn.dictation-btn.is-dictating {
  color: var(--accent);
}

/* 准备阶段（首次下载语音模型 / 等麦克风就绪）：按钮置灰不可重复触发，取消走预览行 */
.tool-btn.dictation-btn.is-preparing {
  color: var(--text-disabled);
  cursor: progress;
}

.dictation-preview {
  display: flex;
  align-items: center;
  gap: $space-2;
  min-height: 1.5em;
  margin: 0 $space-3 $space-2;
  padding: $space-1 $space-2;
  border-radius: $radius-md;
  background: var(--bg-elevated);
  color: var(--text-secondary);
  font-size: $fs-sm;
  font-style: italic;
  overflow-wrap: anywhere;
}

.dictation-cancel {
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

/* 听写电平条：固定高 14px 的竖条，内条按 RMS 电平（0–1）做 scaleY 缩放 */
.dictation-level {
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 3px;
  height: 14px;
}

.dictation-level-bar {
  width: 100%;
  height: 100%;
  border-radius: $radius-full;
  background: var(--accent);
  transform-origin: center;
  transition: transform 80ms linear;
}

/* 行首附件钮与同行图标按钮同形：透明无框、hover 才浮出底色。
   此前单独给圆形玻璃底，用户要求左侧 + 不再带外框（与魔法棒 / 记忆等一致）。 */

.restore-btn {
  color: var(--accent);
  border-color: var(--accent);

  &:hover:not(:disabled) {
    color: var(--accent-hover);
  }
}

/* 会话规则：角标走等宽数字，和旁边智能体角标一致；0 条不渲染角标 */
.rule-btn {
  flex-shrink: 0;
  gap: 2px;
}

/* 挂载了规则时点亮（同 goal-btn.is-active）：灰 → 主题色，跟随外观设置 */
.tool-btn.rule-btn.is-active {
  color: var(--accent);
}

.rule-btn-count {
  font-family: $font-mono;
  font-size: 10px;
  font-weight: 600;
}

.optimize-btn {
  flex-shrink: 0;
}

/* 输入面与操作面用一条内嵌分隔线切开：工具条退成「面板的脚」，
   而不是和输入框挤在同一层的一排按钮 */
.composer-controls {
  display: flex;
  align-items: center;
  gap: $space-2;
  /* 恒为一行：换行会把发送/停止按钮甩到第二行行首（用户反馈的「选项被换行」），
     输入卡高度也会随内容跳。放不下时整组次要控件收进行尾「更多」。 */
  flex-wrap: nowrap;
  padding-top: $space-2;
  border-top: 1px solid var(--border-subtle);

  /* 子项一律不收缩：挤到 65px 时「完全访问」会逐字竖排成四行（实测）。
     唯一例外是已收起次要项之后的参数区（见 .is-collapsed）：
     先牺牲按钮，再牺牲模型名。 */
  > * {
    flex-shrink: 0;
  }

  &.is-collapsed > .composer-params {
    flex-shrink: 1;
  }
}

/* 可收纳的两组：左侧图标簇与尾部组（思考档位 / 服务层级开关）。
   gap 与底栏同档，组内不收缩（收缩会把图标挤扁），要收就整组收进「更多」。 */
.composer-secondary,
.composer-tail {
  display: inline-flex;
  align-items: center;
  gap: $space-2;
  flex-shrink: 0;
}

/* 运行指示：底部工具条左侧的小胶囊。
   尺寸对齐同排的 .tool-btn（26px 高），否则它会在这排图标里显得是个外来物。
   形态上刻意区别于工具按钮——它不可点，是状态读数：一枚转动的表盘配已跑时长。
   时长用等宽字体：每秒都在变，等宽才不会让后面的控件左右抖动。
   不收缩：这排里它是「现在跑了多久」的唯一读数，被压掉尾数等于没有。 */
.turn-running {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  height: 26px;
  flex-shrink: 0;
  /* 不设固定宽度：秒数从 1 秒长到 1 小时，容器跟着走，
     固定宽度会在刚满 1 分钟时整块跳一下。 */
  min-width: 0;
  padding: 0 $space-2;
  border: 1px solid color-mix(in srgb, var(--accent) 32%, transparent);
  border-radius: $radius-full;
  background: var(--accent-subtle);
  color: var(--accent);
  white-space: nowrap;
}

.turn-running-dial {
  display: inline-flex;
  font-size: 12px;
}

.turn-running-time {
  font-family: $font-mono;
  font-size: $fs-xs;
  font-variant-numeric: tabular-nums;
  color: var(--text-secondary);
}

.turn-running-label {
  font-size: $fs-xs;
}

/* 运行计数（子智能体 / 终端）：与 .turn-running 同族但更轻——它是补充读数，
   不该和运行时长抢视觉重量，所以不加底色，只靠图标着色 + 等宽数字。 */
.live-count {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  flex-shrink: 0;
  padding: 0 $space-1;
  white-space: nowrap;
}

.live-count-icon {
  display: inline-flex;
  font-size: 12px;
}

.live-count-num {
  font-family: $font-mono;
  font-size: $fs-xs;
  font-variant-numeric: tabular-nums;
  color: var(--accent);
}

/* 思考等级：选项文案只有「思考: low」这类短词，按内容自适应即可，不占固定宽度。
   v1.47.7 起 MySelect 把消费方 class 落到最外层字段容器（.my-field），
   内层控件是 .my-select / .my-select__trigger / .my-select__display。
   外观与模型选择触发器（ModelPicker .picker-trigger）对齐：26px 高、8px 圆角、
   1px --border-base 内描边、--bg-elevated 底、hover 转 accent。
   myui 默认 32px 高 / 4px 方角 / 透明底，并排时两个控件一眼不是同一族。 */
.level-select {
  flex-shrink: 0;
  display: inline-flex;     /* 让容器按 trigger 内容宽度收敛 */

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

/* 对话模式富下拉：触发按钮 + 菜单行（图标 / 名称 / 说明，选中勾由 MyDropdown 内建）。
   按钮与模型选择触发器同一规格的边框胶囊（26px / 8px 圆角 / border-base / elevated 底），
   与欢迎页 .welcome-composer-footer .mode-btn 同源——底栏四个选项读数一致。 */
.mode-btn {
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
  color: var(--text-primary);
}

.mode-menu-tip {
  font-size: 10px;
  color: var(--text-tertiary);
}

.composer-flex {
  flex: 1;
}

/* ---------- 参数区（模型选择） ----------
 * 核心四项之一，永不收纳。overflow:hidden 让 scrollWidth 如实反映自然宽度 ——
 * 收纳判定靠它算「全展开要多宽」；收缩本身由 .composer-controls.is-collapsed
 * 授权（先收起次要按钮，才轮到模型名截断省略号）。 */
.composer-params {
  display: inline-flex;
  align-items: center;
  /* 控件之间的间距与工具条同档，保持底栏一列的节奏一致 */
  gap: $space-2;
  min-width: 0;
  overflow: hidden;
}

/* 模型选择触发器：与其他控件同高，只压掉内部留白。
   min-width:0 必须给：它是参数区的 flex 子项，默认 min-width:auto 会卡在
   「glm-5.3-flash:high」这种不换行文本的 min-content（实测 152px）上，
   于是把思考档位挤出可见范围。放开后模型名自己走省略号，
   完整名仍由 title 与下拉面板承担。 */
.composer-params :deep(.picker-trigger) {
  min-width: 0;
  height: 26px;
  padding: 0 $space-2;
}

.composer-params :deep(.picker-trigger:hover:not(:disabled)) {
  color: var(--accent);
}

/* v1.47.7：内层控件是 .my-select__trigger（EP 的 __wrapper 已不存在） */
.composer-params :deep(.my-select__trigger) {
  padding: 0 $space-2 !important;
}

/* ---------- 模式状态点 ----------
 * 一颗点表示「放手的程度」（计划蓝/确认黄/编辑绿/完全访问红），比图标更快认 */
.mode-dot {
  flex-shrink: 0;
  width: 6px;
  height: 6px;
  border-radius: 50%;
}

/* ---------- 发送按钮：全屏唯一的高饱和块 ----------
 * 永不收缩、永不换行：它掉到第二行行首就是用户报的「选项被换行」。
 * 不加背景光晕：周围那圈 accent 光只让底栏更吵（用户要求取消）。 */
.send-btn {
  flex-shrink: 0;
  margin-left: $space-1;
}

/* 与底部选项胶囊同高（26px）：MyButton 默认 32px，会比旁边的模型/思考框
   高出一截（用户 2026-11-26 报「发送按钮比菜单大」）。 */
.composer-controls .send-btn {
  height: 26px;
  padding: 0 $space-2;
  border-radius: $radius-md;
}

/* 发送只留图标：文字由 tooltip 承担，把宽度让给输入内容 */
.send-btn-label {
  display: none;
}

.send-btn-icon {
  display: inline-flex;
}

/* 纸飞机跟随界面文字色（用户 2026-11-30：整个输入栏只有它是黑的）。
   MyButton primary 的前景 --accent-fg 在暗色主题下是近黑，为的是压住亮青绿底；
   浅色主题下 accent 底是深青绿、--accent-fg 本就是白字，不必覆盖。
   排除禁用态：禁用时按钮自己降到 --text-tertiary，不该被这里抬回主文字色。 */
html.dark .send-btn:not(.is-disabled) .send-btn-icon {
  color: var(--text-primary);
}

/* 停止标签跟主文字色（用户 2026-12-04 报「停止按钮看不清字」）。
   库内 danger-outline 的前景是 --danger-text（oklch 66% .2 27），压在
   12% 危险色底上只有约 3.3:1，12px 标签读不出来；换 --text-primary 后
   暗色约 8.8:1、浅色近黑压淡粉底同样拉得开。排除禁用态：那是「正在打断」，
   按钮自己降到 --text-tertiary 才是正确的弱化。 */
.composer-controls .send-btn.is-danger:not(.is-disabled) {
  color: var(--text-primary);
}

/*
 * 极窄列（手机竖屏）下的输入栏降级：运行读数让位给发送。
 *
 * 收纳判定（use-collapsible-row）只把**可收起的**次要组算进需求，收纳之后
 * 行内仍留着「附件 + 模式 + 更多 + 运行指示 + 模型 + 发送」这一串
 * 不可再收的项。实测 375px 下列宽 319px，这些项自然宽合计远超列宽——
 * 发送按钮被推到 x=452（视口外），手机用户根本点不到「发送」，而输入框是
 * 这个页面唯一的核心动作。宁可让「已运行多久」这个读数消失，也不能让发送不可达。
 *
 * 用容器查询而不是视口断点：列宽取决于侧栏是否展开、详情副窗是否打开，
 * 同一个视口可以对应不同的列宽（与欢迎页 .welcome-composer-footer 同因）。
 * 容器定义在 .composer-bar 上（inline-size 即可，只需要宽度）。
 *
 * 必须排在本文件所有 .turn-running / .live-count / .composer-params /
 * .persona-chip 基础规则之后：容器规则与基础规则特异度相同，靠源码序决胜
 * （写在前面会被基础的 display 反过来压住，实测规则在样式表里却不生效）。
 */
.composer-bar {
  container-type: inline-size;
  container-name: composer;
}

@container composer (max-width: 420px) {
  /* 运行时长 / 子智能体与终端计数：都是「这一轮跑到哪了」的读数，
     手机上没有剩余宽度时就整组消失，改由消息流里的每问小结行承担。
     它们的作用本来就是「正在跑时给个现场」，会话空闲时本来也不渲染。 */
  .turn-running,
  .live-count {
    display: none;
  }

  /* 模型选择：留图标不留名（完整名与列表由下拉面板承担）。
     它与模式同属「这轮怎么发」的开关族，是除发送外最该保留的一个。 */
  .composer-params :deep(.picker-trigger) {
    max-width: 56px;
  }
}
/* 窄屏触控：图标按钮与参数触发器统一抬到 44px，桌面视觉尺寸不变。 */
@media (max-width: 820px) {
  .tool-btn,
  .composer-more-btn {
    min-width: 44px;
    min-height: 44px;
  }

  .mode-btn {
    min-width: 44px;
    min-height: 44px;
  }

  .composer-params :deep(.picker-trigger),
  .level-select :deep(.my-select__trigger),
  .send-btn {
    min-height: 44px;
  }

  .send-btn {
    min-width: 44px;
  }
}
</style>
