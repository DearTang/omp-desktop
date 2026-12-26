/**
 * OMP RPC 协议与桌面域类型。
 *
 * 协议参考 omp 官方文档 docs/rpc.md（NDJSON over stdio）：
 * stdin 命令帧 `{ id, type, ...payload }`，stdout 事件帧 `{ type, ...payload }`，
 * 命令响应帧 `{ type: 'response', id, ok, command, payload?|error? }`。
 */

import type { OmpInstallChannel, OmpPlatform } from '@/config/ompInstall'

/** 命令响应帧 */
export interface RpcResponseFrame {
  type: 'response'
  id: string
  ok: boolean
  command?: string
  payload?: Record<string, unknown>
  error?: string
}

/**
 * Windows Terminal PowerShell profile 的字体配置（Rust read_windows_terminal_font）。
 * 读不到任何内容（无 WT / JSON 损坏 / 字体字段缺失）时返回 null。
 */
export interface WindowsTerminalFont {
  face: string
  size: number
  /** 命中的 profile 名，用于设置面板展示「已检测到 PowerShell 字体：{source}」 */
  source: string
}

/**
 * omp 对模型思考强度的描述（Model.thinking，`get_available_models` 逐模型上报）。
 * 这是**思考强度的权威来源**：`efforts` 就是该模型真正接受的等级清单，
 * 靠模型名正则猜家族（旧做法）会在新模型上猜错。
 */
export interface OmpThinkingSpec {
  /**
   * 思考控制方式：`effort`（reasoning_effort 类参数）/ `budget`（token 预算）/
   * `anthropic-adaptive` / `anthropic-budget-effort` / `google-level` 等。
   * 桌面端只做展示，实际请求形态由 omp 决定。
   */
  mode?: string
  /** 该模型接受的思考等级（omp 自己的等级表顺序，不含 off） */
  efforts?: string[]
  /** omp 认为的模型默认等级（如 glm-5.3 家族为 max） */
  defaultLevel?: string
  /** 必须显式给出 effort（否则 omp 会让模型自己决定） */
  requiresEffort?: boolean
  /** 等级 → 底层参数值映射（如 minimax 的 low/medium/high → adaptive） */
  effortMap?: Record<string, string>
  /** 等级 → 实际请求模型 id 映射（变体模型：不同等级路由到不同模型） */
  effortRouting?: Record<string, string>
  /** off 时抑制思考参数下发 */
  suppressWhenOff?: boolean
}

/** omp 模型信息（get_available_models → models[]） */
export interface OmpModelInfo {
  id: string
  provider?: string
  name?: string
  contextWindow?: number
  maxTokens?: number
  reasoning?: boolean
  /** 线协议（Model.api）：openai-completions / anthropic-messages …，极速模式支持判定用 */
  api?: string
  /** 身份归一类（Model.identity.class）：openai / anthropic / gemini */
  identityClass?: string
  /**
   * 接受的输入模态（Model.input，如 `['text']` / `['text','image']`）。
   * **能力标签的唯一来源**：omp 逐模型上报。刻意不按模型名猜——名字带 v 的未必支持图片，
   * 报告里 22 个模型恰好 4 个带 image，猜必错。缺失时按纯文本处理（不显示标签）。
   */
  input?: string[]
  /** 思考强度描述；模型不支持思考时为 undefined */
  thinking?: OmpThinkingSpec
}

/** 上下文窗口占用（get_state.contextUsage / get_session_stats.contextUsage） */
export interface OmpContextUsage {
  tokens?: number
  contextWindow?: number
  percent?: number
}

/**
 * 多模态图片入参（RPC prompt / steer / follow_up / abort_and_prompt 的 images 项）。
 * 字段取自 omp pi-ai 的 ImageContent：data 为纯 base64（不含 data: 前缀）。
 */
export interface OmpImageContent {
  type: 'image'
  data: string
  mimeType: string
}

/** omp 可用斜杠命令（available_commands_update / get_available_commands） */
export interface OmpSlashCommand {
  /** 命令名（omp 上报不带前导 `/`，如 `model`） */
  name: string
  /** 别名（同样不带前导 `/`） */
  aliases: string[]
  description: string
  /** 参数提示（input.hint），如 `<on|off|status>` */
  hint: string
  /** 子命令名清单 */
  subcommands: string[]
  /** 来源：builtin / skill / extension / custom / mcp_prompt / file */
  source: string
}

/** omp 状态快照（get_state → state） */
export interface OmpAgentSnapshot {
  model?: string
  thinkingLevel?: string
  isStreaming?: boolean
  sessionId?: string
  sessionName?: string
  sessionFile?: string
  fastMode?: boolean
  /** 引擎判定当前模型是否支持极速模式（19.8.3+；缺键 = 老版本，前端回落启发式） */
  fastModeSupported?: boolean
  /** 引擎判定语音听写当前是否可用（19.8.3+；缺键 = 老版本未上报） */
  dictationAvailable?: boolean
  /** 循环模式（19.8.7+；缺键 = 老版本，null = 未开启） */
  loop?: OmpLoopState | null
  steeringMode?: string
  followUpMode?: string
  tokensPerSecond?: number
  messageCount?: number
  queuedMessageCount?: number
  contextUsage?: OmpContextUsage
  /** 系统提示词分段（第 1 段为主体，含 <skills> 区块；其余为项目上下文） */
  systemPrompt?: string[]
  /** 当前会话注册的全部工具定义（含 MCP 工具，名称以 mcp__ 前缀标识） */
  dumpTools?: Array<{ name?: string; description?: string; parameters?: unknown }>
}

/** 本会话累计 token 用量（get_session_stats → tokens） */
export interface OmpSessionTokens {
  input?: number
  output?: number
  reasoning?: number
  cacheRead?: number
  cacheWrite?: number
  total?: number
}

/** 会话统计（get_session_stats → data，omp 侧 `/session` 命令同源） */
export interface OmpSessionStats {
  sessionId?: string
  sessionFile?: string
  userMessages?: number
  assistantMessages?: number
  toolCalls?: number
  toolResults?: number
  totalMessages?: number
  tokens?: OmpSessionTokens
  cost?: number
  contextUsage?: OmpContextUsage
}

/** ask 请求的一个选项（label 是应答时的身份标识，不能用 index） */
export interface OmpAskOption {
  label: string
  description?: string
}

/** ask 请求中的一个问题 */
export interface OmpAskQuestion {
  id: string
  question: string
  /** 短标题（可选） */
  header?: string
  options: OmpAskOption[]
  /** 多选（true）还是单选（false） */
  multi: boolean
  /** 推荐选项在 options 里的下标（omp 给的倾向，可选） */
  recommended?: number
}

/** extension_ui_request 需要宿主回应答 */
export interface OmpUiRequest {
  id: string
  kind: 'select' | 'confirm' | 'input' | 'editor' | 'notify' | 'open_url' | 'ask' | 'form' | 'unknown'
  title: string
  message: string
  options: Array<{ label: string; value: string; description?: string }>
  /**
   * select 的初始焦点下标（omp 的 `initialIndex`，18.20.0+）。
   *
   * 调用方建议「先看哪一项」时携带（如审批框默认落在允许项上）。宿主据此定
   * 初始键盘高亮；缺省时按 0 处理——不接的宿主只是焦点位置与 omp 的倾向不一致，
   * 不影响作答正确性。
   */
  initialIndex?: number
  url?: string
  /**
   * 输入类请求要求掩码（omp 18.13.2+ 的 `ctx.ui.input({ secret: true })`）。
   *
   * 只对 kind === 'input' 有意义：扩展让用户输入令牌 / 密码时，omp 在帧上带
   * `secret: true`，宿主应按密码框渲染，避免明文回显与截屏泄露。
   */
  secret?: boolean
  /**
   * ask 请求携带的问题清单（仅 kind === 'ask' 时非空）。
   *
   * 与 options 的区别：options 是「一个问题的一组选项」，questions 是「一次 ask 工具
   * 调用里的全部问题」——omp 把多个问题打包成一次请求，宿主一次答完（见 set_ask_dialog）。
   */
  questions?: OmpAskQuestion[]
  /**
   * harness ask 的多选形态标记（omp 18.22+ 逐题转 select 时携带）。
   *
   * `selectionMarker === 'checkbox'` 表示这是多选：options 里的项是勾选目标，
   * 勾选状态由 `checkedIndices` 表达（omp 每收一次勾选应答就重发一帧新
   * checkedIndices 的 select），options 末尾的收卷行是收卷动作（omp 18 是
   * "Next →"、19.0 起是带 ANSI 主题前缀的 "Done selecting"，识别见
   * UiRequestDialog 的 isDoneRow），"Chat about this" 是转闲聊。不解析这些
   * 字段的宿主会把多选渲染成「点一项即交卷」的单选——多选答案全丢。
   */
  selectionMarker?: string
  /** 多选形态下已勾选项的下标（对 options 数组） */
  checkedIndices?: number[]
  /** 可勾选项数（不含 Other / Next / Chat 等协议项） */
  markableCount?: number
  /**
   * 显式权限审批标记（omp 19.5.1+ RPC `select` 帧的 `approval: true`）。
   * 老版本缺省时，UiRequestDialog 仍以正文 `Allow tool:` 行兜底识别。
   */
  approval?: boolean
  /**
   * form 请求（omp 19.1.0+ 的 ask 工具 / ui.formDialog）携带的解析结果。
   *
   * 只在 kind === 'form' 时非空；DOMParser 不可用的环境退化为空分区 +
   * 原 html（`formHtml` 仍有值，弹窗按降级文案处理）。
   * `deck` 是 omp 19.7+ `<booldeck>` 的卡片形态（与 sections 互斥：只有卡片没有控件）。
   */
  form?: { sections: OmpFormSection[]; deck?: OmpFormDeck }
  /** form 请求的原始 HTML（解析来源；调试与降级渲染兜底） */
  formHtml?: string
  /**
   * 收到该请求的时刻（epoch ms）。
   * 存在的唯一理由是给「待应答」加存活上界：请求只有被用户作答（respondUi）才会移出
   * 队列，而用户可能整晚不回来。没有这个时间戳，陈旧请求会让 isSessionBusy 永远为真，
   * 连带把空闲自动压缩与超时退出一起废掉。
   */
  requestedAt: number
}

/** 一条 ask 答案（answers[] 的元素；selectedOptions 是选中项的 label 原文） */
export interface OmpAskAnswer {
  id: string
  selectedOptions: string[]
  customInput?: string
}

/**
 * HTML 表单里的一个控件（omp 19.1.0 起 ask 工具 / `ui.formDialog` 的载荷）。
 *
 * 帧只有 `{ method:'form', html }`：模型自己写 `<form>`，桌面端解析成结构化
 * 字段后自行渲染。应答 `{ data }` 以控件 `name` 为键——字段名对不上 omp 会
 * 整份拒绝（`Form dialog data carries unknown field`），所以 `name` 是身份。
 */
export interface OmpFormOption {
  /** 选项显示文本（label 元素的文字内容） */
  label: string
  /** 提交值：`<option value>` / `<input value>`，缺省时与 label 相同 */
  value: string
  /** 该选项在 HTML 里带 checked/selected：omp 的「模型推荐答案」 */
  checked: boolean
  disabled: boolean
}

export interface OmpFormField {
  /** 控件 name（应答 data 的键；无 name 的控件不上屏） */
  name: string
  /** 展示名：包住它的 label 文字，缺省时由 name 兜底 */
  label: string
  /** 控件类别：choice = radio/checkbox/select，text = 其余输入 */
  kind: 'choice' | 'text'
  /** choice 是否多选（checkbox / select multiple） */
  multi: boolean
  /** text 是否多行（textarea） */
  multiline: boolean
  /** number/range 控件：提交数字而不是字符串 */
  numeric: boolean
  /** choice 的选项表（radio 一组共享同一个 name） */
  options: OmpFormOption[]
  /**
   * 这组选项是否接受「Other」自由回答：radio/checkbox 组、选项数 ≥ 2、且没有
   * 以 Other 开头的选项（与 omp `parseHtmlForm` 的 `ChoiceField.other` 同规则）。
   * 提交时一个不匹配任何选项 value 的字符串即被 omp 当成 Other 文本；select
   * 控件不支持。
   */
  other: boolean
  /** text 的初值（value 属性 / textarea 内容） */
  value: string
  placeholder: string
  required: boolean
}

/** 表单里的一张图片（`<img src>`）：http(s)、data: 或本地路径 */
export interface OmpFormMediaImage {
  kind: 'img'
  /** 原始 src（已去空白）；协议判定在渲染层做 */
  src: string
  /** alt 文字（可为空） */
  alt: string
}

/** 表单里的内联 `<svg>`：outerHTML 原样交给渲染层净化 */
export interface OmpFormMediaSvg {
  kind: 'svg'
  markup: string
}

export type OmpFormMedia = OmpFormMediaImage | OmpFormMediaSvg

/** 表单的一个分区（`<fieldset><legend>` 或顶层无标题区） */
export interface OmpFormSection {
  title: string
  fields: OmpFormField[]
  /** 该分区里的插图（omp 的 ask 表单支持 `<img>` 与内联 `<svg>`），按出现顺序 */
  media: OmpFormMedia[]
}

/**
 * `<booldeck>` 的一张快速确认卡片（omp 19.7+ 的 ask 表单）。
 *
 * 整份表单只有卡片（与普通控件互斥）：选 yes 提交 `true`、选 no 提交 `false`、
 * 跳过不出现在 `data`；卡片 name 是应答键，空 name 的卡片只展示不提交。
 */
export interface OmpFormDeckCard {
  name: string
  /** 卡片正文（块级元素与换行压成的纯文本） */
  text: string
  /** 卡片插图（`<img>` 与内联 `<svg>`） */
  media: OmpFormMedia[]
  /** 选「是」的按钮文案（card 属性 → deck 属性 → omp 默认 "Yes"） */
  yes: string
  /** 选「否」的按钮文案 */
  no: string
}

/** `<booldeck>` 卡片列表（按出现顺序合并多个 deck） */
export interface OmpFormDeck {
  cards: OmpFormDeckCard[]
}

/** 目标生命周期状态（omp GoalStatus） */
export type OmpGoalStatus = 'active' | 'paused' | 'budget-limited' | 'complete' | 'dropped' | 'unknown'

/**
 * 一个被跟踪的目标（omp Goal）。
 *
 * `timeUsedSeconds` 是**墙钟时长**（自创建起累计，空闲也在走），不是实际工作时长——
 * 实测暂停期间照样累加，所以 UI 文案不要写成「已用工作时长」。
 */
export interface OmpGoal {
  id: string
  objective: string
  status: OmpGoalStatus
  /** token 预算（未设则 undefined） */
  tokenBudget?: number
  tokensUsed: number
  /** 自创建起的墙钟秒数（含空闲） */
  timeUsedSeconds: number
  createdAt: number
  updatedAt: number
}

/**
 * 目标模式状态（get_state.goal / goal_updated.state）。
 *
 * 注意 `enabled` 与 `mode` 的分工（实测）：暂停时 `enabled=false` 但 `mode` 仍是 `'active'`，
 * 所以判断「是否暂停」要看 `enabled`，`mode` 只用来识别 `'exiting'`（完成目标后的收尾中）。
 */
export interface OmpGoalState {
  enabled: boolean
  mode: 'active' | 'exiting'
  goal: OmpGoal | null
}

/** /loop 的次数上限（omp LoopIterationsLimit） */
export interface OmpLoopIterationsLimit {
  kind: 'iterations'
  initial: number
  remaining: number
}

/** /loop 的时长上限；deadlineMs 是 epoch 毫秒 */
export interface OmpLoopDurationLimit {
  kind: 'duration'
  durationMs: number
  deadlineMs: number
}

export type OmpLoopLimit = OmpLoopIterationsLimit | OmpLoopDurationLimit

/** --while / --until 条件：until=true 表示命令失败才继续，否则成功才继续 */
export interface OmpLoopCondition {
  command: string
  until: boolean
}

/**
 * 循环模式状态（get_state.loop / loop_updated 帧）。
 *
 * waiting = 已开启等第一条 prompt；running = 本轮跑完会自动重发；
 * paused = 宿主 abort 后暂停，下一条宿主 prompt 继续。
 */
export interface OmpLoopState {
  state: 'waiting' | 'running' | 'paused'
  limit?: OmpLoopLimit
  condition?: OmpLoopCondition
}

/** 登录捕获档案：某个供应商的登录页地址与 token 取回字段设置 */
export interface LoginCaptureProfile {
  /** 供应商标识（与配额源 providerId 对应） */
  providerId: string
  /** 显示名 */
  label: string
  /** 登录页地址（登录窗口直接加载） */
  loginUrl: string
  /** 期望的 token 字段名（localStorage key 或 cookie 名，支持「前缀*」通配） */
  tokenKeys: string[]
  /** 未配置字段名时是否用通用探测兜底（三段式 JWT / Bearer） */
  detectJwt: boolean
  /** 通用探测的最小长度 */
  minLength: number
  /** 登录窗口标题 */
  windowTitle: string
}

/** OAuth 登录通道（get_login_providers：订阅型 Provider 的浏览器授权登录） */
export interface OmpLoginProvider {
  id: string
  name: string
  /** 本机是否可用（依赖已装 / 环境就绪） */
  available: boolean
  /** 是否已登录（凭据已存 omp agent.db） */
  authenticated: boolean
}

/**
 * 可登出的已存凭据（get_logout_accounts / logout）。
 *
 * 同一 provider 可能存有多份凭据（如 API key 与 OAuth 各一条），故登出的粒度是
 * credentialId 而非 providerId；`active` 标记会话当前可能正在使用的那条。
 */
export interface OmpLogoutAccount {
  credentialId: number
  provider: string
  /** 展示名 */
  label: string
  /** 补充说明（掩码后的 key、账号邮箱等，由 omp 提供） */
  detail: string
  type: 'api_key' | 'oauth'
  /** 会话当前可能正在使用（active 的排前面、删除时给更强提示） */
  active: boolean
}

/** 上下文文件条目（AGENTS.md / RULES.md / SYSTEM.md / APPEND_SYSTEM.md × 用户/项目作用域） */
export interface OmpContextFile {
  /** agents | rules | system | appendSystem */
  kind: 'agents' | 'evolved' | 'rules' | 'system' | 'appendSystem'
  /** user | project */
  scope: 'user' | 'project'
  /** 是否已存在（未创建的条目保存时新建） */
  exists: boolean
  /** 文件存在但读取失败（权限/占用）：内容不可信，编辑禁用防误覆盖 */
  readable: boolean
  /** 实际生效的文件绝对路径（无工作区的项目级占位为空串） */
  path: string
  /** 磁盘内容指纹：保存时回传，与磁盘不一致即拒绝（防后台演化覆盖编辑器草稿） */
  revision: string
  content: string
}

/** 上下文文件的一份可回滚备份（秒级快照） */
export interface ContextBackupEntry {
  /** 备份文件名（回滚时原样传回） */
  name: string
  /** 毫秒时间戳（从文件名解析） */
  createdAt: number
  bytes: number
}

/** 自定义供应商下的模型（omp models.yml providers.<id>.models[]） */
export interface OmpCustomModel {
  id: string
  /** 别名（UI 优先用 alias 展示；缺省与 id 相同，老配置兼容：alias 为空时由前端/Rust 兜底为 id） */
  alias: string
  name: string
  contextWindow: number
  maxTokens: number
  reasoning: boolean
  /** 思考强度元数据（mode/efforts/defaultLevel…），形状随 omp 版本演进，原样透传 */
  thinking?: Record<string, unknown> | null
  /** 输入模态：text / image */
  input: string[]
  supportsTools: boolean
  /**
   * 模型级线协议覆盖（`models[].api`）。
   *
   * provider 级 `api` 只能是对话协议；生图 / 语音 / 向量模型靠这个字段把单条模型
   * 改成非对话协议（如 `openrouter-images`）。空 = 跟随供应商。
   */
  api?: string
}

/** 自定义供应商（omp models.yml providers.<id>） */
export interface OmpCustomProvider {
  id: string
  /** 别名（同上：缺省 = id，老配置兼容） */
  alias: string
  baseUrl: string
  apiKey: string
  /** 线协议：openai-completions / anthropic-messages … */
  api: string
  /** apiKey 注入 Authorization: Bearer */
  authHeader: boolean
  /** 附加请求头（原样并入每个请求）；「ZCode 同款通道」开关写入，空则不落盘 */
  headers?: Record<string, string>
  /**
   * omp 鉴权模式：`apiKey` / `none` / `oauth`。缺省时 omp 对 `anthropic-messages`
   * 会**强制 OAuth 形态**（加 `?beta=true`、Claude Code 头、工具名前缀）——
   * MiniMax Code 通道必须显式写 `none`（keyless，鉴权由本地转发器代劳），
   * 否则请求形状被改坏。
   */
  auth?: string
  models: OmpCustomModel[]
}

/** 「拉取模型」结果（Rust list_provider_models） */
export interface ProviderModelsResult {
  ok: boolean
  message: string
  /** 去重排序后的模型 id 清单 */
  models: string[]
  /**
   * 其中属于生图端点的模型 id（OpenRouter 的 `/images/models` 补充而来）。
   * 这些模型不在 `/models` 里，导入时直接按生图协议落 `api`。
   */
  imageModels?: string[]
}

/** models.yml 读取结果（Rust read_models_config） */
export interface OmpModelsConfig {
  path: string
  providers: OmpCustomProvider[]
}

/** 从其它工具配置文件识别出的供应商候选（Rust import_provider_config） */
export interface ImportedProviderInfo {
  id: string
  baseUrl: string
  apiKey: string
  models: string[]
}

/**
 * 网络代理配置（Rust proxy_settings_get/set，落应用私有配置目录 `network-proxy.json`）。
 *
 * 拆成结构化字段而不是一个 URL 串：设置页要分别编辑协议 / 地址 / 端口 / 账号 / 密码，
 * 让用户在 URL 里手拼 `user:pass@` 既容易写错（特殊字符要转义），也无法把密码框
 * 做成掩码输入。凭据因此**不进 localStorage**（与 apiKey 同一处理）。
 */
export interface ProxySettings {
  enabled: boolean
  /** http | https | socks5 | socks5h（https = 到代理本身走 TLS） */
  scheme: string
  host: string
  port: number
  username: string
  password: string
}

/** 遥测本地状态。installationId 作为随机去重标识随事件体经 TLS 上报，不含用户名或硬件序列号。 */
export interface TelemetryStatus {
  enabled: boolean
  /** 首次说明尚未确认；旧状态缺字段也按 true 处理。 */
  consentRequired: boolean
  configured: boolean
  locked: boolean
  /** 放行的测试版本强制开启遥测且不可关闭。 */
  mandatory?: boolean
  installationId: string
  pending: number
  lastSentAt: number
  lastError: string
}

export type TelemetryErrorCode =
  | 'UNCLASSIFIED' | 'IPC' | 'NETWORK' | 'RENDER' | 'RESOURCE' | 'CSP' | 'VUE'
  | 'UPDATE' | 'TELEMETRY_TRANSPORT' | 'TELEMETRY_HTTP' | 'TELEMETRY_RESPONSE' | 'TELEMETRY_STATE'
export type TelemetryErrorScope = 'app' | 'window' | 'logger' | 'app_update' | 'telemetry' | 'ipc' | 'ui' | 'unknown'
export type TelemetryErrorStage = 'startup' | 'runtime' | 'update' | 'flush' | 'ipc' | 'render'
export type TelemetryErrorReason =
  | 'not_found' | 'timeout' | 'network' | 'tls' | 'auth' | 'permission' | 'missing_config'
  | 'parse' | 'io' | 'process' | 'rate_limited' | 'server_error' | 'invalid_input'
  | 'type_error' | 'reference_error' | 'dom_error' | 'aborted' | 'panic' | 'unclean_exit' | 'unknown'
  | 'resource_load'
export type TelemetryErrorType =
  | 'TypeError' | 'ReferenceError' | 'SyntaxError' | 'RangeError'
  | 'DOMException' | 'AbortError' | 'Error' | 'unknown'
export type TelemetryWindowLabel =
  | 'main' | 'float-panel' | 'float-ball' | 'desktop-pet' | 'desktop-activity' | 'desktop-notice' | 'unknown'
export type TelemetryResourceKind =
  | 'img' | 'script' | 'link' | 'font' | 'style' | 'media' | 'other' | 'unknown'
export type TelemetryResourceScheme =
  | 'bundled' | 'http' | 'https' | 'file' | 'data' | 'blob' | 'tauri' | 'other' | 'unknown'
export type TelemetryErrorDetail =
  | 'quota_auth' | 'quota_config' | 'quota_network' | 'quota_subscription' | 'quota_response' | 'quota_timeout'
  | 'git_invalid_path' | 'git_not_repository' | 'git_worktree_missing' | 'git_timeout'
  | 'git_locked' | 'git_hook_failed' | 'git_command_failed'
  | 'file_probe_docs' | 'file_missing_directory' | 'file_missing_file' | 'file_outside_root'
  | 'resource_markdown_local' | 'resource_markdown_remote' | 'resource_attachment'
  | 'resource_wallpaper' | 'resource_ui' | 'resource_other' | 'other'

/** 只传封闭分类与脱敏静态坐标，不传 message、stack、路径或 URL。 */
export interface TelemetryErrorInput {
  code: TelemetryErrorCode
  scope: TelemetryErrorScope
  stage: TelemetryErrorStage
  action?: string
  reason?: TelemetryErrorReason
  location?: string
  httpStatus?: number
  retryable?: boolean
  operation?: string
  errorType?: TelemetryErrorType
  errorCode?: string
  windowLabel?: TelemetryWindowLabel
  resourceKind?: TelemetryResourceKind
  resourceScheme?: TelemetryResourceScheme
  detail?: TelemetryErrorDetail
}

/** 代理连通性测试结果（Rust proxy_test_connection） */
export interface ProxyTestResult {
  ok: boolean
  latencyMs: number
  message: string
}

/** 日志设置（Rust 为唯一来源，落盘在 app_data/logging.json） */
export interface LogSettings {  /** 生效中的保留天数 */
  retentionDays: number
  /** 允许调的区间下界 / 上界，设置页据此裁剪可选值 */
  minRetentionDays: number
  maxRetentionDays: number
}

/** 本地诊断包导出结果；仅写入本机，由用户自行附到 Issue。 */
export interface LogExportResult {
  ok: boolean
  path: string
  files: number
  error: string
}

/** 诊断包预览中的一条已脱敏 WARN/ERROR。 */
export interface DiagnosticsLogEntry {
  id: number
  timestamp: string
  level: string
  source: string
  text: string
}

/** 诊断包预览；导出时重新读取本地数据，不使用前端传入的内容。 */
export interface DiagnosticsPreview {
  version: string
  buildId: string
  platform: string
  eventsSummary: Record<string, unknown>
  health: Record<string, unknown>
  logs: DiagnosticsLogEntry[]
  truncated: boolean
  since: string
}

/** 日志尾部（反馈弹窗「复制日志」用） */
export interface LogTail {
  text: string
  /** true = 还有更早的日志没取回来，贴出去的只是最近一段 */
  truncated: boolean
  retentionDays: number
}

/** omp models --json 单条模型元数据（上下文长度/类型/最大输出的自动来源） */
export interface OmpCatalogModel {
  provider: string
  /**
   * 目录类型：`chat` / `image` / `tts` / `stt` / `embedding` / `rerank` / `search` / `tiny` …
   *
   * 由模型级 `api` 决定（`openrouter-images` → image）。**会话选择器只认 chat**：
   * 生图 / 语音模型混进模型选择器会被当成对话模型发请求。
   * 老版本 omp 不带该字段，Rust 侧已兜底为 `chat`。
   */
  kind?: string
  id: string
  selector: string
  name: string
  contextWindow: number
  maxTokens: number
  reasoning: boolean
  input: string[]
  /**
   * 该模型接受的思考等级。**形态随通道而异**：CLI `models --json` 是裸数组
   * `["low","high","max"]`，RPC 是对象 `{mode, efforts, …}`；
   * 统一交给 `parseThinkingSpec`（services/omp/transcript.ts）归一。
   */
  thinking?: unknown
}

/**
 * 单条模型的元数据查询结果（OpenRouter 目录模糊匹配）。
 * 未命中的字段为 undefined，调用方回落到自己的默认值。
 */
export interface ModelMetadataEntry {
  /** 是否在目录里匹配到该模型（matched=false 时其余字段均缺失） */
  matched: boolean
  contextLength?: number
  outputLength?: number
  images?: boolean
  reasoning?: boolean
  /** 输出模态；含 `image` 表示能生图（不是「能看图」） */
  outputModalities?: string[]
}

/** lookup_model_metadata 结果：fetched=false 表示目录尚未就绪（按默认值处理即可） */
export interface ModelMetadataResult {
  fetched: boolean
  /** 目录落盘时间（ms epoch），0 = 从未拉取 */
  savedAt: number
  models: Array<[string, ModelMetadataEntry]>
}

/** OpenRouter 目录状态（设置页展示「上次更新 / 收录条数」） */
export interface OpenRouterCatalogStatus {
  fetched: boolean
  savedAt: number
  count: number
  /** 距上次拉取已超过 TTL（前端可提示「可刷新」） */
  stale: boolean
}

/* ---------- 通用配额协议（与 src-tauri/src/quota/ 一一对应） ---------- */

/** 数值语义：占比 / 积分 / 金额 / 次数 */
export type QuotaMetricKind = 'percent' | 'credits' | 'amount' | 'count'
/** 时间窗：决定「刷新时间」的语义与展示顺序 */
export type QuotaWindow = 'fiveHour' | 'week' | 'month' | 'none'

/**
 * 一档配额。`usedPercent` 是**唯一真源**：环、百分比文案、颜色阈值都只读它，
 * 绝对量（次数/金额/积分）由 Rust 侧归一化时推导好。
 */
export interface QuotaMetric {
  /** 快照内唯一；内置适配器固定 fiveHour / week / month / balance */
  key: string
  kind: QuotaMetricKind
  window: QuotaWindow
  /** 空串 = 按 kind+window 走 i18n 推导 */
  label: string
  /** percent 恒 '%'；其余由供应商给（USD / CNY / 积分 / 次） */
  unit: string
  usedPercent: number | null
  used: number | null
  total: number | null
  remaining: number | null
  /** 本档刷新/重置时刻（RFC3339 UTC）；空串 = 供应商未给 */
  resetsAt: string
}

export interface QuotaSnapshot {
  /** models.yml 里的 provider id（omp 内置目录的也用它自己的 id） */
  providerId: string
  providerName: string
  planName: string
  /** 查询实际打到的 API 根地址；按它识别 Coding Plan 端点（可重置额度只在它上面有）。
   *  可选：旧版本广播出去的快照没有这个字段 */
  baseUrl?: string
  /** 脱敏账号标识（JWT email / userId） */
  accountLabel: string
  metrics: QuotaMetric[]
  /** **补充指标**：参考性的其他用量档（智谱的月度工具调用、中转站的周用量等）。
   *
   * 与 `metrics` 分开，因为三处消费方语义不同：悬浮球只画占比环、托盘 tooltip
   * 只取前 3 档、自动切换按「主配额打满」触发——都不该被参考档影响。
   * 补充指标只进悬浮面板与托盘子菜单。形状与 QuotaMetric 完全一致。
   * 可选：旧版本广播出去的快照没有这个字段 */
  supplements?: QuotaMetric[]
  /** 本次查询时刻（RFC3339 UTC） */
  fetchedAt: string
  /** 查询失败原因（成功时为空串）。查询失败的源也会出现在载荷里，
   *  带空 metrics + 这段文案——否则界面既看不到这家、也拿不到原因。
   *  可选：旧版本广播出去的快照没有这个字段 */
  error?: string
  /** **账号档案**（登录抓取的凭据档案 id）：账号级资源（重置券 / 积分 /
   *  订阅额度）按它取登录态。可选：旧版本快照没有这个字段 */
  accountProfile?: string
  /** **登录页模板档案** id：派生该账号的登录捕获档案时用它（登录页与取回字段
   *  跟模板一样，只有账号不同）。空串 = 该线没有登录档案。
   *  可选：旧版本广播出去的快照没有这个字段 */
  captureTemplate?: string
}

/**
 * 一个可放进请求模板的变量（「变量」弹窗一行）。
 *
 * 目的是让用户能核对「我写的 `{{apiKey}}` 到底渲染成了什么」：凭据散落在
 * models.yml / 应用私有配置 / 登录抓取目录里，界面上原本看不到任何字面值。
 */
export interface QuotaScriptVar {
  /** 不含花括号：`baseUrl` / `apiKey` / `token` / `providerId` / extraVars 名 */
  name: string
  /** 渲染进请求时的真实值（凭据为明文，前端默认打码） */
  value: string
  /** builtin | credential | extra */
  origin: string
  /** 是否凭据类：默认掩码，点眼睛才显示 */
  secret: boolean
  /** 空 = 可用；非空 = 用不了的原因（如登录 token 尚未捕获） */
  note: string
}

/** 渲染后的一个请求：声明块里每行一份，单请求模式只有一条。 */
export interface QuotaRequestPreview {
  /** 声明块里的 name；单请求模式为空串 */
  name: string
  method: string
  /** 渲染后的完整 URL */
  url: string
  /** 渲染后的请求头（值含凭据，前端默认打码 Authorization） */
  headers: Record<string, string>
  body: string
  /** 预览不合法时的原因（凭据进了 URL / 没填地址 / 声明块解析失败） */
  error: string
}

/** 「变量」弹窗的全部内容（Rust 命令 `quota_script_vars`）。 */
export interface QuotaScriptVars {
  vars: QuotaScriptVar[]
  requests: QuotaRequestPreview[]
  /** 当前生效的脚本是默认脚本（false）还是用户自定义（true） */
  customScript: boolean
}

/** 脚本执行失败的结构化原因：除文案外带上出错行列，供编辑器定位。 */
export interface QuotaScriptError {
  message: string
  /** 1 起算；null = 该错误没有可指的行（如缺 extract、返回形状不对） */
  line: number | null
  column: number | null
}

/** 试查询的完整结果：快照 + 脚本调试信息（Rust 命令 `quota_query_test`）。 */
export interface QuotaQueryTrace {
  snapshot: QuotaSnapshot
  /** 传给脚本的 `response` 原文（多接口时是合并后的对象）；null = 未请求 */
  response: unknown
  /** 脚本里 `console.log` / `consoleLog` 的输出 */
  logs: string[]
  /** 脚本失败时的结构化原因（成功为 null） */
  scriptError: QuotaScriptError | null
  /** 渲染后的请求预览；未请求 trace 时为空数组 */
  requests: QuotaRequestPreview[]
}

/**
 * 一条线该用哪个登录档案（Rust 侧 `quota_login_profile` 算出）。
 *
 * 规则只有 Rust 侧一份实现：前端自己算必然与它漂移（按 A 登录、按 B 取数，
 * 登录成功却仍说未登录）。
 */
export interface QuotaLoginProfile {
  /** 这条源绑定的账号档案 id（取凭据用） */
  profile: string
  /** 登录页模板档案 id（派生捕获档案用；空串 = 该线没有登录档案） */
  template: string
}

/** 点路径候选：按顺序取第一个能解析成数字的值，再乘 scale */
export interface QuotaPathSpec {
  paths: string[]
  scale?: number
}

export interface QuotaMetricSpec {
  key: string
  kind: string
  window: string
  label: string
  unit: string
  usedPercent: QuotaPathSpec
  used: QuotaPathSpec
  total: QuotaPathSpec
  remaining: QuotaPathSpec
  resetsAt: QuotaPathSpec
}

/** 声明式查询请求（Rust 侧只做点路径取值，不执行脚本） */
export interface QuotaRequestSpec {
  method: string
  url: string
  headers: Record<string, string>
  /** bearer | raw | none；仅在 headers 没显式写 Authorization 时生效 */
  authHeader: string
  body: string
  timeoutSec: number
  planName: string[]
  accountLabel: string[]
  metrics: QuotaMetricSpec[]
  /** **补充指标**的字段映射，与 `metrics` 同一套 `QuotaMetricSpec` 形状。
   *
   * 分开存而不是让用户在 `metrics` 里自己标：补充指标不参与耗尽判定、
   * 不上悬浮球、不进托盘 tooltip，混在一起就得让每个消费方都多判一次。
   * 可选：旧版本配置文件没有这个字段 */
  supplements?: QuotaMetricSpec[]
}

/** 单个供应商的配额查询配置（落应用私有配置目录，凭据不进 localStorage） */
export interface QuotaSource {
  providerId: string
  providerName: string
  enabled: boolean
  /** zhipu-coding-plan | minimax-coding-plan | step-plan（StepFun 国内站）
   *  | step-plan-intl（StepFun 国际站）| newapi-balance（中转站，凭据四选一）
   *  | generic-http。`newapi-account` 已废弃（合并进 newapi-balance），
   *  只在存量配置迁移期被读入。 */
  preset: string
  /** 国际站：智谱 api.z.ai（裸 Authorization）、MiniMax api.minimax.io、
   *  StepFun api.stepfun.ai；国内站走默认域名 */
  international: boolean
  /** providerKey（沿用 models.yml 的 apiKey） | custom | accountToken | both。
   *  `both` 仅 StepFun：同时查控制台登录态（Step Plan 订阅额度）与 API Key
   *  （按量计费账户余额），任一侧有数据即展示 */
  credential: string
  customCredential: string
  /** **登录器预设 id**（`quotaAuthFlows()` 返回的值之一）：账号密码怎么换成可用会话。
   *
   * 空串 = 不用登录器（沿用 credential 三条老通道）。非空时 accountUsername /
   * accountPassword 必填；会话由 Rust 侧自动登录、缓存、临近过期自动重登，
   * 查询返 401 也会强制重登重试一次。
   *
   * 可选：旧版配置文件没有这个字段 */
  authFlow?: string
  /** 登录器用的账号（与应用私有目录里的其它凭据同权限存放） */
  accountUsername?: string
  /** 登录器用的密码（同上） */
  accountPassword?: string
  baseUrl: string
  /** **提取脚本**（JS 源码）：把供应商响应提取成统一 metric。
   *
   * 空串 = 用 preset 的默认脚本（Rust 侧生成）。非空 = 用户自定义，优先于默认脚本。
   * 脚本需定义 `function extract(response)` 并返回
   * `{ planName?, accountLabel?, metrics: [...], supplements? [...] }`。
   * 数值字段允许 number 或数字串；时间戳允许秒/毫秒/ISO，由 Rust 归一化。
   *
   * 标必填而非可选：对话框要 v-model 一个 string（可选字段会被判成 string|undefined），
   * Rust 侧 `#[serde(default)]` 保证老配置文件读得进来，读入即补齐为空串 */
  extractor: string
  /** **遗留字段**：声明式请求（点路径映射）。保留只为读老配置文件，
   *  首次读入时迁移成等价的 extractor 脚本。新配置不写它 */
  request: QuotaRequestSpec
  /** 自定义模板变量：额外支持 {{name}} 渲染（如 New API 的 {{userId}}） */
  extraVars: Record<string, string>
  // 查询间隔已全局统一（quota store 的 QUOTA_REFRESH_MS），不再按源配置
  /** **账号档案**（登录抓取的凭据档案 id）：账号级资源（重置券 / 积分 /
   *  订阅额度）按它取登录态。空串 = 尚未分配（Rust 侧读配置时算好并落盘）。
   *  可选：旧版配置文件没有这个字段 */
  accountProfile?: string
}

/** 广播载荷：primary = 生效的默认配额供应商（用户显式指定，或回落到第一个启用的源），
 *  托盘 / 悬浮球 / 悬浮面板据此决定优先讲谁 */
export interface QuotaBroadcast {
  primary: string | null
  snapshots: QuotaSnapshot[]
  /** 展示口径（已用 / 剩余）：托盘文案由 Rust 侧渲染，必须随载荷下发才能与球/面板同口径。
   *  可选：旧版本广播出去的载荷没有这个字段，Rust 侧按 'used' 兜底 */
  displayMode?: 'used' | 'remaining'
}

/** 可重置额度的一个窗口（5 小时 / 每周）。与 QuotaMetric 分开：
 *  这里记的是「还能手动重置几次」，不是用量占比。 */
export interface ResetWindow {
  resetType: 'fiveHour' | 'week'
  /** 当前可重置次数 */
  available: number
  /** 最早一个额度的过期时刻（RFC3339 UTC）；无额度时空串 */
  expiresAt: string
  /** 该窗口上次重置时刻（RFC3339 UTC）；没用过时空串 */
  lastUsedAt: string
}

/** 智谱 Coding Plan 可重置额度（来自 zcode.z.ai 的 coding-plan/reset/status） */
export interface ResetStatus {
  /** 脱敏账号标识，仅供确认读到哪个账号 */
  accountLabel: string
  fiveHour: ResetWindow
  week: ResetWindow
  /** 服务端标记有未读重置历史 */
  hasUnreadHistory: boolean
  fetchedAt: string
}

/** 执行一次重置的结果 */
export interface ResetResult {
  used: boolean
  /** 重置后剩余可重置次数；-1 = 未取到，按「未知」展示 */
  remaining: number
}

/* ---------- MiniMax 编程套餐：额度重置券 ---------- */

/**
 * 一张可用的重置券。与 ResetWindow 分开是因为**模型不同**：智谱按时间窗
 * 给次数（5 小时 / 每周各一栏），MiniMax 按券给——一张券 = 一次「完全重置」。
 */
export interface MinimaxResetCard {
  /** 券标识（列表展示用；消耗时真正回传的是 outBizNo） */
  cardId: string
  /** 流水来源标签（实测签到券为 mcode_signin），消耗时原样回传 */
  sourceType: string
  /** 幂等键（实测形如 `2108720480931324444:2`，不是 cardId）——
   *  服务端按它定位这张券，传错一律回 NOT_FOUND（界面报「券已失效」） */
  outBizNo: string
  /** 到期时刻（RFC3339 UTC）；解析不了就是空串 */
  expiresAt: string
  /** 服务端原始到期毫秒 */
  expireTimeMs: number
}

/** MiniMax 可用重置券（来自 reset_card/list；只含未过期的） */
export interface MinimaxResetStatus {
  /** 脱敏账号标识，仅供确认读到哪个账号 */
  accountLabel: string
  /** 未过期、可直接使用的券，按到期升序（先花快过期的） */
  cards: MinimaxResetCard[]
  /** 服务端报的总数，可能含已过期项，故与 cards.length 不一定相等 */
  total: number
  fetchedAt: string
}

/** 消耗一张券的结果。REPLAYED 也算成功：同一张券幂等重放，效果已发生。 */
export interface MinimaxResetResult {
  /** 服务端原始判定；空串 = 服务端没给 */
  outcome: string
  used: boolean
  /** 消耗后剩余可用券数；-1 = 未取到，按「未知」展示 */
  remaining: number
}

/* ---------- MiniMax 编程套餐：积分余额 ---------- */

/**
 * 积分余额与「积分自动消耗」开关。
 *
 * 三个来源（订阅积分 / 充值积分 / 赠送积分）服务端已合并成一个余额，
 * 这里只取总额；明细 buckets 前端不展示。
 */
export interface MinimaxCreditStatus {
  /** 累计获得 */
  totalCredits: number
  usedCredits: number
  /** 剩余可用；面板主数字 */
  remainingCredits: number
  /** 订阅配额用完后是否自动花积分；服务端可能不给（老账号），按未开启 */
  fallbackEnabled: boolean
  /** 脱敏账号标识，仅供确认读到哪个账号 */
  accountLabel: string
  /**
   * MiniMax Code 账户积分池（付费 + 免费/签到）。
   *
   * 走 OAuth 通道（该供应商自己的 MiniMax Code 登录态），未登录 / 查询失败为 null；
   * 面板按「只有订阅积分」降级展示，不影响上面的余额与开关。
   */
  opCredits?: MinimaxOpCredits | null
  /**
   * 该供应商是否已登录 MiniMax Code（OAuth）。
   * 用来区分「没登录所以没有积分池」与「登录了但账号没有免费积分」。
   */
  codeAuthed?: boolean
  /**
   * **控制台会话**是否可用：订阅积分、自动消耗开关、`accountLabel` 的数据源。
   *
   * 与 `codeAuthed` 是两套独立凭据：false 不代表整条查询失败，
   * 积分池（`opCredits`）仍可能可用——面板按两路各自降级渲染。
   */
  sessionAuthed: boolean
  /** 控制台会话不可用的原因（未登录 / 登录态失效 / 请求失败）；可用时空串 */
  sessionError: string
}

/**
 * MiniMax Code 账户积分池：`op_credit_summary` 的三个余额（整数）。
 *
 * 服务端给字符串小数，Rust 侧已取整数部分——与 MiniMax Code 客户端的显示一致
 * （免费为 0 时客户端只显示付费那一个数）。
 */
export interface MinimaxOpCredits {
  /** 合计（付费 + 免费） */
  total: number
  /** 付费积分剩余（订阅 / 充值） */
  purchased: number
  /** 免费积分剩余（签到奖励等；不可用于图片/视频生成） */
  free: number
}

/** 写入「积分自动消耗」开关的结果；值是服务端回读值，用它回滚 UI 最可靠。 */
export interface MinimaxCreditFallbackResult {
  fallbackEnabled: boolean
}

/* ---------- z.ai 站 OAuth：兑换 zcode-api-key ---------- */

/** 一条 token 额度授权（`meter === 'model_usage'` 且 `unit_type === 'token'`） */
export interface ZaiGrant {
  name: string
  units: number
  /** one_time / five_hour / week …；缺省为 one_time */
  period: string
}

/** 一个可领取的套餐（zcode.z.ai 的 billing/preview 投放物） */
export interface ZaiPlan {
  planId: string
  name: string
  description: string
  /** 数字越大越优先 */
  priority: number
  grants: ZaiGrant[]
}

/** `zai_oauth_start`：要在浏览器里打开的授权页地址 */
export interface ZaiOauthStart {
  authorizeUrl: string
}

/** `zai_oauth_poll`：一次授权状态查询的结果 */
export interface ZaiOauthPollResult {
  /** pending = 浏览器里还没授权完；done = 已拿到 key；failed = 流程出错 */
  status: 'pending' | 'done' | 'failed'
  /** done 时给出 `{apiKey}.{secretKey}`；只回主窗口，不落盘 */
  apiKey?: string
  /** done 时的账号标识（邮箱 / user_id），仅供确认登录对了人 */
  account: string
  /** done 时顺带查到的可领取套餐；空数组 = 该账号当前无投放 */
  plans: ZaiPlan[]
  /** failed 时的中文原因 */
  error?: string
}

/**
 * z.ai 登录态体检结果。
 *
 * `state` 三态：`none` = 从未登录；`valid` = 可用；`expired` = 服务端已不认（需重新登录）。
 * 判据不是 JWT 的 exp（ZCode 的 JWT 不带该字段），而是探活 `agent/configs`
 * ——官方客户端每次启动都调的端点。
 */
export interface ZaiAuthStatus {
  state: 'none' | 'valid' | 'expired'
  /** 账号标识（邮箱 / user_id），仅供确认登录对了人 */
  account: string
  /** 登录时刻（RFC3339 UTC） */
  capturedAt: string
  /** valid 时顺带查到的可领取套餐数 */
  plans: number
}

/* ---------- MiniMax Code 通道的自建 OAuth 登录（设备码流程） ---------- */

/** `minimax_code_login_start`：浏览器授权所需的信息 */
export interface MinimaxCodeLoginStart {
  /** 授权页地址（直接打开） */
  verificationUri: string
  /** 用户码：授权页要求输入时展示 */
  userCode: string
  /** 下次轮询的建议间隔（毫秒） */
  pollIntervalMs: number
}

/** `minimax_code_login_poll`：一次授权结果轮询 */
export interface MinimaxCodeLoginPoll {
  /** pending（等待浏览器完成授权）| done（凭据已落盘）| failed */
  status: 'pending' | 'done' | 'failed'
  /** failed 时的中文原因 */
  error?: string
}

/** `minimax_code_auth_status`：登录态只读状态（不含 token 明文） */
export interface MinimaxCodeAuthStatus {
  /** none（从未登录）| valid（含可自愈的 refresh token）| expired */
  state: 'none' | 'valid' | 'expired'
  /** 到期时间（毫秒时间戳；0 = 未知） */
  expiresAtMs: number
}

/** 供应商连接测试结果 */
export interface TestConnectionResult {
  ok: boolean
  status: number | null
  latencyMs: number
  message: string
}

/** 单个模型的可用性探测结果（Rust probe_model_health，降级后的自动恢复判断） */
export interface ProbeModelHealthResult {
  ok: boolean
  /** ok / auth / rate-limit / transient / unsupported */
  kind: 'ok' | 'auth' | 'rate-limit' | 'transient' | 'unsupported'
  status: number | null
  latencyMs: number
  message: string
}

/** 会话元信息（Rust list_sessions 扫描 ~/.omp/agent/sessions） */
export interface SessionMeta {
  id: string
  title: string
  cwd: string
  file: string
  timestamp: string
  modified: number
  size: number
  /**
   * 该会话最后一次 `model_change` 的模型选择器（`provider/id`）。
   * 空串 = 会话文件里没有 model_change，**代表未知**（不是"没模型"），
   * 不能据此判定模型不匹配。
   */
  model?: string
  /**
   * 桌面端启动/打开过的会话（Rust 白名单标记）。其他客户端（裸 `omp` CLI、
   * 直接调 `cli.js` 的工具）写在同一项目目录的会话为 false。
   */
  owned?: boolean
  /** 桌面端会话级精简标记（Rust 按桌面侧标记表回填；老会话/外部导入缺省 false）。 */
  lean?: boolean
}

/** 会话白名单状态（Rust desktop_sessions_state / enable_desktop_only）。 */
export interface DesktopSessionsState {
  /** 基线建立时间（毫秒；0 = 尚未建立） */
  baselineAt: number
  /** 已纳管会话条数 */
  count: number
}

/** 跨会话历史提问的一条记录（Rust list_session_prompts） */
export interface SessionPromptEntry {
  /** 会话文件 id（`--resume` 的入参，也是路由 query.task 的值） */
  sessionId: string
  title: string
  cwd: string
  /** 提问时刻（ms）：前端按它对到消息流里的那条 user 消息 */
  timestamp: number
  /** 提问正文（已剥模式指令、折叠空白，最多 240 字） */
  text: string
}

/** omp 环境信息（Rust get_omp_info） */
export interface OmpInfo {
  version: string
  configDir: string
  configYml: string
  home: string
}

/** omp 静默更新结果（Rust update_omp）：后台执行渠道对应的更新命令 */
export interface OmpUpdateResult {
  ok: boolean
  channel: OmpInstallChannel
  /** 实际执行的命令（展示 / 排障） */
  command: string
  /** 合并后的 stdout + stderr（已截断） */
  output: string
  exitCode: number | null
  versionBefore: string
  versionAfter: string
  error: string
}

/** omp 一键安装 / 修复结果（Rust install_omp） */
export interface OmpInstallResult {
  ok: boolean
  /** install = 未安装；repair = 已装但无法启动（如 bun 过旧） */
  mode: 'install' | 'repair'
  /** 实际执行的命令（展示 / 排障） */
  command: string
  /** 合并后的 stdout + stderr（已截断） */
  output: string
  exitCode: number | null
  versionBefore: string
  versionAfter: string
  error: string
  /** 机器可读的失败分类，前端据此映射本地化文案；空 = 无分类。
   *  `network` = 安装前预检发现服务器不可达（指引去设置里配代理） */
  errorKind?: string | null
}

/** omp 全局配置快照（Rust read_omp_config / save_omp_config） */
export interface OmpConfigSnapshot {
  /** 全局 config.yml 路径（不存在时是待创建的目标路径） */
  path: string
  exists: boolean
  /** 原始 YAML 文本（高级编辑器） */
  raw: string
  /**
   * `raw` 那一刻的磁盘内容指纹（SHA-256 前 16 位；文件不存在时为空串）。
   * 整份覆盖写回时原样传给后端做乐观并发检测：指纹变了说明文件在打开之后
   * 被外部改过，此时覆盖会无声吞掉那些改动，后端直接拒绝并要求重新读取。
   */
  rawRevision: string
  /** 模型角色：角色名 → 模型 selector */
  modelRoles: Record<string, string>
  /** global | project（空 = 未设置，按 omp 默认 global） */
  modelRoleStorage: string
  themeDark: string
  themeLight: string
  symbolPreset: string
  memoryBackend: string
  approvalMode: string
  /**
   * `marketplace.autoUpdate`：插件自动更新策略（off | notify | auto）。
   * 空串 = 未设置（走 omp 默认 notify）。注意 notify 只在 omp debug log
   * 报告、TUI 不显示，因此「未设置」与 notify 在用户视角无差别。
   */
  marketplaceAutoUpdate: string
  startupQuiet: boolean | null
  startupShowSplash: boolean | null
  /** `web_search.enabled`：是否挂载 web_search 工具；null = 未显式设置（omp 默认 true） */
  webSearchEnabled: boolean | null
  /** `enabledModels` 白名单（空 = 未设置，全部模型可用）；只约束会话侧的模型选择器 */
  enabledModels: string[]
  /**
   * `task.maxConcurrency`：单会话内可并发的子智能体数上限。
   * null = 未设置（桌面端会话由 `--config` overlay 注入默认 5；omp 引擎原生默认 32）。
   * 引擎侧是 session 级信号量，每个会话各算一份——多开会话的总并发是该值的倍数。
   */
  taskMaxConcurrency: number | null
  /** `task.perCallModel`（18.14.2+）：off | eval | on（空串 = 未设置） */
  taskPerCallModel: string
  /** `task.maxEffort`：子智能体思考档位上限（空串 = 未设置） */
  taskMaxEffort: string
  /**
   * `mcp.namespaceThreshold`（19.8.2+）：MCP 服务器工具数超过该值时聚合为一个命名空间
   * （`mcp-<server>` 命令），0 禁用聚合。null = 未设置（omp 默认 12）。
   */
  mcpNamespaceThreshold: number | null
  /**
   * `hindsight.globalScope`（18.16.0+）：记忆全局作用域。
   * `undefined` = 未设置（回退 omp 默认 false）——与「显式 false」是两回事，
   * 保存时必须能区分，否则用户没动过开关也会把已有的 true 抹掉。
   */
  hindsightGlobalScope?: boolean
  /** `btw.inject`（18.16.0+）：侧问草稿可注入主会话 */
  btwInject?: boolean
  /** `composer.predictionAlternatives`（18.16.0+）：一次预测多个候选 */
  composerPredictionAlternatives?: boolean
  /**
   * `update.auto`（18.16.0+）：omp 启动时后台自动安装更新。
   * `undefined` = 未设置（回退 omp 默认 false）——与「显式 false」是两回事，
   * 保存时必须能区分，否则用户没动过开关也会把已有的 true 抹掉。
   */
  updateAuto?: boolean
  /** `stt.enabled`：语音听写总开关（null = 未设置，omp 默认关闭） */
  sttEnabled?: boolean | null
  /** `stt.language`：识别语言（空串 = 未设置，omp 默认 en）；桌面端跟随界面语言同步 */
  sttLanguage?: string
  /** 当前工作区项目级配置路径（只读展示） */
  projectPath: string
  projectExists: boolean
}

/** omp 设置项的值类型（来自 `omp config list` 的类型标注） */
export type OmpConfigValueKind = 'boolean' | 'number' | 'string' | 'enum' | 'array' | 'record'

/**
 * `omp config list` 解析出的单个设置项：全量设置浏览器的数据源。
 * 分组（tab）、类型与枚举取值都由 omp 自身给出，桌面端不写死任何字段名，
 * 因此 omp 升级新增的设置项无需改动桌面端即可展示与编辑。
 */
export interface OmpConfigEntry {
  /** dotted key，如 `theme.dark` */
  key: string
  /** omp 自带分组：appearance / context / files / interaction / … */
  tab: string
  kind: OmpConfigValueKind
  /** kind=enum 时的可选值 */
  options: string[]
  /** 当前值的文本形态（未设置 / 已脱敏时为空串） */
  value: string
  /** 是否在 config.yml 中显式设置过；false = 走 omp 内置默认值 */
  set: boolean
  /** 敏感项：omp 只回显 ********，不可读取 */
  redacted: boolean
}

/** 全量设置浏览器的改动项：value 为 null / 空串 = 删除该键（回退内置默认值） */
export interface OmpConfigEntryPatch {
  key: string
  kind: OmpConfigValueKind
  /** 文本形态的值（数组 / 记录传 JSON 文本）；null 或空串表示清空 */
  value: string | null
}

/** 配置改动集合：字段缺省 = 不修改；空串 / 空数组 = 从配置中删除该项 */
export interface OmpConfigPatch {
  modelRoles?: Record<string, string>
  modelRoleStorage?: string
  themeDark?: string
  themeLight?: string
  symbolPreset?: string
  memoryBackend?: string
  approvalMode?: string
  /** `marketplace.autoUpdate`：off | notify | auto；空串 = 删键（回退 omp 默认 notify） */
  marketplaceAutoUpdate?: string
  startupQuiet?: boolean
  startupShowSplash?: boolean
  /** `web_search.enabled`：省略 = 不修改 */
  webSearchEnabled?: boolean
  enabledModels?: string[]
  /**
   * `task.maxConcurrency`：省略 = 不修改；null = 删除该键
   * （桌面端会话回退默认 5，omp 引擎原生默认 32）。
   */
  taskMaxConcurrency?: number | null
  /** `task.perCallModel`：off | eval | on；空串 = 删键 */
  taskPerCallModel?: string
  /** `task.maxEffort`：空串 = 删键 */
  taskMaxEffort?: string
  /** `mcp.namespaceThreshold`：省略 = 不修改；null = 删键（回退 omp 默认 12） */
  mcpNamespaceThreshold?: number | null
  /** `hindsight.globalScope`：省略 = 不修改；null = 删键 */
  hindsightGlobalScope?: boolean | null
  /** `btw.inject`：省略 = 不修改；null = 删键 */
  btwInject?: boolean | null
  /** `composer.predictionAlternatives`：省略 = 不修改；null = 删键 */
  composerPredictionAlternatives?: boolean | null
  /** `update.auto`：省略 = 不修改；null = 删键（回退 omp 默认 false） */
  updateAuto?: boolean | null
}

/** omp 安装状态（Rust check_omp_install）：用于「未安装 → 引导安装 / 已安装 → 提示更新」 */
export interface OmpInstallStatus {
  installed: boolean
  /** 解析出的版本号，如 18.1.20 */
  version: string
  /** omp --version 的原始输出 */
  rawVersion: string
  /** 可执行文件绝对路径 */
  path: string
  channel: OmpInstallChannel
  platform: OmpPlatform
  /** CPU 架构（x86_64 / aarch64）：用于选原生二进制包做版本对齐 */
  arch: string
  /** 用户 npm 实际使用的 registry（.npmrc 可指向镜像）：版本检查与安装必须同源 */
  npmRegistry: string
  /** 未安装或执行失败时的原因 */
  error: string
  /** 已定位到 omp 但 --version 启动失败的原因（如 bun 版本不足）：「装了但起不来」 */
  runtimeError: string
  /**
   * omp 实际使用的那份 bun 的来源：npm_global / standalone / unknown。
   * 决定「一键修复」升 bun 用哪条命令——npm 全局安装的 bun 只能靠 npm 升。
   */
  bunSource: string
  /**
   * 「这份 omp 的更新由谁托管」：空 = 桌面端自己的渠道（script / bun / npm）。
   * 非空是第三方管理器的名字（典型：Tern 把自己装的 omp.exe 放到 PATH 首位，
   * 并让 `omp update` 只回一句「由 Tern 更新」就退出 0）。此时桌面端的更新
   * 命令对这份安装一律无效，界面要引导用户去那个管理器里升级。
   */
  managedBy: string
}

/**
 * 使用统计聚合桶（Rust get_usage_stats 扫描会话文件聚合）。
 *
 * 维度是「本地日期 × 模型 × 供应商 × 项目」的四元组，前端按日期区间过滤后
 * 可自由透视到任意维度；token 按 omp 口径拆成输入 / 输出 / 缓存读 / 缓存写，
 * `total` 为四项之和（与 omp 的 totalTokens 一致）。
 */
export interface UsageBucket {
  /** 本地时区日期 YYYY-MM-DD */
  date: string
  model: string
  /** omp 的 provider id，如 zhipu-coding-plan / anthropic */
  provider: string
  /** 项目目录（会话头 cwd 全路径；未知为空串） */
  project: string
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  /** 思维链 token（已含在 output 内，单独展示） */
  reasoning: number
  total: number
  cost: number
  messages: number
  /**
   * true = 这个桶**含**已删除会话文件留下的用量（账本留存）。
   *
   * 账本口径：花掉的 token 不因为删了本地会话记录而消失，否则「费用」这一列
   * 与 provider 实际计费对不上。删会话时把该文件当时的用量并进同一个桶，
   * 用这个标记标出来——前端据此在项目明细里标注「含已删除会话」。
   *
   * 桶可能同时含存活会话与账本两部分的用量，那也标 true（含 = 「有一部分来自」）。
   */
  archived?: boolean
}

/** 会话级汇总（最长聊天时长 / 会话数用） */
export interface UsageSession {
  id: string
  project: string
  /** 起始日（本地时区） */
  date: string
  startedAt: number
  endedAt: number
  /** 会话墙钟跨度（毫秒） */
  durationMs: number
  total: number
  messages: number
}

export interface UsageStats {
  buckets: UsageBucket[]
  sessions: UsageSession[]
  /** 数据覆盖的日期边界（无数据时为空串） */
  firstDate: string
  lastDate: string
}

/**
 * 应用进程树的占用快照（Rust app_perf_snapshot）。
 *
 * 统计范围是**整棵进程树**（桌面端 + 它拉起的 omp 会话 / 子智能体 / WebView2 渲染
 * 进程 / MCP 服务 / 引擎替用户项目起的语言服务）。树里每个进程都是本应用拉起来的，
 * 所以主读数就是整棵树——这才是「这个应用当前占了多少内存」的真实答案。
 *
 * `categories` 按**性质**分解（界面 / 引擎 / MCP / 用户项目工具），供明细展示；
 * 它不影响主读数。
 */
export interface AppPerfSnapshot {
  /** 当前平台是否支持采样（false = 不展示） */
  available: boolean
  /** 整机口径 CPU 百分比（0-100）；首次采样还没有基线时为 null */
  cpuPercent: number | null
  /** 整棵进程树的工作集合计（字节）：与任务管理器「内存」列同源 */
  workingSetBytes: number
  /** 整棵进程树的提交量合计（字节）：任务管理器「提交大小」列，真实内存压力 */
  commitBytes: number
  /** 进程树进程数 */
  processCount: number
  /** 按性质分解（明细用） */
  categories: AppPerfCategoryStat[]
  /** 工作集最大的若干进程 */
  top: AppPerfProcess[]
  /** 各会话占用（按工作集降序）：按会话根进程的子树聚合 */
  sessions: AppPerfSession[]
}

export interface OmpDaemonUnitsSnapshot {
  available: boolean
  daemonPid: number | null
  units: AppPerfDaemonUnit[]
}

export interface AppPerfDaemonUnit {
  id: string
  kind: string
  label: string
  state: string
  scopeKind: 'project' | 'session' | 'global' | string
  scopeName: string
  pids: number[]
  /** 该单元 pids 的工作集合计（读不到时为 0） */
  workingSetBytes: number
  leases: number
  idleMs: number | null
  idleAt: number | null
  idleOverdue: boolean
}

/** 进程性质：界面 / 引擎 / MCP 服务 / 用户项目的工具链 */
export type AppPerfCategory = 'ui' | 'engine' | 'mcp' | 'userTool'

export interface AppPerfCategoryStat {
  category: AppPerfCategory
  processCount: number
  workingSetBytes: number
}

export interface AppPerfProcess {
  name: string
  workingSetBytes: number
  commitBytes: number
  category: AppPerfCategory
}

/** 一个会话的占用合计：该会话根进程及其全部后代 */
export interface AppPerfSession {
  /** 会话标签 id（前端用它取会话标题） */
  tabId: string
  workingSetBytes: number
  commitBytes: number
  /** 该会话的进程数（根进程 + 后代） */
  processCount: number
}

/** 子智能体条目（Rust list_capabilities，来源 ~/.omp/agent/agents、.omp/agents 与内置） */
export interface SubagentEntry {
  name: string
  description: string
  /** 工具白名单（空 = 继承全部工具） */
  tools: string[]
  model?: string
  /** config.yml `task.agentModelOverrides.<name>` 的静态覆写（优先于 agent 定义中的 model） */
  modelOverride?: string
  /** `mcp:` 白名单（omp 19.4.9+）："none" = 全部禁用，CSV = 名单，空 = 继承 */
  mcp?: string
  /** `skills:` 白名单（omp 19.4.7+）：同上 */
  skills?: string
  spawns?: string
  thinkingLevel?: string
  systemPrompt: string
  source: 'user' | 'project' | 'bundled' | string
  filePath?: string
  disabled: boolean
  /** 来源为 plugin 时的插件身份（`name@marketplace`）；其它来源为空 */
  pluginId?: string
  /** 插件名（界面标签用）；其它来源为空 */
  pluginName?: string
}

/** MCP 服务器条目（mcp.json；enabled=false 由 omp 原生忽略该服务器） */
export interface McpServerEntry {
  name: string
  transport: 'stdio' | 'http' | 'sse' | string
  command?: string
  args: string[]
  url?: string
  envKeys: string[]
  enabled: boolean
  source: 'user' | 'project' | string
  filePath: string
}

/** 技能条目（skills 目录的 SKILL.md） */
export interface SkillEntry {
  name: string
  description: string
  dir: string
  source: 'user' | 'project' | 'managed' | 'agents' | 'plugin' | string
  disabled: boolean
  /** frontmatter hide / disable-model-invocation：不进模型自动匹配（/skill: 仍可显式调用） */
  hidden?: boolean
  /** 同名技能副本所在的更低优先级来源名（逗号分隔）；非空 = 该技能有被遮蔽的副本 */
  shadowedBy?: string
  /** 插件 id（`ponytail@ponytail`）；仅 source==='plugin' 有值 */
  pluginId?: string
  /** 插件名（`ponytail`）；仅 source==='plugin' 有值，界面标签用它 */
  pluginName?: string
  /** 插件版本；仅 source==='plugin' 有值 */
  pluginVersion?: string
  /** SKILL.md 修改时间（ms，0 = 取不到） */
  mtimeMs?: number
}

/**
 * 命令 / 钩子 / 工具条目（omp capability 原生目录）。
 *
 * - commands：`<cfg>/commands/*.md`，extensionId = `slash-command:<name>`
 * - hooks：`<cfg>/hooks/pre|post/*`，extensionId = `hook:<type>:<tool>:<文件名>`
 * - tools：`<cfg>/tools/*`（含 `<name>/index.ts` 子目录），extensionId = `tool:<name>`
 *
 * `<cfg>` = user 层 `~/.omp/agent`、project 层 `<cwd>/.omp`。
 */
export interface ResourceEntry {
  name: string
  description: string
  /** 斜杠命令的参数提示（frontmatter argumentHint） */
  argumentHint: string
  path: string
  /** hook: pre | post；tool: json | md | script | dir；command 为空 */
  kind: string
  /** hook 的目标工具名（`*` = 所有工具）；其他资源为空 */
  tool: string
  source: 'user' | 'project' | string
  /** config.yml disabledExtensions 中的 id，启停操作以此为准 */
  extensionId: string
  disabled: boolean
  /** 文件修改时间（ms，0 = 取不到） */
  mtimeMs?: number
}

/** 技能目录内的一个文件（Rust skill_list_files） */
export interface SkillFileEntry {
  /** 相对技能目录的路径（/ 分隔） */
  path: string
  bytes: number
  mtimeMs: number
}

/** 一份可回滚的技能备份 */
export interface SkillBackupEntry {
  /** 时间戳 id（YYYY-MM-DD_HHmmss[-毫秒]） */
  id: string
  createdAt: number
  bytes: number
}

/** 技能目录文件与备份快照 */
export interface SkillFilesSnapshot {
  dir: string
  files: SkillFileEntry[]
  backups: SkillBackupEntry[]
}

/** 能力清单快照（Rust list_capabilities） */
export interface CapabilitiesSnapshot {
  subagents: SubagentEntry[]
  mcpServers: McpServerEntry[]
  skills: SkillEntry[]
  commands: ResourceEntry[]
  hooks: ResourceEntry[]
  tools: ResourceEntry[]
  /** 插件技能的中文摘要（安检扫描生成，键 = 技能名） */
  pluginSkillSummaries: Record<string, string>
  agentDir: string
  userMcpPath: string
}

/** 已安装的 npm / 本地链接插件（`omp plugin list --json` 的 npm 段） */
export interface PluginNpmEntry {
  name: string
  version: string
  path: string
  /** omp plugin link 注册的本地目录，不能走普通 npm 升级 */
  isLinked: boolean
  /** 应用内置插件的来源标识，如 ompDesktop；版本只跟随应用 */
  managedBy: string
  description: string
  enabled: boolean
  enabledFeatures: string[]
  availableFeatures: string[]
  extensionCount: number
  skillCount: number
  skillRoots: string[]
}

/** 已安装的市场插件（`omp plugin list --json` 的 marketplace 段） */
export interface PluginMarketplaceInstalled {
  /** `name@marketplace` */
  id: string
  name: string
  marketplace: string
  scope: 'user' | 'project' | string
  version: string
  enabled: boolean
  /** 同 id 的 project 安装优先加载，user 侧标记被遮蔽 */
  shadowed: boolean
  /** 安装落盘目录（用户级缓存 / 项目 vendored，安检扫描目标） */
  installPath: string
}

/** 已安装插件快照（Rust list_plugins） */
export interface PluginListSnapshot {
  npm: PluginNpmEntry[]
  marketplace: PluginMarketplaceInstalled[]
  /** omp 不可用或命令失败的原因；清单为空时用于提示 */
  error: string
}

/** billion-context 会话压缩账本（Rust read_bili_status；仅插件启用且本会话已加载时返回） */
export interface BiliSessionStatus {
  installed: boolean
  enabled: boolean
  version: string
  /** 当前生效的压缩块数 */
  blocks: number
  /** 净省 tokens（扣除回放与摘要成本；会话指标缺失时为 null） */
  netSaved: number | null
  foldCount: number | null
  cacheHitPct: number | null
  contextTokens: number
  contextLimit: number
  webUrl: string | null
}

/** 已配置的市场源（~/.omp/marketplaces.json） */
export interface PluginMarketplaceSource {
  name: string
  sourceType: string
  sourceUri: string
  catalogPath: string
  updatedAt: string
}

/** 市场目录里可安装的插件条目 */
export interface MarketplacePluginEntry {
  /** `name@marketplace`，安装时直接作为 target */
  id: string
  name: string
  marketplace: string
  description: string
  version: string
  category: string
  author: string
  homepage: string
  /** path / github / url / git-subdir / npm */
  sourceKind: string
  installed: boolean
}

/** npm（pi 包生态）市场里的可安装条目 */
export interface NpmPackageEntry {
  name: string
  version: string
  description: string
  keywords: string[]
  author: string
  homepage: string
  /** 最近一月下载量 */
  monthlyDownloads: number
  /** 最新版本发布时间（ISO） */
  publishedAt: string
  /** 已安装标记（前端按已装 npm 插件名比对） */
  installed: boolean
  /** pi manifest 声明的资源类型；仅按类型筛选时才填充 */
  types: NpmPackageType[]
}

/** npm 包详情（安装前的评估材料） */
export interface NpmPackageDetail {
  name: string
  version: string
  description: string
  keywords: string[]
  author: string
  homepage: string
  license: string
  dependencies: Record<string, string>
  peerDependencies: Record<string, string>
  devDependencies: Record<string, string>
  tarball: string
  fileCount: number
  unpackedSize: number
  types: NpmPackageType[]
}

/** pi manifest 的资源类型 */
export type NpmPackageType = 'extension' | 'skill' | 'prompt' | 'theme'

/** 插件写操作统一结果 */
export interface PluginCommandResult {
  ok: boolean
  command: string
  output: string
  exitCode: number | null
  error: string
}

/** `omp plugin doctor` 单条检查 */
export interface PluginDoctorCheck {
  name: string
  status: 'ok' | 'warning' | 'error' | string
  message: string
  fixed: boolean
}

/** 待更新的已装插件（`omp plugin upgrade --dry-run` 的权威结论） */
export interface PluginUpdateEntry {
  /** `name@marketplace` */
  id: string
  /** 插件名（id 去掉 `@marketplace` 后缀）；Rust 侧切分，前端不自己解析 */
  name: string
  /** 已装版本 */
  current: string
  /** 市场里的新版本 */
  latest: string
}

/** 插件更新检查结果 */
export interface PluginUpdateCheck {
  /** 有新版本的插件 */
  updates: PluginUpdateEntry[]
  /** 检查失败的原因；空串表示检查成功（哪怕没有更新） */
  error: string
}

// ============ 技能安全扫描（Rust skill_security） ============

/** 单条风险发现（扫描技能输出，Rust 侧已清洗截断） */
export interface SkillSecurityFinding {
  severity: 'high' | 'medium' | 'low' | string
  rule: string
  file: string
  line: number
  evidence: string
  reason: string
}

/** 单个技能的扫描判定；verdict 由 findings 最高严重级重算，不信任模型自报 */
export interface SkillSecurityVerdict {
  name: string
  verdict: 'clean' | 'warn' | 'risky' | string
  summary: string
  findings: SkillSecurityFinding[]
}

/** 一次扫描记录（按 `插件id@版本` 索引） */
export interface SkillSecurityRecord {
  key: string
  pluginId: string
  version: string
  scannedAt: string
  contentHash: number
  skills: SkillSecurityVerdict[]
  error: string
}

/** 黑名单条目：按技能名索引，配套 omp `skill:<名>` 禁用 */
export interface SkillBlacklistEntry {
  skill: string
  reason: string
  pluginId: string
  version: string
  quarantinedAt: string
}

/** 已装插件的安检聚合状态 */
export interface PluginSecurityStatus {
  pluginId: string
  name: string
  version: string
  source: 'npm' | 'marketplace' | string
  status: 'clean' | 'warn' | 'risky' | 'unscanned' | 'error' | string
  /** 记录在但内容哈希不匹配（本地手改 / 版本回退），按未扫描处理 */
  stale: boolean
  skillCount: number
  quarantinedSkills: string[]
  scannedAt: string
}

/** CC Safety Net 本机状态；只探测签名路径，不读取私钥内容 */
export interface CcSafetyNetState {
  installed: boolean
  version: string | null
  level: string | null
  policyPath: string | null
  executablePath: string | null
  keyConfigured: boolean
  signingKeyPath: string | null
  probeAllowed: boolean
  exactAllowPath: boolean
  ruleId: string | null
  reason: string | null
  detail: string
}

/** 最小授权提案；应用只生成与校验，确认写入仍由用户在终端完成 */
export interface CcSafetyNetProposal {
  proposalPath: string
  applyCommand: string
  checkOutput: string
}

/** 安检面板全量状态（records 供黑名单详情回看 findings） */
export interface SkillSecurityState {
  records: SkillSecurityRecord[]
  blacklist: SkillBlacklistEntry[]
  installed: PluginSecurityStatus[]
}

/** 扫描命令结果 */
export interface SkillScanOutcome {
  pluginId: string
  version: string
  status: 'clean' | 'warn' | 'risky' | 'error' | string
  skills: SkillSecurityVerdict[]
  /** 本次被拉进黑名单的技能名 */
  quarantined: string[]
  error: string
}

/** AI 就地修复被隔离技能的结果（备份 + 会话自述 + 文件 diff） */
export interface SkillRepairRunResult {
  skill: string
  /** 修复会话输出的改动说明 */
  output: string
  /** `相对路径（新增/删除/修改）` 列表 */
  changedFiles: string[]
  /** 备份目录，回退命令的入参 */
  backupPath: string
  /** findings 指明的风险文件：前端标出「改动超出风险范围」 */
  findingFiles: string[]
}

// ============ 扩展源码审查（本地目录，安装前人工把关） ============

/** 源码审查结论：clean | warn | risky */
export interface PluginSourceAuditOutcome {
  pluginId: string
  /** 审查的目录（已规范化的绝对路径） */
  dir: string
  status: 'clean' | 'warn' | 'risky' | string
  findings: SkillSecurityFinding[]
  /** 扩展探针命中（P1 出站 / P2 动态执行 / P3 会话改写 / P4 环境读取） */
  probeHits: string[]
  contentHash: number
  fileCount: number
  byteCount: number
  auditedAt: string
}

/** 内容漂移校验结果 */
export interface PluginSourceVerifyOutcome {
  pluginId: string
  /** 是否做过源码审查 */
  audited: boolean
  auditedAt: string
  /** 审查时的目录 */
  auditedDir: string
  /** 磁盘上当前的安装目录 */
  installedDir: string
  contentHash: number
  /** 与审查记录是否一致；audited 为 false 时 false */
  matches: boolean
  error: string
}

// ============ Dynamic Workflow（Rust workflow service） ============

export type WorkflowRunStatus = 'pending' | 'running' | 'completed' | 'failed' | 'cancelled' | 'interrupted'
export type WorkflowStepStatus = WorkflowRunStatus | 'skipped'
export type WorkflowActorStatus = 'starting' | 'running' | 'repairing' | 'completed' | 'failed' | 'cancelled' | 'lost'
export type WorkflowStepKind = 'agent' | 'report' | 'artifact' | 'join'

export interface WorkflowParameterDefinition {
  type: 'string' | 'number' | 'integer' | 'boolean' | 'object' | 'array' | 'json'
  description?: string
  required?: boolean
  default?: unknown
  enum?: unknown[]
}

export interface WorkflowOutputSchema {
  type: 'object' | 'array' | 'string' | 'number' | 'integer' | 'boolean' | 'null'
  properties?: Record<string, WorkflowOutputSchema>
  required?: string[]
  additionalProperties?: boolean
  items?: WorkflowOutputSchema
  enum?: unknown[]
  const?: unknown
  minimum?: number
  maximum?: number
  minLength?: number
  maxLength?: number
}

export interface WorkflowStepDefinition {
  id: string
  name?: string
  description?: string
  dependsOn?: string[]
  kind: WorkflowStepKind
  prompt?: string
  agent?: string
  model?: string
  thinking?: string
  outputSchema?: WorkflowOutputSchema
  maxRepairs?: number
  content?: string
  artifactName?: string
  artifactType?: 'file' | 'markdown' | 'json' | 'text'
}

export interface WorkflowDefinition {
  id?: string
  schemaVersion: 1
  name: string
  description?: string
  parameters?: Record<string, WorkflowParameterDefinition>
  steps: WorkflowStepDefinition[]
}

export interface WorkflowActorRuntimeOptions {
  proxy?: string
  excludedTools?: string[]
  appendSystemPrompt?: string
}

export interface WorkflowSavedEntry {
  id: string
  scope: 'user' | 'project' | string
  name: string
  description: string
  source: 'user' | 'project' | string
  path: string
  readable: boolean
  definition: WorkflowDefinition
  error?: string
}

export interface WorkflowCapabilities {
  version: number
  features: string[]
  maxConcurrency: number
  formats: string[]
  schemaVersion?: number
  maxConcurrentActors?: number
  actorPrefix?: string
  stepKinds?: WorkflowStepKind[]
  outputTypes?: WorkflowOutputSchema['type'][]
  storage?: string
  projectStorage?: string
  userStorage?: string
}

export interface WorkflowStepRun {
  id: string
  kind: WorkflowStepKind
  status: WorkflowStepStatus
  dependsOn: string[]
  actorId?: string
  output?: unknown
  text?: string
  error?: string
  attempts: number
  artifactPath?: string
  report?: unknown
}

export interface WorkflowArtifact {
  stepId: string
  name: string
  artifactType: string
  path: string
  bytes: number
  contentHash: string
}

/** 脚本工作流运行摘要：桌面端只读插件持久化文件的 index 段，不重放 delta 日志 */
export interface WorkflowScriptRunSummary {
  runId: string
  workflowName: string
  status: WorkflowRunStatus | 'unknown'
  currentPhase?: string
  durationMs?: number
  tokenTotal?: number
  cost?: number
  /** ISO 时间串（插件原样写入，不做时区换算） */
  updatedAt?: string
  sessionFile?: string
}

export interface WorkflowRunSummary {
  schemaVersion: number
  runId: string
  definitionId: string
  cwd: string
  status: WorkflowRunStatus
  createdAt: number
  updatedAt: number
  sequence: number
  generation: number
  resumedFrom?: string
  definition: WorkflowDefinition
  args: Record<string, unknown>
  runtimeOptions: WorkflowActorRuntimeOptions
  steps: WorkflowStepRun[]
  artifacts: WorkflowArtifact[]
  reports: unknown[]
  questions: unknown[]
  error?: string
}

export type WorkflowRunDetail = WorkflowRunSummary

export interface WorkflowEvent {
  runId: string
  stepId?: string
  actorId?: string
  type: string
  sequence: number
  time: number
  status?: WorkflowRunStatus | WorkflowStepStatus | WorkflowActorStatus
  data?: unknown
}

/** MCP 工具契约（tools/list 返回）。 */
export interface McpToolInfo {
  name: string
  description?: string
  inputSchema: unknown
  annotations?: unknown
  outputSchema?: unknown
}

/** MCP 深度检测结果：initialize + tools/list。 */
export interface McpProbeResult {
  ok: boolean
  detail: string
  serverName?: string
  serverVersion?: string
  protocolVersion?: string
  tools?: McpToolInfo[]
  warnings?: string[]
}

/** 传输中的原始帧（事件 + 响应统称），字段在消费处窄化 */
export type RawFrame = Record<string, unknown>

/** 消息历史分页（get_messages_page 响应） */
export interface OmpMessagesPage {
  messages: RawFrame[]
  nextBefore?: string | number
  hasMore?: boolean
}

/** 变更文件所属区段。branch = 本地分支相对上游的差异（Rust 侧单独产出） */
export type GitChangeSection = 'staged' | 'unstaged' | 'untracked' | 'conflicted' | 'branch'
/** 变更类型 */
export type GitChangeKind = 'modified' | 'added' | 'deleted' | 'renamed'

/** 单个文件的改动（仓库根相对路径） */
export interface GitFileChange {
  path: string
  originalPath?: string
  kind: GitChangeKind
  section: GitChangeSection
  added: number
  removed: number
}

/** 工作区 git 快照（Rust git_status） */
export interface GitStatus {
  /** 工作区不在 git 仓库内 —— 正常空态，不是错误 */
  isRepository: boolean
  /** 本机没有 git 可执行文件 */
  gitAvailable: boolean
  repoRoot: string
  /** null = detached HEAD */
  branch: string | null
  upstream: string | null
  detached: boolean
  /** 领先远端的提交数 */
  ahead: number
  /** 落后远端的提交数 */
  behind: number
  /** merge/rebase/cherry-pick 进行中 */
  operation: string | null
  /** 未配置 user.name / user.email，提交会失败 */
  identityConfigured: boolean
  changes: GitFileChange[]
}

/** 分支（Rust git_branches）：本地与远程共用一种结构，kind 区分 */
export interface GitBranchEntry {
  /** 本地分支为短名（`main`），远程分支为 `remote/short`（`origin/main`） */
  name: string
  /** 旧桌面端不返回该字段：缺省按本地分支处理 */
  kind?: 'local' | 'remote'
  isCurrent: boolean
  upstream: string | null
  commit: string | null
  /** committer 时间（epoch 秒） */
  timestamp: number | null
  /** 领先上游的提交数；远程分支 / 旧桌面端恒 0 */
  ahead?: number
  /** 落后上游的提交数；远程分支 / 旧桌面端恒 0 */
  behind?: number
}

/** 一个工作树（Rust git_worktree_list） */
export interface GitWorktreeEntry {
  path: string
  /** 有已暂存、未暂存、冲突或未跟踪改动 */
  dirty: boolean
  /** 有未跟踪文件；包含在 dirty 中，单独展示避免误删产物 */
  untracked: boolean
  head: string | null
  /** 检出的本地分支短名；detached / 裸仓库为 null */
  branch: string | null
  detached: boolean
  bare: boolean
  /** 有值即被锁定（值可能是空串） */
  locked: string | null
  /** 有值即可被 prune（通常是目录已不存在） */
  prunable: string | null
  /** 主工作树（用户平时打开的检出） */
  isMain: boolean
  /** Git 已登记且路径在 omp 管理的 ~/.omp/wt 下；目录缺失的残留也允许清理 */
  managed: boolean
}

/** 单条提交（Rust git_log） */
export interface GitLogEntry {
  hash: string
  short: string
  author: string
  authorEmail: string
  /** author 时间（epoch 秒） */
  timestamp: number
  /** 提交人：rebase / cherry-pick 会让它与 author 不同 */
  committer: string
  committerTimestamp: number
  subject: string
  /** 正文（不含首行），可多行 */
  body: string
  /** `HEAD -> main` / `tag: v1.0` 里的引用名 */
  refs: string[]
  /** 父提交 hash：泳道图靠它判断分叉与合并 */
  parents: string[]
}

/** 某个提交改动的文件 */
export interface GitCommitFile {
  path: string
  added: number
  removed: number
}

/** 提交历史分页 */
export interface GitLogPage {
  commits: GitLogEntry[]
  hasMore: boolean
}

/** 写操作的统一结果：失败时把 git 自己的报错带回来给用户看 */
export interface GitCommandOutput {
  ok: boolean
  output: string
  exitCode: number | null
}

/** 单文件 diff 的可预览形态 */
export type GitDiffAvailability = 'patch' | 'empty' | 'binary' | 'truncated' | 'unavailable'

/** 单文件 unified diff */
export interface GitDiffResult {
  path: string
  availability: GitDiffAvailability
  patch: string
  added: number
  removed: number
  /** 不可预览的原因（binary / truncated 时给 UI 一句话） */
  summary: string
}

/* ============ 远程控制（Rust remote 模块） ============ */

/** 状态机六态，字面量与 Rust 侧 `RemotePhase` 一一对应。 */
export type RemotePhase = 'idle' | 'starting' | 'running' | 'connecting' | 'active' | 'error'

/** 6 位数字验证码的生成方式。 */
export type RemoteCodeMode = 'auto' | 'custom'

/**
 * 公开配置视图。用户自己填的两项（注册码、自定义验证码）明文回显——
 * 界面要显示「我填的到底是什么」，而不是一个「已配置」让你无从核对。
 * relay 签发的设备密钥不在其中，界面只拿 `enrolled` 这个结论。
 */
export interface RemoteConfigPublic {
  relayUrl: string
  deviceId: string
  /** 注册码明文（用户自己填的） */
  deviceSecret: string
  /**
   * 是否已在本中转服务注册过（有设备密钥）。
   * false 时首次连接会用注册码换一枚，之后就走快路径。
   */
  enrolled: boolean
  enabled: boolean
  codeMode: RemoteCodeMode
  /** 自定义验证码明文；空串 = 还没设过 */
  customCode: string
  /** 链接有效期档位（天），仅 1/7/15/30 四档 */
  roomTtlDays: number
  /** 房间是否只读（手机只能看不能发） */
  viewOnly: boolean
  /** 注册码编号（哪一把码）。空串 = 未指定，走 relay 兼容路径。 */
  enrollId: string
  /** 是否启用共享模型配置同步（多电脑共用一套供应商配置） */
  modelsSyncEnabled: boolean
  /** 同步密钥设了没有。**不回显密钥本身**，界面只拿「已设置」这个结论。 */
  modelsSyncKeySet: boolean
  /** 是否启用会话同步（把会话归档推到远端，供另一台电脑拉取） */
  sessionSyncEnabled: boolean
  /** 会话同步密钥设了没有。同样不回显密钥本身。 */
  sessionSyncKeySet: boolean
}

/** 远端已同步的会话包元数据。内容本身是密文，这里只有索引字段。 */
export interface SessionPackMeta {
  /** omp 会话 id */
  sessionId: string
  /**
   * 跨平台项目身份：优先取 git remote 规整后的 `host/owner/repo`，
   * 非 git 项目退化为项目目录名。两端据此认出「同一个项目」。
   */
  projectKey: string
  /** 项目显示名 */
  projectName: string
  /** 推送方机器上的绝对路径，仅作展示 */
  cwd: string
  title: string
  /** 明文归档字节数 */
  bytes: number
  /** 明文归档的 sha256 */
  sha256: string
  /** 同 id 每推一次自增；0 = 旧数据 */
  revision: number
  updatedAt: number
  updatedBy: string
}

/** 推送一个会话包的结果。 */
export interface SessionPushReport {
  sessionId: string
  projectKey: string
  revision: number
  bytes: number
  sha256: string
}

/** 拉取并落地一个会话包的结果。 */
export interface SessionPullReport {
  sessionId: string
  /** 落地后的会话文件绝对路径 */
  sessionFile: string
}

/** 拉取共享模型配置的结果。 */
export interface ModelsPullReport {
  /** 实际合并进本机的供应商数（0 = 桶里还没有配置） */
  imported: number
  /** 桶的版本号，前端据此更新本地记账 */
  revision: number
  updatedAt: number
  /** 上次推送这台机器的设备号（relay 侧记录） */
  updatedBy: string
}

/** 推送本机配置的结果。 */
export interface ModelsPushReport {
  /** 推送后的版本号（冲突时是「当前桶」的版本号） */
  revision: number
  at: number
  /** 非空 = 乐观锁冲突，未覆盖。用户确认后才带 force 重推。 */
  conflict: ModelsConflictInfo | null
}

/** 乐观锁冲突详情：谁的推送挡在了前面。 */
export interface ModelsConflictInfo {
  revision: number
  updatedAt: number
  updatedBy: string
}

/** 手机扫码用的安全地址。`key` 在 URL fragment 里，不进服务器日志。 */
export interface RemoteLink {
  room: string
  key: string
  /** 手机封装内容密钥用的桌面 RSA 公钥。 */
  publicKey: string
  url: string
}

/** 手机端会话列表条目。渲染层整表推给 Rust，再由中转原样转发。 */
export interface RemoteTab {
  /**
   * 手机端的会话键。运行中的会话用渲染层 tabId（数据帧的 tab 字段就是它，
   * 两者必须相等，否则手机收到的帧对不上任何会话）；历史会话用会话文件 id。
   */
  id: string
  /**
   * 会话文件 id（omp session id）。运行中的会话在 `get_state` 回来前可能为空；
   * 历史会话等于 `id`。手机用它请求恢复会话，桌面端用它把「历史条目」与
   * 「恢复后出现的运行中条目」对上号。
   */
  sessionId: string
  /** 本次恢复的源会话文件 id；resume fork 后手机仍用它把历史卡片迁到运行中条目。 */
  resumeId?: string
  /** 运行中会话的管道标识（同 `id`）；空串 = 该会话当前没在跑。 */
  runtime: string
  title: string
  cwd: string
  /** idle / running / error / stopped（stopped = 只有会话文件，没在跑） */
  status: string
  unread: boolean
  /** 当前对话模式 plan / confirm / edit / full；历史会话为空串（未知） */
  mode: string
  /** 会话创建时刻（ms，首条消息时间；取不到为 0） */
  createdAt: number
  /** 最近活动时刻（ms；0 = 未知，手机端据此排序与显示「更新于」） */
  updatedAt: number
  /** 项目标签（projects store 按 cwd 查得；空 = 未打标签，旧端互兼容） */
  tags?: string[]
  /** 会话被置顶（projects store 的组内置顶）；缺省 = 未置顶 / 旧桌面端 */
  pinned?: boolean
  /**
   * 侧栏状态点的运行结果：running / failed / done / stopped。
   *
   * 与 `status`（idle/running/error/stopped）分开而不是复用：`status` 被
   * 手机聊天页的词条映射消费，语义是「这条会话此刻怎么样」；这里是侧栏
   * 小点的**上一次回合结果**，由桌面 `visibleRunState` 算出（含「看过的
   * 失败不再挂红」与持久化运行记录回落）。远程端自己算不出来——它没有
   * 桌面那份注册表与运行记录账本。缺省空串 = 旧桌面端，远程端按 stopped 处理。
   */
  runState?: string
}

/**
 * 侧栏外观账本：桌面 projects store 与 settings 里**决定列表顺序与可见性**的那部分。
 *
 * 远程端（手机/浏览器）跑的是 relay 域名下的另一份页面，这些账本在它那儿是空的：
 * `projectOrder` 空 → 项目组按各组最新会话 mtime 排，与桌面拖出来的顺序不一致；
 * `archivedSessionIds` 空 → 回收站里的会话照常显示；`pinnedSessionIds` 空 → 组内置顶
 * 失效；`sessionNames` 空 → 桌面改过的会话名远程看不到；`activeWorkspace` 空 →
 * 当前工作区置顶失效。所以桌面端把它随 index 帧一起推下来。
 *
 * 运行态不在这里：随每个 `RemoteTab.runState` 逐条下发。
 * 折叠态、侧栏视图模式（项目/时间/标签）是本地瞬时偏好，刻意不同步。
 */
export interface SidebarSnapshot {
  /** 当前工作区（侧栏第一个项目组置顶的依据） */
  activeWorkspace: string
  /** 项目组顺序（桌面拖出来的；未提及的项目在桌面侧按原相对顺序追加，远程端同样处理） */
  projectOrder: string[]
  /** 置顶的会话 id 集合（组内置顶） */
  pinnedSessionIds: string[]
  /** 已归档（回收站中）的会话 id 集合——远程侧栏要过滤掉 */
  archivedSessionIds: string[]
  /** 已归档项目的路径集合——远程侧栏要整组隐藏 */
  archivedProjectPaths: string[]
  /** 会话显示名覆盖（sessionId → 桌面改过的名字） */
  sessionNames: Record<string, string>
  /**
   * 「已看过该会话失败」的水位线（sessionId → 时刻）：远程端据此撤掉红点，
   * 与桌面「点进去看过就不提醒」同一口径。
   */
  handledFailures: Record<string, number>
  /**
   * 会话级 worktree 目录 → 源仓库根（桌面 worktree-owners 账本）：远程端据此
   * 把 worktree 会话归到源项目，而不是按隔离目录多出一组。旧桌面端可能缺失。
   */
  worktreeOwners?: Record<string, string>
}

export interface RemoteSnapshot {
  config: RemoteConfigPublic
  phase: RemotePhase
  link: RemoteLink | null
  /** 房间密钥到期时间（毫秒时间戳），0 = 未知。面板据此显示剩余有效期。 */
  linkExpiresAt: number
  viewOnly: boolean
  /** 当前房间的 6 位验证码（空串 = 未启用二次确认） */
  code: string
  phones: number
  /** 已接入远程端自报的应用版本（握手时写入；空串 = 未握手或旧版客户端） */
  clientVersion: string
  /** 最近一次失败原因（中文，可直接展示） */
  message: string
  tabs: RemoteTab[]
}

/* ---------- 自进化链路（与 src-tauri/src/evolution.rs 对齐，camelCase） ---------- */

export interface EvolutionStatus {
  enabled: boolean
  /** 上次扫描时刻（毫秒时间戳），0 = 从未扫描 */
  lastScanAt: number
  scannedFiles: number
  /** 累计记录数（每条 = 一次命令失败） */
  totalRecords: number
  /** 待审阅建议数 */
  suggestionCount: number
  sessionsDir: string
}

export interface EvolutionCandidateSample {
  cmd: string
  err: string
  ts: number
  cwd: string
  ompVersion?: string
  appBuild?: string
  /** 同会话紧随该失败后改写并执行成功的替代命令 */
  recoveryCmd?: string
}

export interface EvolutionScanResult {
  candidates: EvolutionCandidate[]
  scannedFiles: number
  skippedFiles: number
  totalRecords: number
  /** 本次扫描识别到的 omp 版本；无法确定时为空 */
  currentOmpVersion: string
  /** 版本是否已确定；false 时未知版本样本仍会参与聚合 */
  versionFilterComplete: boolean
}

export interface EvolutionCandidate {
  fp: string
  occurrences: number
  sessions: number
  days: number
  firstSeen: number
  lastSeen: number
  samples: EvolutionCandidateSample[]
  /** 该指纹全部匹配记录的去重非空工作区列表 */
  cwds?: string[]
  /** 问题分类：app_env（环境与工具诊断）| session_habit（会话行为习惯） */
  issueCategory?: 'app_env' | 'session_habit' | string
  /** 当 issueCategory === 'app_env' 时的诊断目标（如 mcp:<tool> / missing_exec / port_conflict） */
  diagnosticTarget?: string
  /** 样本中包含无法识别 omp 版本的记录 */
  unknownVersionIncluded?: boolean
}

export interface EvolutionSuggestion {
  id: string
  fp: string
  scope: 'user' | 'project'
  /** 目标文件类型：自进化只写 evolved（AGENTS.evolved.md） */
  kind: 'evolved' | 'agents' | 'rules'
  /** 目标小节标题；空串 = 追加到文件末尾 */
  anchor: string
  text: string
  rationale: string
  /** proposed | applied | rejected | disabled */
  status: string
  createdAt: number
  /** 写入时刻（毫秒时间戳），0 = 拆分前的历史条目 */
  appliedAt: number
  /** 实际写入的文件绝对路径 */
  targetPath: string
  /** 项目级建议关联的目标工作区目录（保存草案或超预算降级时留存） */
  targetCwd?: string
  /** 插入后的行号（1 起），0 = 定位不到 */
  lineNo: number
  /** 证据快照：这条规则从哪几次失败提炼而来 */
  evidence: EvolutionCandidateSample[]
  /** 规则写入时的应用构建；历史条目可能为空 */
  appliedAppBuild?: string
  /** 规则写入时的 omp 版本；历史条目可能为空 */
  appliedOmpVersion?: string
  /** 若已升级为 omp TTSR 流规则，记录对应的 learned-*.md 绝对路径 */
  ttsrPath?: string
  /** 同指纹、同 omp 版本的应用前后统计；只描述相关性，不证明因果 */
  impact?: EvolutionRuleImpact
}

/** 规则生效前后各最多 7 天的失败与发生率统计 */
export interface EvolutionRuleImpact {
  beforeCount: number
  afterCount: number
  beforePerDay: number
  afterPerDay: number
  /** 日均下降比例；基线为 0 或观察期不足时为 null */
  changePercent: number | null
  beforeDays: number
  afterDays: number
  /** 应用前 7 天内的同类工具总调用数 */
  beforeCalls?: number
  /** 应用后观察期内的同类工具总调用数 */
  afterCalls?: number
  /** 应用前每千次工具调用失败率 */
  beforePer1k?: number
  /** 应用后每千次工具调用失败率 */
  afterPer1k?: number
  /** 按发生率计算的降幅比例（正数表示下降） */
  rateChangePercent?: number | null
  /** 健康度代谢建议 */
  health?: 'insufficient' | 'effective' | 'stale_zero' | 'ineffective' | string
}

/** 升级为 omp TTSR 流规则前的预览与历史回测结果 */
export interface EvolutionTtsrPreview {
  suggestionId: string
  name: string
  scope: string
  condition: string
  body: string
  targetPath: string
  matchCount: number
  scannedCommands: number
  matchedSamples: string[]
}

/** 升级为 omp TTSR 流规则后的落盘结果 */
export interface EvolutionTtsrPromoteResult {
  suggestionId: string
  targetPath: string
  removedFromEvolved: boolean
}

/** 自动写入的当日运行状态（引擎据此决定开机要不要跑） */
export interface EvolutionAutoState {
  enabled: boolean
  /** 上次自动运行日期 YYYY-MM-DD，空串 = 从未运行 */
  lastRunDate: string
  lastSummary: string
  lastError: string
  /** 今天还没跑过 */
  due: boolean
}

/** 自动写入结果 */
export interface EvolutionAutoApplyResult {
  applied: number
  rejected: string[]
}

/** 永久黑名单条目 */
export interface EvolutionBlockEntry {
  fp: string
  samples: EvolutionCandidateSample[]
}

export interface EvolutionSuggestionsFile {
  items: EvolutionSuggestion[]
  /** 被拒绝的指纹：永久不再提议 */
  rejectedFps: string[]
}

/** `~/.omp` 配置目录状态：`isLinked` 为真表示已迁移为目录联接 */
export interface OmpConfigDirStatus {
  ompDir: string
  exists: boolean
  isLinked: boolean
  /** 联接目标（真实路径）；未联接时为 null */
  target: string | null
}

/** 配置目录迁移结果 */
export interface OmpMigrationOutcome {
  target: string
  /** 旧副本没删干净时的残留路径（不影响使用，仅提示） */
  backupLeft: string | null
  /** 没有随迁移搬动的链接（符号链接 / 目录联接，相对配置目录的路径）；没有则为空数组 */
  skippedLinks: string[]
}

/** 配置目录迁移进度：`totalBytes` 为 0 的阶段（统计/建联/校验）只显示阶段文案 */
export interface OmpConfigMigrationProgress {
  phase: 'scanning' | 'copying' | 'linking' | 'verifying' | 'cleaning'
  copiedBytes: number
  totalBytes: number
}

// ============ 技能 / MCP 市场（Rust market.rs） ============
//
// 命令只接受来源 + 条目标识，下载地址与配置归一化都在 Rust 侧完成；这里只有
// 展示用的形状。安装前的审计链路见 docs/market.md。

export type SkillMarketSource = 'modelscope' | 'skillhub'
export type McpMarketSource = 'official' | 'modelscope'

/** 技能市场条目 */
export interface SkillMarketEntry {
  source: string
  id: string
  name: string
  description: string
  descriptionEn: string
  publisher: string
  /** 源站给出的许可证；常为空（平台没有该字段，或发布者没填） */
  license: string
  /** skillhub 有版本号；魔搭按 commit 下载，这里为空 */
  version: string
  downloads: number
  homepage: string
  category: string
  requiresApiKey: boolean
  installed: boolean
}

export interface SkillMarketPage {
  entries: SkillMarketEntry[]
  total: number
}

/** 平台安全报告（skillhub 科恩 / 云鼎） */
export interface MarketPlatformReport {
  lab: string
  status: 'benign' | 'suspicious' | 'malicious' | 'scanning' | string
  statusText: string
  url: string
}

/** 完整性校验的一项（平台签名 / 内容指纹 / 逐文件对账） */
export interface MarketIntegrityCheck {
  name: string
  ok: boolean
  detail: string
}

export interface MarketStagedFile {
  path: string
  bytes: number
}

/** 技能安装预览：审计结论 + 将落盘的内容 */
export interface SkillMarketPreview {
  stagingId: string
  source: string
  id: string
  name: string
  publisher: string
  license: string
  version: string
  homepage: string
  /** 安装后的技能目录名 */
  skillName: string
  fileCount: number
  byteCount: number
  files: MarketStagedFile[]
  /** 解压时拒绝落盘的条目 */
  rejected: string[]
  integrity: MarketIntegrityCheck[]
  platformReports: MarketPlatformReport[]
  publisherVerified: boolean
  verdict: 'clean' | 'warn' | 'risky' | 'blocked' | string
  blockedReason: string
  findings: SkillSecurityFinding[]
  probeHits: string[]
  /** 非空 = 该位置已有同名技能（覆盖前会备份） */
  existingDir: string
  deepScanned: boolean
}

export interface SkillMarketInstallOutcome {
  name: string
  dir: string
  verdict: string
  quarantined: boolean
}

/** MCP 市场条目 */
export interface McpMarketEntry {
  source: string
  id: string
  name: string
  description: string
  descriptionEn: string
  publisher: string
  website: string
  version: string
  /** stdio | remote | mixed | unsupported | 空串（列表阶段未知） */
  transport: string
  downloads: number
  /** 官方注册表状态为 active */
  verified: boolean
}

export interface McpMarketPage {
  entries: McpMarketEntry[]
  total: number
  /** official-min-chars：官方注册表按名称搜索，至少 3 个字符 */
  notice: string
}

/** 归一化后的 MCP 配置（安装时写入 mcp.json） */
export interface McpMarketDraft {
  name: string
  transport: 'stdio' | 'http' | 'sse' | string
  command?: string | null
  args: string[]
  url?: string | null
  env: Record<string, string>
  headers: Record<string, string>
}

export interface McpMarketInput {
  /** 变量名；header 类输入是规范化后的环境变量名 */
  name: string
  description: string
  secret: boolean
  required: boolean
  kind: 'env' | 'header'
}

export interface McpMarketPreview {
  source: string
  id: string
  name: string
  description: string
  descriptionEn: string
  publisher: string
  license: string
  version: string
  website: string
  repository: string
  verified: boolean
  draft: McpMarketDraft
  inputs: McpMarketInput[]
  notes: string[]
  findings: SkillSecurityFinding[]
  verdict: 'clean' | 'warn' | 'risky' | string
  /** 安装时回传；来源配置变了会被拒绝 */
  auditHash: string
  /** 来源给出的原始配置（展示用） */
  raw: string
  /** 建议的服务器名与已登记服务器重名 */
  existingName: boolean
}

export interface McpMarketInstallOutcome {
  name: string
  verdict: string
}

/** 市场来源设置：停用名单 + SkillHub 密钥状态（不回显密钥） */
export interface MarketSources {
  disabled: string[]
  skillhubKeySet: boolean
  skillhubKeyMasked: string
}
