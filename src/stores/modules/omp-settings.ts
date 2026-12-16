/**
 * OMP Desktop 应用设置（localStorage 持久化）。
 * 会话默认参数、工作区列表、自定义供应商 + omp 模型目录快照与供应商展示顺序；
 * 子智能体/MCP/技能/扩展由 omp 配置原生管理。
 */
import { defineStore } from 'pinia'
import piniaPersistConfig from '@/stores/helper/persist'
import type { OmpChatMode } from '@/config/ompPrompts'
import type { OmpOpenTarget } from '@/config/ompOpen'
import type { OmpOutputLanguage, SubagentModelPolicy } from '@/config/ompSettings'
import type { QuotaDisplayMode } from '@/utils/quota'
import { readModelsConfig } from '@/api/omp/commands'
import { isTauriRuntime } from '@/api/omp/bridge'
import type { OmpCatalogModel, OmpCustomProvider } from '@/api/omp/types'

export type ThinkingLevel = 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'persistent' | 'auto'

export const WORKBENCH_SIDEBAR_MIN_WIDTH = 220
export const WORKBENCH_SIDEBAR_MAX_WIDTH = 420

/** 侧栏「今日用量」主题：紧凑 = 比例条 + 文字切换；经典 = 环形图 + 分段控件 */
export type UsageWidgetTheme = 'compact' | 'classic'

/**
 * 日志保留天数的回落默认：后端不可用（浏览器预览）时的初值。
 * 真值以后端 `app_log_settings` 为准，保留期由后端巡检线程直接消费。
 */
export const DEFAULT_LOG_RETENTION_DAYS = 7

/** 设置页给出的可选档位（后端允许 1~365，这里取日常会调的几档） */
export const LOG_RETENTION_CHOICES = [1, 3, 7, 14, 30, 90] as const

/**
 * `mcpDefaultEnabled` → `mcpExcludedFromDefault` 迁移是否已做过的标记。
 *
 * 两个字段名不同、语义相反（见 store state 里的说明），旧数据不能沿用。标记放在
 * 独立键而不是复用 settings 主键：迁移本身要改主键的内容，用主键当标记会把自己
 * 的写入当成「已迁移」。
 */
export const MCP_LEGACY_MIGRATED_KEY = 'ompdesktop-mcp-legacy-migrated'

/**
 * 全量思考等级表（兜底用）。顺序对齐 omp 的等级表：
 * `["minimal","low","medium","high","xhigh","max","persistent"]` + `off`（关闭思考，在 omp 侧走
 * 独立的 disableReasoning 开关而不是 effort 取值）。`persistent` 是 omp 19.6.0 起为长时任务
 * 加的档（带可续期任务截止，目前只有部分 Codex 模型支持）。`auto` 也在此列（交给 omp 决定）。
 * 每个模型真正支持的子集由 omp 逐模型上报（`Model.thinking.efforts`），
 * 见 `services/omp/thinking-levels.ts`——不要拿这张全量表当所有模型的可选项。
 */
export const THINKING_LEVELS: ThinkingLevel[] = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'persistent', 'auto']

/**
 * 右侧详情窗口占比的上下界（百分比）。
 *
 * 导出成常量而不是各处写魔法数：拖拽分隔条与设置页滑杆必须用同一个界，
 * 否则会出现「拖到 18% 之后滑杆显示不出这个值」这种对不上的状态。
 * 下界 20：主窗口再窄消息流就没法读了；上界 60：副窗口再宽就喧宾夺主。
 */
export const SIDE_WINDOW_SPLIT_MIN = 20
export const SIDE_WINDOW_SPLIT_MAX = 60
/** 默认主副比：副窗口 30% → 主:副 = 7:3 */
export const SIDE_WINDOW_SPLIT_DEFAULT = 30

/**
 * prompt 历史滑杆的界与步进。
 *
 * MAX 必须与 `views/workbench/components/prompt-history.ts` 的 HARD_MAX 同值：
 * 滑杆是「承诺」，那边的 HARD_MAX 是「实际截断」。两边不一致时用户设了 300
 * 却只留 200 条，看着就是丢数据。
 */
export const PROMPT_HISTORY_LIMIT_MIN = 0
export const PROMPT_HISTORY_LIMIT_MAX = 200
export const PROMPT_HISTORY_LIMIT_STEP = 10

/**
 * ask 超时时长的界与步进（分钟）。
 *
 * 上下界同时约束设置页滑杆与弹窗倒计时：滑杆是「承诺」，倒计时是「实际执行」。
 * 下界 1 分钟：再短用户来不及读完题干；上界 30 分钟：与「会话空闲退出」同界，
 * 两处时长概念一致，用户不用记两套数字。
 */
export const ASK_TIMEOUT_MINUTES_MIN = 1
export const ASK_TIMEOUT_MINUTES_MAX = 30
export const ASK_TIMEOUT_MINUTES_STEP = 1

/**
 * 记忆相关工具名。
 *
 * 语义是「用户要关记忆」——Rust 端据此给会话的 overlay 写上
 * `memory.backend: off`，而不是拿这些名字去拼 `--tools` 白名单：
 * omp 对 RPC 宿主默认 `memory.backend: off`，记忆工具压根不注册，
 * 白名单里写上它们会让会话启动即退。
 */
const MEMORY_TOOLS = ['memory_edit', 'recall', 'reflect', 'retain']

/** 模型选择偏好最多保留的条目数（选择器只展示前 3，见 noteModelChoice） */
const MODEL_CHOICE_STATS_LIMIT = 20

/** omp models.yml 允许的线协议（api 字段） */
export const OMP_WIRE_APIS = [
  'openai-completions',
  'openai-responses',
  'anthropic-messages',
  'google-generative-ai',
  'azure-openai-responses',
  'bedrock-converse-stream',
  'openai-codex-responses',
  'google-vertex',
] as const

/**
 * 供应商展示键：`custom:<id>` / `omp:<id>`。
 * 排序与本地移除都以它为准 —— 自定义与内置可能撞 id（models.yml 的供应商也会出现在
 * omp 目录里），用来源做前缀才能区分。
 */
export function providerKey(kind: 'custom' | 'omp', id: string): string {
  return `${kind}:${id}`
}

/**
 * 模型选择器键归一化：provider 段大小写不敏感。
 *
 * 同一个模型在 models.yml 与 omp 内置目录里可能只差 provider 大小写
 * （项目已知的 `stepFun` / `stepfun` 撞名），全等匹配会让偏好条目在另一份
 * 清单里查不到、顶部「常用模型」凭空消失。模型 id 原样保留——id 自己可能带
 * `/`（如 openrouter 的 `deepseek/deepseek-v3`），整串小写会改掉真实名字。
 */
export function normalizeModelSelector(selector: string): string {
  const trimmed = selector.trim()
  const slash = trimmed.indexOf('/')
  return slash > 0 ? `${trimmed.slice(0, slash).toLowerCase()}${trimmed.slice(slash)}` : trimmed
}

/**
 * 模型档案：按 `provider/modelId` 记录元数据。
 * 元数据可由「从 omp 自动获取」填充（上下文长度/类型/最大输出），也可手改。
 */
export interface ModelProfile {
  /** omp 上报的模型 id（用于匹配会话当前模型） */
  modelId: string
  contextWindow: number
  maxTokens: number
  reasoning: boolean
  images: boolean
  tools: boolean
  /**
   * 该模型的默认思考强度（桌面端偏好，存这里而不写 models.yml）。
   *
   * 选中的模型带着这一档时，输入栏的思考等级自动切到它——「每个模型各记各的偏好」，
   * 换模型不用每次手动调。空 = 未配置，沿用原有策略（取支持的最高档 / 就近迁移）。
   * 只在模型支持思考时有意义。
   */
  thinkingLevel?: ThinkingLevel
}

/**
 * 落盘副本剥离全部凭据。
 *
 * localStorage 里任何 webview 脚本可读（应用会渲染不可信的工具输出），
 * 明文 key 不该在那里留第二份副本。真身分别由 Rust 管理：
 * - `apiKey` → `~/.omp/agent/models.yml`，模型面板打开时经 readModelsConfig 回填
 * - 配额查询的凭据 → 应用私有配置目录 `quota-sources.json`（本 store 完全不持有，
 *   由 quota store 经 quota_sources_get/set 单独管理）
 * - `logRetentionDays` → Rust 配置，巡检线程直接消费
 *
 * 导出成命名函数是为了让契约测试能直接调用它，而不是去扒 Pinia 内部结构。
 */
export function serializeSettingsForPersist(state: unknown): string {
  // 普通 function 而非箭头函数：顶层判断（this === state）依赖 replacer 的
  // this 绑定到持有该键的对象，箭头函数的 this 是词法外层、恒不等于 state。
  return JSON.stringify(state, function (this: unknown, key: string, value: unknown) {
    if (key === 'apiKey') return ''
    // 网络代理整体不落 localStorage：真身在 Rust 的 network-proxy.json。
    // 这些字段只是设置页的内存镜像，localStorage 里任何 webview 脚本可读。
    if (PROXY_MIRROR_KEYS.has(key)) return undefined
    // providersLoaded 是进程内一次性标志，重启后应重新读 models.yml
    if (key === 'providersLoaded') return undefined
    // 同理：加载态是内存信号，落盘后重启会带着上一进程的 true 常驻
    if (key === 'modelCatalogLoading') return undefined
    if (key === 'logRetentionDays') return undefined
    // 已删除的旧设置项：审批档位已并入对话模式（CHAT_MODE_APPROVAL_TIER），
    // 这两个键不再属于 state。必须在这里显式剥掉——持久化插件用 `$patch`
    // 注水，而 pinia 的合并对 state 中不存在的键会**无条件写入**，旧版本留在
    // localStorage 里的值会被重新注入 state 并继续回写，永久留在盘上。
    // 只在**顶层**（this === state）剥：replacer 会走每一层对象的每个键，
    // 嵌套数据里恰好叫这两个名字的键会被连带误删。
    if (this === state && (key === 'approvalMode' || key === 'approvalModeByProject')) return undefined
    // 同理：`mcpDefaultEnabled` 已改名 `mcpExcludedFromDefault` 且语义反转
    // （旧 = 要加载的白名单，新 = 从默认集排除）。旧键被 pinia 合并回 state 后
    // 不会有人读，但会随每次序列化回写，永久留在盘上。真正的清理在
    // dropLegacyMcpDefaultEnabled（启动时删盘），这里只保证不再回写。
    if (this === state && key === 'mcpDefaultEnabled') return undefined
    return value
  })
}

/** 代理的界面镜像字段（真身在 Rust；见 state 里的注释） */
const PROXY_MIRROR_KEYS = new Set([
  'proxyEnabled',
  'proxyScheme',
  'proxyHost',
  'proxyPort',
  'proxyUsername',
  'proxyPassword',
])

/** 自定义降级链中某个模型的一条不可用时间段（本地时区，HH:mm；start > end 表示跨午夜） */
export interface FallbackWindow {
  start: string
  end: string
  /**
   * 命中的星期（0 = 周日 … 6 = 周六，展开后的集合）。
   * 缺省或空数组 = 每天——旧版本持久化数据没有这个字段，按每天处理即可。
   */
  days?: number[]
}

/** 自定义降级链的一条：模型 selector + 不可用时间段（可多条） */
export interface FallbackChainEntry {
  selector: string
  windows: FallbackWindow[]
}

export const useOmpSettingsStore = defineStore('ompdesktop-settings', {
  state: () => ({
    /** 当前工作区（新会话/新终端的默认 cwd） */
    activeWorkspace: '',
    /** 最近工作区（新→旧，最多 8 个） */
    recentWorkspaces: [] as string[],
    /** 新会话默认模型（留空 = omp 默认） */
    defaultModel: '',
    /** 新会话默认思考等级 */
    defaultThinking: 'medium' as ThinkingLevel,
    /** 默认对话模式（ZCode 四档）：新会话起步值；会话内切换只改单会话（OmpSession.chatMode） */
    chatMode: 'edit' as OmpChatMode,
    /**
     * 智能计划（全局开关）：开启时按任务复杂度自动决定要不要先出实施计划等确认，
     * 执行档位仍是所选对话模式；计划模式恒为先出计划，不叠加。
     */
    smartPlanEnabled: true,
    /**
     * 会话信息栏默认展开（设置 → 外观）。
     *
     * 信息栏 = 消息流顶部的状态条（读数 / 上下文胶囊 / 能力入口）。新会话的起步态
     * 取这里；会话内点顶部名称框可随时展开/收起，单会话的临时态按 tabId 记在
     * session-ui-state 的 infoBarExpanded（null = 没手动切过，跟随这个默认值）。
     *
     * 默认 true：读数与入口是信息栏存在的理由，收起来只剩名称框是给「消息流
     * 要大地方」的用户准备的自选形态，不该是所有人的第一屏。
     */
    sessionInfoBarExpanded: true,
    /**
     * 会话输出语言（默认中文）：会话启动时经 --append-system-prompt 注入 omp
     * 系统提示词，全程按所选语言回复；切换只对新会话生效。
     */
    outputLanguage: 'zh' as OmpOutputLanguage,
    /**
     * 极速模式功能开关（全局，默认关闭）。
     *
     * 关闭时输入栏不渲染极速开关，功能本身（omp 的 service tier）保留未删。
     * 开启后还要过逐模型能力判定才显示（见 `@/services/omp/fast-mode`），
     * 两道门是并集：这里管「要不要提供这个能力」，那边管「这个模型用不用得上」。
     */
    fastModeFeatureEnabled: false,
    /**
     * 有异常会话时询问恢复（全局，默认开启）。
     *
     * 开启时仅在检测到上次未正常结束的会话后弹恢复清单，默认全选；打开后各发
     * 一条「继续」接着跑。普通启动直接进欢迎态，不再列出最近会话。
     *
     * 关闭后弹窗完全不出现。
     */
    startupSessionPickerEnabled: true,
    /** 极速模式默认状态：新会话起步值；会话内切换只改单会话 */
    fastMode: false,
    /**
     * 专家角色库导入功能开关（全局，默认关闭）。
     *
     * 关闭时子智能体面板不渲染「从专家库导入」入口，导入服务与弹窗代码保留未删。
     * 默认关闭的理由：一次可导入数百个子智能体，每个定义都会被 omp 全量读入并压成
     * 一行写进 task 工具的描述，直接影响模型选人与 prompt 体积，需要单独评估后再放行。
     */
    expertLibraryEnabled: false,
    /** 子代理模型全局策略：按各自配置 / 全部同主模型 / 统一指定模型 */
    subagentModelPolicy: 'custom' as SubagentModelPolicy,
    /** 全局策略为 fixed 时的统一子代理模型选择器或 @role */
    subagentFixedModel: '',
    /** 全局策略为 custom 时，配置为「同主模型」的子代理名称清单 */
    subagentFollowMainNames: [] as string[],
    /** 禁用记忆工具（会话启动映射为 --tools 白名单） */
    memoryToolsDisabled: false,
    /**
     * 新会话**不**默认加载的 MCP 服务器名（排除清单，默认空 = 跟随全局全部加载）。
     *
     * 默认加载集 = mcp.json 里全局已启用的服务器（`enabled` 不为 false）减去这份
     * 名单，与 omp CLI 自身行为对齐。会话启动时 Rust 反算成 overlay 的
     * `disabledExtensions`：写入「默认集 − 本会话允许集」的 `mcp:<name>` 条目，
     * omp 在发现阶段直接跳过——不 spawn 进程、不挂工具、不占 token，且**不改**
     * 全局 `mcp.json`。
     *
     * 与 MCP 面板里那个 enabled 开关的分工：
     * - enabled（写 `mcp.json`）= 这台服务器**参与**默认集（全局登记且启用）；
     * - 这份名单 = 从默认集里剔除谁（桌面端偏好，不动磁盘）；
     * - 全局停用（`enabled: false`）的服务器不在默认集里，但可在会话能力面板
     *   临时打开（那条路径会写 mcp.json 的 `enabledServers`，见 session-mcp-overrides）。
     *
     * 默认空 = 新会话加载全部全局已启用的服务器。
     *
     * 迁移：此字段原名 `mcpDefaultEnabled`，语义是反的（旧名单 = 要加载的白名单，
     * 默认空 = 一个都不加载）。旧数据直接清空——它表达的「要加载」在新语义下已由
     * 默认集覆盖，留着会让老用户勾过的服务器反过来被排除。见下方 migrate 注释。
     */
    mcpExcludedFromDefault: [] as string[],
    /**
     * 会话超时自动退出：空闲超过设定时长自动释放会话进程（记录保留）。
     *
     * 压缩阈值不在桌面端——已全部移交 omp 引擎的 `compaction.modelThresholds`
     * （见 `@/composables/useCompactThresholds`）。桌面端早先那套
     * autoCompactEnabled / autoCompactIdleMinutes / autoCompactThreshold 是独立的
     * 第二套阈值系统，与引擎各判各的还会互相打架，已删除。
     */
    sessionIdleExitEnabled: true,
    sessionIdleExitMinutes: 5,
    /**
     * ask 提问弹窗超时自动执行：超过设定时长未作答，按各题的推荐项提交整份答案。
     *
     * 只对 ask 提问卡片生效——select 审批不接这套（审批没有 recommended 字段，
     * 「超时自动放行」等于替用户批准命令执行，风险不对等）。
     * 默认关闭：超时代答是「模型替你拍板」，得用户自己选择要这个便利。
     *
     * 单题没有推荐项时**不提交**：没有默认答案可发，只能停下等人
     * （omp 会拒绝空 answers，见 UiRequestDialog.confirmAsk 的注释）。
     */
    askTimeoutEnabled: false,
    askTimeoutMinutes: 5,
    /** 跨项目会话协作开关：允许 A 项目会话主动发起已登记的 B 项目会话并多轮对话修复 */
    crossSessionEnabled: true,
    /** 跨项目派生会话的默认对话模式：inherit = 继承发起方当前模式，或指定固定档位 */
    crossSessionDefaultMode: 'inherit' as 'inherit' | OmpChatMode,
    /**
     * 同时保留的存活会话进程上限（LRU）：超出后最旧的**空闲**会话被降级为
     * transcript snapshot（进程结束、记录保留，切回时几秒 resume 重建）。
     *
     * 真身在 `session-registry.ts` 的 MAX_LIVE_SESSIONS（默认 4，含理由与实测数据），
     * 这里是可调界面值；不 import 那个常量：store 被大量测试 mock 注册表时
     * 会连带把默认值变成 undefined（mock factory 漏一个导出即整个 store 起不来）。
     * 改动务必两处同步（registry 的常量测试会兜住）。
     */
    maxLiveSessions: 4,
    /**
     * 存活会话数上限的内存闸门（GB，整棵进程树工作集）。
     *
     * 只有应用总占用**超过**该值时才执行上面的上限回收；低于阈值时会话数
     * 超限也不回收——实测「开了七八个会话但都闲着」时整树只有 2–3 GB，
     * 按会话数硬砍会误杀掉用户还想用的进程。默认 5 GB。
     *
     * 口径与页脚「资源占用」主读数同源（工作集，与任务管理器「内存」列
     * 一致），用户能照着那个数调。设为最小值 1 GB 近似「总是启用上限」。
     */
    liveSessionMemoryThresholdGb: 5,
    /**
     * prompt 历史保留条数（每会话独立，上限内的最近 N 条）。
     * ↑ / ↓ 逐条召回，Ctrl+↑ 打开可搜索的选择器；0 = 关闭该功能。
     */
    promptHistoryLimit: 50,
    /**
     * 压缩阈值默认分档（桌面端偏好，按窗口下界降序存）。
     *
     * 存的是规则本身，不是算出来的结果：新增模型时按它挑档位写进引擎的
     * `compaction.modelThresholds`（见 `@/composables/useCompactThresholds`）。
     * 用户改过分档后要记住，否则每次打开弹窗都回到默认值，「整组调整」会互相打架。
     */
    compactTiers: [] as Array<{ minWindow: number; percent: number }>,
    /**
     * 错误码自动重试：模型请求以错误收尾（stopReason=error）时，按错误码决定是否重发该回合。
     * 只对 retryErrorCodes 里列出的码生效；次数与间隔由下方两项控制。
     */
    autoRetryEnabled: false,
    /**
     * 空回合自动催促（默认开启）：回合以「正常完成」收尾、却只有思考没有正文和
     * 工具调用时，自动发一条「继续」。上限 1 次，避免长上下文下模型持续退化时反复烧钱。
     */
    emptyTurnResumeEnabled: true,
    /**
     * 所有重试都失败后自动降级模型（默认关闭）。
     *
     * 降级候选来源由 `modelFallbackMode` 决定：常用模型偏好，或用户自定义链。
     * 只切当前会话、不改默认模型；与 omp 引擎的 retry.modelFallback / fallbackChains
     * 是两套机制：这里不写引擎配置，只在本进程外层重试放弃后接手。
     */
    autoRetryModelFallback: false,
    /** 降级候选来源：preference = 常用模型偏好；custom = 自定义链 */
    modelFallbackMode: 'preference' as 'preference' | 'custom',
    /**
     * 自定义降级链（有序）。`windows` 是该模型的不可用时间段（本地时区 HH:mm，
     * 可多条；start > end 表示跨午夜），命中时段时跳过该模型继续向下。
     */
    customFallbackChain: [] as FallbackChainEntry[],
    /**
     * 降级后探测原模型并自动切回（默认开启）。
     *
     * 探测只发最小请求（1 输出 token），按 60s→30min 退避；仅在会话空闲时切回。
     * 关掉后降级照常，但不会自动恢复。
     */
    autoRetryRecoverOriginal: true,
    /** 触发重试的错误码列表（HTTP 语义；默认 429 = 限流） */
    retryErrorCodes: [429] as number[],
    /** 单回合最多重试次数（1-5） */
    retryMaxAttempts: 3,
    /** 两次重试之间的间隔秒数（1-10） */
    retryIntervalSeconds: 2,
    /**
     * 拦截规则：失败报文命中其中任一条就放弃重试（即使错误码在 retryErrorCodes 里）。
     * 用于「重试也不会好」的错误 —— 典型是 429 里的额度耗尽（等到额度重置才恢复，
     * 重试只是白等）。普通文本按关键字子串匹配，`/pattern/flags` 形式按正则匹配。
     */
    retryBlockRules: [] as string[],
    /** 本地终端 shell（留空 = 平台默认） */
    terminalShell: '',
    terminalFontFamily: "'Cascadia Mono', 'Consolas', monospace",
    /** 字体自动探测：启动时从 Windows Terminal PowerShell profile 读字体，缺失时回退到本机等宽 + CJK 探测 */
    terminalFontAuto: true,
    /**
     * 启动时自动检测到的字体来源（WT profile 名，如 "PowerShell"）。
     * 设置面板据此展示「已检测到 PowerShell 字体：xxx」；空串表示未检测到。
     */
    terminalFontSource: '',
    terminalFontSize: 13,
    terminalScrollback: 5000,
    /** 终端美化：配色预设 id（auto = 跟随应用主题） */
    terminalTheme: 'auto',
    /** 终端美化：光标样式与闪烁 */
    terminalCursorStyle: 'block' as 'block' | 'bar' | 'underline',
    terminalCursorBlink: true,
    /** 终端美化：排版（行高倍数 / 字间距 px）与背景不透明度（0.3–1） */
    terminalLineHeight: 1,
    terminalLetterSpacing: 0,
    terminalBgOpacity: 1,
    /** 自定义供应商清单（落盘 omp models.yml 的 providers） */
    providers: [] as OmpCustomProvider[],
    /** providers 是否已在本进程读过 models.yml（不持久化：每次启动都重读一遍，models.yml 可能被外部改动） */
    providersLoaded: false,
    /** 模型档案：selector(`provider/modelId`) → 元数据 */
    modelProfiles: {} as Record<string, ModelProfile>,
    /**
     * `omp models --json` 的目录快照（含 omp 内置目录）。
     * 存下来是为了「打开模型管理即见清单」——否则每次进面板都要 spawn omp 冷启动等秒级。
     */
    modelCatalog: [] as OmpCatalogModel[],
    /** 目录快照时间戳（0 = 从未拉取；超过 TTL 才会后台静默刷新） */
    modelCatalogAt: 0,
    /**
     * 目录拉取进行中（应用启动预热 / 页面补拉）。
     * 选择器据此把空列表呈现为「加载中」而不是「没有匹配的模型」——
     * 后者会让冷启动期间的正常等待看起来像「一个模型都没有」。
     */
    modelCatalogLoading: false,
    /**
     * 目录快照取自哪个工作区。
     * `omp models --json` 带 cwd（项目级配置会影响清单），所以换工作区必须重拉：
     * 只比时间戳会把 A 项目的清单当成 B 项目的新鲜缓存。
     */
    modelCatalogWorkspace: '',
    /** 供应商展示顺序（providerKey 列表；新出现的条目自动排在末尾） */
    providerOrder: [] as string[],
    /** 本地移除的供应商（omp 内置目录删不掉，这里只做隐藏） */
    hiddenProviders: [] as string[],
    /**
     * 被禁用的供应商（provider id，不含 kind 前缀）。
     *
     * 只影响桌面端：禁用后各模型选择界面不再列出它名下的模型，但 omp 侧
     * 仍然可用（终端 CLI、会话内 /model），也**不改动**指向它的既有引用
     * （默认模型 / 模型角色 / 定时任务 / 自动切换规则）——重新启用即恢复。
     * 用 provider id 而非 providerKey：同一 id 的自定义与内置卡片语义一致。
     */
    disabledProviders: [] as string[],
    /**
     * 默认配额供应商（providerId；空串 = 自动：跟随当前默认模型的供应商，再退回第一个有数据的源）。
     * 决定悬浮球 / 悬浮面板 / 托盘优先展示哪一家；只有已开启配额查询的供应商能被设为默认（面板侧约束）。
     */
    defaultQuotaProvider: '',
    /**
     * 配额展示口径：`used` = 讲已用量（`已用 37%`），`remaining` = 讲剩余量（`剩余 63%`）。
     * 对齐 zcode-assistant 的同名开关；悬浮面板 / 悬浮球 / 托盘三处共用，改一处三处同步。
     */
    quotaDisplayMode: 'used' as QuotaDisplayMode,
    /** 会话默认模型（selector 形式 `provider/modelId`，空 = 跟随 omp 默认） */
    activeSelector: '',
    /**
     * 模型选择偏好：selector → 选择次数与最近一次选择时间。
     * 由 ModelPicker 每次手动选择累加，弹层顶部「常用模型」按它取前 3。
     * 上限 20 条（见 noteModelChoice）：选择器用不到更长的榜，旧条目不该长期占 localStorage。
     */
    modelChoiceStats: {} as Record<string, { count: number; lastAt: number }>,
    /**
     * 日志保留天数（设置 → 常规）。
     * 真身在 Rust 侧（`app_data/logging.json`，巡检线程直接读它），这里只是内存镜像：
     * 因此被 serializer 排除在 localStorage 之外，避免与 Rust 配置文件各记一份而分叉。
     * 打开设置页时经 `appLogSettings()` 回填，改动即时写回 Rust。
     */
    logRetentionDays: DEFAULT_LOG_RETENTION_DAYS,
    /** 侧栏收起状态（顶部左侧菜单栏折叠） */
    sidebarCollapsed: false,
    /** 工作台侧栏宽度（px，220–420，拖拽/键盘调整并持久化） */
    sidebarWidth: 260,
    /** 工作台侧栏「今日用量」模块是否展开（页脚开关切换，持久化） */
    usageWidgetOpen: true,
    /** 「今日用量」主题（设置 → 外观切换，持久化）；两套共用同一份数据与刷新纪律 */
    usageWidgetTheme: 'compact' as UsageWidgetTheme,
    /** 底部终端面板高度（拖拽上沿调整，持久化） */
    terminalDockHeight: 280,
    /**
     * 右侧详情窗口宽度占比（副窗口占会话区的百分比，20–60，默认 30 → 主副 7:3）。
     *
     * 用百分比而非像素：窗口缩放时占比关系保持不变；拖拽分隔条与设置页滑杆
     * 写的是同一个值，所以两处永远一致。副窗口关闭时不渲染，占比不生效。
     */
    sideWindowSplit: SIDE_WINDOW_SPLIT_DEFAULT,
    /** 侧问面板宽度（右侧停靠形态的拖拽宽度，320–720，持久化）。
     *  v1.47.0 起侧问改用居中对话框，该值暂成保留字段——停靠形态的
     *  BtwPanel 分支（embedded=false）仍在，只是不再被挂载。 */
    btwPanelWidth: 400,
    /** 项目打开方式（顶部栏下拉：资源管理器 / VS Code，持久化） */
    openTarget: 'explorer' as OmpOpenTarget,
    /**
     * 网络代理的**界面镜像**（真身在 Rust：应用私有配置目录 `network-proxy.json`）。
     *
     * 不落 localStorage：企业代理常写成 `http://user:pass@host:8080`，userinfo 段就是
     * 凭据；且 SOCKS5 要经 Rust 的本地桥才能给 omp 用。设置页打开时经
     * `proxySettingsGet()` 回填，改动即时写回 Rust。
     */
    proxyEnabled: false,
    proxyScheme: 'http',
    proxyHost: '',
    proxyPort: 0,
    proxyUsername: '',
    proxyPassword: '',
    /** 悬浮球（桌面置顶配额小球，可从托盘/设置开关） */
    floatBallEnabled: false,
    /** 对话完成提醒：窗口不在前台时播放系统提示音并闪烁任务栏（agent_end 时触发） */
    doneNoticeEnabled: false,
    /** 桌宠（petdex 像素桌宠置顶小窗，跟随会话运行状态换动作） */
    desktopPetEnabled: false,
    /** 选中的桌宠（petdex slug；空 = 首次开启时随机挑一只） */
    desktopPetSlug: '',
    /** 选中桌宠的显示名（设置页回显用） */
    desktopPetName: '',
  }),
  getters: {
    /** 当前会话应使用的模型：显式选择优先，其次 omp 默认（--model 支持 provider/modelId） */
    resolvedModel(state): string {
      return state.activeSelector || state.defaultModel
    },
    /**
     * provider id → 声明模型 id 顺序（models.yml 声明序，含管理页拖拽重排后的落盘结果）。
     * 只含显式声明了 models 的自定义供应商；会话模型选择器二级排序跟随它，
     * 与模型管理页的模型表顺序保持一致（未声明的目录并入项按字母序追加）。
     */
    declaredModelOrder(state): Record<string, string[]> {
      const map: Record<string, string[]> = {}
      for (const provider of state.providers) {
        if (provider.models.length === 0) continue
        map[provider.id] = provider.models.map((model) => model.id)
      }
      return map
    },
    /**
     * provider id → 展示名（models.yml 里的 alias）。
     *
     * 全应用唯一的供应商命名来源：模型选择器、触发按钮、用量统计、设置页卡片
     * 都用它，界面上的名字因此不会再一处别名一处 id。
     * alias 缺省补 id（Rust 落盘时已补过），同名项也照收——
     * 展示口径见 `utils/provider-name.ts`（alias 命中就不再走品牌名）。
     */
    providerAliasMap(state): Record<string, string> {
      const map: Record<string, string> = {}
      for (const provider of state.providers) {
        if (provider.id) map[provider.id] = provider.alias?.trim() || provider.id
      }
      return map
    },
    /**
     * 禁用记忆时的工具排除清单。
     *
     * 语义是「关掉记忆子系统」：Rust 端据此给会话 overlay 写
     * `memory.backend: off`（见 agent.rs），不再拼 `--tools` 白名单。
     */
    disabledTools(state): string[] {
      return state.memoryToolsDisabled ? [...MEMORY_TOOLS] : []
    },
  },
  actions: {
    /**
     * 清理 `mcpDefaultEnabled` 旧键（一次性，幂等）。
     *
     * 该字段已改名为 `mcpExcludedFromDefault` 且**语义反转**：旧名单 = 要加载的
     * 白名单（默认空 = 一个都不加载），新名单 = 从默认集里排除（默认空 = 全部加载）。
     * 直接沿用旧数据会让老用户勾过的服务器反过来被排除——那些名字正是他们想加载的。
     *
     * 只删这一个键：localStorage 里还有一大堆无关设置，整条 removeItem 会把它们
     * 一并丢掉。删完置标记，避免每次启动都读一遍盘。
     */
    dropLegacyMcpDefaultEnabled() {
      try {
        if (localStorage.getItem(MCP_LEGACY_MIGRATED_KEY)) return
        const raw = localStorage.getItem('ompdesktop-settings')
        if (raw) {
          const parsed = JSON.parse(raw) as Record<string, unknown>
          if (parsed && 'mcpDefaultEnabled' in parsed) {
            delete parsed.mcpDefaultEnabled
            localStorage.setItem('ompdesktop-settings', JSON.stringify(parsed))
          }
        }
        localStorage.setItem(MCP_LEGACY_MIGRATED_KEY, '1')
      } catch {
        // 无存储环境或 JSON 损坏：不影响使用，下次启动再试
      }
    },
    setActiveWorkspace(path: string) {
      const trimmed = path.trim()
      if (!trimmed) return
      this.activeWorkspace = trimmed
      this.recentWorkspaces = [trimmed, ...this.recentWorkspaces.filter((item) => item !== trimmed)].slice(0, 8)
    },
    setSubagentFollowMain(name: string, follow: boolean) {
      const trimmed = name.trim()
      if (!trimmed) return
      const next = this.subagentFollowMainNames.filter((item) => item !== trimmed)
      if (follow) next.push(trimmed)
      this.subagentFollowMainNames = next
    },
    /* ---------- 供应商与模型档案 ---------- */

    /** 写入（新增或整体替换）一个自定义供应商 */
    upsertProvider(provider: OmpCustomProvider) {
      const index = this.providers.findIndex((item) => item.id === provider.id)
      if (index >= 0) this.providers.splice(index, 1, provider)
      else this.providers.push(provider)
    },

    /**
     * 首次需要自定义供应商清单时读取 models.yml（幂等）。
     * 选择器按声明清单过滤模型（filterDeclaredModels）依赖它；模型管理
     * 面板之外的场景（会话输入栏/欢迎页）此前从不加载，过滤无从谈起。
     */
    async ensureProviders(): Promise<void> {
      if (this.providersLoaded || !isTauriRuntime()) return
      this.providersLoaded = true
      try {
        const snapshot = await readModelsConfig()
        for (const provider of snapshot.providers) this.upsertProvider(provider)
      } catch {
        // models.yml 读不到：清单保持现状（可能是持久化的旧数据），过滤按现有清单走
      }
    },
    removeProvider(id: string) {
      this.providers = this.providers.filter((item) => item.id !== id)
      for (const key of Object.keys(this.modelProfiles)) {
        if (key.startsWith(`${id}/`)) delete this.modelProfiles[key]
      }
      if (this.activeSelector.startsWith(`${id}/`)) this.activeSelector = ''
      // 目录快照还留着这家的模型时 liveProviderIds 会继续把它当存在，配额广播过滤不掉它：
      // 删供应商后刷新配额仍能看到它「复活」。当场剔除，不等目录重拉。
      this.modelCatalog = this.modelCatalog.filter((model) => model.provider?.trim() !== id.trim())
      // 默认配额供应商指向被删的这家时一并清掉，否则球/面板会一直显示「无数据」
      if (this.defaultQuotaProvider === id) this.defaultQuotaProvider = ''
      // 排序/隐藏记录一并清掉：同 id 重新添加时不该继承旧的展示位置
      const stale = providerKey('custom', id)
      this.providerOrder = this.providerOrder.filter((key) => key !== stale)
      this.hiddenProviders = this.hiddenProviders.filter((key) => key !== stale)
      this.disabledProviders = this.disabledProviders.filter((item) => item !== id)
    },

    /* ---------- 供应商展示顺序 / 本地移除 ---------- */

    /** 目录快照与模型档案一次性写入，避免每个模型触发一次完整持久化。 */
    applyModelCatalog(models: OmpCatalogModel[], workspace?: string) {
      const profiles = { ...this.modelProfiles }
      for (const model of models) {
        const existing = profiles[model.selector]
        profiles[model.selector] = {
          modelId: model.id,
          contextWindow: existing?.contextWindow || model.contextWindow,
          maxTokens: existing?.maxTokens || model.maxTokens,
          reasoning: existing ? existing.reasoning : model.reasoning,
          images: existing ? existing.images : model.input.includes('image'),
          tools: existing?.tools ?? true,
          // 桌面端偏好必须显式带上：这里是**整条重建**，漏掉它每次目录刷新
          // 都会把用户设的「该模型默认思考强度」静默清掉
          thinkingLevel: existing?.thinkingLevel,
        }
      }
      this.modelProfiles = profiles
      this.modelCatalog = models
      this.modelCatalogAt = Date.now()
      this.modelCatalogWorkspace = workspace?.trim() ?? ''
    },

    /**
     * 把目录快照标记为过期（时间戳归零，不清空内容）。
     *
     * 供应商 / 模型增删改落盘后调用：omp 的目录是 spawn 出来的快照，改了 models.yml
     * 不会自动反映到已持有的快照里。归零而非清空——清空会让选择器在重拉完成前
     * 显示空列表（重拉是秒级冷启动），归零只是让下一次读取按 TTL 判定去刷新。
     */
    invalidateModelCatalog() {
      this.modelCatalogAt = 0
    },

    /** 供应商展示顺序整体写入（面板上移/下移后调用） */
    setProviderOrder(keys: string[]) {
      this.providerOrder = [...keys]
    },

    /** 本地移除一个供应商（内置目录条目只能隐藏；自定义走 removeProvider 真删） */
    hideProvider(key: string) {
      if (!this.hiddenProviders.includes(key)) this.hiddenProviders = [...this.hiddenProviders, key]
    },

    /** 恢复展示被本地移除的供应商（单个传 key，不传 = 全部恢复） */
    restoreProviders(key?: string) {
      this.hiddenProviders = key ? this.hiddenProviders.filter((item) => item !== key) : []
    },

    /**
     * 启用 / 禁用一家供应商（provider id）。禁用后各模型选择界面不再列出它，
     * 但 models.yml 与 omp 侧配置不动：重新启用即原样恢复。
     */
    setProviderEnabled(id: string, enabled: boolean) {
      const trimmed = id.trim()
      if (!trimmed) return
      const rest = this.disabledProviders.filter((item) => item !== trimmed)
      this.disabledProviders = enabled ? rest : [...rest, trimmed]
    },

    /** 会话默认模型（单选）：空串 = 跟随 omp 默认 */
    setActiveSelector(selector: string) {
      this.activeSelector = selector.trim()
    },

    /**
     * 记录一次用户主动的模型选择（选择器顶部「常用模型」按次数 + 最近使用排序）。
     * 键按 provider 大小写归一，同一模型不会因为两条清单写法不同而分成两份。
     * 只留 20 条：选择器只展示前 3，被删供应商的旧条目不该一直占着 localStorage。
     */
    noteModelChoice(selector: string) {
      const key = normalizeModelSelector(selector)
      if (!key) return
      const next = {
        ...this.modelChoiceStats,
        [key]: { count: (this.modelChoiceStats[key]?.count ?? 0) + 1, lastAt: Date.now() },
      }
      const entries = Object.entries(next)
      this.modelChoiceStats =
        entries.length <= MODEL_CHOICE_STATS_LIMIT
          ? next
          : Object.fromEntries(
              entries
                .sort((a, b) => b[1].count - a[1].count || b[1].lastAt - a[1].lastAt)
                .slice(0, MODEL_CHOICE_STATS_LIMIT),
            )
    },

    /** 默认配额供应商（空串 = 恢复自动：跟随默认模型的供应商，再退回第一个有数据的源） */
    setDefaultQuotaProvider(providerId: string) {
      this.defaultQuotaProvider = providerId.trim()
    },

    /**
     * 配额展示口径（已用 / 剩余）。
     * 落盘后立即向托盘广播一次：托盘文案由 Rust 侧渲染，不广播就要等下一轮配额查询才改口。
     */
    setQuotaDisplayMode(mode: QuotaDisplayMode) {
      this.quotaDisplayMode = mode === 'remaining' ? 'remaining' : 'used'
      void import('@/stores/modules/quota')
        .then(({ useQuotaStore }) => useQuotaStore().broadcast())
        .catch(() => undefined)
    },

    toggleSidebar(collapsed?: boolean) {
      this.sidebarCollapsed = collapsed ?? !this.sidebarCollapsed
    },

    setSidebarWidth(width: number) {
      this.sidebarWidth = Math.min(
        WORKBENCH_SIDEBAR_MAX_WIDTH,
        Math.max(WORKBENCH_SIDEBAR_MIN_WIDTH, Math.round(width)),
      )
    },

    /** 「今日用量」主题（设置 → 外观）；未知值回落紧凑档 */
    setUsageWidgetTheme(theme: UsageWidgetTheme) {
      this.usageWidgetTheme = theme === 'classic' ? 'classic' : 'compact'
    },

    /** 更新模型档案（元数据），缺失字段用默认值补齐 */
    setModelProfile(selector: string, patch: Partial<ModelProfile> & { modelId?: string }) {
      const key = selector.trim()
      if (!key) return
      const current = this.modelProfiles[key] ?? {
        modelId: key.includes('/') ? key.slice(key.indexOf('/') + 1) : key,
        contextWindow: 0,
        maxTokens: 0,
        reasoning: false,
        images: false,
        tools: true,
      }
      this.modelProfiles[key] = { ...current, ...patch }
    },
  },
  persist: {
    ...piniaPersistConfig('ompdesktop-settings'),
    serializer: {
      serialize: serializeSettingsForPersist,
      deserialize: JSON.parse,
    },
  },
})
