<script setup lang="ts">
/**
 * 会话消息流：状态条（信息栏）+ 消息列表（用户气泡 / 助手消息 / 工具卡片 /
 * 系统提示），内容增长时贴底滚动（用户上翻即暂停跟随）。
 *
 * 会话名不在这里——它在工作台顶栏居中的名称框（SessionNameBar，见
 * workbench/index.vue 的项目栏）。信息栏只放读数：位置有限，窄窗口下次级读数
 * 会被逐级收纳（statusHideLevel），名称是最占宽度的一项，搬去顶栏后读数才有
 * 地方站。顶栏名称框的单击在本组件里体现为状态条的展开/收起。
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import { buildRowOffsets, computeVisibleRange, updateRowHeight, type VisibleRange } from '@/services/omp/transcript-viewport'
import { patchMessageCollapse, readMessageCollapse, type MessageCollapsePatch } from '@/services/omp/transcript-collapse'
import { useSessionUi } from './session-ui-state'
import type { BrowserDetailsView } from '@/services/omp/transcript'
import { pendingJumpOf, takePendingJump } from './pending-jump'
import { useLocale } from '@/composables/useLocale'
import { MyButton, MyIcon, MyPopover, MyResultState, MyTag, MyTooltip, confirmDialog, toast } from '@/components/MyUI'
import { useOmpProjectsStore } from '@/stores/modules/omp-projects'
import { openHtmlExport, openInApp } from '@/api/omp/commands'
import type { BiliSessionStatus } from '@/api/omp/types'
import { loadBiliStatus } from '@/services/omp/bili-status'
import type { OmpSession } from '@/services/omp/rpc-client'
import type { PlanAnnotationDraft } from '@/services/omp/plan-annotations'
import { hasLiveWork } from '@/services/omp/session-registry'
import { skipAutoRetryForCurrentFailure } from '@/services/omp/auto-retry'
import { resolveSessionMcpAllowed } from '@/services/omp/session-mcp-overrides'
import { computeContextFill, CONTEXT_ALERT_PERCENT } from '@/services/omp/context-fill'
import { formatRelativeTime, formatTokenCount } from '@/utils/format'
import { useNow } from '@/composables/useNow'
import { useMcpDefaultSet } from '@/composables/useMcpDefaultSet'
import { useSticky } from '@/composables/useSticky'
import { useViewActive } from '@/composables/useViewActive'
import { averageTokensPerSecond, computePlanCards, computeTurnSummaries, formatDurationLong, sumTurnDuration, type TurnSummary } from '@/services/omp/turn-stats'
import { sessionUsage, type SessionUsage } from '@/api/omp/commands'
import { logInfo, logWarn } from '@/services/logger'
import { updateViewDiagnostics } from '@/services/omp/view-diagnostics'
import ContextPanel from './ContextPanel.vue'
import CapabilityPanel from './CapabilityPanel.vue'
import { useOmpSettingsStore } from '@/stores/modules/omp-settings'
import MessageRow from './MessageRow.vue'
import QuestionHistoryPanel from './QuestionHistoryPanel.vue'
import WorkflowProgressCard from './WorkflowProgressCard.vue'

const VIRTUALIZE_AFTER = 120
const VIRTUAL_OVERSCAN_PX = 480
const VIRTUAL_FALLBACK_HEIGHT = 112
/** 窗口收缩迟滞：多挂几行代价小，反复卸载重挂会触发测高抖动 */
const VIRTUAL_RANGE_HYSTERESIS = 3
/** 与 .message-content 的 $space-4 一致；测高必须把行间 gap 计入前缀。 */
const VIRTUAL_ROW_GAP_PX = 16
/** 容器高度；未挂载时由 WINDOW_MIN 兜底。 */
const viewportHeight = ref(0)

/** 用量账本轮询间隔：Rust 侧只读新增字节，开销很小。空闲 30s 足够；
 *  回合进行中缩短到 3s——账本里的当前轮耗时要跟着流式消息往前走，
 *  否则「本会话用时」每 30 秒才跳一格。 */
const USAGE_REFRESH_MS = 30_000
const USAGE_REFRESH_LIVE_MS = 3_000

/**
 * btwOpen 可选并默认 false：面板本体已迁到 index.vue（停靠在会话区右侧），
 * 这里只用于点亮入口按钮的激活态。测试与其它宿主只挂 TranscriptPane 时不必提供它。
 */
const props = withDefaults(
  defineProps<{
    session: OmpSession
    remoteSession?: boolean
    btwOpen?: boolean
    /** 引擎支持会话级 MCP 热重载（能力面板据此换提示文案） */
    liveMcpReload?: boolean
    /** 当前引擎支持 clear_context（omp 19.4.1+） */
    clearContextSupported?: boolean
  }>(),
  { btwOpen: false, liveMcpReload: false, clearContextSupported: true },
)
const emit = defineEmits<{
  'run-slash': [command: string]
  close: []
  'plan-run': []
  'plan-adjust': []
  /** 计划批注草稿变更（null = 清空）；宿主写回会话显示状态 */
  'plan-notes-change': [planId: string, draft: PlanAnnotationDraft | null]
  /** 「按批注修订」：宿主拼反馈正文并下发 */
  'plan-annotate-send': [planId: string]
  'open-subagents': []
  /** 历史问题面板创建了新分支：文本回填输入栏（由 index.vue 处理） */
  branched: [text: string]
  /** 历史问题面板换了会话文件（老版本 branch 回退 / fork）：宿主迁移 tab 键并刷侧栏 */
  'session-switched': []
  /** 侧问面板开关切换：面板本体停靠在 index.vue 的会话区右侧（与消息流并排） */
  'toggle-btw': []
  /** 工具卡上的文件路径：父组件打开 Git 面板并定位到该文件 */
  'open-file': [path: string]
  /** browser 工具给出 URL/截图：父组件打开私网预览侧窗 */
  'open-preview': [details: BrowserDetailsView]
  /** 能力面板里翻转某 MCP 服务器的「本会话」开关；宿主写覆盖表并重启会话。
   *  第三参 `unlisted`：该服务器全局停用，宿主要先写 enabledServers 名单解禁 */
  'toggle-session-mcp': [name: string, allowed: boolean, unlisted: boolean]
  /** 状态条实测高度：宿主回写 --status-bar-h。36px 常量只是首帧默认，
   *  字号或内容变高时实际高度更大，任务面板与消息流按常量避让就会被压住。 */
  'status-bar-height': [height: number]
}>()
const { t } = useLocale()
const projectsStore = useOmpProjectsStore()
const settings = useOmpSettingsStore()
/** 新会话的 MCP 默认加载集（全局启用 − 设置页排除）；与启动路径同源，按本会话 cwd 取 */
const mcpDefaultSet = useMcpDefaultSet(() => props.session.cwd)
// cwd 在 session.start() 里才赋值（本组件先挂载），且缓存按工作区记：
// 拿不到这份清单时「默认加载 / 设置页排除」的判断全错（全局启用的会被标成已排除）。
// load 幂等——启动路径已拉过的直接命中；镜像会话等未走 createSession 的路径靠这里兜住。
watch(
  () => props.session.cwd,
  (cwd) => {
    if (cwd && !props.remoteSession) void mcpDefaultSet.load(cwd)
  },
  { immediate: true },
)

const extStatuses = computed(() => props.session.state.extStatuses)

/**
 * 本会话允许加载的 MCP 服务器（默认集 ∪ 本会话打开 − 本会话关闭）。
 *
 * 键是 sessionId：重启铸新 tabId 但延用同一个会话文件 id，覆盖表才能跨重启存活。
 * 默认集 = 全局启用 − 设置页排除，与 createSession 启动时算的是同一份（同源 composable）。
 */
const sessionMcpAllowed = computed(() =>
  resolveSessionMcpAllowed(props.session.state.status.sessionId, mcpDefaultSet.defaultSet.value),
)
/**
 * 「全部展开 / 全部折叠」的下压值：null = 各块自己说了算（默认）。
 * 按会话记在 sessionUi 里——切回旧会话时不该还挂着上一次的全局强制态。
 */
const forceExpanded = computed<boolean | null>({
  get: () => sessionUi.value.forceExpanded,
  set: (value) => {
    sessionUi.value.forceExpanded = value
  },
})
const extWidgets = computed(() => props.session.state.extWidgets)

/** 本会话 omp 上报的命令清单（技能 / 扩展 / MCP 提示词都在其中），能力面板按它取技能 */
const sessionCommands = computed(() => props.session.state.commands)

const containerRef = ref<HTMLElement>()
const pinned = ref(true)

const messages = computed(() => props.session.state.messages)
const status = computed(() => props.session.state.status)

/**
 * 「进行中」信号的宽限窗口（毫秒）。
 *
 * 取值要盖住一轮之内最长的无帧间隙（工具调用之间、思考首 token 之前），
 * 又不能大到让真正结束的回合长时间多走。5s 覆盖实测的停顿，
 * 超时后按最后一帧证据定格，误差上限 5s 且每轮只发生一次。
 */
const LIVE_TURN_HOLD_MS = 5_000

/* ---------- 智能计划：待确认判定（纯函数在 turn-stats，与侧栏「待确认」标记共用） ---------- */

/** 提问已发出、omp 尚无任何回应：消息流末尾展示「思考中」占位（见 pending-row） */
const awaitingResponse = computed(() => (status.value.awaitingResponse === true || status.value.recoveryPhase === 'recovering') && !status.value.exited)

/** omp 19.4.10+：主回合边界正在等待顾问模型审查赶上 */
const advisorCatchup = computed(() => status.value.advisorCatchup === true && !status.value.exited)

/**
 * 自动重试进行中且用户还看不到产出。
 *
 * 两段窗口此前的表现都是「界面卡死」：
 * - 退避期（auto_retry_start → 到点）：awaitingResponse 为假、streaming 也常为假，
 *   系统行写完就定了，秒数不会再变；
 * - 在途期（重试回合 agent_start 之后）：streaming 为真却可能长时间没有任何帧，
 *   占位早被清掉，只剩「1 秒后自动重试」那行历史记录 —— 用户等半小时也看不出
 *   在跑（实测报障）。
 * 判据只有一条：重试回合还没吐出可见内容。saga 的收尾交给 auto_retry_end /
 * 终结 agent_end / 用户接管三处，这里不猜「会话是不是空闲了」——重试请求在途时
 * streaming 为真却可能几分钟没有一帧，用空闲与否判定会在最需要提示的窗口熄灯。
 */
const retryActive = computed(() => {
  const s = status.value
  if (s.retryStartedAt <= 0 || s.exited) return false
  // 退避期与在途期都成立：saga 由 auto_retry_end / 回合终态 / 用户接管收掉。
  // 不拿 streaming 当条件——重试请求发出到首个 token 之间没有任何帧，
  // 那段空窗正是用户以为卡死的地方，而 streaming 是否已翻转不足以判定。
  return s.retryProduced !== true
})

/** 会话仍在生成（流式 / 等首个回应 / 重试退避或在途）：计划判定此时不认最后一轮 */
const planLive = computed(() =>
  status.value.streaming === true ||
  awaitingResponse.value ||
  retryActive.value ||
  status.value.retrying === true,
)

/** 计划卡片挂点（按轮计算，轮末成功消息挂卡片；重试续写不再挂回半截消息） */
const planCards = computed(() => computePlanCards(messages.value, { live: planLive.value }))

/** 是计划卡片挂点的消息 id 集合 */
const planCardIds = computed(() => new Set(planCards.value.map((card) => card.id)))

/** 待确认的计划消息 id：最后一轮完整收尾且未被新用户消息打断 */
const pendingPlanId = computed(() =>
  props.remoteSession ? null : (planCards.value.find((card) => card.pending)?.id ?? null),
)

/** 退避结束、重试请求已发出但尚无可见产出：这段时间由「已等待 N 秒」接管 */
const retryInFlight = computed(() => retryActive.value && status.value.retryDeadline === 0)

/** 退避剩余秒数：向上取整，归零后只报「正在重试」不再显示 0——「0 秒」正是病灶 */
const retrySecondsLeft = computed(() => {
  const left = Math.ceil((status.value.retryDeadline - now.value) / 1000)
  return left > 0 ? left : 0
})

/** 在途已等秒数：从重试请求发出算，让「说好 N 秒」之后的长等待有可见的走秒 */
const retryElapsedSeconds = computed(() => {
  if (!retryInFlight.value) return 0
  const started = status.value.retryStartedAt
  // 下限 1：接力瞬间显示「已等待 0 秒」读起来像没在等
  return Math.max(1, Math.floor((now.value - started) / 1000))
})

/**
 * 消息流末尾占位的文案键与参数。
 *
 * 抽出来而不是在模板里写三层三元：退避倒计时 / 在途计时 / 普通思考中是三态，
 * 嵌套三元在模板里读不出来，参数还得逐态拼。
 */
const pendingLabel = computed<{ key: string; params: Record<string, number | string> }>(() => {
  if (status.value.recoveryPhase === 'recovering') {
    return { key: 'omp.autoRecoveryInProgress', params: { attempt: status.value.recoveryAttempt } }
  }
  if (status.value.recoveryPhase === 'failed') {
    return { key: 'omp.autoRecoveryFailedShort', params: {} }
  }
  if (retryActive.value) {
    const attempt = status.value.retryAttempt || '?'
    const total = status.value.retryMaxAttempts || '?'
    return retryInFlight.value
      ? { key: 'omp.retryInFlight', params: { attempt, total, seconds: retryElapsedSeconds.value } }
      : { key: 'omp.retryPendingCountdown', params: { attempt, total, seconds: Math.max(1, retrySecondsLeft.value) } }
  }
  if (advisorCatchup.value) {
    const names = status.value.advisorCatchupNames ?? []
    return names.length > 0
      ? { key: 'omp.advisorCatchupPendingNamed', params: { list: names.join(t('omp.listSeparator')) } }
      : { key: 'omp.advisorCatchupPending', params: {} }
  }
  return { key: 'omp.thinkingPending', params: {} as Record<string, string | number> }
})

/**
 * 会话进程尚未发出 ready 握手（切进新会话/恢复会话的冷启动窗口，实测 3~8s）。
 * 期间消息数组必然是空的，但它不是空会话——只是内容还没到。
 *
 * 只认显式 false：测试替身与老 mock 没有这个字段，undefined 一律按已就绪处理，
 * 免得它们把「发送第一条消息开始会话」这条空态从断言里挤掉。
 */
const sessionStarting = computed(() => props.session.isReady === false && !status.value.exited)

/* ---------- 问题级统计：每问小结（Tokens / 耗时）+ 状态条的本会话累计用时 ---------- */

/** 视图激活态：切到设置页后本视图被 keep-alive 缓存，不该继续每秒重算 */
const viewActive = useViewActive()

/**
 * 是否有进行中的一轮：只有这时耗时才会变，已完成回合的统计是常量。
 * 进程退出后残留的 streaming / 工具 running 标记不算——否则计时永远走，
 * 状态条的「本会话用时」只增不减。
 */
const hasLiveTurn = computed(() => hasLiveWork(props.session))

/**
 * 粘性「进行中」：瞬时信号转假后仍保持 LIVE_TURN_HOLD_MS。
 *
 * hasLiveTurn 是个不可靠的**否定**信号——一轮之内相邻工具调用之间、
 * 思考尚未落首个 token 时，streaming 与工具 running 会同时为假好几秒。
 * 直接采信它，耗时就会先变灰停走、下一帧到达再把停顿折进去跳秒（用户实测症状）。
 * 宽限必须同时作用于「表还在走」（useNow 的 holdMs）与「仍按进行中累计」
 * （这里的 liveTurn），只改其一会变成表走不累计、或累计了不刷新。
 */
const isLiveTurn = useSticky(() => hasLiveTurn.value, LIVE_TURN_HOLD_MS)

// useNow 的 holdMs 传 0：宽限窗口已经由 isLiveTurn 提供了。两者串联会叠成两倍——
// sticky 先撑 5s，enabled 才转假、useNow 再撑 5s，计时器多走 5 秒然后回跳那 5 秒。
// 累计标记与刷新必须同步（一个停累计一个还在刷、或反过来都会穿帮），由 sticky 统一管。
const now = useNow(1000, () => viewActive.value && (isLiveTurn.value || retryActive.value), 0)

const turnSummaries = computed<TurnSummary[]>(() =>
  computeTurnSummaries(messages.value, now.value, { live: isLiveTurn.value }),
)

/**
 * 结构摘要：不依赖 `now`，只回答「轮次边界、锚点、token、完成时长」。
 *
 * `messageRows` 由它驱动。之前 messageRows 依赖每秒一跳的 now，流式期间整个
 * 消息列表（长会话 120+ 行）每秒重算一次 + 父组件重渲染一次，纯属浪费。
 * 进行中那一轮的实时耗时改由 MessageRow 按 summary.startAt/endAt 自行计算。
 */
const turnStructure = computed<TurnSummary[]>(() =>
  computeTurnSummaries(messages.value, 0, { live: isLiveTurn.value }),
)

/** 消息 → 该消息结尾的小结（一轮的最后一条消息才是挂点）；渲染时按行取用 */
const messageRows = computed(() => {
  const byAnchor = new Map<string, TurnSummary>()
  for (const turn of turnStructure.value) byAnchor.set(turn.anchorId, turn)
  // 老轮次默认折叠：本轮之外（且不正在跑）的助手消息一律收起来。
  // 判据是「是不是最新一轮」而不是滚动位置——按滚动位置折叠会在用户往回翻时
  // 把他正在读的内容收走，那比不折叠更糟。最新一轮永远展开：它才是当前上下文。
  const lastTurnAnchor = turnStructure.value.length
    ? turnStructure.value[turnStructure.value.length - 1].anchorId
    : ''
  return messages.value.map((message) => ({
    message,
    summary: byAnchor.get(message.id) ?? null,
    collapsedByDefault: message.role === 'assistant' && message.id !== lastTurnAnchor,
  }))
})

/* ---------- 视口虚拟化：短会话完整渲染，长会话只挂载视口附近 ----------
 * 行高由 ResizeObserver 实测，前缀和供二分与上下占位。短会话不启用，
 * 避免为几十条消息引入测量抖动。 */
const renderAllMessages = ref(false)
const virtualEnabled = computed(() => !renderAllMessages.value && messageRows.value.length > VIRTUALIZE_AFTER)
/**
 * 行高按消息 id 缓存，不按索引。
 *
 * 消息数组会从头部整轮裁剪（enforceTextBudget）、中途追加（历史合并 / 实时帧），
 * 索引随时整体位移；按索引存高度会在裁剪后让 spacer 与实际行错位，表现为打开
 * 长会话后滚动位置漂移。id 稳定，只要该行还在，已测高度就仍然有效。
 */
const measuredHeights = new Map<string, number>()
/** 跨会话行高缓存上限：每条约一个数字，上限只防长会话切换无限增长。 */
const VIRTUAL_MEASURE_CACHE_MAX = 20_000

/** 键带会话身份：不同会话的 `hist-N` 合成 id 会重名，按裸 id 存会互相污染。 */
function heightKey(messageId: string): string {
  return `${props.session.tabId}:${messageId}`
}

function measuredHeightOf(messageId: string): number | undefined {
  return measuredHeights.get(heightKey(messageId))
}

function rememberMeasuredHeight(messageId: string, height: number): void {
  const key = heightKey(messageId)
  if (!measuredHeights.has(key) && measuredHeights.size >= VIRTUAL_MEASURE_CACHE_MAX) {
    const oldest = measuredHeights.keys().next().value
    if (oldest !== undefined) measuredHeights.delete(oldest)
  }
  measuredHeights.set(key, height)
}

/** 按当前消息顺序展开一份高度表，未测过的行用估算值 */
function heightsForRows(): number[] {
  return messageRows.value.map((row) => measuredHeightOf(row.message.id) ?? VIRTUAL_FALLBACK_HEIGHT)
}
const rowOffsets = shallowRef(buildRowOffsets([]).offsets)
const collapseStateVersion = ref(0)
function collapseStateFor(messageId: string) {
  void collapseStateVersion.value
  return readMessageCollapse(props.session.tabId, messageId)
}
const visibleRange = ref<VisibleRange>({ start: 0, end: 0, visibleStart: 0, visibleEnd: 0 })
const windowSize = computed(() => viewportHeight.value <= 0 ? 20 : Math.max(1, Math.ceil(viewportHeight.value / VIRTUAL_FALLBACK_HEIGHT)))
const renderedRows = computed(() => {
  if (!virtualEnabled.value) return messageRows.value
  const offsets = rowOffsets.value
  if (offsets.length <= 1) {
    const start = Math.max(0, messageRows.value.length - windowSize.value)
    return messageRows.value.slice(start)
  }
  return messageRows.value.slice(visibleRange.value.start, visibleRange.value.end)
})
const topSpacerHeight = computed(() => virtualEnabled.value ? (rowOffsets.value[visibleRange.value.start] ?? 0) : 0)
const bottomSpacerHeight = computed(() => {
  if (!virtualEnabled.value) return 0
  const offsets = rowOffsets.value
  return Math.max(0, (offsets.at(-1) ?? 0) - (offsets[visibleRange.value.end] ?? 0))
})

let scrollFrame = 0
let rowHeightFrame = 0
let jumpTimer = 0
/** 跳转序号：连续点击/会话切换后，旧跳转的回调必须作废 */
let jumpToken = 0
const rowObservers = new Map<string, ResizeObserver>()
/**
 * 行 ref handler 按消息 id 缓存：模板里的内联箭头每次渲染都是一个新引用，
 * Vue 替换函数 ref 时会先用 null 调旧函数、再用元素调新函数——等于每次
 * TranscriptPane 重渲染（useNow 每秒一跳、每条新消息、每次窗口更新）都把
 * 整窗的 ResizeObserver 拆了重建，并各触发一次初始回调去强制同步布局。
 * 身份稳定后 setRef 只在行挂载/卸载时调用。
 */
const rowRefHandlers = new Map<string, (el: unknown) => void>()
/** 本帧登记的行高脏值：RO 回调只记录，rAF 统一写回（见 flushRowHeights） */
const pendingRowHeights = new Map<string, number>()
/** 当前已挂载的行根元素：消息 id → DOM 元素（跳转定位与锚点补偿共用） */
const rowElements = new Map<string, HTMLElement>()
/** 刚挂载、markdown 尚未异步渲染出正文的行元素（见 isFreshShrink） */
const freshRowElements = new WeakSet<HTMLElement>()

/** 正文槽里还没有任何渲染节点 = markdown 异步渲染尚未完成 */
function hasPendingMarkdown(element: HTMLElement): boolean {
  const body = element.querySelector<HTMLElement>('.message-markdown-body')
  return body !== null && body.childElementCount === 0
}

/**
 * 行挂载首帧 markdown 还在异步渲染（renderMarkdown 是 promise），DOM 只有空壳
 * 小高度；已有稳定缓存时不让这个瞬时值覆盖缓存，否则行反复挂载/卸载时缓存在
 * 大/小之间来回跳，offsets 与可见窗口每帧振荡。等 RO 报出真实高度（或与缓存
 * 一致）即结束新鲜期；用户折叠/展开发生在已挂载行上，不受影响。
 */
function isFreshShrink(messageId: string, height: number): boolean {
  const element = rowElements.get(messageId)
  if (!element || !freshRowElements.has(element)) return false
  const previous = measuredHeightOf(messageId)
  // 只有 markdown 还没渲染出的瞬时小高度才放过；已经渲染完的真实变矮必须更新缓存，
  // 否则 fresh 永不清，行反复重挂载后缓存一直卡在旧高度。
  if (previous !== undefined && height < previous - 4 && hasPendingMarkdown(element)) return true
  freshRowElements.delete(element)
  return false
}

/**
 * 视觉锚点：视口里第一条可见行、它相对视口顶的像素位置。
 * 窗口切换 / 测高 / 内容异步撑高后，用同一元素的 DOM 位移反推 scrollTop 修正量，
 * 不再拿可能过期的 offsets 去反推阅读位置。
 */
let visualAnchor: { id: string; top: number } | null = null

/** 重建虚拟行占位与高度表；不动用户的渲染模式选择（那是 resetVirtualRows 的职责） */
function rebuildRowPlaceholders(): void {
  if (rowHeightFrame) {
    cancelAnimationFrame(rowHeightFrame)
    rowHeightFrame = 0
  }
  pendingRowHeights.clear()
  for (const observer of rowObservers.values()) observer.disconnect()
  rowObservers.clear()
  rowElements.clear()
  // 不再清 measuredHeights：切会话/切渲染模式回来时沿用已测高度（按会话键隔离）
  rowOffsets.value = buildRowOffsets(heightsForRows(), VIRTUAL_FALLBACK_HEIGHT).offsets
}

function resetVirtualRows(): void {
  renderAllMessages.value = false
  // 切会话/重置后行实例全部重建（key 带 tabId），旧 handler 闭包不再有对应行
  rowRefHandlers.clear()
  visualAnchor = null
  rebuildRowPlaceholders()
  const start = virtualEnabled.value ? Math.max(0, messageRows.value.length - windowSize.value) : 0
  visibleRange.value = { start, end: messageRows.value.length, visibleStart: start, visibleEnd: Math.max(start, messageRows.value.length - 1) }
}

function refreshVisibleRange(): void {
  if (!virtualEnabled.value || !containerRef.value) return
  const el = containerRef.value
  // 没有布局（首帧未挂载完 / happy-dom 测试）时算出的窗口没有意义：
  // computeVisibleRange 会按 scrollTop=0 得到开头窗口，把 scrollToBottom 刚设的
  // 末尾窗口覆盖掉。保留现有窗口，等真实布局到达后再重算。
  if (el.clientHeight <= 0) return
  const range = computeVisibleRange(
    rowOffsets.value,
    el.scrollTop,
    el.clientHeight,
    VIRTUAL_OVERSCAN_PX,
  )
  // 贴底时强制窗口包含最后一行：行高估算>实际时前缀和会偏大，二分可能把 end
  // 算到最后一行之前；那样 scrollToBottom 的「末尾未挂载」判据永远成立，每次
  // 内容长高都重置窗口 → 行反复挂载/卸载 → spacer 高度变 → content RO 再触发，
  // 就是长会话贴底闪的来源。底部判定与 onScroll 同一口径（PIN_GAP）。
  const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight <= PIN_GAP
  if (atBottom && pinned.value) {
    const count = messageRows.value.length
    const current = visibleRange.value
    const start = Math.max(range.start, count - windowSize.value * 3)
    // 迟滞：贴底时上方行实测高度变化会让二分算出的 start 轻微漂移；
    // 每帧都按新 start 重建窗口 = 每帧挂载/卸载行（测高 → spacer → RO 互喂）。
    // 只有跨过 3 行、或末尾行还没挂上时才更新窗口。
    if (current.end === count && Math.abs(start - current.start) < 3) return
    visibleRange.value = {
      start: Math.min(start, Math.max(0, count - 1)),
      end: count,
      visibleStart: Math.max(0, count - 1),
      visibleEnd: Math.max(0, count - 1),
    }
    syncViewDiagnostics()
    settleOffsets()
    return
  }
  // 窗口迟滞：新挂载行先按占位高度测量、markdown 再异步撑高，若每次测量都
  // 立刻收缩窗口，相邻行会反复卸载/重挂（测高→重算→再挂），形成每帧抖动。
  // 上下各留几行余量，超出才缩；扩张直接并集，不先卸后挂。
  // 窗口与旧窗口不相交（拖动滚动条 / 键盘翻页的大幅跳转）时直接替换：
  // 并集会把旧窗口整段留在 DOM 里（一次挂上百行），测高与补丁量爆炸。
  const current = visibleRange.value
  const shrinkStart = range.start - current.start
  const shrinkEnd = current.end - range.end
  let start: number
  let end: number
  if (range.end <= current.start || range.start >= current.end) {
    start = range.start
    end = range.end
  } else {
    start = range.start < current.start ? range.start : current.start
    end = range.end > current.end ? range.end : current.end
    if (shrinkStart > VIRTUAL_RANGE_HYSTERESIS) start = range.start
    if (shrinkEnd > VIRTUAL_RANGE_HYSTERESIS) end = range.end
  }
  // 锚点行必须留在窗口里：测高突变时 offsets 算出的窗口可能把锚点行裁掉，
  // 它的 DOM 一旦卸载，后续补偿失去基准，下一帧就会整段跳走。
  if (!pinned.value && visualAnchor) {
    const anchorIndex = messageRows.value.findIndex((row) => row.message.id === visualAnchor?.id)
    if (anchorIndex >= 0) {
      start = Math.min(start, Math.max(0, anchorIndex - 1))
      end = Math.max(end, Math.min(messageRows.value.length, anchorIndex + 2))
    } else {
      // 锚点消息已被头部裁剪 / 替换：基准不存在了才清锚
      visualAnchor = null
    }
  }
  start = Math.max(0, start)
  end = Math.min(messageRows.value.length, Math.max(start, end))
  applyVisibleRange({
    start,
    end,
    visibleStart: range.visibleStart,
    visibleEnd: range.visibleEnd,
  })
  syncViewDiagnostics()
}

function sameVisibleRange(a: VisibleRange, b: VisibleRange): boolean {
  return (
    a.start === b.start &&
    a.end === b.end &&
    a.visibleStart === b.visibleStart &&
    a.visibleEnd === b.visibleEnd
  )
}

/**
 * 改渲染窗口并等 DOM 落地：新挂载的行当场量出真实高度、再按锚点修正 scrollTop。
 * 不这样做的话，新行按估算 112 排进去、RO 异步回写实测高度，两者之间的 scrollTop
 * 与 offsets 不一致，下一次 refreshVisibleRange 会用旧 offsets 把窗口算到别的段。
 */
function applyVisibleRange(next: VisibleRange): void {
  // 锚点只由用户滚动（或跳转）决定：窗口因测高/布局变化重算时绝不能重新挑锚，
  // 否则刚由补偿固定的旧锚会被「第一条可见行」替换，下一轮补偿换基准 → 跳段。
  if (sameVisibleRange(next, visibleRange.value)) return
  visibleRange.value = next
  if (!virtualEnabled.value) return
  settleOffsets()
}

function firstVisibleMountedRow(): { id: string; element: HTMLElement } | null {
  const container = containerRef.value
  if (!container) return null
  const containerRect = container.getBoundingClientRect()
  const containerTop = containerRect.top
  const containerBottom = containerRect.bottom
  const rows = messageRows.value
  const range = virtualEnabled.value ? visibleRange.value : { start: 0, end: rows.length }
  for (let index = range.start; index < Math.min(range.end, rows.length); index += 1) {
    const id = rows[index].message.id
    const element = rowElements.get(id)
    if (!element) continue
    const rect = element.getBoundingClientRect()
    // 必须与视口相交：大幅跳转时旧窗口的行还在 DOM 里但全在视口外，
    // 只判 bottom 会把视口下方几千像素处的行当成锚点，补偿把滚动位置拖飞。
    if (rect.height > 0 && rect.bottom > containerTop + 1 && rect.top < containerBottom - 1) {
      return { id, element }
    }
  }
  return null
}

function captureVisualAnchor(): void {
  if (pinned.value) {
    visualAnchor = null
    return
  }
  const hit = firstVisibleMountedRow()
  visualAnchor = hit ? { id: hit.id, top: hit.element.getBoundingClientRect().top } : null
}

function restoreVisualAnchor(): void {
  const container = containerRef.value
  if (!container || pinned.value || !visualAnchor) return
  const element = rowElements.get(visualAnchor.id)
  // 行暂时未挂载（窗口切换 / 迟滞收缩）：保留锚点，refreshVisibleRange 会把锚点行
  // 重新并入窗口，下一拍再补偿。只有消息真的不在了才清锚（见 refreshVisibleRange）。
  if (!element) return
  const rectTop = element.getBoundingClientRect().top
  const delta = rectTop - visualAnchor.top
  if (Math.abs(delta) >= 0.5) {
    setScrollTop(container, Math.max(0, container.scrollTop + delta))
  }
  visualAnchor.top = element.getBoundingClientRect().top
}

/** 只量当前挂载窗口里的行：同步落盘，返回是否改动了 offsets（调用方据此决定是否再等一拍补丁） */
function syncMountedHeights(): boolean {
  if (!virtualEnabled.value) return false
  let changed = false
  const rows = messageRows.value
  const end = Math.min(visibleRange.value.end, rows.length)
  for (let index = Math.max(0, visibleRange.value.start); index < end; index += 1) {
    const id = rows[index].message.id
    const element = rowElements.get(id)
    if (!element) continue
    const height = element.getBoundingClientRect().height + VIRTUAL_ROW_GAP_PX
    if (!Number.isFinite(height) || height <= 0) continue
    if (isFreshShrink(id, height)) continue
    const previous = measuredHeightOf(id)
    if (previous !== undefined && Math.abs(previous - height) < 0.5) continue
    rememberMeasuredHeight(id, height)
    if (updateRowHeight(rowOffsets.value, index, height, VIRTUAL_FALLBACK_HEIGHT)) changed = true
  }
  pendingRowHeights.clear()
  if (changed) rowOffsets.value = rowOffsets.value.slice()
  return changed
}

/** 把本帧 RO 登记的脏值落进高度缓存；applyToOffsets=false 用于马上要整套重建 offsets 的场景 */
function commitPendingHeights(applyToOffsets = true): boolean {
  if (rowHeightFrame) {
    cancelAnimationFrame(rowHeightFrame)
    rowHeightFrame = 0
  }
  if (!pendingRowHeights.size) return false
  const indices = new Map<string, number>()
  if (applyToOffsets) {
    for (let index = 0; index < messageRows.value.length; index += 1) {
      indices.set(messageRows.value[index].message.id, index)
    }
  }
  let changed = false
  for (const [messageId, height] of pendingRowHeights) {
    if (!Number.isFinite(height) || height <= 0) continue
    if (isFreshShrink(messageId, height)) continue
    rememberMeasuredHeight(messageId, height)
    if (!applyToOffsets) continue
    const index = indices.get(messageId)
    if (index !== undefined && updateRowHeight(rowOffsets.value, index, height, VIRTUAL_FALLBACK_HEIGHT)) changed = true
  }
  pendingRowHeights.clear()
  if (changed) rowOffsets.value = rowOffsets.value.slice()
  return changed
}

let settling = false
let settleAgain = false

/**
 * 统一补偿入口：行高实测 / 窗口切换 / 消息集合变化后，等 DOM 补丁落地再修 scrollTop。
 *
 * offsets 只是前缀和，真正让内容位移的是 Vue 补丁后的 spacer 高度。同步读锚点
 * 只能读到旧布局（delta≈0），补丁一落地整屏就跳。所以必须写 offsets，等 nextTick
 * 让 spacer 落地，再量一次挂载行（可能又写 offsets），再等一拍，最后补偿。
 * 同帧多次触发用单飞合并，只补最后一次。
 */
function settleOffsets(): void {
  if (settling) {
    settleAgain = true
    return
  }
  settling = true
  void (async () => {
    try {
      let passes = 0
      do {
        settleAgain = false
        passes += 1
        if (!virtualEnabled.value) break
        commitPendingHeights(true)
        await nextTick()
        if (syncMountedHeights()) await nextTick()
        if (pinned.value) {
          const el = containerRef.value
          if (el && el.isConnected) setScrollTop(el, el.scrollHeight)
        } else {
          // 新窗口挂载后还没有锚点（大幅跳转后旧窗口行不在视口，锚点被清）：
          // 从新窗口重新挑一条可见行当锚，后续测高/异步撑高都围着它补偿。
          if (!visualAnchor) captureVisualAnchor()
          restoreVisualAnchor()
        }
        scheduleVisibleRange()
      } while (settleAgain && passes < 4)
    } finally {
      settling = false
    }
  })()
}

/** 把滚动 / 虚拟化现状同步给日志上下文（普通对象，不走响应式） */
function syncViewDiagnostics(): void {
  const el = containerRef.value
  updateViewDiagnostics({
    virtualized: virtualEnabled.value,
    pinned: pinned.value,
    scrollTop: el?.scrollTop ?? 0,
    scrollHeight: el?.scrollHeight ?? 0,
    messageRows: messageRows.value.length,
  })
}

function scheduleVisibleRange(): void {
  if (scrollFrame) return
  scrollFrame = requestAnimationFrame(() => {
    scrollFrame = 0
    refreshVisibleRange()
  })
}

/** 取某条消息的稳定 ref handler（同一 id 每次渲染返回同一引用，见 rowRefHandlers 注释） */
function rowRefFor(messageId: string): (el: unknown) => void {
  let handler = rowRefHandlers.get(messageId)
  if (!handler) {
    handler = (el: unknown) => measureRow(messageId, el)
    rowRefHandlers.set(messageId, handler)
  }
  return handler
}

/**
 * 从 Vue 组件实例取行根元素。
 *
 * MessageRow 现为单根条件分支，正常 `$el` 就是行元素；仍兼容模板退回多根
 * fragment 时 `$el` 是注释/文本锚点的情况（取下一个兄弟元素）。
 */
function rowElementOf(el: unknown): HTMLElement | null {
  if (el instanceof HTMLElement) return el
  if (!el || typeof el !== 'object' || !('$el' in el)) return null
  const first = (el as { $el: unknown }).$el
  if (first instanceof HTMLElement) return first
  const next = first instanceof Node ? first.nextSibling : null
  return next instanceof HTMLElement ? next : null
}

function measureRow(messageId: string, el: unknown): void {
  const element = rowElementOf(el)
  const previous = rowObservers.get(messageId)
  if (!element) {
    previous?.disconnect()
    const previousElement = (previous as ResizeObserver & { __element?: HTMLElement } | undefined)?.__element
    if (previousElement) freshRowElements.delete(previousElement)
    pendingRowHeights.delete(messageId)
    rowObservers.delete(messageId)
    rowElements.delete(messageId)
    return
  }
  rowElements.set(messageId, element)
  if (!virtualEnabled.value) {
    previous?.disconnect()
    rowObservers.delete(messageId)
    return
  }
  if (previous) {
    const previousElement = (previous as ResizeObserver & { __element?: HTMLElement }).__element
    if (previousElement === element) return
    previous.disconnect()
  }
  freshRowElements.add(element)
  const observer = new ResizeObserver(() => {
    const height = element.getBoundingClientRect().height + VIRTUAL_ROW_GAP_PX
    if (!virtualEnabled.value || !Number.isFinite(height) || height <= 0) return
    // 回调里只登记脏值、只读布局：在这里同步改 spacer/offsets 会改变布局，
    // 同一帧内再次产生观察通知——长会话贴底时 Chrome 的
    // "ResizeObserver loop completed with undelivered notifications" 正是这么来的。
    pendingRowHeights.set(messageId, height)
    if (!rowHeightFrame) rowHeightFrame = requestAnimationFrame(flushRowHeights)
  })
  ;(observer as ResizeObserver & { __element?: HTMLElement }).__element = element
  observer.observe(element)
  rowObservers.set(messageId, observer)
}

/** 把本帧测到的行高一次性写回；布局位移统一交给 settleOffsets 在补丁后补偿 */
function flushRowHeights(): void {
  rowHeightFrame = 0
  if (!virtualEnabled.value) {
    pendingRowHeights.clear()
    return
  }
  if (commitPendingHeights(true)) settleOffsets()
}

// 渲染模式在「完整渲染 / 虚拟窗口」之间切换时，当前行实例可能被 Vue 复用：
// handler 不变就不会重新走 measureRow，必须换一批 handler 逼 Vue 重设 ref——
// 关掉虚拟化要断开观察器，打开要重新为可见行建立观察。
// immediate：首帧就要把「这条会话从一开始就是虚拟化的」记下来，否则只有用户
// 中途跨过 120 条阈值时才有日志，长会话直接打开时反而没有。
watch(virtualEnabled, (enabled) => {
  rowRefHandlers.clear()
  visualAnchor = null
  syncViewDiagnostics()
  if (enabled) {
    logInfo('transcript', '虚拟滚动开启', {
      tabId: props.session.tabId,
      messages: messageRows.value.length,
      windowSize: windowSize.value,
    })
    settleOffsets()
  }
}, { immediate: true })

watch(
  () => messageRows.value.length,
  () => {
    // 长度变化意味着索引映射可能整体位移（头部裁剪 / 追加）：先把本帧测到的脏值
    // 落进高度缓存再重建 offsets。直接 clear 会丢掉刚测到的行高，RO 不会因高度
    // 不变重发通知，那行就永远停在 112 估算值。
    commitPendingHeights(false)
    syncViewDiagnostics()
    if (!virtualEnabled.value) {
      // 完整渲染挡不住新消息：只重建占位，不能复用 resetVirtualRows——
      // 它会关掉用户选的「完整渲染」，新消息一到开关就回弹。
      rebuildRowPlaceholders()
      return
    }
    // 按 id 重新展开：头部裁剪后索引整体前移，只要 id 还在，已测高度就仍有效
    rowOffsets.value = buildRowOffsets(heightsForRows(), VIRTUAL_FALLBACK_HEIGHT).offsets
    refreshVisibleRange()
    if (pinned.value) {
      void nextTick(() => scrollToBottom())
      return
    }
    settleOffsets()
  },
)

// 同一组件实例被切到别的会话复用时，窗口回默认值；跟随状态一并复位——
// 切会话不是「用户往上翻」，新会话应当直接停在最新行。
// 主动滚一次而不是等 ResizeObserver：新旧会话渲染窗口高度恰好相同时 RO 不会触发。
watch(() => props.session, () => {
  resetVirtualRows()
  pinned.value = true
  lastScrollTop = 0
  selfScrollTop = -Infinity
  userScrollAt = 0
  programJump = false
  pointerHeld = false
  jumpToken += 1
  window.clearTimeout(jumpTimer)
  void nextTick(() => {
    scrollToBottom()
    refreshVisibleRange()
  })
})

/**
 * 累计用时与累计 token：**唯一真值是会话 jsonl**（Rust 侧增量扫，见 api/omp/commands 的 sessionUsage）。
 *
 * 不用引擎的 get_session_stats：它只累加引擎**当前**的消息数组，而压缩会把压缩点之前的
 * 消息整体移出数组 —— 同一场会话，压缩前 4.6 亿、重开后只剩 7000 万，累计值凭空缩水。
 * 也不用「记住历史最大值」兜底：那个兜底只能记住装上之后亲眼见过的值，
 * 已经丢掉的量本地没有任何副本可捞。真值源本身不该退化，就不需要兜底。
 *
 * 账本按会话累积且活过会话删除，所以这里既不会变小，也不会因为会话被回收而消失。
 */
const usage = shallowRef<SessionUsage | null>(null)
let usageTimer: ReturnType<typeof setTimeout> | null = null
/**
 * `usage` 当前描述的是哪个会话文件。
 *
 * `TranscriptPane` 是**同一个实例**随 `activeSession` 换 props（index.vue 只挂一份），
 * `refreshUsage` 在 `await` 之后无条件写回——切会话时在飞的旧请求晚到，就把上一个
 * 会话的 token / 用时 / 平均速度贴到新会话状态条上。这里用「文件 → 读数」的归属
 * 比对把旧结果丢掉，并在切会话的第一帧就清空（不能等新读数回来，否则那一帧仍然
 * 挂着上一个会话的数字）。
 */
let usageKey = ''

async function refreshUsage(): Promise<void> {
  const file = props.session.state.status.sessionFile
  if (file !== usageKey) {
    // 换会话了：旧读数一律作废，先清空再拉新的
    usageKey = file
    usage.value = null
  }
  if (!file) return
  try {
    const next = await sessionUsage(file)
    // 等待期间又切了会话：这份结果属于旧会话，丢弃
    if (usageKey !== file || props.session.state.status.sessionFile !== file) return
    usage.value = next
  } catch (error) {
    // 账本读不到不该挡住会话：退回引擎值（下方两个 computed 都有兜底）
    logWarn('session', '会话用量账本读取失败', {
      message: error instanceof Error ? error.message : String(error),
    })
  }
}

/** 按「视图是否可见 + 是否有进行中的轮」决定轮询间隔并（重）起定时器 */
function restartUsageTimer(): void {
  if (usageTimer) clearInterval(usageTimer)
  usageTimer = null
  // 视图被 keep-alive 缓存（切到设置页）时停机：3s 一次的账本扫描没人看得见，
  // 与 useNow / ToolCard 的可见性门控同一口径。
  if (!viewActive.value) return
  if (!props.session.state.status.sessionFile) return
  usageTimer = setInterval(
    () => void refreshUsage(),
    hasLiveTurn.value ? USAGE_REFRESH_LIVE_MS : USAGE_REFRESH_MS,
  )
}

/** 增量轮询：账本只读新增字节，轻量。切会话时立刻拉一次。 */
watch(
  () => props.session.state.status.sessionFile,
  () => {
    restartUsageTimer()
    void refreshUsage()
  },
  { immediate: true },
)

// 忙碌程度变了才换挡：不能把 hasLiveTurn 塞进上面那个 watcher 的 getter——
// 数组每次求值都是新引用，等于每帧都重启定时器并发一次磁盘扫描。
watch(hasLiveTurn, restartUsageTimer)

// 回到前台时补一次：失活期间账本可能已经涨了（会话在后台继续跑）
watch(viewActive, (active) => {
  restartUsageTimer()
  if (active) void refreshUsage()
})

onBeforeUnmount(() => {
  if (usageTimer) clearInterval(usageTimer)
  usageTimer = null
})

/**
 * 累计用时：账本优先；账本缺失时退回客户端对已加载轮次的求和（口径同源，只是范围小些）。
 *
 * 账本每次返回的 `elapsed_ms` 已含当前轮到**最后一次回答完成时刻**的部分（Rust 侧
 * 把未结算的当前轮补在返回值上）。但一轮里工具跑几分钟时，assistant 行要等工具
 * 结束才落盘，账本这段是停的——消息流那份按 `now`/工具结束时刻实时累计，正好补上。
 * 已结算的轮两者同口径，取较大值只影响「当前轮」，不会来回跳。
 */
const sessionElapsedMs = computed(() => {
  const fromLedger = usage.value?.elapsed_ms ?? 0
  const fromMessages = sumTurnDuration(turnSummaries.value)
  return Math.max(fromLedger, fromMessages)
})

const sessionElapsedText = computed(() => {
  const total = sessionElapsedMs.value
  return total > 0 ? formatDurationLong(total, t) : ''
})

/** 累计 token：账本优先；缺失时退回引擎上报的 total（压缩后会偏小，但好过空白） */
const sessionTokensTotal = computed(() => {
  const fromLedger = usage.value?.total_tokens ?? 0
  return fromLedger > 0 ? fromLedger : status.value.sessionTokens.total
})

/**
 * 上下文面板用的账本视图：账本 snake_case → 面板的 camelCase。
 *
 * 按模型分布也在这里带出（by_model）。它是 v2 账本才有的字段，旧后端或重扫前为空数组，
 * 面板会退化成「只有总计、没有分布」，不会崩。
 *
 * turns / durationMs 一并带出：面板的汇总指标（回合 / 累计用时）与弹窗同口径，
 * 这两个值只有账本有（引擎 get_session_stats 不报回合数，压缩后还会缩水）。
 */
const contextUsage = computed(() => {
  const ledger = usage.value
  if (!ledger) return null
  return {
    input: ledger.input,
    output: ledger.output,
    cacheRead: ledger.cache_read,
    cacheWrite: ledger.cache_write,
    reasoning: ledger.reasoning,
    totalTokens: ledger.total_tokens,
    turns: ledger.turns,
    durationMs: ledger.elapsed_ms,
    byModel: ledger.by_model ?? [],
  }
})

/**
 * 累计**输出** token —— 算平均速度只能用这个，不能用 sessionTokensTotal。
 *
 * total 的口径是 input + output + cacheRead + cacheWrite（见 SessionUsage 注释）：
 * 一次带长上下文的问答里 input 常常是 output 的十几倍，拿它除以用时算出来的
 * 「速度」能到几百 tok/s，但模型一个字都没吐那么多——数字大得没有意义。
 * 引擎自己报的 tokensPerSecond 也是输出侧口径，两个数放在一起才可比。
 */
const sessionOutputTokens = computed(() => {
  const fromLedger = usage.value?.output ?? 0
  return fromLedger > 0 ? fromLedger : status.value.sessionTokens.output
})

/**
 * 两个速度刻意并列，因为它们回答的是不同问题：
 *   当前 —— 引擎在 partial.usage 帧里报的瞬时值，反映「这一刻吐字多快」，
 *           遇工具调用/思考会掉到接近 0；
 *   平均 —— 累计输出 token ÷ 累计用时，反映「这整个会话的体面速度」，不随瞬时卡顿跳变。
 * 只有一个数字时用户分不清是模型慢还是刚好在跑工具，所以两个都给。
 */
const currentSpeed = computed(() => Math.max(0, Math.round(status.value.tokensPerSecond)))
const averageSpeed = computed(() =>
  Math.round(averageTokensPerSecond(sessionOutputTokens.value, sessionElapsedMs.value)),
)

/* ---------- 顶栏自适应收纳：按状态条**实际**宽度逐级藏次级读数 ----------
 * 窄窗口下读数总宽超出状态条时，overflow:hidden 只会裁掉排在最后的上下文
 * 胶囊（用户反馈过）。曾用容器查询（@container）分档，实测会误判——1449px
 * 宽的窗口也触发了 860px 档（速度/用时/导出按钮齐齐消失）——弃用；改为
 * ResizeObserver 直接量状态条自身：scrollWidth 超出就升档，回退要求留出
 * 迟滞余量，防止「藏了→不超→退档→又超」在临界宽度来回抖。
 * 档位（先藏价值最低的）：导出按钮 → 速度 → 用时 → 查看完整会话按钮
 * → 历史芯片 → 会话 tokens。会话名不在这里——它已迁到顶部名称框
 * （SessionNameBar），信息栏只放读数；上下文胶囊与能力入口（Blocks 图标）
 * 永不收纳——后者是扩展状态与 MCP 警示的唯一入口，藏了没有第二处可看；
 * 导出按钮、用时、速度在上下文面板里有完整兜底。 */
const statusBarRef = ref<HTMLElement>()
const statusHideLevel = ref(0)
const STATUS_HIDE_MAX = 6
/** 降档迟滞带宽：余量超过这个值才退档 */
const STATUS_HIDE_HYSTERESIS = 24

async function adjustStatusHide(): Promise<void> {
  const el = statusBarRef.value
  if (!el) return
  while (statusHideLevel.value < STATUS_HIDE_MAX && el.scrollWidth > el.clientWidth + 1) {
    statusHideLevel.value++
    await nextTick()
  }
  while (statusHideLevel.value > 0 && el.scrollWidth <= el.clientWidth - STATUS_HIDE_HYSTERESIS) {
    statusHideLevel.value--
    await nextTick()
  }
}

let statusBarObserver: ResizeObserver | null = null

/** 状态条实测高度交给宿主：常量 36px 只是首帧默认，真实高度随内容/字号变，
 *  任务面板（.session-hud-rail 的 top）与消息流顶部避让都按它算。 */
function emitStatusBarHeight(): void {
  const height = statusBarRef.value?.offsetHeight ?? 0
  // v-show 收起时高度为 0：不覆盖上一次有效值（收起态由 info-collapsed 类接管定位）
  if (height > 0) emit('status-bar-height', height)
}

/* ---------- 贴底跟随：内容实际高度一变就补滚 ----------
 * 文本长度变化不足以判断布局完成：markdown HTML 异步渲染、图片/代码高亮加载
 * 都会在 nextTick 之后继续撑高 scrollHeight（表现为"总差一行到不了底"）。
 * 监听内容块高度（ResizeObserver），pinned 时补滚，覆盖一切延迟布局。
 *
 * 解除跟随只认「用户往上滚」：scrollTop 变小，且不是内容收缩被浏览器夹紧
 * （夹紧时新 top 贴在新 max 上）。原生滚动条拖拽各引擎派发的事件并不一致
 * （不保证有 pointerdown/wheel），意图判定不能押在它们上面。
 * 本组件自己写 scrollTop 引发的 scroll 事件由 selfScrollTop 排除；
 * 触控板极慢上滚（每帧不足 1px）用「有滚轮/键盘意图且 top 有任何下降」兜底。
 */
const contentRef = ref<HTMLElement>()
let resizeObserver: ResizeObserver | null = null
/** 容器（视口）高度观察者：渲染窗口按它自适应 */
let viewportObserver: ResizeObserver | null = null

/** 距底小于此像素仍算贴底（滚轮一格约 100px，48 足够宽容） */
const PIN_GAP = 48

/** 主动滚动意图的存活期：拖动滚动条 / 按键后没有 scroll 事件也要能解除跟随 */
const USER_SCROLL_TTL = 600

/** 上一次 scroll 事件时的 scrollTop：用来判断"这次滚动是往上还是往下" */
let lastScrollTop = 0

/** 最近一次程序化写 scrollTop 后的真实值：把自身引发的 scroll 事件排除在意图判定外 */
let selfScrollTop = -Infinity

/** 所有程序化写 scrollTop 的唯一入口：登记浏览器夹紧后的真实值 */
function setScrollTop(el: HTMLElement, value: number): number {
  el.scrollTop = value
  const actual = el.scrollTop
  selfScrollTop = actual
  lastScrollTop = actual
  return actual
}

/** 最近一次用户主动滚动的时刻；程序化滚动不写 */
let userScrollAt = 0

/** 程序化跳转（历史问题）进行中：期间即便落点贴近底部也不重新跟随 */
let programJump = false

/**
 * 指针是否按住在消息流上（选文本 / 按键）。原生滚动条是否向容器派发
 * pointerdown 各引擎不一致，滚动条拖拽的意图判定不依赖它（靠方向 + selfScrollTop）。
 */
let pointerHeld = false

function markUserScroll(): void {
  userScrollAt = Date.now()
  programJump = false
}

function onPointerDown(event: PointerEvent): void {
  // 只认主键：右键菜单 / 中键粘贴不该打断跟随
  if (event.button !== 0) return
  pointerHeld = true
  markUserScroll()
  // 点击正文时让局部全选有稳定焦点；按钮和输入框保留自己的焦点。
  if (!(event.target instanceof Element) || !event.target.closest('button, a, input, textarea, [role="button"]')) {
    containerRef.value?.focus({ preventScroll: true })
  }
}

/**
 * 松开位置可能在容器外（拖滚动条到窗口边缘、拖出窗口再松手），由 window 兜住。
 *
 * 只复位标志、不补滚：松手后是否回底部仍由 pinned 与后续 RO/scroll 决定，
 * 免得「拖了 20px 松手」被当场弹回底部（那本身也是一种乱跳）。
 */
function releasePointer(): void {
  pointerHeld = false
}

const SCROLL_KEYS = new Set(['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '])

function onKeydown(event: KeyboardEvent): void {
  if (SCROLL_KEYS.has(event.key)) markUserScroll()
}

onMounted(() => {
  resetVirtualRows()
  void nextTick(() => {
    scrollToBottom()
    refreshVisibleRange()
  })
  resizeObserver = new ResizeObserver(() => {
    // 按住指针（选文本 / 按键）不补滚：RO 把视口压回底部就与操作打架
    if (!pinned.value || pointerHeld) return
    // 用户刚主动滚动（滚轮/触摸/键盘）或跳转进行中：scroll 事件可能尚未派发，
    // 这里立刻追底会把刚上翻的视口又拽回底部
    if (programJump || Date.now() - userScrollAt <= USER_SCROLL_TTL) return
    scrollToBottom()
  })
  // 松手位置常在容器外（拖到窗口边缘、拖出窗口），挂在 window 上
  window.addEventListener('pointerup', releasePointer)
  window.addEventListener('pointercancel', releasePointer)
  // 拖出应用再松手收不到 pointerup，失焦一并复位
  window.addEventListener('blur', releasePointer)
  if (contentRef.value) resizeObserver.observe(contentRef.value)
  // 容器高度变了，渲染窗口要跟着调（否则窄窗口溢出、宽窗口填不满）。
  // 与 contentObserver 分开：content 的高度是内容撑出来的，容器高度才是视口。
  viewportObserver = new ResizeObserver(() => {
    const el = containerRef.value
    if (!el) return
    viewportHeight.value = el.clientHeight
    refreshVisibleRange()
  })
  if (containerRef.value) {
    viewportObserver.observe(containerRef.value)
    viewportHeight.value = containerRef.value.clientHeight
    refreshVisibleRange()
  }
  statusBarObserver = new ResizeObserver(() => {
    emitStatusBarHeight()
    void adjustStatusHide()
  })
  // border-box：高度由内容 + 内边距共同决定，只观察 content-box 会漏掉内边距变化
  if (statusBarRef.value) statusBarObserver.observe(statusBarRef.value, { box: 'border-box' })
  emitStatusBarHeight()
  void adjustStatusHide()
})

watch(renderAllMessages, (renderAll) => {
  if (renderAll) return
  // 关掉完整渲染：贴底时继续跟随，否则留在用户正在读的位置
  void nextTick(() => {
    if (pinned.value) scrollToBottom()
    else refreshVisibleRange()
  })
})

// 视口高度变化只影响可见范围，不重建已测得的行高。
watch(windowSize, () => refreshVisibleRange())

onBeforeUnmount(() => {
  window.clearTimeout(jumpTimer)
  if (scrollFrame) cancelAnimationFrame(scrollFrame)
  if (rowHeightFrame) cancelAnimationFrame(rowHeightFrame)
  rowHeightFrame = 0
  pendingRowHeights.clear()
  rowRefHandlers.clear()
  for (const observer of rowObservers.values()) observer.disconnect()
  rowObservers.clear()
  window.removeEventListener('pointerup', releasePointer)
  window.removeEventListener('pointercancel', releasePointer)
  window.removeEventListener('blur', releasePointer)
  resizeObserver?.disconnect()
  resizeObserver = null
  viewportObserver?.disconnect()
  viewportObserver = null
  statusBarObserver?.disconnect()
  statusBarObserver = null
})

let scrollToBottomToken = 0

function scrollToBottom() {
  const el = containerRef.value
  if (!el) return
  // 语义自洽：回到底部就是重新跟随，不依赖浏览器补派发的那个 scroll 事件。
  // 写 scrollTop 统一走 setScrollTop：登记 selfScrollTop，滞后事件被识别为自触发。
  // 跳转/跟随回到底部：先恢复末尾窗口，再等 DOM 与占位更新后滚到底。
  // 只在末尾行尚未挂载时改窗口——贴底状态下 refreshVisibleRange 已按滚动位置
  // 算好窗口（含 overscan），每次再压回 windowSize 行会让两份窗口声明来回打架：
  // 行集合每帧变 → 行高实测/spacer 高度变 → content RO 再触发 → 死循环。
  if (virtualEnabled.value && visibleRange.value.end < messageRows.value.length) {
    const tail = Math.max(0, messageRows.value.length - windowSize.value)
    visibleRange.value = {
      start: tail,
      end: messageRows.value.length,
      visibleStart: Math.max(0, messageRows.value.length - 1),
      visibleEnd: Math.max(0, messageRows.value.length - 1),
    }
  }
  pinned.value = true
  programJump = false
  visualAnchor = null
  // 排队中的贴底不能覆盖之后发生的用户上翻：每轮 await 后核对 token 与跟随状态
  const token = ++scrollToBottomToken
  void nextTick(async () => {
    if (!el.isConnected || token !== scrollToBottomToken || !pinned.value) return
    setScrollTop(el, el.scrollHeight)
    // 挂载行实测后 offsets 变了：再等一拍 spacer 补丁落地再滚一次，否则这次
    // scrollTop 仍按旧高度算，得等下一轮内容 RO 才补齐（多一跳）。
    if (syncMountedHeights()) {
      await nextTick()
      if (!el.isConnected || token !== scrollToBottomToken || !pinned.value) return
      setScrollTop(el, el.scrollHeight)
    }
    // 同一拍里刷新窗口：再排一个 rAF 会让「滚到底」与「窗口定位」跨帧，
    // 长列表在两个帧之间露出 spacer 空白（用户看到的一次跳动）。
    refreshVisibleRange()
  })
}

function onScroll() {
  const el = containerRef.value
  if (!el) return
  const now = Date.now()
  const top = el.scrollTop
  const gap = el.scrollHeight - top - el.clientHeight
  // 本组件自己写 scrollTop 引发的 scroll 事件：只登记、不参与意图判定。
  // 不能直接早退：补偿后的位置可能露出新的行，窗口仍要重算。
  if (Math.abs(top - selfScrollTop) <= 1) {
    lastScrollTop = top
    if (pinned.value && gap > 1) {
      // 补滚写入后内容又长高（流式）：按最新高度再贴一次底
      scrollToBottom()
    } else {
      syncViewDiagnostics()
      scheduleVisibleRange()
    }
    return
  }
  const previousTop = lastScrollTop
  const movedUp = top < previousTop - 1
  const scrollMoved = Math.abs(top - previousTop) > 0.5
  lastScrollTop = top
  scheduleVisibleRange()
  const userScrolling = pointerHeld || now - userScrollAt <= USER_SCROLL_TTL

  if (pinned.value) {
    // 内容收缩时浏览器把 scrollTop 夹到新的最大值，看起来也像「往上走」；
    // 新 top 贴在新 max 上说明是夹紧，不是用户上翻。
    const clampedAtBottom = movedUp && top >= el.scrollHeight - el.clientHeight - 1
    // 方向是可靠信号（不依赖引擎是否给滚动条派发 pointerdown）；极慢的触控板
    // 上滚每帧不足 1px，用「有滚轮/键盘意图且 top 有任何下降」兜底。
    const upByUser = (movedUp && !clampedAtBottom) || (userScrolling && top < previousTop - 0.1)
    if (upByUser) {
      pinned.value = false
      captureVisualAnchor()
    }
    syncViewDiagnostics()
    return
  }
  // 已脱离跟随：滚回底部 PIN_GAP 内才重新跟随；跳转过程中不抢，夹紧造成的
  // 伪上移不算回底。
  if (gap <= PIN_GAP && !programJump && !movedUp) pinned.value = true
  // 只有滚动位置真的变了才重挑锚点：锚点补偿自己改 scrollTop 后会回传一条
  // scroll 事件，此时 lastScrollTop 已同步，按「没动」处理，保留原锚。
  if (!pinned.value && scrollMoved) captureVisualAnchor()
  syncViewDiagnostics()
}

/* ---------- 悬浮工具：历史问题跳转 / 回到底部 ---------- */

/**
 * 历史问题面板的开关。清单本身由 QuestionHistoryPanel 持有：
 * 行 id 是消息流 id，跳转落点与渲染窗口仍归这里。
 * 开关归会话显示状态（session-ui-state）：组件跨会话复用，ref 会串。
 */
const sessionUi = useSessionUi(() => props.session.tabId)

// 侧问面板已是「右侧停靠」而非浮层（与消息流并排），状态提升到 index.vue 的会话区；
// 这里只保留入口按钮，点击时上抛开关意图。历史面板仍是浮层，两者不再互相遮挡，
// 所以不再需要互斥。
function toggleHistory(): void {
  sessionUi.value.historyOpen = !sessionUi.value.historyOpen
}

/** 消息流容器顶部留白（悬浮状态条 + 呼吸距）：跳转落点必须让开它 */
function topInsetOf(el: HTMLElement): number {
  const raw = typeof getComputedStyle === 'function' ? getComputedStyle(el).paddingTop : ''
  const parsed = Number.parseFloat(raw)
  if (Number.isFinite(parsed) && parsed > 0) return parsed
  return (statusBarRef.value?.offsetHeight ?? 36) + VIRTUAL_ROW_GAP_PX
}

/**
 * 面板/搜索请求跳转到某条消息；返回是否找到了这条消息（找不到时调用方保留跳转意图）。
 *
 * 定位不依赖旧 offsets：目标行附近的有限窗口挂载后当场实测 + 下一帧按真实 DOM
 * 位置对齐，顶部留出悬浮状态条的高度；随后目标行成为视觉锚点，后续测高修正
 * 不会把它推走。
 */
function jumpToMessage(messageId: string): boolean {
  sessionUi.value.historyOpen = false
  const index = messageRows.value.findIndex((row) => row.message.id === messageId)
  if (index < 0) return false
  const token = ++jumpToken
  pinned.value = false
  programJump = true
  visualAnchor = null
  window.clearTimeout(jumpTimer)
  if (virtualEnabled.value) {
    // 全量加载后 offsets 可能还是旧长度：先用当前高度表重建，别拿旧表算窗口
    if (rowOffsets.value.length !== messageRows.value.length + 1) {
      rowOffsets.value = buildRowOffsets(heightsForRows(), VIRTUAL_FALLBACK_HEIGHT).offsets
    }
    const above = 3
    const start = Math.max(0, index - above)
    const span = Math.max(windowSize.value * 2, above + windowSize.value + 4)
    const end = Math.min(messageRows.value.length, start + span)
    visibleRange.value = { start, end, visibleStart: index, visibleEnd: index }
  }
  void nextTick(async () => {
    if (token !== jumpToken) return
    const container = containerRef.value
    if (!container) return
    // 目标行已挂载后先实测行高；offsets 若变了，等 spacer 补丁落地再量目标位置
    if (syncMountedHeights()) await nextTick()
    if (token !== jumpToken) return
    const id = messageRows.value[index]?.message.id ?? messageId
    const target = rowElements.get(id)
    if (target) {
      const inset = topInsetOf(container)
      const delta =
        target.getBoundingClientRect().top - (container.getBoundingClientRect().top + inset)
      if (Number.isFinite(delta) && Math.abs(delta) >= 0.5) {
        setScrollTop(container, Math.max(0, container.scrollTop + delta))
      }
    } else if (virtualEnabled.value) {
      // 没有布局时（测试环境）退回 offsets 位置，至少让窗口与目标对齐
      setScrollTop(container, Math.max(0, rowOffsets.value[index] ?? 0))
    }
    if (virtualEnabled.value) {
      refreshVisibleRange()
      // 锚定目标行本身：目标上方/内部异步内容撑高时也保持落点不动，
      // 不被第一可见行（常在目标上方）抢走锚点。
      if (target) visualAnchor = { id, top: target.getBoundingClientRect().top }
    }
    jumpTimer = window.setTimeout(() => {
      if (token === jumpToken) programJump = false
    }, 700)
  })
  return true
}

const contextPercentText = computed(() => (status.value.contextPercent > 0 ? `${Math.round(status.value.contextPercent)}%` : '—'))

/** 上下文容量面板：打开时补拉最新状态（分类依赖 get_state 的 systemPrompt/dumpTools）与用量 */
const panelVisible = computed({
  get: () => sessionUi.value.contextPanelOpen,
  set: (value: boolean) => {
    sessionUi.value.contextPanelOpen = value
  },
})

/** bili 压缩账本快照：仅插件启用且本会话实际加载时非空；null 时上下文面板整段隐藏该小节 */
const biliStatus = ref<BiliSessionStatus | null>(null)
async function refreshBiliStatus(): Promise<void> {
  const tabId = props.session.tabId
  biliStatus.value = null
  if (props.remoteSession) return
  const snapshot = await loadBiliStatus(tabId, status.value.sessionId, status.value.runtimeTools)
  if (props.session.tabId === tabId) biliStatus.value = snapshot
}
watch(() => props.session.tabId, () => {
  biliStatus.value = null
})
watch(panelVisible, (visible) => {
  if (!visible) return
  void props.session.refreshState().catch(() => undefined)
  void props.session.refreshSessionStats().catch(() => undefined)
  void refreshBiliStatus()
})

/**
 * 能力面板开关：技能 / MCP / 扩展状态三段。
 * 开关归会话显示状态（切会话不串），且默认关闭——它是一枚入口，
 * 不该把消息流常驻顶下去。
 */
const capabilityPanelVisible = computed({
  get: () => sessionUi.value.capabilityPanelOpen,
  set: (value: boolean) => {
    sessionUi.value.capabilityPanelOpen = value
  },
})

// 打开时补拉一次状态：MCP 运行态工具清单来自 get_state，命令清单可能还没上报。
// 默认集也补一次：设置页改 mcp.json 会失效缓存，此时面板的「默认加载 / 已排除」
// 判断需要一个新快照（load 幂等，已缓存时不打 IPC）。
watch(capabilityPanelVisible, (visible) => {
  if (!visible) return
  void props.session.refreshState().catch(() => undefined)
  void props.session.refreshCommands().catch(() => undefined)
  if (!props.remoteSession && props.session.cwd) void mcpDefaultSet.load(props.session.cwd)
})

/** 上下文窗口：直接用 omp 上报的真实值 */
const effectiveContextWindow = computed(() => (status.value.contextWindow > 0 ? status.value.contextWindow : 0))

const contextLabel = computed(() => {
  const used = status.value.contextTokens
  const window = effectiveContextWindow.value
  if (used > 0 && window > 0) {
    return `${formatTokenCount(used)}/${formatTokenCount(window)}`
  }
  return contextPercentText.value
})

/** 触发条填充比例与告警档位（阈值与设置页上下文提示口径一致） */
const contextFill = computed(() => computeContextFill(status.value, effectiveContextWindow.value))

/** 占用告警：达到阈值即高亮触发器并提供一键压缩（空闲自动压缩关闭时的兜底提醒） */
const contextAlert = computed(() => contextFill.value >= CONTEXT_ALERT_PERCENT)

const contextLevelClass = computed(() => {
  if (contextFill.value >= 90) return 'is-danger'
  if (contextFill.value >= 70) return 'is-warning'
  return ''
})

const sessionTokensText = computed(() =>
  t('omp.sessionTokens', { n: formatTokenCount(sessionTokensTotal.value) }),
)

const sessionTitle = computed(() => status.value.sessionName || t('omp.unnamed'))

/**
 * 会话信息栏（下方状态条）的展开态：单会话临时态优先，否则跟随设置默认值。
 * 顶栏名称框的单击在两者间翻转（翻转在 workbench/index.vue 的 toggleInfoBar）——
 * 信息栏位置有限，名称搬去顶栏后这里只放读数，用户想给消息流腾地方时整条收起。
 */
const infoBarExpanded = computed(() => sessionUi.value.infoBarExpanded ?? settings.sessionInfoBarExpanded)

/**
 * 这个会话启动时用的人格名（空 = 未使用人格）。
 * 人格注入系统提示词后无从反推，靠 projects store 的溯源记录；
 * taskId 与 sessionId 都查一遍（新会话先按临时键落库，id 就位后补正式键）。
 */
const sessionPersona = computed(() => {
  const id = status.value.sessionId || props.session.tabId
  return projectsStore.sessionPersonaOf(id) || projectsStore.sessionPersonaOf(props.session.tabId)
})

/* ---------- 会话详情面板：双击顶栏名称框打开（开关在 sessionUi，按会话记） ---------- */

const renaming = ref(false)
const nameDraft = ref('')

async function copySessionId(): Promise<void> {
  const id = status.value.sessionId
  if (!id) return
  try {
    await navigator.clipboard.writeText(id)
    toast(t('omp.copiedId'), { type: 'success' })
  } catch {
    toast(t('omp.copyIdFailed'), { type: 'warning' })
  }
}

function startRename(): void {
  nameDraft.value = status.value.sessionName || ''
  renaming.value = true
}

async function saveRename(): Promise<void> {
  const name = nameDraft.value.trim()
  renaming.value = false
  if (!name || name === status.value.sessionName) return
  const id = status.value.sessionId
  const previous = status.value.sessionName
  status.value.sessionName = name
  try {
    // 先落盘再改内存：原来 .catch(() => undefined) 把失败整个吞掉，
    // 无条件弹「已保存」并把显示名写进 projectsStore，重启后名字又变回去
    await props.session.renameSession(name)
  } catch (error) {
    status.value.sessionName = previous
    toast(error instanceof Error ? error.message : t('common.actionFailed', { reason: '' }), { type: 'error' })
    return
  }
  if (id) projectsStore.setSessionName(id, name)
  toast(t('omp.sessionNameSaved'), { type: 'success' })
}

/** 会话文件所在目录：资源管理器跳转用 */
const sessionDir = computed(() => {
  const file = status.value.sessionFile || ''
  if (!file) return ''
  const parts = file.split(/[\\/]/)
  return parts.slice(0, -1).join(file.includes('/') ? '/' : '\\')
})

async function openSessionDir(): Promise<void> {
  if (!sessionDir.value) return
  try {
    await openInApp('explorer', sessionDir.value)
  } catch (error) {
    toast(error instanceof Error ? error.message : t('omp.openFailed'), { type: 'warning' })
  }
}

/* ---------- 历史加载提示 ----------
 * 大会话默认只把最近若干条留在内存里（见 rpc-client 的 loadHistory），
 * 这里把「加载到哪 / 留了多少 / 丢没丢」如实摆出来，并留一个看全部的入口。
 * 早先 20 页硬上限把超出部分静默丢掉，用户看到的是「刚发的对话不见了」且毫无提示。
 *
 * 取值带一层兜底：这块提示是纯信息性的，却挂在整个消息流的渲染路径上。
 * 一旦 session 上取不到这个字段就直接抛，整条对话会跟着白屏——代价与
 * 「少显示一条进度提示」完全不成比例，所以宁可让提示缺席也不能拖垮消息流。 */
const EMPTY_HISTORY_PROGRESS = { loading: false, loaded: 0, total: 0, retained: 0, truncated: false, error: '' }
const historyProgress = computed(
  () => props.session.historyProgress?.value ?? EMPTY_HISTORY_PROGRESS,
)
const historyBusy = computed(() => historyProgress.value.loading)
// 预算裁剪（enforceTextBudget）只往 historyTurns 里登记、不回写 historyProgress，
// 所以两个来源取并集：只看 progress.truncated 会把流式期间被裁掉的历史误判成完整。
const historyTruncated = computed(
  () =>
    !historyProgress.value.loading &&
    (historyProgress.value.truncated || (props.session.state.historyTurns?.length ?? 0) > 0),
)
/** 加载失败文案：由 rpc-client 写进会话状态（初始加载 / 手动全量 / 分支重载共用） */
const historyError = computed(() => historyProgress.value.error ?? '')

/**
 * 历史状态芯片（并入标题栏）：短文案进状态栏，完整说明（截断口径 / 错误详情）收进 tooltip。
 * 三态互斥：失败 > 加载中 > 截断。
 */
const historyChipText = computed(() => {
  if (historyError.value) return t('omp.historyChipError')
  if (historyBusy.value) {
    return t('omp.historyChipLoading', { loaded: historyProgress.value.loaded, total: historyProgress.value.total })
  }
  return t('omp.historyChipTruncated', { retained: historyProgress.value.retained, total: historyProgress.value.total })
})

const historyChipTip = computed(() => {
  if (historyError.value) return `${t('omp.historyLoadFailed')}：${historyError.value}`
  if (historyBusy.value) {
    return t('omp.historyLoading', { loaded: historyProgress.value.loaded, total: historyProgress.value.total })
  }
  return t('omp.historyTruncated', { retained: historyProgress.value.retained, total: historyProgress.value.total })
})

/**
 * 用量限制芯片（omp get_state.usageLimit，18.6.3+）：
 * wrap-up = 账号达到 5 小时/周期限额后的收尾宽限；low_priority = 已切低优先级。
 * null = 不在限流阶段，芯片不渲染。
 *
 * 重置时间用 formatRelativeTime（「54 分钟后」「3 小时后」）而不是只给 HH:mm：
 * 该阶段可能是数天级的周期限额，只显示时分会被读成「今天」，而限额重置本可能在后天。
 */
const usageLimitChip = computed(() => {
  const limit = status.value.usageLimit
  if (!limit) return null
  const resetsAt = limit.resetsAtSec !== undefined ? formatRelativeTime(limit.resetsAtSec * 1000) : ''
  if (limit.stage === 'wrap_up') {
    return {
      kind: 'wrap_up' as const,
      text: t('omp.usageLimitWrapUp'),
      tip: resetsAt ? t('omp.usageLimitWrapUpTip', { time: resetsAt }) : t('omp.usageLimitWrapUpTipNoTime'),
    }
  }
  return {
    kind: 'low_priority' as const,
    text: t('omp.usageLimitLowPriority'),
    tip: resetsAt ? t('omp.usageLimitLowPriorityTip', { time: resetsAt }) : t('omp.usageLimitLowPriorityTipNoTime'),
  }
})

async function loadFullHistory(): Promise<void> {
  // 失败详情落在 session.historyProgress.error 上由提示条展示；
  // 这里吞掉拒绝，避免重复处理与游离的未处理 Promise
  const startedAt = Date.now()
  const before = props.session.historyProgress?.value
  await props.session.loadFullHistory().catch(() => undefined)
  const after = props.session.historyProgress?.value
  logInfo('transcript', '加载完整历史', {
    tabId: props.session.tabId,
    elapsedMs: Date.now() - startedAt,
    loadedBefore: before?.loaded ?? 0,
    loadedAfter: after?.loaded ?? 0,
    total: after?.total ?? 0,
    error: after?.error || undefined,
  })
  // 历史分页会批量插入消息（也可能从头部整轮裁剪）：按 id 重建高度表，等一帧
  // 让新行挂载并测高后再贴底。否则会先按旧高度滚到底、再被实测量顶一次。
  rowOffsets.value = buildRowOffsets(heightsForRows(), VIRTUAL_FALLBACK_HEIGHT).offsets
  if (pinned.value) {
    await nextTick()
    scrollToBottom()
  } else {
    settleOffsets()
  }
}

/* ---------- 搜索里点「历史提问」进来的定位 ----------
 * 意图按 tabId 暂存（`pending-jump.ts`）：--resume 会 fork 新会话 id，路由 query
 * 带不住定位参数。这里等历史加载完再找那条消息。
 *
 * 两个键：时刻 + 正文前段。实测 fork 后 27 条可比对的提问里 6 条时间戳被改写
 * （22%），只按时刻会漏。正文用索引侧的文本做子串匹配：Rust 已剥掉模式指令与
 * 附件标签、折叠空白，剥掉的只是前缀，所以它在原始正文里必然作为子串存在。
 */
let jumpingFor: number | null = null

function findPromptMessage(jump: { timestamp: number; text: string }) {
  const users = messages.value.filter((message) => message.role === 'user')
  const byTime = users.find((message) => message.timestamp === jump.timestamp)
  if (byTime) return byTime
  const needle = jump.text.slice(0, 40)
  if (!needle) return undefined
  return users.find((message) => message.text.replace(/\s+/g, ' ').includes(needle))
}

/** 定位尝试：命中即跳；不在内存且历史被截断时全量加载后重试一次 */
async function locatePendingPrompt(): Promise<void> {
  const jump = pendingJumpOf(props.session.tabId)
  if (!jump || historyBusy.value || jumpingFor === jump.timestamp) return
  const hit = findPromptMessage(jump)
  if (!hit) {
    // 已被 trimOldestTurns 折叠：全量加载后再找一次（失败静默，会话已打开）
    if (historyTruncated.value) {
      jumpingFor = jump.timestamp
      const located = await props.session
        .loadHistoryAroundPrompt(jump.text, jump.timestamp)
        .catch(() => false)
      // 无论是否命中，加载都可能已替换当前消息页，偏移表必须按新页重建。
      rowOffsets.value = buildRowOffsets(heightsForRows(), VIRTUAL_FALLBACK_HEIGHT).offsets
      jumpingFor = null
      const retry = located ? findPromptMessage(jump) : undefined
      if (retry) {
        if (jumpToMessage(retry.id)) takePendingJump(props.session.tabId)
      } else if (messages.value.length > 0) {
        // 全量加载后仍找不到（超预算被裁 / fork 改写）：意图作废，避免每条新消息都重试
        takePendingJump(props.session.tabId)
      }
      return
    }
    // 历史已完整加载却找不到（fork 改写了两者，或会话家族折叠到了另一份文件）：
    // 意图作废，否则后续每来一条新消息都会重试一次定位
    if (messages.value.length > 0) takePendingJump(props.session.tabId)
    return
  }
  // 定位成功才消费意图：找不到时留着，等后续消息合并再试
  if (jumpToMessage(hit.id)) takePendingJump(props.session.tabId)
}

watch(
  () => [pendingJumpOf(props.session.tabId)?.timestamp, messages.value.length, historyBusy.value] as const,
  () => void locatePendingPrompt(),
  { immediate: true },
)

/* ---------- 导出完整会话 HTML ----------
 * 全量阅读场景外包给浏览器：omp 的 export_html 生成自包含 HTML（含工具渲染器），
 * 落盘在会话文件旁边，导出后直接用系统默认程序打开。 */
const exporting = ref(false)

async function exportSessionHtml(): Promise<void> {
  if (exporting.value) return
  const file = status.value.sessionFile
  if (!file) {
    toast(t('omp.historyExportNoFile'), { type: 'warning' })
    return
  }
  exporting.value = true
  try {
    const target = file.replace(/\.jsonl$/i, '') + '.html'
    const saved = await props.session.exportHtml(target)
    const finalPath = saved || target
    toast(t('omp.historyExported', { path: finalPath }), { type: 'success' })
    // 导出已成功，打开失败不值得报错——toast 里已有完整路径
    await openHtmlExport(finalPath).catch(() => undefined)
  } catch (error) {
    toast(
      t('common.actionFailed', { reason: error instanceof Error ? error.message : String(error) }),
      { type: 'error' },
    )
  } finally {
    exporting.value = false
  }
}

/* ---------- 分享会话（omp /share） ----------
 * /share 是 agent 侧命令（探针确认在命令目录）：端到端加密链接，密钥在 URL fragment
 * 不落服务器。它走 agent/命令通道，链接出现在消息流里——这里发起并提示去向。
 * 用 command_output 捕捉：/share 不起回合时输出走 command_output 帧。 */
const sharing = ref(false)

async function shareSession(): Promise<void> {
  // 在途标志必须在**进入确认框之前**占住：若等确认后再置，等待期间的第二次点击
  // 会通过全部守卫叠出第二个确认框，两个都确认就对外发布两次——正是确认门
  // 最想防的「不可逆动作被重复执行」（与 forkFrom 确认后复查是同型竞态）。
  if (sharing.value) return
  const session = props.session
  if (!session || status.value.streaming || status.value.awaitingResponse || status.value.exited) return
  // 会话内容离开本机属不可逆的对外发布（与删除同级），且生成的链接本身就是承载
  // 解密密钥的凭据——先让用户明确知情再发。项目规范：需要用户决策的用居中对话框。
  sharing.value = true
  try {
    const confirmed = await confirmDialog({
      title: t('omp.shareAction'),
      message: t('omp.shareConfirm'),
      type: 'warning',
    })
    if (!confirmed) return
    await session.prompt('/share', 'followUp')
    toast(t('omp.shareSent'), { type: 'info' })
  } catch (error) {
    toast(`${t('common.actionFailed', { reason: error instanceof Error ? error.message : String(error) })}`, {
      type: 'error',
    })
  } finally {
    sharing.value = false
  }
}

/** 取消自动重试；结果以系统行形式落进消息流 */
const cancellingRetry = ref(false)

/**
 * 停止自动重试。
 *
 * 两段窗口用不同的 RPC：退避期只有 `abort_retry` 能唤醒 omp（它中止退避的 sleep）；
 * 重试请求已发出后 abort_retry 已无效（retryAbortController 已释放），必须走
 * 普通 `abort` 打断在途回合。入口合成一个，用户不必知道自己在哪一段。
 */
async function cancelEngineRetry(): Promise<void> {
  const session = props.session
  // cancellingRetry：按钮在对应帧到达前一直可点，连点会重复下发
  if (!session || !retryActive.value || cancellingRetry.value) return
  cancellingRetry.value = true
  try {
    if (status.value.retrying) {
      // 用户要的是「别再试了」：先记下这次失败已处理，随后的失败终态才不会被桌面层接手再排一次
      skipAutoRetryForCurrentFailure(session)
      await session.abortRetry()
    } else await session.abort()
  } catch (error) {
    toast(`${t('common.actionFailed', { reason: error instanceof Error ? error.message : String(error) })}`, {
      type: 'error',
    })
  } finally {
    cancellingRetry.value = false
  }
}

/** 清空上下文：保留会话身份与可见转录，只让后续请求不再携带旧上下文 */
async function clearContext(): Promise<void> {
  const session = props.session
  if (!session || props.remoteSession || !props.clearContextSupported || status.value.exited || status.value.streaming) return
  const confirmed = await confirmDialog({
    title: t('omp.actionClearContext'),
    message: t('omp.clearContextConfirm'),
    type: 'warning',
  })
  if (!confirmed) return
  try {
    const droppedCount = await session.clearContext()
    await Promise.all([session.refreshState(), session.refreshSessionStats()])
    toast(t('omp.clearContextDone', { n: droppedCount }), { type: 'success' })
  } catch (error) {
    toast(`${t('common.actionFailed', { reason: error instanceof Error ? error.message : String(error) })}`, {
      type: 'error',
    })
  }
}

/** set_auto_compaction 的请求序号：与 fast/slow 同构，快速连点时只有最新请求的失败才回滚 */
let engineCompactionRequestId = 0

/**
 * 引擎自动压缩开关（omp compaction.enabled 的会话内覆盖）。
 *
 * 乐观翻转 + 失败回滚：RPC 只回 { command }，不带新状态，所以先按用户意图改本地值，
 * 失败再翻回去并提示——否则开关会在点击到响应之间空一拍，看起来像没点上。
 * 本地写入只此一处（rpc-client 不再回写同一字段），序号保证晚到的失败不覆盖新状态。
 */
async function toggleEngineCompaction(enabled: boolean): Promise<void> {
  const session = props.session
  if (!session || props.remoteSession || status.value.exited) return
  const previous = status.value.autoCompactionEnabled
  session.state.status.autoCompactionEnabled = enabled
  const requestId = ++engineCompactionRequestId
  try {
    await session.setAutoCompaction(enabled)
  } catch (error) {
    if (requestId !== engineCompactionRequestId) return
    session.state.status.autoCompactionEnabled = previous
    toast(`${t('common.actionFailed', { reason: error instanceof Error ? error.message : String(error) })}`, {
      type: 'error',
    })
  }
}

/** 读数文本变化（速度数字跳动、tokens 增长）不改容器宽度，ResizeObserver 不触发——
 *  这类变化单独挂一针，防止内容悄悄变宽把胶囊顶出去。放在这里是因为依赖的
 *  computed（sessionTokensText / historyChipText）此时都已初始化（watch 注册
 *  时会立即跑一次 getter，放早了会踩 TDZ）。
 *  retryActive / usageLimitChip 也必须进来：这两枚芯片的出现/消失同样只改 scrollWidth，
 *  而它们没有 statusHideLevel 门控（用量限制可持续数小时），漏掉就会把末尾的
 *  上下文胶囊挤出可视区。 */
watch(
  () => [
    sessionElapsedText.value,
    averageSpeed.value,
    currentSpeed.value,
    sessionTokensText.value,
    historyChipText.value,
    retryActive.value,
    usageLimitChip.value,
  ],
  () => {
    void adjustStatusHide()
  },
  // flush: 'post' —— 回调必须在**渲染之后**跑。默认的 pre-flush 在重渲染前执行，
  // 此时 retry / 用量限制芯片还没进 DOM，量到的 scrollWidth 是旧值：芯片出现即溢出
  // 且没有后续触发源时（用量限制芯片在空闲时出现，没有每秒跳动的读数兜底），
  // 溢出会一直留着，恰好是这条 watch 要治的症状。
  { flush: 'post' },
)
</script>

<template>
  <div class="transcript-pane" :class="{ 'info-collapsed': !infoBarExpanded }">
    <!-- 信息栏整体可经顶栏名称框收起：v-show 而非 v-if——状态条是 ResizeObserver 的
         观察对象（收纳机制量它的 scrollWidth），销毁重建会让观察关系失效；
         display:none 时宽高皆为 0，收纳循环自然空转，重新展开时 RO 补一次测量。
         会话名不在这里（已去顶栏名称框），本条只放读数与入口。 -->
    <div v-show="infoBarExpanded" ref="statusBarRef" class="status-bar">
      <!-- 批量折叠：长会话里上百张工具卡挨个点开 / 点收太慢。
           按钮只做「全展开 ⇄ 全折叠」两态，某一处被单独点过即脱离全局控制
           （子组件在切换时把自己的 force 置 null），不与手动操作打架。
           纳入隐藏档位：它是个便利开关，窄窗口下该先让位给读数与上下文胶囊。 -->
      <button
        v-if="statusHideLevel < 2"
        type="button"
        class="status-item collapse-toggle"
        :class="{ 'is-on': forceExpanded === false }"
        :title="t(forceExpanded === false ? 'omp.expandAllBlocks' : 'omp.collapseAllBlocks')"
        @click="forceExpanded = forceExpanded === false ? true : false"
      >
        <MyIcon :name="forceExpanded === false ? 'ChevronDown' : 'ChevronUp'" />
        <span>{{ t(forceExpanded === false ? 'omp.expandAllBlocks' : 'omp.collapseAllBlocks') }}</span>
      </button>
      <!-- 「只看对话」净屏：工具卡整段不渲染（对齐 omp Ctrl+O）——比折叠更彻底，
           长会话回看时把上百张工具行全部让位给对话本身。按会话记忆（sessionUi）。
           不随 statusHideLevel 收纳：它一旦生效，工具卡整段消失，开关若同时被
           收纳掉就没有任何入口能切回来（拉宽窗口是唯一出路）。 -->
      <button
        type="button"
        class="status-item collapse-toggle"
        :class="{ 'is-on': sessionUi.proseOnly }"
        :title="t(sessionUi.proseOnly ? 'omp.proseOnlyOff' : 'omp.proseOnlyOn')"
        @click="sessionUi.proseOnly = !sessionUi.proseOnly"
      >
        <MyIcon :name="sessionUi.proseOnly ? 'View' : 'Hide'" />
        <span>{{ t(sessionUi.proseOnly ? 'omp.proseOnlyOff' : 'omp.proseOnlyOn') }}</span>
      </button>
      <MyTag v-if="status.fastMode" size="small" type="warning">{{ t('omp.fastMode') }}</MyTag>
      <!-- 自动重试进行中（退避或请求在途）：两段窗口会话都不产帧，没有这个入口
           用户只能干等。点击按阶段选 RPC（见 cancelEngineRetry）。
           exited 一并拦：进程若在重试中途断掉，auto_retry_end 永远不来，
           标记会僵住，留一个点了没反应的按钮。 -->
      <button
        v-if="retryActive && !status.exited"
        type="button"
        class="status-item retry-chip"
        :class="{ 'is-busy': cancellingRetry }"
        :disabled="cancellingRetry"
        :title="t('omp.engineRetryCancel')"
        @click="cancelEngineRetry"
      >
        <MyIcon name="RefreshRight" class="is-spin" />
        {{ t('omp.engineRetryCancel') }}
      </button>
      <!-- 用量限制阶段（wrap-up / 低优先级）：账号配额触顶时解释「为什么变慢了」 -->
      <MyTooltip v-if="usageLimitChip" :content="usageLimitChip.tip" placement="top">
        <span class="status-item usage-limit-chip" :class="`is-${usageLimitChip.kind}`">
          <MyIcon name="Warning" />
          <span class="usage-limit-chip-text">{{ usageLimitChip.text }}</span>
        </span>
      </MyTooltip>
      <!-- 历史加载状态并入标题栏（原是单独占一行的提示条）：截断/失败挂一枚小芯片，
           完整说明收进 tooltip；「查看完整会话 / 导出 HTML」作为两个动作选项同排，加载中不出动作 -->
      <MyTooltip
        v-if="statusHideLevel < 5 && (historyBusy || historyTruncated || historyError)"
        :content="historyChipTip"
        placement="top"
      >
        <span class="status-item history-chip" :class="{ 'is-error': historyError }">
          <MyIcon v-if="historyBusy" name="Loading" class="is-busy is-spin" />
          {{ historyChipText }}
        </span>
      </MyTooltip>
      <button
        v-if="statusHideLevel < 4 && !historyBusy && (historyTruncated || historyError)"
        type="button"
        class="history-bar-btn"
        @click="loadFullHistory"
      >
        {{ historyError ? t('omp.historyRetry') : t('omp.historyViewAll') }}
      </button>
      <button
        v-if="statusHideLevel < 1 && !historyBusy && (historyTruncated || historyError)"
        type="button"
        class="history-bar-btn"
        :disabled="exporting"
        @click="exportSessionHtml"
      >
        {{ t('omp.historyExport') }}
      </button>
      <span class="status-flex" />
      <!-- 本会话累计用时（各问题耗时之和，不含提问间空闲），排在 token 输出速度前面 -->
      <MyTooltip v-if="statusHideLevel < 3 && sessionElapsedText" :content="t('omp.sessionElapsedTitle')" placement="top">
        <span class="status-item status-elapsed">{{ sessionElapsedText }}</span>
      </MyTooltip>
      <!-- 两个速度合成一枚：平均在前、当前在后，中间一个竖线分隔。
           此前是两个独立 chip，窄窗口下状态条会被撑到换行；合成一枚后总宽少一半，
           且「均 / 现」两个单字配上竖线，在余光里也能分清谁是谁。
           两者任一为 0（还没开始 / 引擎没上报）就不显示那一段，不留空占位。 -->
      <span
        v-if="statusHideLevel < 2 && (averageSpeed > 0 || currentSpeed > 0)"
        class="status-item status-speed"
      >
        <template v-if="averageSpeed > 0">
          <MyTooltip :content="t('omp.tokensPerSecondAvgTip')" placement="top">
            <span>{{ t('omp.tokensPerSecondAvgShort', { n: averageSpeed }) }}</span>
          </MyTooltip>
        </template>
        <span v-if="averageSpeed > 0 && currentSpeed > 0" class="status-speed-div" aria-hidden="true">|</span>
        <template v-if="currentSpeed > 0">
          <MyTooltip :content="t('omp.tokensPerSecondNowTip')" placement="top">
            <span>{{ t('omp.tokensPerSecondNowShort', { n: currentSpeed }) }}</span>
          </MyTooltip>
        </template>
      </span>
      <MyTooltip v-if="statusHideLevel < 6 && status.sessionStatsReady" :content="t('omp.sessionUsageTitle')" placement="top">
        <span class="status-item status-session">{{ sessionTokensText }}</span>
      </MyTooltip>
      <MyTooltip v-if="contextAlert" :content="t('omp.contextAlertTip', { percent: CONTEXT_ALERT_PERCENT })" placement="top">
        <button type="button" class="context-alert-btn" @click="emit('run-slash', '/compact')">
          {{ t('omp.actionCompact') }}
        </button>
      </MyTooltip>
      <!-- 后台子智能体控制台的入口已挪到消息流「正在跑那一轮」的每问小结行：
     子智能体是这一轮的事，挂在与轮次无关的状态条上既看不出是哪一轮，
     也和右上角那一堆会话级读数混在一起。 -->
      <!-- 会话规则入口已挪到输入框控制条（ComposerBar），紧挨优化提示词 -->
      <!-- 引擎级工具审批档位已与「对话模式」合并成同一个选择器（CHAT_MODE_APPROVAL_TIER），
           顶部不再重复回显档位：档位由输入栏的模式下拉直接改写 overlay 文件并即时生效，
           状态条挂一份「随模式自动匹配」的镜像只会让人误以为要在这里改。 -->
      <MyPopover
        v-model="panelVisible"
        trigger="click"
        placement="top-end"
        :fallback-placements="['bottom-end', 'right-end', 'left-end']"
        :width="340"
        :show-arrow="false"
        popper-class="context-panel-popper"
      >
        <button
          type="button"
          class="context-trigger"
          :class="{ 'is-alert': contextAlert }"
          :title="t('omp.contextCapacity')"
          :aria-expanded="panelVisible"
        >
          <span class="context-bar">
            <span class="context-bar-fill" :class="contextLevelClass" :style="{ width: `${contextFill}%` }" />
          </span>
          <span class="context-text">{{ contextLabel }}</span>
          <!-- 箭头必须跟着展开状态走：此前写死 ArrowUp，弹层开了箭头也不变，
               用户分不清点开没有。同 TaskHudPanel / MessageRow 的三元写法。 -->
          <MyIcon :name="panelVisible ? 'ChevronDown' : 'ChevronUp'" class="context-caret" />
        </button>
        <template #content>
          <ContextPanel
            :status="status"
            :persona="sessionPersona"
            :read-only="props.remoteSession"
            :clear-context-supported="props.clearContextSupported"
            :avg-speed="averageSpeed"
            :now-speed="currentSpeed"
            :session-usage="contextUsage"
            :bili-status="biliStatus"
            @run-slash="(command) => emit('run-slash', command)"
            @toggle-engine-compaction="toggleEngineCompaction"
            @clear-context="clearContext"
          />
        </template>
      </MyPopover>
      <!-- 能力面板：技能 / MCP / 扩展状态三段。
           此前扩展上报的状态渲染成状态条下方的常驻卡片，把消息流整体往下推
           （会话窗口只剩读数是不够的，那张卡一直在那儿）。入口贴在上下文胶囊
           右边——两者都是「这一场会话挂了什么」这一族，位置相邻最省记忆成本。 -->
      <MyPopover
        v-if="!props.remoteSession"
        v-model="capabilityPanelVisible"
        trigger="click"
        placement="top-end"
        :fallback-placements="['bottom-end', 'right-end', 'left-end']"
        :width="340"
        :show-arrow="false"
        popper-class="capability-panel-popper"
      >
        <button
          type="button"
          class="capability-trigger"
          :title="t('omp.capPanelTitle')"
          :aria-expanded="capabilityPanelVisible"
        >
          <MyIcon name="Blocks" :label="t('omp.capPanelTitle')" />
        </button>
        <template #content>
          <!-- 内容懒渲染：popover 关闭时不建这棵树；打开即建，能力快照随挂载即时拉取。
               :key 绑会话：面板在 setup 里一次拉取「配置态」MCP 数量，而本组件是
               单实例复用（切会话不重挂）——不给 key 的话切会话后仍是上一个会话的
               数，MCP 静默失败警示会误报/漏报（关开一次面板自愈）。 -->
          <CapabilityPanel
            v-if="capabilityPanelVisible"
            :key="props.session.tabId"
            :status="status"
            :commands="sessionCommands"
            :statuses="extStatuses"
            :widgets="extWidgets"
            :workspace="props.session.cwd"
            :messages="messages"
            :session-mcp-allowed="sessionMcpAllowed"
            :mcp-default-set="mcpDefaultSet.defaultSet.value"
            :live-mcp-reload="props.liveMcpReload"
            @toggle-session-mcp="(name: string, allowed: boolean, unlisted: boolean) => emit('toggle-session-mcp', name, allowed, unlisted)"
            @run-command="(command) => emit('run-slash', command)"
          />
        </template>
      </MyPopover>
    </div>

    <!-- 会话详情面板（双击会话名称打开）：ID 复制 / 名称改名 / 路径跳转 / 关闭会话 -->
    <div v-if="sessionUi.infoOpen" class="session-info-panel">
      <div class="info-head">
        <span>{{ t('omp.sessionInfoTitle') }}</span>
        <span class="info-flex" />
        <button type="button" class="info-close" :aria-label="t('common.close')" @click="sessionUi.infoOpen = false">
          <MyIcon name="Close" />
        </button>
      </div>
      <div class="info-row">
        <span class="info-label">{{ t('omp.sessionInfoId') }}</span>
        <span class="info-value info-mono">{{ status.sessionId || '—' }}</span>
        <button v-if="status.sessionId" type="button" class="info-action" @click="copySessionId">
          {{ t('omp.copyId') }}
        </button>
      </div>
      <div class="info-row">
        <span class="info-label">{{ t('omp.sessionInfoName') }}</span>
        <template v-if="renaming">
          <el-input v-model="nameDraft" size="small" class="info-input" @keyup.enter="saveRename" />
          <button type="button" class="info-action" @click="saveRename">{{ t('common.save') }}</button>
        </template>
        <template v-else>
          <span class="info-value">{{ sessionTitle }}</span>
          <button type="button" class="info-action" @click="startRename">{{ t('omp.renameName') }}</button>
        </template>
      </div>
      <div class="info-row">
        <!-- 人格在启动时注入、会话内不可改：删掉输入栏切换入口后，这里要说明原因 -->
        <MyTooltip :content="t('omp.sessionInfoPersonaTip')" placement="top">
          <span class="info-label">{{ t('omp.sessionInfoPersona') }}</span>
        </MyTooltip>
        <span class="info-value">{{ sessionPersona || t('omp.sessionPersonaNone') }}</span>
      </div>
      <div class="info-row">
        <span class="info-label">{{ t('omp.sessionInfoPath') }}</span>
        <span class="info-value info-mono" :title="status.sessionFile">{{ status.sessionFile || '—' }}</span>
        <button v-if="status.sessionFile" type="button" class="info-action" @click="openSessionDir">
          {{ t('omp.openDir') }}
        </button>
      </div>
      <div class="info-row">
        <span class="info-label">{{ t('omp.sessionInfoExport') }}</span>
        <span class="info-value">{{ t('omp.historyExportValue') }}</span>
        <MyButton size="small" variant="secondary" :loading="exporting" @click="exportSessionHtml">
          {{ t('omp.historyExport') }}
        </MyButton>
      </div>
      <!-- 分享（omp /share）：生成端到端加密链接（密钥在 URL fragment，不落服务器）。
           链接经 command_output 落进消息流，这里只负责发起与指引。 -->
      <div class="info-row">
        <span class="info-label">{{ t('omp.shareLabel') }}</span>
        <span class="info-value">{{ t('omp.shareValue') }}</span>
        <MyButton
          size="small"
          variant="secondary"
          :disabled="!!status.streaming || !!status.awaitingResponse || !!status.exited || sharing"
          :loading="sharing"
          @click="shareSession"
        >
          {{ t('omp.shareAction') }}
        </MyButton>
      </div>
      <div class="info-row">
        <span class="info-flex" />
        <MyButton size="small" variant="danger" outline @click="sessionUi.infoOpen = false; emit('close')">
          {{ t('omp.closeTask') }}
        </MyButton>
      </div>
    </div>

    <div
      ref="containerRef"
      class="message-list"
      tabindex="-1"
      v-local-select-all="'.message-content'"
      @scroll="onScroll"
      @pointerdown="onPointerDown"
      @wheel.passive="markUserScroll"
      @touchmove.passive="markUserScroll"
      @keydown="onKeydown"
    >
      <div ref="contentRef" class="message-content" :class="{ 'is-virtual': virtualEnabled }">
        <!-- 空态分三种：进程冷启动中 / 历史还在翻页（切会话、恢复长会话的常见瞬间）
             都说明「内容在路上」，直接显示「发送第一条消息开始会话」会让用户以为消息真没了；
             只有确实加载完且无历史时才是真空态。 -->
        <MyResultState
          v-if="messages.length === 0 && !awaitingResponse && !historyBusy && !sessionStarting && status.recoveryPhase !== 'failed'"
          type="empty"
          :title="t('omp.emptyTranscript')"
          description=""
          compact
        />
        <div
          v-else-if="messages.length === 0 && (historyBusy || sessionStarting)"
          class="transcript-loading"
          role="status"
        >
          <MyIcon name="Loading" class="is-busy is-spin" />
          <span>
            {{ historyBusy ? t('omp.historyLoading', { loaded: historyProgress.loaded, total: historyProgress.total }) : t('omp.sessionStarting') }}
          </span>
        </div>
      <!-- 行渲染在 MessageRow 内完成：流式分片只重渲染所在行，不再全列表 diff。
           key 必须带会话身份：历史消息 id 由 mergeHistoryPage 合成 `hist-<序号>`，
           两个会话必然重名——只按 id 做 key 时 Vue 会跨会话复用行实例，
           上一个会话的正文/markdown 渲染结果会短暂挂在新会话的行上。 -->
      <div v-if="virtualEnabled" aria-hidden="true" class="message-spacer" :style="{ height: `${topSpacerHeight}px` }" />
      <MessageRow
        v-for="row in renderedRows"
        :key="`${props.session.tabId}:${row.message.id}`"
        :ref="rowRefFor(row.message.id)"
        :message="row.message"
        :summary="row.summary"
        :busy="status.streaming === true || awaitingResponse"
        :pending-plan-id="pendingPlanId"
        :plan-card="planCardIds.has(row.message.id)"
        :force-expanded="forceExpanded"
        :collapsed-by-default="row.collapsedByDefault"
        :hide-tools="sessionUi.proseOnly"
        :cwd="props.session.cwd"
        :remote-session="props.remoteSession"
        :collapse-state="collapseStateFor(row.message.id)"
        :plan-notes="sessionUi.planNotes[row.message.id] ?? null"
        plan-annotatable

        @plan-run="emit('plan-run')"
        @plan-adjust="emit('plan-adjust')"
        @plan-notes-change="(draft: PlanAnnotationDraft | null) => emit('plan-notes-change', row.message.id, draft)"
        @plan-annotate-send="emit('plan-annotate-send', row.message.id)"
        @open-file="(path: string) => emit('open-file', path)"
        @open-preview="(details: BrowserDetailsView) => emit('open-preview', details)"
        @collapse-change="(patch: MessageCollapsePatch) => {
          patchMessageCollapse(props.session.tabId, row.message.id, patch)
          collapseStateVersion += 1
        }"
      />
      <div v-if="virtualEnabled" aria-hidden="true" class="message-spacer" :style="{ height: `${bottomSpacerHeight}px` }" />

      <!-- 提问已发出、omp 还没有任何回应：先给出「思考中」占位并滚动到位，
           否则用户消息下面一片空白，看不出任务到底有没有在跑。
           自动重试期同样走这里（退避倒计时 / 在途已等秒数），两段都只靠占位表达。 -->
      <div v-if="awaitingResponse || retryActive || advisorCatchup || status.recoveryPhase === 'failed'" class="assistant-row pending-row">
        <span class="thinking-block is-pending">
          <MyIcon :name="status.recoveryPhase === 'failed' ? 'Warning' : 'Loading'" :class="{ 'is-spin': status.recoveryPhase !== 'failed' }" />
          <span class="thinking-label">{{ t(pendingLabel.key, pendingLabel.params) }}</span>
        </span>
      </div>

      <!-- 会话内后台工作流（pi-dynamic-workflows 插件）：插件进度只进 custom entry，
           不进消息流，这里补一张只读进度卡，避免长时间看起来「卡死无输出」。 -->
      <WorkflowProgressCard
        v-if="props.session.state.workflowRuns.length > 0"
        :runs="props.session.state.workflowRuns"
        :process-started-at="props.session.processStartedAt"
        :process-exited="props.session.isDisposed || props.session.state.status.exited"
        :focus-agent-id="sessionUi.focusedWorkflowAgentId"
        :focus-tick="sessionUi.focusedWorkflowAgentTick"
      />
      </div>
    </div>

    <!-- 悬浮工具：历史问题 / 回到底部（贴底时隐藏回底按钮） -->
    <div class="float-tools">
      <MyTooltip v-if="messageRows.length > VIRTUALIZE_AFTER" :content="t('omp.transcriptRenderModeTip')" placement="left">
        <button
          type="button"
          class="float-btn transcript-render-mode"
          :class="{ active: renderAllMessages }"
          :aria-label="t('omp.transcriptRenderMode')"
          :aria-pressed="renderAllMessages"
          @click="renderAllMessages = !renderAllMessages"
        >
          <MyIcon :name="renderAllMessages ? 'List' : 'View'" />
        </button>
      </MyTooltip>
      <MyTooltip v-if="!props.remoteSession" :content="t('omp.historyQuestions')" placement="left">
        <button
          type="button"
          class="float-btn history-questions"
          :class="{ active: sessionUi.historyOpen }"
          :aria-label="t('omp.historyQuestions')"
          @click="toggleHistory"
        >
          <MyIcon name="Clock" />
        </button>
      </MyTooltip>
      <!-- 侧问：主回合跑着也能问，回答不打断也不进主转录 -->
      <MyTooltip v-if="!props.remoteSession" :content="t('omp.btwTitle')" placement="left">
        <button
          type="button"
          class="float-btn"
          :class="{ active: props.btwOpen }"
          :aria-label="t('omp.btwTitle')"
          @click="emit('toggle-btw')"
        >
          <MyIcon name="ChatDotRound" />
        </button>
      </MyTooltip>
      <MyTooltip v-if="!pinned" :content="t('omp.backToBottom')" placement="left">
        <button
          type="button"
          class="float-btn float-btn--bottom"
          :aria-label="t('omp.backToBottom')"
          @click="scrollToBottom"
        >
          <MyIcon name="ArrowDown" />
        </button>
      </MyTooltip>
    </div>

    <!-- 历史问题面板（新→旧）：当前路径的问题可跳转，任意节点可从该点开新分支 -->
    <QuestionHistoryPanel
      v-if="!props.remoteSession"
      v-model="sessionUi.historyOpen"
      :session="session"
      @jump="jumpToMessage"
      @branched="(text) => emit('branched', text)"
      @session-switched="emit('session-switched')"
    />

    <!-- 侧问面板已迁到会话区右侧停靠（见 index.vue），不再是浮层 -->
  </div>
</template>

<style scoped lang="scss">
.transcript-pane {
  position: relative;
  display: flex;
  flex-direction: column;
  /* flex:1 而不是 height:100%：输入框现在也在同一列里（跟着主列走，
     见 workbench/index.vue 的 .session-stream），100% 会把输入框顶出视口。 */
  flex: 1;
  min-height: 0;
}

/* ---------- 历史状态芯片（并入标题栏，替代原先单独占一行的提示条） ----------
 * 截断 = 灰字短文案（完整说明在 tooltip）；加载中 = 转圈 + 进度；失败 = 红字。
 * 「查看完整会话 / 导出 HTML」两个动作与芯片同排，加载中不出动作。 */
.history-chip {
  display: inline-flex;
  align-items: center;
  gap: $space-1;
  min-width: 0;
  white-space: nowrap;

  &.is-error {
    color: var(--danger);
  }
}

.history-bar-btn {
  flex-shrink: 0;
  padding: 2px $space-2;
  border: 1px solid transparent;
  border-radius: $radius-sm;
  background: transparent;
  font-size: $fs-xs;
  color: var(--text-secondary);
  white-space: nowrap;
  cursor: pointer;

  &:hover:not(:disabled) {
    border-color: var(--border-base);
    background: var(--bg-elevated);
    color: var(--text-primary);
  }

  &:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 1px;
  }

  &:disabled {
    cursor: default;
    opacity: 0.6;
  }
}

/* ---------- 会话详情面板 ---------- */

.session-info-panel {
  position: absolute;
  /* 挂在信息栏下方：跟着 --status-bar-h 走（变量由宿主 .session-pane 定义），
     状态条改内边距时这里自动跟上——此前写死 44px，状态条加高后被压住一条边。
     信息栏收起时（顶栏名称框一点）改贴消息流顶部，见下方 .info-collapsed 规则。 */
  top: calc(var(--status-bar-h, 36px) + #{$space-2});
  right: $space-3;
  z-index: 30;
  display: flex;
  flex-direction: column;
  gap: $space-2;
  width: min(480px, 92%);
  padding: $space-3;
  border: 1px solid var(--glass-border);
  border-radius: $radius-lg;
  /* 浮层面板：跟随「弹窗不透明度」 */
  background: var(--glass-bg-popup);
  backdrop-filter: blur(var(--glass-blur)) saturate(var(--glass-saturation));
  box-shadow: var(--glass-highlight), var(--shadow-lg);
}

/* 信息栏收起态：面板由顶栏名称框的双击唤起，贴消息流顶部而不是留 36px 悬空 */
.transcript-pane.info-collapsed .session-info-panel {
  top: $space-2;
}

.info-head {
  display: flex;
  align-items: center;
  gap: $space-2;
  font-size: $fs-sm;
  font-weight: 600;
  color: var(--text-primary);
}

.info-flex {
  flex: 1;
}

.info-close {
  display: inline-flex;
  border: none;
  background: transparent;
  color: var(--text-tertiary);
  cursor: pointer;

  &:hover {
    color: var(--text-primary);
  }
}

.info-row {
  display: flex;
  align-items: center;
  gap: $space-2;
  min-width: 0;
}

.info-label {
  flex-shrink: 0;
  width: 60px;
  font-size: $fs-xs;
  color: var(--text-tertiary);
}

.info-value {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: $fs-xs;
  color: var(--text-primary);
}

.info-mono {
  font-family: $font-mono;
  color: var(--text-secondary);
}

.info-input {
  flex: 1;
  min-width: 0;
}

.info-action {
  flex-shrink: 0;
  padding: 2px $space-2;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-sm;
  background: transparent;
  color: var(--text-secondary);
  font-size: 10px;
  cursor: pointer;

  &:hover {
    border-color: var(--accent);
    color: var(--accent);
  }
}

/* ---------- 悬浮工具：历史问题 / 回到底部 ---------- */
.float-tools {
  position: absolute;
  right: $space-4;
  /* 底部让出悬浮输入卡的高度：输入卡是 absolute 贴在 .session-stream 底，
     与本容器同底边，且 z-index 同为 8——同层后渲染者赢，按钮会被输入卡
     压住（2026-11-05 用户报「历史问题和侧问看不见了」，正是
     .session-stream 的 padding-bottom 改成 0 之后 buttons 落进了卡区）。
     --composer-h 与 .message-list 的 padding-bottom 同一个变量，
     卡高随 autosize / 队列 / 附件变化时这里自动跟上。 */
  bottom: calc(var(--composer-h, var(--composer-min-height, 110px)) + #{$space-3});
  z-index: 8;
  display: flex;
  flex-direction: column;
  gap: $space-2;
}

.float-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 32px;
  height: 32px;
  border: 1px solid var(--border-base);
  border-radius: 50%;
  background: var(--bg-elevated);
  color: var(--text-secondary);
  cursor: pointer;
  box-shadow: var(--shadow-md);

  &:hover,
  &.active {
    border-color: var(--accent);
    color: var(--accent);
  }
}

/* 状态条与底部输入卡是同一屏的两张卡：同圆角、同描边、同底色、同投影、同内边距。
 * 此前状态条是「窗口顶边的一条通栏」——无圆角、只有一道下边框、内边距也比输入卡
 * 薄一档，读起来像系统状态栏而不是本应用的一部分，而它承载的恰恰是同一批会话读数。
 * 现在两边用同一组值（输入卡见 ComposerBar 的 .composer-bar）。
 *
 * 高度抽成变量、由宿主 .session-pane 定义：右侧栏 .session-hud-rail 用 calc()
 * 顶到本条下方，改内边距时不必再同步手改那个魔法数字（它此前写死 48px）。
 * 变量不能定义在本元素上——右侧栏是本面板的兄弟而非后代，取不到。 */
.status-bar {
  display: flex;
  align-items: center;
  gap: $space-2;
  padding: $space-2 $space-4;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-lg;
  box-shadow: var(--glass-highlight), 0 10px 28px oklch(0.03 0 0 / 0.5);
  /* 玻璃底：悬浮卡族令牌，与底部输入卡共用（见 tokens.scss 的 --glass-bg-float）。
     状态条现在也压在滚动的消息流之上（sticky），需要透出背后正文让模糊有意义。
     契约见 tests/motion-switch.test.ts：两张卡同圆角/同描边/同底色。 */
  background: var(--glass-bg-float);
  backdrop-filter: blur(var(--glass-blur)) saturate(var(--glass-saturation));
  /* 最小高度写常量：--status-bar-h 现在由宿主按实测高度回写，
     两者互引会把高度锁死（内容变矮时缩不回去）。 */
  min-height: #{$space-2 * 2 + 20px};
  /* 悬浮：贴在消息流顶部。absolute 而非 sticky——
     与底部输入卡同一套做法（见 ComposerBar 的 .composer-bar）：sticky 占布局
     高度会把消息流挤短，滚动时文字到不了玻璃后方，出不了「文字滑过玻璃」的
     效果。absolute 脱离文档流后消息流 flex:1 撑满整列，滚动时正文从状态栏
     下方滑过；静置贴顶时由消息流的 padding-top 保证第一条不被压住。 */
  position: absolute;
  left: 0;
  /* 右边界与正文 / 右上角任务面板同一条线：$space-4 = message-list 的
     右内边距 10px + 滚动条槽 6px（那两行恒为 16）。它本就大于槽宽，
     滚动条不会被压在卡底下（用户 2026-11-25 报过遮挡）。
     包含块是 transcript-pane（padding box 右缘），right 直接取 $space-4。 */
  right: $space-4;
  top: 0;
  z-index: 8;
  /* 状态条是单行：窄窗口下宁可让左侧标题先收缩，也不能让右侧读数换行。
     换行会把顶栏撑成两行高度，还会把消息流整体顶下去一截。
     窄窗口的次级读数收纳不用 CSS 断点（容器查询会误判宽度），由组件里的
     ResizeObserver 按实际 scrollWidth 逐级隐藏（见 statusHideLevel）。 */
  flex-wrap: nowrap;
  overflow: hidden;
}

.status-item {
  font-size: $fs-xs;
  color: var(--text-secondary);
  /* 读数不参与收缩：被压到两行的「平均 42tok/s」比直接省略更糟 */
  flex-shrink: 0;
  white-space: nowrap;
}

/* 用量限制阶段芯片：wrap-up 琥珀、低优先级蓝灰，图标 + 文字（不单靠颜色） */
.usage-limit-chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 1px 8px;
  border-radius: $radius-full;
  font-weight: 600;
  /* 唯一不进 statusHideLevel 收纳的芯片（配额触顶可持续数小时，而收纳档位
     是为「窄窗口」准备的临时态）——所以它自己必须能被截断：窄列下
     「额度收液中」这种文案会把上下文胶囊挤出状态条外沿（实测 375px 下
     状态条 351px，芯片 92px + 上下文胶囊 179px + 能力入口 22px 已超出）。
     完整说明一直在 tooltip 里，省略的只是冗余后缀。 */
  min-width: 0;
  /* .status-item 默认 flex-shrink:0（读数被压成两行比省略更糟），芯片是唯一
     例外：它不参与收纳档位，只能靠收缩让自己从状态条上让出一点，
     否则它会把永不收纳的上下文胶囊顶出可视区。 */
  flex-shrink: 1;

  .usage-limit-chip-text {
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
  }
}

.usage-limit-chip.is-wrap_up {
  color: var(--warning);
  background: color-mix(in oklab, var(--warning) 12%, transparent);
}

.usage-limit-chip.is-low_priority {
  color: var(--text-secondary);
  background: var(--surface-translucent-hover);
}

/* 自动重试中的取消入口：可点击的胶囊，颜色提示「正在自动重试」而非报错 */
.retry-chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 1px 8px;
  border: 1px solid color-mix(in oklab, var(--accent) 30%, transparent);
  border-radius: $radius-full;
  background: color-mix(in oklab, var(--accent) 10%, transparent);
  color: var(--accent);
  font-size: $fs-xs;
  font-weight: 600;
  cursor: pointer;

  &:hover {
    background: color-mix(in oklab, var(--accent) 18%, transparent);
  }

  &:disabled {
    cursor: default;
    opacity: 0.6;
  }
}

.status-flex {
  flex: 1;
}

.status-session {
  font-family: $font-mono;
}

/* 两个速度合成一枚：数字用等宽，位数变化时不会把分隔线推来推去 */
.status-speed {
  display: inline-flex;
  align-items: center;
  gap: $space-1;
  font-family: $font-mono;
  font-variant-numeric: tabular-nums;
}

.status-speed-div {
  color: var(--text-disabled);
}

/* 批量折叠按钮：与上下文容量 / 审批入口同一套形态（静默边框 + hover 浮起），
   常态不用强调色，只在「全部折叠」生效时点亮——它是模式而非动作。 */
.collapse-toggle {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px $space-1;
  border: 1px solid transparent;
  border-radius: $radius-sm;
  background: transparent;
  cursor: pointer;

  &:hover {
    border-color: var(--border-base);
    background: var(--bg-elevated);
  }

  &:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 1px;
  }

  &.is-on {
    border-color: var(--border-base);
    color: var(--text-primary);
  }
}

.context-trigger {
  display: inline-flex;
  align-items: center;
  gap: $space-1;
  padding: 2px $space-1;
  border: 1px solid transparent;
  border-radius: $radius-sm;
  background: transparent;
  cursor: pointer;

  &:hover {
    border-color: var(--border-base);
    background: var(--bg-elevated);
  }

  &:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 1px;
  }

  /* 占用告警：触发器整体转告警色，扫一眼可见 */
  &.is-alert {
    border-color: var(--danger);

    .context-text {
      color: var(--danger);
    }

    .context-caret {
      color: var(--danger);
    }
  }
}

.context-alert-btn {
  padding: 2px $space-2;
  border: 1px solid var(--danger);
  border-radius: $radius-sm;
  background: transparent;
  font-size: $fs-xs;
  color: var(--danger);
  cursor: pointer;

  &:hover {
    background: var(--danger-subtle, rgba(220, 38, 38, 0.08));
  }

  &:focus-visible {
    outline: 2px solid var(--danger);
    outline-offset: 1px;
  }
}

/* 能力面板入口：与上下文触发器同族的图标钮（hover 才显边框，常态不抢读数） */
.capability-trigger {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  flex-shrink: 0;
  padding: 0;
  border: 1px solid transparent;
  border-radius: $radius-sm;
  background: transparent;
  font-size: 14px;
  color: var(--text-tertiary);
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

/* 状态条原先还有一枚工具按钮（子智能体控制台入口，26px 见方的图标按钮 +
   右上角数量角标），已随入口一起删除：入口改到消息流每问小结行
   （MessageRow 的 .agent-chip），这里不再保留样式。 */

.context-bar {
  display: block;
  width: 96px;
  height: 6px;
  border-radius: $radius-sm;
  overflow: hidden;
  background: var(--bg-elevated);
}

.context-bar-fill {
  display: block;
  height: 100%;
  background: var(--accent);
  transition: width 0.2s ease;

  &.is-warning {
    background: var(--warning);
  }

  &.is-danger {
    background: var(--danger);
  }
}

.context-text {
  font-family: $font-mono;
  font-size: $fs-xs;
  color: var(--text-tertiary);
}

.context-caret {
  font-size: $fs-xs;
  color: var(--text-disabled);
}

/* 手机 / 远程端：状态条与悬浮工具保持紧凑视觉，但命中区统一到 44px。 */
@media (max-width: 820px) {
  .status-bar {
    gap: $space-1;
    padding-left: $space-2;
    padding-right: $space-2;
  }

  .collapse-toggle,
  .context-trigger,
  .capability-trigger,
  .context-alert-btn,
  .retry-chip,
  .history-bar-btn,
  .load-earlier {
    min-height: 44px;
  }

  .capability-trigger {
    min-width: 44px;
  }

  .float-btn {
    width: 44px;
    height: 44px;
  }
}

.message-list {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  /* 虚拟滚动的几何补偿由组件自己按视觉锚点完成：浏览器原生 overflow-anchor
     会在 spacer/测高改布局时再调整一次 scrollTop，与手动补偿叠加后跳段。 */
  overflow-anchor: none;
  /* 滚动条槽位恒定占位（否则「对话短时对齐、对话长后突然错开 6px」），
     再由右内边距把这 6px 抵消回去：槽位若就这么压在内容右边，正文右边界
     会比同屏无滚动条的状态条 / 输入卡内容往里缩 6px，表现为用户报的
     「上下文框 / 输出展示框 / 输入框三者左右对不齐」（实测 1247 / 1225 / 1230）。
     两行合起来：占位恒定 + 净内边距不变 → 三者右边界始终同一条线。 */
  scrollbar-gutter: stable;
  /* 顶部内边距抵消悬浮状态条（absolute，不占布局位）：状态条高度恒定
     （--status-bar-h），加 $space-4 呼吸距；拉到顶时第一条消息停在
     状态栏下沿 16px 处，不被压住。
     底部同理抵消悬浮输入卡：卡高动态（autosize / 队列 / 附件），
     用 --composer-h 实时跟上（.session-stream 不再截断容器，见那边注释）。
     滚到底时最后一条消息停在卡上沿 $space-4 处；继续上滑时内容从卡片
     玻璃后方穿过——「文字滑过输入卡」的效果由此而来。
     右侧保留「滚动条槽恒定占位 + 内边距抵消」的配对（三处右边界对齐契约）。 */
  padding: calc(var(--status-bar-h, 36px) + #{$space-4})
    calc(#{$space-4} - var(--scrollbar-gutter-w, 6px))
    calc(var(--composer-h, var(--composer-min-height, 110px)) + #{$space-4}) $space-4;
}

/* 贴底滚动的观察对象：内容实际高度（含异步渲染的 markdown/图片） */
.message-content {
  display: flex;
  flex-direction: column;
  gap: $space-4;
}
.message-content.is-virtual {
  gap: 0;
  > * { margin-bottom: $space-4; }
  > .message-spacer { margin-bottom: 0; }
}
.message-spacer {
  flex: none;
  pointer-events: none;
  /* 几何占位不是动效：reduced-motion / motion-off 的全局 0.01ms transition
     仍会把 spacer 高度拖一帧，跳转与锚点补偿同帧读到的还是旧布局。 */
  transition: none !important;
}

/* 历史加载中的占位：会话刚切进来、历史还在翻页时的过程态（贴中、弱化） */
.transcript-loading {
  align-self: center;
  display: inline-flex;
  align-items: center;
  gap: $space-2;
  padding: $space-2 $space-3;
  font-size: $fs-xs;
  color: var(--text-tertiary);
}

/* 「加载更早」：窗口化渲染的顶部入口（贴中、弱化） */
.load-earlier {
  align-self: center;
  padding: $space-1 $space-3;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-full;
  background: var(--bg-surface);
  font-size: $fs-xs;
  color: var(--text-secondary);
  cursor: pointer;

  &:hover {
    color: var(--accent);
    border-color: var(--accent);
  }
}

/* 信息栏收起时「加载更早」贴到消息区最顶上：负边距抵消 .message-list 的上
   内边距，与右上角任务面板（.session-hud-rail 的 info-collapsed 档）同一条
   顶线。只动这一枚入口，不动上内边距本身——没有「加载更早」的会话里第一条
   消息仍该留出那段呼吸。 */
.transcript-pane.info-collapsed .load-earlier {
  margin-top: -$space-4;
}

/* 以下为「等待回应」占位行专用（行级样式已随模板迁至 MessageRow） */
.assistant-row {
  display: flex;
  flex-direction: column;
  gap: $space-2;
}

.pending-row {
  align-items: flex-start;
}

.thinking-block {
  display: inline-flex;
  align-items: center;
  gap: $space-2;
  align-self: flex-start;
  padding: 2px $space-2;
  border: none;
  border-radius: $radius-sm;
  background: transparent;
  font-size: $fs-xs;
  color: var(--text-disabled);
}

/* 等待回应占位：不是按钮（点不了），用强调色表意「正在跑」（不再旋转出帧） */
.thinking-block.is-pending {
  color: var(--accent);
  cursor: default;
}

.thinking-icon {
  display: inline-flex;
  font-size: 14px;
}

.thinking-label {
  font-weight: 500;

}
</style>
