/**
 * 桌面命令的类型化封装：前端统一从这里调用 Rust 侧命令，
 * 不直接触碰 @tauri-apps/api（bridge 内懒加载）。
 */
import { invokeCommand, isTauriRuntime } from './bridge'
import { promptDialog } from '@/components/MyUI'
import { resolveWorkspacePath } from '@/services/omp/workspace-aliases'
import type { OmpInstallChannel } from '@/config/ompInstall'
import type { OmpOpenTarget } from '@/config/ompOpen'
import type { WindowMaterial } from '@/utils/appearance'
import type { ZcodeProxyInfo } from '@/config/ompProviders'
import type { ProjectStackSnapshot, SkillCatalogUserPatch } from '@/config/skillCatalog'
import type {
  AppPerfSnapshot,
  BiliSessionStatus,
  OmpDaemonUnitsSnapshot,
  CapabilitiesSnapshot,
  SkillFilesSnapshot,
  LoginCaptureProfile,
  GitBranchEntry,
  GitCommandOutput,
  GitWorktreeEntry,
  GitCommitFile,
  GitDiffResult,
  GitFileChange,
  GitLogPage,
  GitStatus,
  McpProbeResult,
  MarketplacePluginEntry,
  MarketSources,
  McpMarketInstallOutcome,
  McpMarketPage,
  McpMarketPreview,
  McpMarketSource,
  SkillMarketInstallOutcome,
  SkillMarketPage,
  SkillMarketPreview,
  SkillMarketSource,
  ModelsPullReport,
  ModelsPushReport,
  PluginCommandResult,
  PluginDoctorCheck,
  PluginListSnapshot,
  PluginMarketplaceSource,
  PluginSourceAuditOutcome,
  PluginSourceVerifyOutcome,
  PluginUpdateCheck,
  MinimaxCodeAuthStatus,
  MinimaxCodeLoginPoll,
  MinimaxCodeLoginStart,
  SkillRepairRunResult,
  SkillScanOutcome,
  SkillSecurityState,
  OmpCatalogModel,
  CcSafetyNetState,
  CcSafetyNetProposal,
  OmpConfigEntry,
  OmpConfigEntryPatch,
  OmpConfigPatch,
  OmpConfigSnapshot,
  OmpContextFile,
  ContextBackupEntry,
  OmpCustomProvider,
  OmpInfo,
  OmpConfigDirStatus,
  OmpMigrationOutcome,
  OmpInstallStatus,
  OmpModelsConfig,
  OmpUpdateResult,
  OmpInstallResult,
  EvolutionCandidate,
  EvolutionScanResult,
  EvolutionStatus,
  EvolutionSuggestion,
  EvolutionSuggestionsFile,
  EvolutionAutoApplyResult,
  EvolutionAutoState,
  EvolutionBlockEntry,
  EvolutionTtsrPreview,
  EvolutionTtsrPromoteResult,
  ImportedProviderInfo,
  LogSettings,
  LogTail,
  LogExportResult,
  DiagnosticsPreview,
  MinimaxCreditFallbackResult,
  MinimaxCreditStatus,
  MinimaxResetCard,
  QuotaLoginProfile,
  MinimaxResetStatus,
  MinimaxResetResult,
  ModelMetadataResult,
  OpenRouterCatalogStatus,
  QuotaQueryTrace,
  QuotaScriptVars,
  QuotaSource,
  ResetResult,
  ResetStatus,
  SessionMeta,
  SessionPromptEntry,
  DesktopSessionsState,
  TestConnectionResult,
  ProbeModelHealthResult,
  ProviderModelsResult,
  ProxySettings,
  ProxyTestResult,
  TelemetryStatus,
  TelemetryErrorInput,
  RemoteCodeMode,
  RemoteSnapshot,
  RemoteTab,
  SessionPackMeta,
  SessionPullReport,
  SessionPushReport,
  SidebarSnapshot,
  UsageStats,
  WindowsTerminalFont,
  WorkflowActorRuntimeOptions,
  ZaiOauthPollResult,
  ZaiOauthStart,
  ZaiAuthStatus,
  WorkflowCapabilities,
  WorkflowDefinition,
  WorkflowRunDetail,
  WorkflowRunSummary,
  WorkflowSavedEntry,
  WorkflowScriptRunSummary,
} from './types'

export interface AgentStartOptions {
  tabId: string
  cwd: string
  /** 源项目配置发现路径；仅用于项目级配置，不改变实际工作目录 */
  projectPath?: string
  model?: string
  resume?: string
  thinking?: string
  /** 本次会话费用上限（USD）；留空不限制，必须为有限正数 */
  maxCost?: number
  /** Agent 管理页禁用能力直传的 CLI flags（--no-extensions 等） */
  cliFlags?: string[]
  /**
   * 项目的附加工作区目录（绝对路径）。Rust 端逐条映射为 omp 的 `--add-dir`
   * （一个会话可跨多个根）。目录不存在时启动失败；老版本 omp 不支持该参数时
   * 由 Rust 侧探测后整体丢弃（退化成单工作区）。
   */
  extraDirs?: string[]
  /** 禁用能力聚合出的工具排除清单（Rust 端映射为 --tools 白名单） */
  excludedTools?: string[]
  /** 精确内置工具白名单（搭配 cliFlags 的 --no-tools，供只读临时会话使用） */
  allowedTools?: string[]
  /** 追加到 omp 系统提示词的文本（Rust 端映射为 --append-system-prompt，如输出语言偏好） */
  appendSystemPrompt?: string
  /** HTTP 代理地址（Rust 端注入 HTTP(S)_PROXY 环境变量） */
  proxy?: string
  /** 路径护栏允许列表（JSON 字符串数组）；非空时 Rust 挂载护栏扩展并注入 OMP_DESKTOP_GUARD_PATHS */
  guardPaths?: string
  /** 护栏弹窗/拦截文案的界面语言（`zh-CN` / `en`）；Rust 注入 OMP_DESKTOP_GUARD_LOCALE，扩展据此单语输出 */
  guardLocale?: string
  /** 引擎级工具审批档位（Rust 端写进本会话的 --config overlay）；留空 = 交给 omp 自己的 config.yml */
  approvalMode?: string
  /** 本会话的子代理模型覆写（键 `*` 由 Rust 展开为全部已发现子代理，用于同主模型与统一模型策略） */
  agentModelOverrides?: Record<string, string>
  /**
   * 本会话允许使用的专家团成员（子智能体名白名单）。
   *
   * `undefined` = 该项目没绑定专家团，不控制（全部团可用）。有值时 Rust 端反算成
   * overlay 的 `task.disabledAgents`（已装全部 `team-` 成员 − 这份名单），只收窄
   * 团队型子智能体；用户手写与按部门导入的散装角色不受影响。
   */
  expertAgents?: string[]
  /**
   * 本会话允许加载的 MCP 服务器名（白名单；`undefined` = 不做 MCP 白名单控制）。
   *
   * Rust 端反算成 overlay `disabledExtensions`：写入「全部已登记服务器 − 这份名单」
   * 的 `mcp:<name>` 条目，omp 在发现阶段就跳过（不 spawn、不挂工具、不占 token）。
   * 只对当前进程生效：不改 `mcp.json`，重开会话即回到默认集（白名单默认空）。
   */
  mcpAllowed?: string[]
  /** 远程开发：已配置主机 id 与远端绝对工作区；桌面本地专用 */
  remoteHostId?: string
  remoteWorkspace?: string
  /** 已确认接管残留工作区锁 */
  remoteForce?: boolean
  /** 远程控制（relay）发起的会话不挂应用控制工具 */
  disableAppControl?: boolean
}

export interface SavedTranscriptOutput {
  path: string
  folder: string
  bytes: number
  lines: number
  format: 'json' | 'text'
}

/** 单个模型在某会话里的累计用量（会话级「按模型分布」的数据源） */
export interface SessionModelUsage {
  model: string
  turns: number
  input: number
  output: number
  reasoning: number
  cache_read: number
  cache_write: number
  total_tokens: number
}

/** 会话累计用量（对应 Rust 的 SessionUsage，字段一一对应） */
export interface SessionUsage {
  /** 已扫描到的字节偏移；下次只读新增的那截 */
  bytes_scanned: number
  file_size: number
  modified: number
  /** assistant 回合数 */
  turns: number
  input: number
  output: number
  cache_read: number
  cache_write: number
  reasoning: number
  /** 累计 token（input + output + cacheRead + cacheWrite） */
  total_tokens: number
  /** 各轮「末次回答 − 提问」之和（ms），不含提问间空闲 */
  elapsed_ms: number
  updated_at: number
  /** 会话级按模型分布；旧版后端不返回时为 undefined，调用方一律 `?? []` */
  by_model?: SessionModelUsage[]
}

export interface PtyStartOptions {
  tabId: string
  cwd?: string
  shellPath?: string
  cols?: number
  rows?: number
}

export function startAgent(options: AgentStartOptions): Promise<void> {
  return invokeCommand('agent_start', { ...options })
}

export function sendAgentInput(tabId: string, line: string): Promise<void> {
  return invokeCommand('agent_send', { tabId, line })
}

export function stopAgent(tabId: string): Promise<void> {
  return invokeCommand('agent_stop', { tabId })
}

/**
 * 改写该会话的审批档位 overlay（Rust 端 set_approval_overlay）。
 *
 * 只在会话进程运行时有意义：omp 的配置 watcher 会重载该文件，之后每次工具执行
 * 都按新档位判定——不需要重启会话。会话没起来时报错（文件不存在），不静默成功。
 */
export function setApprovalOverlay(tabId: string, mode: string): Promise<void> {
  return invokeCommand('set_approval_overlay', { tabId, mode })
}

/**
 * 热更新会话 overlay 中的 `task.agentModelOverrides`（主会话切换模型或修改子代理模型策略时调用）。
 */
export function setSessionAgentModelOverrides(
  tabId: string,
  overrides: Record<string, string>,
  workspace?: string,
): Promise<void> {
  return invokeCommand('set_session_agent_model_overrides', {
    tabId,
    workspace: workspace || undefined,
    overrides,
  })
}

export interface CrossSessionProjectEntry {
  path: string
  name: string
}

export interface CrossSessionSyncPayload {
  enabled: boolean
  defaultMode: string
  outputLanguage: string
  projects: CrossSessionProjectEntry[]
}

/** 将已登记的本机项目列表与跨项目协作设置同步给 Rust 本地桥接服务 */
export function crossSessionSyncConfig(config: CrossSessionSyncPayload): Promise<void> {
  return invokeCommand('cross_session_sync_config', { config })
}

/**
 * 计划待确认闸门（会话态）：关掉/恢复引擎的 todo 自动续跑提醒。
 *
 * pending=true 写 `todo.reminders: false`，false 恢复 true。与审批档位共用同一份
 * overlay 文件（Rust 端读-改-写，另外两个键原样保留），omp 的 watcher 热重载，
 * 不需要重启会话。会话没起来时报错（overlay 不存在），不静默成功。
 */
export function setPlanPending(tabId: string, pending: boolean): Promise<void> {
  return invokeCommand('set_plan_pending', { tabId, pending })
}

/**
 * 会话级 MCP 名单热生效：把新的允许集写进本会话的 `--config` overlay（不重启进程）。
 *
 * 与审批档位/计划闸门共用同一份 overlay、同一种读-改-写（另外三类键原样保留）。
 * omp 把 `--config` overlay 也纳入配置轮询（500ms 轮询 + 200ms debounce），
 * 改完约 0.7s 生效；随后前端再发一条 `/mcp reload` 触发 MCP 重新发现。
 *
 * 只有引擎版本达到 `liveMcpReloadMinVersion` 时才该调用：旧版把 RPC 侧的
 * `/mcp reload` 实现成空操作（只重发命令列表），改了 overlay 也不会重连。
 */
export function setSessionMcpOverlay(
  tabId: string,
  allowed: string[],
  workspace?: string,
): Promise<void> {
  return invokeCommand('set_session_mcp_allowed', {
    tabId,
    allowed,
    workspace: workspace || null,
  })
}

/**
 * 计划正文落盘/回读（`<app_data>/plans/<sessionId>.md`）。
 *
 * 为什么需要：智能计划把计划当普通助手消息渲染，而 omp 的上下文压缩会改写消息流
 * ——长会话压缩后计划正文消失，待确认卡片与「恢复后接着做」的依据一起丢。
 * 引擎自带的 plan mode 用 `local://<slug>-plan.md` 解决同一问题，但它没接到
 * RPC 命令表上，所以桌面端自己存一份。
 *
 * 传空正文字节视作删除（Rust 侧判定），调用方不必区分。
 */
export function saveSessionPlan(sessionId: string, content: string): Promise<void> {
  return invokeCommand('save_session_plan', { sessionId, content })
}

/** 读回计划正文；会话没有计划时返回空串（不是错误） */
export function loadSessionPlan(sessionId: string): Promise<string> {
  return invokeCommand<string>('load_session_plan', { sessionId })
}

/** 删除某会话的计划文件；不存在视作成功 */
export function removeSessionPlan(sessionId: string): Promise<void> {
  return invokeCommand('remove_session_plan', { sessionId })
}

export function startPty(options: PtyStartOptions): Promise<void> {
  return invokeCommand('pty_start', { ...options })
}

export function sendPtyInput(tabId: string, data: string): Promise<void> {
  return invokeCommand('pty_input', { tabId, data })
}

export function resizePty(tabId: string, cols: number, rows: number): Promise<void> {
  return invokeCommand<void>('pty_resize', { tabId, cols, rows })
}

/**
 * 读 Windows Terminal PowerShell profile 的字体配置。
 * Rust 侧读不到（无 WT / JSON 损坏 / 字段缺失）→ 返回 null，前端 fallback 到通用字体探测。
 * 浏览器预览模式下 mock 未注册该命令 → 返回 undefined，统一在 wrapper 归一为 null。
 */
export function readWindowsTerminalFont(): Promise<WindowsTerminalFont | null> {
  return invokeCommand<WindowsTerminalFont | null | undefined>('read_windows_terminal_font').then(
    (value) => value ?? null,
  )
}

export function stopPty(tabId: string): Promise<void> {
  return invokeCommand('pty_stop', { tabId })
}

/**
 * 列出会话：`refresh = false` 只读本地索引缓存（毫秒级，首屏直出），
 * `refresh = true` 做增量扫描（只解析 mtime/size 变化的文件）并回写缓存。
 *
 * 项目改路径后 omp 会话文件里记的 cwd 仍是旧地址：在扫描出口统一经别名表换算，
 * 侧栏分组 / 归档过滤 / resume 的 `--cwd` 因此全部看到新路径（历史会话随迁）。
 */
export async function listSessions(limit = 300, refresh = false): Promise<SessionMeta[]> {
  const sessions = await invokeCommand<SessionMeta[]>('list_sessions', { limit, refresh })
  return sessions.map((session) =>
    session.cwd ? { ...session, cwd: resolveWorkspacePath(session.cwd) } : session,
  )
}

/**
 * 桌面端会话白名单：运行期记账与一次性基线。
 *
 * 会话文件里没有「客户端来源」字段，只有桌面端自己知道哪些会话是它开的；
 * 侧栏按 `SessionMeta.owned` 过滤（见 `services/omp/desktop-sessions.ts`）。
 */
export function markDesktopSession(files: string[]): Promise<DesktopSessionsState> {
  return invokeCommand<DesktopSessionsState>('mark_desktop_session', { files })
}

export function desktopSessionsState(): Promise<DesktopSessionsState> {
  return invokeCommand<DesktopSessionsState>('desktop_sessions_state')
}

export function enableDesktopOnly(running: string[]): Promise<DesktopSessionsState> {
  return invokeCommand<DesktopSessionsState>('enable_desktop_only', { running })
}

/**
 * 全部历史提问（Ctrl+K 的「问题」域）。
 *
 * 数据源是 Rust 侧的落盘索引（`~/.omp/agent/.ompdesktop/prompts-index.json`）：
 * 首次全量扫一遍会话文件，之后只重扫 mtime/size 变过的文件。返回的是全量清单
 * （实测 3131 条），过滤交给命令面板自己的输入框，所以不在 Rust 侧做关键词筛选。
 */
export async function listSessionPrompts(): Promise<SessionPromptEntry[]> {
  const entries = await invokeCommand<SessionPromptEntry[]>('list_session_prompts')
  return entries.map((entry) => (entry.cwd ? { ...entry, cwd: resolveWorkspacePath(entry.cwd) } : entry))
}

/** 将超长工具输出写入应用缓存目录；目标路径完全由 Rust 生成，不接受前端传绝对路径。 */
export function saveTranscriptOutput(toolName: string, text: string): Promise<SavedTranscriptOutput> {
  return invokeCommand<SavedTranscriptOutput>('save_transcript_output', { toolName, text })
}

/** 保存前端生成的导出文件（图表 SVG / PNG）：桌面端先经保存对话框选路径 */
export function saveExportFile(path: string, base64: string): Promise<void> {
  return invokeCommand('save_export_file', { path, base64 })
}

/** 回收站彻底删除：删除 agent sessions 目录内的会话文件（Rust 端做目录边界校验） */
export function deleteSessions(files: string[]): Promise<number> {
  return invokeCommand<number>('delete_sessions', { files })
}

/**
 * 复制会话：整段历史落成一份**独立**的新会话文件（新 id、无父会话），返回副本元信息。
 *
 * 与 omp `fork` 的区别：fork 把当前进程搬去新文件并写 `parentSession`，侧栏按
 * 家族折叠后只剩一条；这里的副本是独立根，两条会话各自往下处理、侧栏都能看见。
 */
export function copySession(file: string): Promise<SessionMeta> {
  return invokeCommand<SessionMeta>('copy_session', { file })
}

/** 读取桌面侧会话级精简标记表（`session-lean.json` 的 session id 列表）。 */
export function listSessionLean(): Promise<string[]> {
  return invokeCommand<string[]>('session_lean_list')
}

/** 增删会话级精简标记（桌面侧独立文件，不改 omp 会话 JSONL）。 */
export function setSessionLean(ids: string[], lean: boolean): Promise<void> {
  return invokeCommand('session_lean_set', { ids, lean })
}

/**
 * 被侧栏折叠掉的会话副本（同一会话的第 2..n 个文件，omp `--resume` 每次 fork 一个）。
 *
 * 侧栏按家族去重后不展示它们，但文件仍在磁盘上；这个列表让用户在回收站
 * 里看见并批量清理。`keptFile` 指向家族里保留的那条，UI 据此标注「与哪条重复」。
 */
export interface SessionDuplicate {
  session: SessionMeta
  keptFile: string
  keptId: string
}

/** 列出被折叠的会话副本（回收站「重复副本」分区数据源） */
export function listSessionDuplicates(limit = 500): Promise<SessionDuplicate[]> {
  return invokeCommand<SessionDuplicate[]>('list_session_duplicates', { limit })
}

/**
 * 会话累计 token / 耗时：扫会话 jsonl 累加（Rust 端增量，只读新增字节）。
 *
 * 这是唯一可信的累计口径 —— 引擎的 `get_session_stats` 只累加它**当前**的消息数组，
 * 压缩会把压缩点之前的消息移出数组，于是同一场会话压缩前 4.6 亿、重开后只剩 7000 万。
 * 账本落在 `.ompdesktop/session-usage.json`，删除会话时不清，会话没了统计还在。
 */
export function sessionUsage(file: string): Promise<SessionUsage> {
  return invokeCommand<SessionUsage>('session_usage', { file })
}

/**
 * 会话文件尾部状态：上一次回合是否没跑完（启动兜底判据）。
 *
 * `true` = 停在 toolResult / toolUse 等中途；`false` = assistant 已终态收尾；
 * `null` = 窗口内没有可解析的 message（调用方跳过，不误报）。
 */
export function getSessionTailState(file: string): Promise<boolean | null> {
  return invokeCommand<boolean | null>('get_session_tail_state', { file })
}

export interface SessionHistoryPage {
  messages: unknown[]
  nextCursor?: string | null
  hasMore: boolean
  totalMessages: number
  leafId?: string | null
  warnings: string[]
}

export interface SessionHistorySearchHit {
  historyIndex: number
  role: string
  snippet: string
  cursor: string
  timestamp?: number | null
}

export interface SessionHistorySearch {
  hits: SessionHistorySearchHit[]
  totalMatches: number
  truncated: boolean
  leafId?: string | null
}

export function getSessionHistoryPage(
  file: string,
  cursor?: string,
  limit?: number,
  maxBytes?: number,
): Promise<SessionHistoryPage> {
  return invokeCommand<SessionHistoryPage>('get_session_history_page', {
    file,
    ...(cursor ? { cursor } : {}),
    ...(limit !== undefined ? { limit } : {}),
    ...(maxBytes !== undefined ? { maxBytes } : {}),
  })
}

export function searchSessionHistory(
  file: string,
  query: string,
  limit?: number,
): Promise<SessionHistorySearch> {
  return invokeCommand<SessionHistorySearch>('search_session_history', {
    file,
    query,
    ...(limit !== undefined ? { limit } : {}),
  })
}

export function getLargeFrameChunk(token: string, offset: number, maxBytes?: number): Promise<string> {
  return invokeCommand<string>('get_large_frame_chunk', {
    token,
    offset,
    ...(maxBytes !== undefined ? { maxBytes } : {}),
  })
}

export function getOmpInfo(): Promise<OmpInfo> {
  return invokeCommand<OmpInfo>('get_omp_info')
}

/** `~/.omp` 状态：是否存在、是否已迁移成目录联接、联接到哪里 */
export function getOmpConfigDirStatus(): Promise<OmpConfigDirStatus> {
  return invokeCommand<OmpConfigDirStatus>('get_omp_config_dir_status')
}

/** 把 `~/.omp` 搬到 target 并建立目录联接（阻塞到迁移完成，数据量大时分钟级） */
export function migrateOmpConfigDir(target: string): Promise<OmpMigrationOutcome> {
  return invokeCommand<OmpMigrationOutcome>('migrate_omp_config_dir', { target })
}

/** 检查本机 omp 的安装状态（版本 / 路径 / 渠道），未安装时 error 给出原因 */
export function checkOmpInstall(): Promise<OmpInstallStatus> {
  return invokeCommand<OmpInstallStatus>('check_omp_install')
}

/**
 * 后台静默更新 omp：只传安装渠道，具体命令由 Rust 白名单映射并隐藏窗口执行，
 * 全程不打开终端，输出随结果返回。`targetVersion` 是版本检查时已验证二进制对齐的
 * 版本号，Rust 侧钉版本安装（空 / 非法则退回渠道默认的 @latest）。
 */
export function updateOmp(channel: OmpInstallChannel, targetVersion?: string): Promise<OmpUpdateResult> {
  return invokeCommand<OmpUpdateResult>('update_omp', { channel, targetVersion })
}

/** 一键安装 / 修复 omp CLI：install 未安装；repair 已装但无法启动（如 bun 过旧） */
export function installOmp(mode: 'install' | 'repair'): Promise<OmpInstallResult> {
  return invokeCommand<OmpInstallResult>('install_omp', { mode })
}

/* ---------- omp gc：存储垃圾回收 ---------- */

/**
 * 可选的清理项（对应 `omp gc` 的布尔/取值开关）。
 *
 * 固定枚举而非任意字符串：Rust 侧有一道同名白名单，这里给的是**编译期受控**的
 * 子集，双重收口后才拼命令行。
 */
export const OMP_GC_FLAGS = [
  '--blobs',
  '--archive',
  '--wal',
  '--stale',
  '--compress',
  '--strip',
] as const
export type OmpGcFlag = (typeof OMP_GC_FLAGS)[number]

/** `omp gc` 的执行结果（Rust 侧结构） */
export interface OmpGcResult {
  ok: boolean
  /** 是否真的执行了清理（false = 仅预览，没动任何文件） */
  applied: boolean
  /** omp 的原始输出（人可读，直接展示） */
  output: string
  exitCode: number | null
  error: string
}

/** 预览清理范围：omp 的 gc 默认就是 dry-run，不传 --apply 不会改动任何文件。 */
export function ompGcPreview(flags: OmpGcFlag[] = []): Promise<OmpGcResult> {
  return invokeCommand<OmpGcResult>('omp_gc_preview', { flags: [...flags] })
}

/**
 * 真正执行清理：**不可逆**（会归档冷会话、回收 blob、压缩文件）。
 * 调用方必须先经对话框二次确认。
 */
export function ompGcApply(flags: OmpGcFlag[] = []): Promise<OmpGcResult> {
  return invokeCommand<OmpGcResult>('omp_gc_apply', { flags: [...flags] })
}

/* ---------- omp commit：让引擎生成提交信息 ---------- */

/** `omp commit --dry-run` 的结果 */
export interface OmpCommitMessage {
  ok: boolean
  /**
   * omp 原样输出。**人读文本**，不是 JSON——`omp commit` 没有 `--json`。
   * 所以只做「填进提交框让用户改」，不做结构化解析。
   */
  output: string
  exitCode: number | null
  error: string
}

/**
 * 让 omp 读当前仓库的 diff 生成提交信息。
 *
 * 两个必须知道的约束：
 * 1. Rust 侧**恒带 `--dry-run`**，不会真的提交、不会改 CHANGELOG、不推送。
 *    提交与否由用户在 Git 面板里点。
 * 2. **会调用模型产生费用**。调用方必须先经对话框确认。
 *
 * 不开放附加上下文参数：自由文本要过 Windows 的 cmd /C，是注入面。
 */
export function ompCommitGenerate(cwd: string, model?: string): Promise<OmpCommitMessage> {
  return invokeCommand<OmpCommitMessage>('omp_commit_generate', { cwd, model })
}

/** 用外部程序打开当前项目目录（explorer = 系统文件管理器；vscode = 以该目录为工作区打开） */
export function openInApp(target: OmpOpenTarget, path: string): Promise<void> {
  return invokeCommand('open_in_app', { target, path })
}

/**
 * 用系统默认关联程序打开文件（图片 → 看图，.html → 浏览器，目录 → 文件管理器）。
 * 可执行/脚本扩展名由 Rust 侧拒绝。
 */
export function openFile(path: string): Promise<void> {
  return invokeCommand('open_file', { path })
}

/** 用系统默认浏览器打开 http(s) 链接（Rust 侧只放行 http/https） */
export function openExternalUrl(url: string): Promise<void> {
  return invokeCommand('open_url', { url })
}

/** 在独立私网 WebView 中打开项目预览（仅桌面端可用）。 */
export function openProjectPreview(url: string): Promise<void> {
  return invokeCommand('open_project_preview', { url })
}

/** 用系统默认程序打开导出的会话 HTML（Rust 侧只放行已存在的 .html 文件） */

export function openHtmlExport(path: string): Promise<void> {
  return invokeCommand('open_html_export', { path })
}

/**
 * 读一张本地图片为 base64（Rust `read_image_file`）。
 *
 * 只在 Tauri 运行时用得上：文件拖入被 `onDragDropEvent` 接管时前端拿不到 `File`，
 * 只有路径。粘贴走 HTML5 paste，能直接拿到 `File`，不需要这条。
 *
 * 返回的 `data` 是纯 base64（无 `data:` 前缀），与 `FileReader` 那条路同构，
 * 两条链路可以共用同一个 `ComposerImage` 结构。
 */
export function readImageFile(path: string): Promise<{ data: string; mimeType: string }> {
  return invokeCommand<[string, string]>('read_image_file', { path }).then(([data, mimeType]) => ({
    data,
    mimeType,
  }))
}

/**
 * 导入本地图片为壁纸：Rust 侧复制进 `app_local_data/wallpapers/`，返回副本绝对路径。
 *
 * 必须走这一步而不是直接 `convertFileSrc(用户路径)`：asset 协议 scope 只授权
 * 图片/桌面/下载/文档等目录，图库放在别处（如 `D:\相册与图片`）时请求会被 403，
 * 而 URL 看起来合法——toast 报成功、重启后却一片空白。副本落在自管目录内，
 * scope 恒定放行，原图之后被移动也不影响。
 *
 * 幂等：传入路径已在壁纸目录内时原样返回，不重复复制（重启自愈走这条）。
 */
export function importWallpaper(path: string): Promise<string> {
  return invokeCommand<string>('import_wallpaper', { path })
}

/**
 * 切换主窗口背景材质（不透明 / 纯透明 / Windows 亚克力）。
 * 仅桌面主窗口有效：辅助小窗调用会被 Rust 侧拒绝，远程端该命令为 deny。
 */
export function setWindowMaterial(mode: WindowMaterial, dark: boolean): Promise<void> {
  return invokeCommand('set_window_material', { mode, dark })
}

/**
 * 系统剪贴板里的文件路径（资源管理器复制/剪切的那批）。
 *
 * WebView2 的 paste 事件里 `File.path` 恒为 null（实测），附件通道又是路径制的，
 * 所以只能问 Rust 要剪贴板的 `CF_HDROP`。浏览器预览没有系统剪贴板，返回空数组。
 */
export async function clipboardFilePaths(): Promise<string[]> {
  const { isTauriRuntime } = await import('./bridge')
  if (!isTauriRuntime()) return []
  return invokeCommand<string[]>('clipboard_file_paths')
}

/**
 * Gitee release 列表页 HTML（Rust `fetch_releases_page`）。
 *
 * 为什么由 Rust 取：该页没有 `Access-Control-Allow-Origin`，webview 里直接
 * fetch 会被 CORS 挡下；而匿名调用 API v5 已被 Gitee 限流成 403。
 */
export function fetchReleasesPage(): Promise<string> {
  return invokeCommand<string>('fetch_releases_page')
}

/**
 * 应用更新包下载（Rust 侧 reqwest 落盘到应用配置目录），返回本地安装器路径。
 * 进度经 `app-update://progress` 事件推送（前端走 listenChannel 订阅），不在这里返回。
 */
export function downloadAppUpdate(url: string): Promise<string> {
  return invokeCommand<string>('download_app_update', { url })
}

/**
 * 静默安装已下载的更新包并重启应用。
 * 注意：调用成功后当前进程会立即退出（由重启脚本接管安装与拉起新版本）。
 */
export function installAppUpdate(installer: string): Promise<void> {
  return invokeCommand('install_app_update', { installer })
}

/** 遥测本地状态；浏览器预览由 mock 返回，不联网。 */
export function telemetryGet(): Promise<TelemetryStatus> {
  return invokeCommand<TelemetryStatus>('telemetry_get')
}

/** 开关遥测；关闭后清空待发送队列，不删除服务端已有统计。 */
export function telemetrySet(enabled: boolean): Promise<TelemetryStatus> {
  return invokeCommand<TelemetryStatus>('telemetry_set', { enabled })
}

/** 首次说明的唯一确认入口；关闭会清空本地待发送队列。 */
export function telemetryAcknowledge(enabled: boolean): Promise<TelemetryStatus> {
  return invokeCommand<TelemetryStatus>('telemetry_acknowledge', { enabled })
}

export function telemetryRecordError(input: TelemetryErrorInput): Promise<void> {
  return invokeCommand<void>('telemetry_record_error', { input })
}

/** 前端限流/丢弃计数回传 Rust 遥测健康桶（按小时汇总后上报 telemetry_health）。 */
export function telemetryHealthNote(metric: string, value: number): Promise<void> {
  return invokeCommand<void>('telemetry_health_note', { metric, value })
}

/** 应用日志目录绝对路径（反馈弹窗展示 + 一键打开） */
export function appLogDir(): Promise<string> {
  return invokeCommand<string>('app_log_dir')
}

/** 当前日志设置（保留天数 + 可调区间），设置页回填用 */
export function appLogSettings(): Promise<LogSettings> {
  return invokeCommand<LogSettings>('app_log_settings')
}

/**
 * 修改日志保留天数。Rust 侧落盘到 `app_data/logging.json` 并立即巡检一次，
 * 返回落定后的设置（回显以 Rust 为准，前端不做二次兜底）。
 */
export function setLogRetention(days: number): Promise<LogSettings> {
  return invokeCommand<LogSettings>('set_log_retention', { days })
}

/**
 * 取日志尾部（默认 64KB，上限 256KB），反馈弹窗「复制日志」用。
 * 让用户提 Issue 时能直接贴出最近日志，而不用自己去目录里手抄。
 */
export function appLogTail(bytes?: number): Promise<LogTail> {
  return invokeCommand<LogTail>('app_log_tail', { bytes: bytes ?? null })
}

/** 本地诊断包预览：最近 24 小时 WARN/ERROR + 遥测摘要，全部已脱敏。 */
export interface DesktopTransferSnapshot {
  prompts?: unknown
  personas?: unknown
  memories?: unknown
  worktreeOwners?: unknown
  welcomeDrafts?: unknown
}

export interface DesktopTransferReport {
  imported: string[]
  skipped: string[]
}

export function desktopTransferExport(
  welcomeDrafts?: unknown,
  snapshot?: DesktopTransferSnapshot,
): Promise<unknown> {
  return invokeCommand('desktop_transfer_export', { welcomeDrafts, snapshot })
}

export function desktopTransferImport(payload: unknown): Promise<DesktopTransferReport> {
  return invokeCommand('desktop_transfer_import', { payload })
}

export function desktopTransferImportLegacy(key: string, raw: string): Promise<void> {
  return invokeCommand('desktop_transfer_import_legacy', { key, raw })
}

export function diagnosticsPreview(): Promise<DiagnosticsPreview> {
  return invokeCommand<DiagnosticsPreview>('diagnostics_preview')
}

/** 仅桌面本地导出诊断包；cancelled 为预览中要排除的日志 id。 */
export function exportDiagnostics(
  preview: DiagnosticsPreview,
  cancelled: number[] = [],
): Promise<LogExportResult> {
  return invokeCommand<LogExportResult>('export_diagnostics', { preview, cancelled })
}

/** 会话恢复诊断时间线（固定扫描 ~/.omp/logs/omp.*.log，最多 200 条）。 */
export interface OmpSessionTimelineEntry {
  at: string
  level: string
  message: string
  pid: number
}

export function readOmpSessionTimeline(sessionId: string): Promise<OmpSessionTimelineEntry[]> {
  return invokeCommand<OmpSessionTimelineEntry[]>('read_omp_session_timeline', { sessionId })
}

/** 远程 Web 端回传脱敏错误摘要；Rust 只接受 warn/error */
export function remoteClientLog(level: 'warn' | 'error', message: string, context: Record<string, unknown>): Promise<void> {
  return invokeCommand<void>('remote_client_log', { level, message, context })
}

export function getUsageStats(): Promise<UsageStats> {
  return invokeCommand<UsageStats>('get_usage_stats')
}

/**
 * 应用进程树的 CPU / 内存快照（页脚展示用）。
 *
 * 每次调用都会在 Rust 侧与上一拍做 CPU 时间差分，因此**必须按固定间隔调用**：
 * 间隔过短读数噪声大，间隔过长读数过时。首次调用没有基线，cpuPercent 为 null。
 */
export function appPerfSnapshot(): Promise<AppPerfSnapshot> {
  return invokeCommand<AppPerfSnapshot>('app_perf_snapshot')
}

export function ompDaemonUnits(): Promise<OmpDaemonUnitsSnapshot> {
  return invokeCommand<OmpDaemonUnitsSnapshot>('omp_daemon_units')
}

/** 桌宠窗口开关（Rust 侧懒创建/隐藏，与悬浮球同机制） */
export function petSet(visible: boolean): Promise<void> {
  return invokeCommand('pet_set', { visible })
}

/**
 * 桌宠右键菜单：在鼠标处弹出原生菜单（窗口已收紧到精灵大小，HTML 菜单放不下）。
 * 文案按当前语言传入；选择结果经 pet://menu 事件回到桌宠窗口。
 */
export function petOpenMenu(labels: {
  random: string
  manage: string
  hide: string
}): Promise<void> {
  return invokeCommand('pet_open_menu', { labels })
}

/**
 * 浏览器预览模式的路径输入。
 *
 * 用 MyUI 的 `promptDialog` 而不是 `window.prompt`：原生弹窗无法 i18n、
 * 样式不可控，且在部分 webview 里会被拦截。桌面运行时走原生对话框，
 * 这条分支只在 `pnpm dev` 开浏览器时命中。
 */
async function promptPathInPreview(title: string): Promise<string | null> {
  const value = await promptDialog({
    message: `${title}（预览模式：请输入完整路径）`,
    title,
  })
  const trimmed = value?.trim()
  return trimmed ? trimmed : null
}

/** 选择文件夹：桌面走原生对话框；远程 Web 端由桌面端弹框（命令桥）；预览回落输入框 */
export async function pickFolder(title: string): Promise<string | null> {
  const { canInvokeCommands, isTauriRuntime } = await import('./bridge')
  if (isTauriRuntime()) {
    const { open } = await import('@tauri-apps/plugin-dialog')
    const picked = await open({ directory: true, title, multiple: false })
    return typeof picked === 'string' ? picked : null
  }
  if (canInvokeCommands()) {
    const picked = await invokeCommand<string | null>('pick_directory', { title })
    return picked || null
  }
  return promptPathInPreview(title)
}

/** 选择附件文件（多选）：桌面返回绝对路径，浏览器预览只能拿到文件名 */
export async function pickFiles(title: string): Promise<string[]> {
  const { isTauriRuntime } = await import('./bridge')
  if (isTauriRuntime()) {
    const { open } = await import('@tauri-apps/plugin-dialog')
    const picked = await open({ title, multiple: true, directory: false })
    if (!picked) return []
    return Array.isArray(picked) ? picked : [picked]
  }
  return new Promise((resolve) => {
    const input = document.createElement('input')
    input.type = 'file'
    input.multiple = true
    input.addEventListener('change', () => {
      resolve(Array.from(input.files ?? []).map((file) => file.name))
    })
    input.addEventListener('cancel', () => resolve([]), { once: true })
    input.click()
  })
}

// ============ 模型管理（omp models.yml） ============

export function readModelsConfig(): Promise<OmpModelsConfig> {
  return invokeCommand<OmpModelsConfig>('read_models_config')
}

/** 新增/更新一个自定义供应商（整体覆盖其 models 列表） */
export function saveModelsProvider(provider: OmpCustomProvider): Promise<void> {
  return invokeCommand('save_models_provider', { provider })
}

export function deleteModelsProvider(id: string): Promise<void> {
  return invokeCommand('delete_models_provider', { id })
}

/** `omp models --json`：自动获取上下文长度 / 类型 / 最大输出 */
export function listOmpModels(cwd?: string): Promise<OmpCatalogModel[]> {
  return invokeCommand<OmpCatalogModel[]>('list_omp_models', { cwd: cwd || null })
}

/** 从其它工具的配置文件导入供应商（path 缺省 = 按各工具默认路径探测） */
export function importProviderConfig(source: string, path?: string): Promise<ImportedProviderInfo[]> {
  return invokeCommand<ImportedProviderInfo[]>('import_provider_config', { source, path: path || null })
}

/** 打开系统文件选择框挑配置文件（json / yml / yaml） */
export async function pickConfigFile(title: string): Promise<string | null> {
  const { isTauriRuntime } = await import('./bridge')
  if (isTauriRuntime()) {
    const { open } = await import('@tauri-apps/plugin-dialog')
    const picked = await open({
      title,
      multiple: false,
      directory: false,
      filters: [
        { name: 'config', extensions: ['json', 'jsonc', 'yml', 'yaml'] },
        { name: 'all', extensions: ['*'] },
      ],
    })
    return typeof picked === 'string' ? picked : null
  }
  return promptPathInPreview(title)
}

// ============ omp 全局设置（config.yml：模型角色 / 界面 / 行为 / 搜索） ============

/** 读取 omp 全局配置与当前工作区项目级配置状态 */
export function readOmpConfig(cwd?: string): Promise<OmpConfigSnapshot> {
  return invokeCommand<OmpConfigSnapshot>('read_omp_config', { cwd: cwd || null })
}

/** 保存配置改动：只覆盖 patch 给出的键，其余键原样保留；返回保存后的最新快照 */
export function saveOmpConfig(patch: OmpConfigPatch, cwd?: string): Promise<OmpConfigSnapshot> {
  return invokeCommand<OmpConfigSnapshot>('save_omp_config', { patch, cwd: cwd || null })
}

/**
 * 高级：整份 YAML 覆盖写入（Rust 侧先校验可解析且根节点为映射）。
 *
 * `baseRevision` 是读取时拿到的内容指纹：磁盘内容在此之后被外部改过（另一窗口、
 * 手改文件、omp CLI）时 Rust 会拒绝覆盖，避免无声吞掉那些改动。此时 error 以
 * `CONFIG_CONFLICT__` 开头，调用方据此提示「请重新读取」。
 */
export function writeOmpConfigRaw(raw: string, baseRevision?: string, cwd?: string): Promise<OmpConfigSnapshot> {
  return invokeCommand<OmpConfigSnapshot>('write_omp_config_raw', {
    raw,
    baseRevision: baseRevision ?? null,
    cwd: cwd || null,
  })
}

/** Rust 抛出的整份覆盖写冲突错误前缀（见 omp_config::CONFLICT_RAW_WRITE） */
export const CONFIG_CONFLICT_PREFIX = '__CONFIG_CONFLICT__ '

export function isConfigConflictError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return message.includes(CONFIG_CONFLICT_PREFIX)
}

/** `omp config list`：列出 omp 支持的全部设置项（分组 / 类型 / 枚举取值 / 当前值） */
export function listOmpConfigEntries(cwd?: string): Promise<OmpConfigEntry[]> {
  return invokeCommand<OmpConfigEntry[]>('list_omp_config_entries', { cwd: cwd || null })
}

/** 按 dotted key 批量写回设置项；返回保存后的最新快照 */
export function saveOmpConfigEntries(entries: OmpConfigEntryPatch[], cwd?: string): Promise<OmpConfigSnapshot> {
  return invokeCommand<OmpConfigSnapshot>('save_omp_config_entries', { entries, cwd: cwd || null })
}

// ============ 本地听写模型（镜像下载 + 运行时预装 + worker 重启） ============
//
// omp 自己下载语音模型时硬编码 huggingface.co（国内必然失败），模型也只覆盖欧洲语言；
// 桌面端因此接管「准备」这一步：从可达镜像把 whisper-small 落到 omp 的缓存目录。

/** 确保听写模型与运行时就绪（幂等；首次会下载约 250 MB）。进度走 `dictation-model-progress` 事件 */
export function prepareDictationModel(): Promise<void> {
  return invokeCommand<void>('prepare_dictation_model')
}

/** 结束 omp 的常驻语音 worker（切换模型 / 遇到 LoadLibrary 冲突时重启）；返回结束的进程数 */
export function restartDictationWorker(): Promise<number> {
  return invokeCommand<number>('restart_dictation_worker')
}

// ============ 插件管理（omp plugin CLI） ============
//
// 已装清单 / doctor 走 CLI 的 --json；市场浏览读 ~/.omp/marketplaces.json 与各市场
// 目录清单（CLI 的 discover / marketplace list 不支持 --json，见 Rust plugins.rs 注释）。

/** 安装作用域：user（默认，全局）/ project（仅当前项目） */
export type PluginScope = 'user' | 'project'

export function listPlugins(): Promise<PluginListSnapshot> {
  return invokeCommand<PluginListSnapshot>('list_plugins')
}

/**
 * 读取当前会话的 billion-context 压缩账本（上下文容量面板的「上下文压缩」小节）。
 * 插件未安装 / 已停用 / 本会话未加载 / 读不到数据时返回 null，调用方据此隐藏小节。
 */
export function readBiliStatus(tabId: string, sessionId: string): Promise<BiliSessionStatus | null> {
  return invokeCommand<BiliSessionStatus | null>('read_bili_status', { tabId, sessionId })
}

export function listPluginMarketplaces(): Promise<PluginMarketplaceSource[]> {
  return invokeCommand<PluginMarketplaceSource[]>('list_plugin_marketplaces')
}

/** 列出市场里的可安装插件；不传 marketplace = 汇总全部已配置市场 */
export function listMarketplacePlugins(marketplace?: string): Promise<MarketplacePluginEntry[]> {
  return invokeCommand<MarketplacePluginEntry[]>('list_marketplace_plugins', { marketplace: marketplace || null })
}

/** 安装插件：target 支持 npm 包名 / github:user/repo / 本地路径 / name@marketplace */
export function installPlugin(target: string, scope?: PluginScope, force = false): Promise<PluginCommandResult> {
  return invokeCommand<PluginCommandResult>('plugin_install', { target, scope: scope || null, force })
}

export function uninstallPlugin(name: string, scope?: PluginScope): Promise<PluginCommandResult> {
  return invokeCommand<PluginCommandResult>('plugin_uninstall', { name, scope: scope || null })
}

export function setPluginEnabled(name: string, enabled: boolean, scope?: PluginScope): Promise<PluginCommandResult> {
  return invokeCommand<PluginCommandResult>('plugin_set_enabled', { name, enabled, scope: scope || null })
}

/** 升级市场插件：不传 name = 升级全部有更新的插件 */
export function upgradePlugins(name?: string, scope?: PluginScope): Promise<PluginCommandResult> {
  return invokeCommand<PluginCommandResult>('plugin_upgrade', { name: name || null, scope: scope || null })
}

export function addPluginMarketplace(source: string): Promise<PluginCommandResult> {
  return invokeCommand<PluginCommandResult>('plugin_marketplace_add', { source })
}

export function removePluginMarketplace(name: string): Promise<PluginCommandResult> {
  return invokeCommand<PluginCommandResult>('plugin_marketplace_remove', { name })
}

/** 重新拉取市场目录（不重装插件）；不传 name = 更新全部市场 */
export function updatePluginMarketplace(name?: string): Promise<PluginCommandResult> {
  return invokeCommand<PluginCommandResult>('plugin_marketplace_update', { name: name || null })
}

export function pluginDoctor(fix = false): Promise<PluginDoctorCheck[]> {
  return invokeCommand<PluginDoctorCheck[]>(fix ? 'plugin_doctor_fix' : 'plugin_doctor')
}

/**
 * 检查已装插件是否有新版本（`omp plugin upgrade --dry-run` 的权威结论）。
 *
 * 不用「市场清单的 version 字段」自己比对：多数市场的清单里插件条目根本没
 * 写 version，版本只存在各插件目录的 manifest 里，比对永远为空。
 */
export function checkPluginUpdates(): Promise<PluginUpdateCheck> {
  return invokeCommand<PluginUpdateCheck>('plugin_check_updates')
}

// ============ CC Safety Net（本机执行前守卫） ============

/** 探测本机守卫与发布签名授权状态；不读取私钥内容 */
export function ccSafetyNetState(): Promise<CcSafetyNetState> {
  return invokeCommand<CcSafetyNetState>('cc_safety_net_state')
}

/** 打开官方本地管理界面 */
export function ccSafetyNetOpenGui(): Promise<void> {
  return invokeCommand('cc_safety_net_open_gui')
}

/** 生成并校验仅放行更新签名私钥的用户级授权提案 */
export function ccSafetyNetCreateProposal(): Promise<CcSafetyNetProposal> {
  return invokeCommand<CcSafetyNetProposal>('cc_safety_net_create_proposal')
}

// ============ 技能安全扫描（严格策略：新装/升级必扫，黑名单禁用） ============

/** 安检面板状态：扫描记录 + 黑名单 + 已装插件的聚合状态 */
export function skillSecurityState(): Promise<SkillSecurityState> {
  return invokeCommand<SkillSecurityState>('skill_security_state')
}

/**
 * 扫描单个插件当前版本携带的全部技能；risky / 含 medium 的 warn 自动进黑名单。
 * `model` 用当前会话/默认模型跑扫描会话（留空 = omp 全局默认模型）。
 */
export function scanPluginSkills(pluginId: string, model?: string): Promise<SkillScanOutcome> {
  return invokeCommand<SkillScanOutcome>('skill_security_scan_plugin', {
    pluginId,
    model: model || null,
  })
}

/** 放出黑名单技能：移除记录并解除 omp disabledExtensions 的 `skill:<名>` 禁用 */
export function releaseBlacklistedSkill(skill: string): Promise<void> {
  return invokeCommand('skill_security_release', { skill })
}

/** 生成「修复此技能」对话提示词（携带风险明细，粘到任意会话让 agent 就地修复） */
export function skillRepairPrompt(skill: string): Promise<string> {
  return invokeCommand<string>('skill_security_repair_prompt', { skill })
}

/** AI 就地修复被隔离技能：备份 → omp 修复会话 → 返回自述改动与文件 diff */
export function runSkillRepair(skill: string, model?: string): Promise<SkillRepairRunResult> {
  return invokeCommand<SkillRepairRunResult>('skill_repair_run', { skill, model: model || null })
}

/** 回退最近一次 AI 修复（备份拷回技能目录） */
export function rollbackSkillRepair(backupPath: string): Promise<void> {
  return invokeCommand<void>('skill_repair_rollback', { backupPath })
}

/**
 * 审查一个本地源码目录（扩展插件安装前的人工把关）。
 * 纯本地规则层 + 探针，零 token；语义级风险不在覆盖范围内。
 * 目录必须在用户主目录或临时目录之下。
 */
export function auditPluginSource(pluginId: string, dir: string): Promise<PluginSourceAuditOutcome> {
  return invokeCommand<PluginSourceAuditOutcome>('plugin_source_audit', { pluginId, dir })
}

/** 校验已装插件当前内容与源码审查记录是否一致（防安装后内容漂移） */
export function verifyPluginSource(pluginId: string): Promise<PluginSourceVerifyOutcome> {
  return invokeCommand<PluginSourceVerifyOutcome>('plugin_source_verify', { pluginId })
}

export interface PluginFeaturesResult {
  plugin: string
  enabledFeatures: string[]
  availableFeatures: string[]
}

/** 查询/修改插件可开关能力（只读走 plugin_features，写操作走 plugin_set_features） */
export function pluginFeatures(
  name: string,
  enable?: string[],
  disable?: string[],
): Promise<PluginFeaturesResult> {
  const writing = enable !== undefined || disable !== undefined
  if (!writing) {
    return invokeCommand<PluginFeaturesResult>('plugin_features', { name })
  }
  return invokeCommand<PluginFeaturesResult>('plugin_set_features', {
    name,
    enable: enable?.length ? enable : null,
    disable: disable?.length ? disable : null,
  })
}

/** 一条待翻译的 npm 包描述（键 = `name@version`，版本变了会重翻） */
export interface NpmDescriptionRequest {
  name: string
  version: string
  description: string
}

/** 一条译文（命令只回本次真正翻出来的，不是整份缓存） */
export interface NpmTranslationEntry {
  key: string
  name: string
  version: string
  description: string
}

/**
 * 把 npm 包的英文描述翻成中文（一次性 omp 会话，用调用方给的模型）。
 *
 * 已缓存的条目自动跳过；`model` 留空走 omp 全局默认模型。
 * 结果按 `name@version` 落在 Rust 侧缓存，重复打开面板不重复烧额度。
 */
export function translateNpmDescriptions(
  requests: NpmDescriptionRequest[],
  model?: string,
): Promise<NpmTranslationEntry[]> {
  return invokeCommand<NpmTranslationEntry[]>('npm_descriptions_translate', {
    requests,
    model: model || null,
  })
}

/** 按缓存键批量取译文（`name@version`）；未命中的键不出现在结果里 */
export function getNpmTranslations(keys: string[]): Promise<Record<string, string>> {
  return invokeCommand<Record<string, string>>('npm_translations_get', { keys })
}

// ============ 技能推荐清单（catalog 用户层 + 项目指纹） ============

/** 读用户层 patch（隐藏 / 覆盖 / 自定义）；无文件时返回空对象 */
export function getSkillCatalogPatch(): Promise<SkillCatalogUserPatch> {
  return invokeCommand<SkillCatalogUserPatch>('skill_catalog_get_patch')
}

/** 整体保存用户层 patch（Rust 侧做结构校验；内置层在前端常量里，不经这里） */
export function setSkillCatalogPatch(patch: SkillCatalogUserPatch): Promise<void> {
  return invokeCommand('skill_catalog_set_patch', { patch })
}

/** 读项目清单文件（package.json / Cargo.toml / …）抽语言与依赖名 */
export function analyzeProjectStack(cwd: string): Promise<ProjectStackSnapshot> {
  return invokeCommand<ProjectStackSnapshot>('project_stack_analyze', { cwd })
}

// ============ Agent 能力清单（子智能体 / MCP / 技能 / 扩展） ============

export function listCapabilities(cwd?: string): Promise<CapabilitiesSnapshot> {
  return invokeCommand<CapabilitiesSnapshot>('list_capabilities', { cwd: cwd || null })
}

export interface SubagentDraft {
  name: string
  description: string
  tools?: string[]
  model?: string
  thinkingLevel?: string
  /** MCP 白名单（"none" = 全部禁用，CSV = 名单）；缺省 = 继承 */
  mcp?: string
  /** 技能白名单（"none" = 全部禁用，CSV = 名单）；缺省 = 继承 */
  skills?: string
  /** 再派发白名单（"" = 不许、"*" = 任意、否则 CSV 名单）；缺省不写该行 */
  spawns?: string
  systemPrompt: string
}

export function saveSubagent(draft: SubagentDraft): Promise<void> {
  return invokeCommand('save_subagent', { ...draft })
}

export function deleteSubagent(name: string): Promise<void> {
  return invokeCommand('delete_subagent', { name })
}

export function setSubagentEnabled(name: string, enabled: boolean): Promise<void> {
  return invokeCommand('set_subagent_enabled', { name, enabled })
}

/** 写入或清除单个子智能体在 config.yml 中的静态模型覆写（task.agentModelOverrides.<name>） */
export function setSubagentModelOverride(name: string, model: string | null): Promise<void> {
  return invokeCommand('set_subagent_model_override', {
    name,
    model: model && model.trim() ? model.trim() : null,
  })
}

// ============ Dynamic Workflow ============

export function workflowCapabilities(): Promise<WorkflowCapabilities> {
  return invokeCommand('workflow_capabilities')
}

export function listSavedWorkflows(cwd?: string): Promise<WorkflowSavedEntry[]> {
  return invokeCommand('workflow_list_saved', cwd ? { cwd } : {})
}

export function getSavedWorkflow(cwd: string, id: string): Promise<WorkflowSavedEntry> {
  return invokeCommand('workflow_get_saved', { cwd, id })
}

export function saveWorkflow(
  cwd: string,
  definition: WorkflowDefinition,
  scope?: 'user' | 'project',
): Promise<WorkflowSavedEntry> {
  return invokeCommand('workflow_save_saved', { cwd, definition, scope: scope ?? null })
}

export function deleteWorkflow(cwd: string, id: string, scope?: 'user' | 'project'): Promise<void> {
  return invokeCommand('workflow_delete_saved', { cwd, id, scope: scope ?? null })
}

export function startWorkflow(
  cwd: string,
  definitionId: string,
  args: Record<string, unknown>,
  runtimeOptions?: WorkflowActorRuntimeOptions,
): Promise<string> {
  return invokeCommand('workflow_start', { cwd, definitionId, args, runtimeOptions: runtimeOptions ?? null })
}

/** 把编译好的脚本写进 `.pi/workflows/pending/`，返回相对 cwd 的路径。 */
export function writeWorkflowPendingScript(cwd: string, name: string, script: string): Promise<string> {
  return invokeCommand('workflow_write_pending_script', { cwd, name, script })
}

export function listWorkflowRuns(cwd?: string): Promise<WorkflowRunSummary[]> {
  return invokeCommand('workflow_list_runs', cwd ? { cwd } : {})
}

/** 脚本工作流运行列表（跨项目，按更新时间倒序，最多 50 条）。 */
export function listWorkflowScriptRuns(): Promise<WorkflowScriptRunSummary[]> {
  return invokeCommand('workflow_list_script_runs')
}

/** 把脚本运行返回值里的 artifacts 落盘到该运行的归档目录，返回写出路径。 */
export function exportWorkflowScriptArtifacts(runId: string): Promise<string[]> {
  return invokeCommand('workflow_export_script_artifacts', { runId })
}

export function getWorkflowRun(cwd: string, runId: string): Promise<WorkflowRunDetail> {
  return invokeCommand('workflow_get_run', { cwd, runId })
}

export function stopWorkflow(cwd: string, runId: string): Promise<void> {
  return invokeCommand('workflow_stop', { cwd, runId })
}

export function resumeWorkflow(
  cwd: string,
  runId: string,
  runtimeOptions?: WorkflowActorRuntimeOptions,
): Promise<string> {
  return invokeCommand('workflow_resume', { cwd, runId, runtimeOptions: runtimeOptions ?? null })
}

export interface McpServerDraft {
  name: string
  transport: 'stdio' | 'http' | 'sse'
  command?: string
  args?: string[]
  url?: string
  env?: Record<string, string>
  /** 远程请求头：值支持 `${VAR}` 占位，由 omp 在加载时展开 */
  headers?: Record<string, string>
  /** 写入层级：`project` 写 `<cwd>/.omp/mcp.json`（只有该项目起它的进程），其余写用户级 */
  scope?: 'user' | 'project'
}

export function saveMcpServer(draft: McpServerDraft, cwd?: string): Promise<void> {
  return invokeCommand('save_mcp_server', { ...draft, cwd: cwd || null })
}

export function deleteMcpServer(name: string, cwd?: string): Promise<void> {
  return invokeCommand('delete_mcp_server', { name, cwd: cwd || null })
}

export function setMcpEnabled(name: string, enabled: boolean, cwd?: string): Promise<void> {
  return invokeCommand('set_mcp_enabled', { name, enabled, cwd: cwd || null })
}

/**
 * 会话级 MCP 临时解禁：把全局停用（`enabled: false`）的服务器写进用户级
 * `mcp.json` 的 `enabledServers` 名单，让本会话能加载它。
 *
 * 会话 overlay 的 `disabledExtensions` 只能把服务器从发现结果里剔掉，不能反过来
 * 解禁 `enabled: false`；`enabledServers` 是引擎唯一认的覆盖通道（实测 omp 18.18.6）。
 *
 * 只对当前 `enabled: false` 的服务器有效，后端会校验并拒绝其他状态——已启用的
 * 服务器本来就加载，写名单反而会在用户停用它之后变成"幽灵解禁"。
 */
export function setMcpSessionOverride(name: string, enabled: boolean): Promise<void> {
  return invokeCommand('set_mcp_session_override', { name, enabled })
}

export function probeMcpServer(name: string, cwd?: string, timeoutMs?: number): Promise<McpProbeResult> {
  // 不传时不带该键：Rust 侧据此回落到服务器自己的 timeout 配置，再回落 6s。
  // 从前前端默认 6000 会永久盖掉配置（配了 timeout:120000 的服务器照样 6s 报红）
  return invokeCommand<McpProbeResult>('probe_mcp_server', {
    name,
    cwd: cwd || null,
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
  })
}

export function saveSkill(
  name: string,
  description: string,
  content: string,
  hidden?: boolean,
  scope?: 'user' | 'project',
  cwd?: string,
): Promise<void> {
  // hidden/scope/cwd 显式传（null = 默认值）：tauri 对缺失的 Option 参数按缺参报错
  return invokeCommand('save_skill', {
    name,
    description,
    content,
    hidden: hidden ?? null,
    scope: scope ?? null,
    cwd: cwd || null,
  })
}

/* ---------- 技能文件与备份（流程库） ---------- */

/** 技能目录文件清单 + 可回滚备份 */
export function skillListFiles(name: string, cwd?: string): Promise<SkillFilesSnapshot> {
  return invokeCommand<SkillFilesSnapshot>('skill_list_files', { name, cwd: cwd || null })
}

/** 把本地文件复制进技能目录的 scripts / assets / references 下，返回相对路径 */
export function skillWriteFile(name: string, relPath: string, sourcePath: string, cwd?: string): Promise<string> {
  return invokeCommand<string>('skill_write_file', { name, relPath, sourcePath, cwd: cwd || null })
}

/** 回滚到某份技能备份（覆盖整个技能目录） */
export function skillRestoreBackup(name: string, backup: string, cwd?: string): Promise<void> {
  return invokeCommand('skill_restore_backup', { name, backup, cwd: cwd || null })
}

/** 只读预览技能 / 命令目录内的文本文件 */
export function readCapabilityFile(path: string, cwd?: string): Promise<string> {
  return invokeCommand<string>('read_capability_file', { path, cwd: cwd || null })
}

export function deleteSkill(dir: string, cwd?: string): Promise<void> {
  // cwd 必须带上：后端要靠它把项目级技能目录纳入可删除范围
  return invokeCommand('delete_skill', { dir, cwd: cwd || null })
}

export function setSkillEnabled(name: string, enabled: boolean): Promise<void> {
  return invokeCommand('set_skill_enabled', { name, enabled })
}

/* ---------- 命令 / 钩子 / 工具（omp capability 原生目录） ---------- */

/** 启停命令 / 钩子 / 工具：写 config.yml `disabledExtensions` */
export function setResourceEnabled(extensionId: string, enabled: boolean): Promise<void> {
  return invokeCommand('set_resource_enabled', { extensionId, enabled })
}

/* ---------- 上下文文件（AGENTS.md / RULES.md / SYSTEM.md / APPEND_SYSTEM.md） ---------- */

/** 列出四类上下文文件 × 用户/项目作用域的现状与内容（不存在时 exists=false、content 空） */
export function listContextFiles(cwd?: string): Promise<OmpContextFile[]> {
  return invokeCommand<OmpContextFile[]>('list_context_files', { cwd: cwd || null })
}

/** 保存上下文文件（已存在的写回原位置——含被 .omp/ 遮蔽的根目录 AGENTS.md；否则在首选位置新建）
 *
 * `baseRevision`：打开编辑器时读到的 `revision`。传了就做乐观并发校验——
 * 磁盘被别处改过（演化建议写入、另一个窗口、手改文件）时直接失败，
 * 避免后写者静默吞掉前者。不传则沿用旧行为（无条件覆盖）。 */
export function saveContextFile(
  kind: OmpContextFile['kind'],
  scope: OmpContextFile['scope'],
  content: string,
  cwd?: string,
  baseRevision?: string,
): Promise<OmpContextFile> {
  return invokeCommand<OmpContextFile>('save_context_file', {
    kind,
    scope,
    content,
    cwd: cwd || null,
    baseRevision: baseRevision || null,
  })
}

/* ---------- 上下文文件备份（秒级快照，可预览与回滚） ---------- */

/** 备份列表，按时间倒序（只含秒级快照，不含按天命名的旧备份） */
export function listContextBackups(
  kind: OmpContextFile['kind'],
  scope: OmpContextFile['scope'],
  cwd?: string,
): Promise<ContextBackupEntry[]> {
  return invokeCommand<ContextBackupEntry[]>('list_context_backups', {
    kind,
    scope,
    cwd: cwd || null,
  })
}

/** 读一份备份的内容（预览） */
export function readContextBackup(
  kind: OmpContextFile['kind'],
  scope: OmpContextFile['scope'],
  backup: string,
  cwd?: string,
): Promise<string> {
  return invokeCommand<string>('read_context_backup', { kind, scope, backup, cwd: cwd || null })
}

/** 回滚到指定备份（回滚前会自动把当前内容再存一份） */
export function restoreContextBackup(
  kind: OmpContextFile['kind'],
  scope: OmpContextFile['scope'],
  backup: string,
  cwd?: string,
): Promise<OmpContextFile> {
  return invokeCommand<OmpContextFile>('restore_context_backup', {
    kind,
    scope,
    backup,
    cwd: cwd || null,
  })
}

/** 写盘并留一份秒级快照（「点优化先备份」用），返回写盘后的条目（含新指纹） */
export function snapshotContextFile(
  kind: OmpContextFile['kind'],
  scope: OmpContextFile['scope'],
  content: string,
  cwd?: string,
  baseRevision?: string,
): Promise<OmpContextFile> {
  return invokeCommand<OmpContextFile>('snapshot_context_file', {
    kind,
    scope,
    content,
    cwd: cwd || null,
    baseRevision: baseRevision || null,
  })
}

/** 只保留最近 20 份备份，返回删除数量 */
export function pruneContextBackups(
  kind: OmpContextFile['kind'],
  scope: OmpContextFile['scope'],
  cwd?: string,
): Promise<number> {
  return invokeCommand<number>('prune_context_backups', { kind, scope, cwd: cwd || null })
}

/* ---------- 自进化链路（会话扫描 → 候选 → 蒸馏 → 人工确认 → 写上下文文件） ---------- */

/** 演化状态（开关、上次扫描时间、累计记录与待审阅数） */
export function evolutionStatus(): Promise<EvolutionStatus> {
  return invokeCommand<EvolutionStatus>('evolution_status')
}

/** 扫描 omp 会话文件，返回重复失败的命令候选（阈值：≥3 次 / ≥2 会话 / ≥2 天） */
export function evolutionScan(): Promise<EvolutionScanResult> {
  return invokeCommand<EvolutionScanResult>('evolution_scan')
}

export function evolutionSetEnabled(enabled: boolean): Promise<void> {
  return invokeCommand<void>('evolution_set_enabled', { enabled })
}

export function evolutionListSuggestions(): Promise<EvolutionSuggestionsFile> {
  return invokeCommand<EvolutionSuggestionsFile>('evolution_list_suggestions')
}

/** 落库蒸馏产物。Rust 侧逐条校验（长度/禁用词/指纹存在/去重），
 *  返回 `[已保存数, 被丢弃原因]` —— 不合格的那条不会进待审阅列表。
 *  `cwd` 用于项目级去重：不传时读不到 `<工作区>/.omp/AGENTS.md`，那条校验会失败。 */
export function evolutionSaveSuggestions(
  items: EvolutionSuggestion[],
  cwd?: string,
): Promise<[number, string[]]> {
  return invokeCommand<[number, string[]]>('evolution_save_suggestions', {
    items,
    cwd: cwd || null,
  })
}

/** 把一条建议写入目标上下文文件（带 revision 校验与预算检查）。
 *  `textOverride` 为用户手动改写后的正文；省略则用建议原文。 */
export function evolutionApply(
  id: string,
  cwd?: string,
  textOverride?: string,
): Promise<OmpContextFile> {
  return invokeCommand<OmpContextFile>('evolution_apply', {
    id,
    cwd: cwd || null,
    textOverride: textOverride || null,
  })
}

/** 拒绝一条建议，并把其指纹加入永久黑名单 */
export function evolutionReject(id: string): Promise<void> {
  return invokeCommand<void>('evolution_reject', { id })
}

/** 预览某条已生效规则升级为 omp TTSR 流规则的草案，并对历史命令做命中回测 */
export function evolutionPreviewTtsr(
  id: string,
  cwd?: string,
  conditionOverride?: string,
): Promise<EvolutionTtsrPreview> {
  return invokeCommand<EvolutionTtsrPreview>('evolution_preview_ttsr', {
    id,
    cwd: cwd || null,
    conditionOverride: conditionOverride || null,
  })
}

/** 将一条已生效规则落盘为 omp TTSR 流规则（learned-*.md），可选同步移除原常驻文本 */
export function evolutionPromoteTtsr(params: {
  id: string
  condition: string
  scope: string
  body: string
  removeFromEvolved: boolean
  cwd?: string
}): Promise<EvolutionTtsrPromoteResult> {
  return invokeCommand<EvolutionTtsrPromoteResult>('evolution_promote_ttsr', {
    id: params.id,
    condition: params.condition,
    scope: params.scope,
    body: params.body,
    removeFromEvolved: params.removeFromEvolved,
    cwd: params.cwd || null,
  })
}

/** 自动写入开关（默认关；开启会让新会话的常驻指令被自动改动） */
export function evolutionSetAutoEnabled(enabled: boolean): Promise<void> {
  return invokeCommand<void>('evolution_set_auto_enabled', { enabled })
}

/** 自动运行的当日状态：引擎据此决定开机要不要跑一次 */
export function evolutionAutoState(): Promise<EvolutionAutoState> {
  return invokeCommand<EvolutionAutoState>('evolution_auto_state')
}

/** 自动路径的扫描：只看最近 7 天，阈值也更严（5 次 / 3 会话 / 3 天） */
export function evolutionAutoScan(): Promise<EvolutionScanResult> {
  return invokeCommand<EvolutionScanResult>('evolution_auto_scan')
}

/** 自动写入：直接落盘，不等人工确认（单轮最多 3 条） */
export function evolutionAutoApply(
  items: EvolutionSuggestion[],
  cwd?: string,
): Promise<EvolutionAutoApplyResult> {
  return invokeCommand<EvolutionAutoApplyResult>('evolution_auto_apply', {
    items,
    cwd: cwd || null,
  })
}

/** 永久黑名单（指纹 + 最近失败证据） */
export function evolutionBlocklist(): Promise<EvolutionBlockEntry[]> {
  return invokeCommand<EvolutionBlockEntry[]>('evolution_blocklist')
}

/** 拉黑一个指纹：已写入的规则会同时从专属文件移除 */
export function evolutionBlock(fp: string, cwd?: string): Promise<void> {
  return invokeCommand<void>('evolution_block', { fp, cwd: cwd || null })
}

/** 解除拉黑：相关条目回到待审阅 */
export function evolutionUnblock(fp: string): Promise<void> {
  return invokeCommand<void>('evolution_unblock', { fp })
}

/** 物理删除一条建议记录（不拉黑；已写入的规则会一并从文件移除） */
export function evolutionDeleteSuggestion(id: string, cwd?: string): Promise<void> {
  return invokeCommand<void>('evolution_delete_suggestion', { id, cwd: cwd || null })
}

/** 停用一条已写入的规则：从文件移除，记录保留 */
export function evolutionDisable(id: string, cwd?: string): Promise<void> {
  return invokeCommand<void>('evolution_disable', { id, cwd: cwd || null })
}

/** 重新启用一条停用的规则：按原锚点插回 */
export function evolutionEnable(id: string, cwd?: string): Promise<OmpContextFile> {
  return invokeCommand<OmpContextFile>('evolution_enable', { id, cwd: cwd || null })
}

/* ---------- 仓库 git（状态 / 暂存 / 提交 / 分支 / 拉取 / 历史） ---------- */

/**
 * 只读 git 查询的在途去重：工作台里 Git 面板、文件树、新建任务分支选择器会
 * 在相近时刻各拉一次同一仓库的数据，共享同一次桌面端调用即可。
 *
 * 只共享**尚未返回**的请求，不做时间缓存：写操作后的刷新必须拿到新结果，
 * 缓存命中会退化成旧状态。失败也随请求一起结束，下一次调用正常重试。
 */
const inflightGitReads = new Map<string, Promise<unknown>>()

/**
 * fresh=true 用于写操作后的强制刷新：跳过并**替换**在途的旧请求。
 * 否则写前发出的轮询尚未返回时，写后的刷新会共享那份旧结果。
 */
function dedupeGitRead<T>(key: string, run: () => Promise<T>, fresh = false): Promise<T> {
  const existing = inflightGitReads.get(key)
  if (existing && !fresh) return existing as Promise<T>
  const pending = run().finally(() => {
    if (inflightGitReads.get(key) === pending) inflightGitReads.delete(key)
  })
  inflightGitReads.set(key, pending)
  return pending
}

/** 读工作区 git 快照。不在仓库内或没装 git 都走 isRepository/gitAvailable 空态，不抛错 */
export function gitStatus(cwd?: string, fresh = false): Promise<GitStatus> {
  return dedupeGitRead(
    `status:${cwd ?? ''}`,
    () => invokeCommand<GitStatus>('git_status', { cwd: cwd || null }),
    fresh,
  )
}

/** 分支列表（当前分支置顶，其余按最近提交时间倒序）；includeRemote 时附带 origin/xxx */
export function gitBranches(cwd?: string, includeRemote = false, fresh = false): Promise<GitBranchEntry[]> {
  return dedupeGitRead(
    `branches:${cwd ?? ''}:${includeRemote}`,
    () => invokeCommand<GitBranchEntry[]>('git_branches', { cwd: cwd || null, includeRemote }),
    fresh,
  )
}

/** 提交历史分页：skip 为已加载条数 */
export function gitLog(cwd: string | undefined, skip: number, limit = 50): Promise<GitLogPage> {
  return invokeCommand<GitLogPage>('git_log', { cwd: cwd || null, skip, limit })
}

/** 某个提交改了哪些文件。合并提交返回空列表（git 对合并默认不给单边差异） */
export function gitCommitFiles(cwd: string | undefined, hash: string): Promise<GitCommitFile[]> {
  return invokeCommand<GitCommitFile[]>('git_commit_files', { cwd: cwd || null, hash })
}

/** 暂存 / 取消暂存。paths 必须是仓库根相对路径，Rust 侧拒绝绝对路径与 .. 逃逸 */
export function gitStage(cwd: string | undefined, paths: string[], staged: boolean): Promise<GitCommandOutput> {
  return invokeCommand<GitCommandOutput>('git_stage', { cwd: cwd || null, paths, staged })
}

/** 按当前暂存区内容提交（不代为暂存，前端先决定要不要包含未暂存改动） */
export function gitCommit(cwd: string | undefined, message: string): Promise<GitCommandOutput> {
  return invokeCommand<GitCommandOutput>('git_commit', { cwd: cwd || null, message })
}

/** 新建并切到分支；startPoint 省略时从当前 HEAD 起 */
export function gitCreateBranch(cwd: string | undefined, name: string, startPoint?: string): Promise<GitCommandOutput> {
  return invokeCommand<GitCommandOutput>('git_create_branch', {
    cwd: cwd || null,
    name,
    startPoint: startPoint || null,
  })
}

/** 切换到已有本地分支 */
export function gitSwitchBranch(cwd: string | undefined, name: string): Promise<GitCommandOutput> {
  return invokeCommand<GitCommandOutput>('git_switch_branch', { cwd: cwd || null, name })
}

/**
 * 把远程分支检出成本地跟踪分支（origin/feat → feat）。
 * 本地已有同名分支时 Rust 侧返回失败，不猜用户想切哪条历史。
 */
export function gitCheckoutRemoteBranch(cwd: string | undefined, name: string): Promise<GitCommandOutput> {
  return invokeCommand<GitCommandOutput>('git_checkout_remote_branch', { cwd: cwd || null, name })
}

/** 删除本地分支；force=false 走 -d，未合并时由前端二次确认后传 true 走 -D */
export function gitBranchDelete(
  cwd: string | undefined,
  name: string,
  force = false,
): Promise<GitCommandOutput> {
  return invokeCommand<GitCommandOutput>('git_branch_delete', { cwd: cwd || null, name, force })
}

export interface PortableGitInstall {
  path: string
  version: string
}

export interface GitInstallProgress {
  phase: 'downloading' | 'verifying' | 'extracting' | 'starting' | 'done'
  downloaded: number
  total: number
}

/** 桌面端专用：下载并校验官方 MinGit；远程端不得调用。 */
export function installPortableGit(): Promise<PortableGitInstall> {
  return invokeCommand<PortableGitInstall>('install_portable_git')
}

/** 非 git 项目初始化仓库（已是仓库时 Rust 侧直接返回成功） */
export function gitInit(cwd?: string): Promise<GitCommandOutput> {
  return invokeCommand<GitCommandOutput>('git_init', { cwd: cwd || null })
}

/** 抓取全部远端并清理已删除的远端分支（不动工作区） */
export function gitFetch(cwd?: string): Promise<GitCommandOutput> {
  return invokeCommand<GitCommandOutput>('git_fetch', { cwd: cwd || null })
}

/** 列出仓库的全部工作树（含主检出）。fresh 同 gitStatus：写操作后的刷新必须拿新结果 */
export function gitWorktreeList(cwd?: string, fresh = false): Promise<GitWorktreeEntry[]> {
  return dedupeGitRead(
    `worktrees:${cwd ?? ''}`,
    () => invokeCommand<GitWorktreeEntry[]>('git_worktree_list', { cwd: cwd || null }),
    fresh,
  )
}

/**
 * 拉取。mode='ff-only'（默认）分叉时失败；mode='rebase' 走 `--rebase --autostash`，
 * 由前端在确认「本地已有提交」之后才使用。
 */
export function gitPull(cwd?: string, mode: 'ff-only' | 'rebase' = 'ff-only'): Promise<GitCommandOutput> {
  return invokeCommand<GitCommandOutput>('git_pull', { cwd: cwd || null, mode })
}

/**
 * 推送当前分支；无上游时按 branch.<name>.remote → pushDefault → origin → 唯一远端 解析并 --set-upstream。
 * force=true 走 `--force-with-lease`（远端被他人更新过时仍会被拒绝）。
 */
export function gitPush(cwd?: string, force = false): Promise<GitCommandOutput> {
  return invokeCommand<GitCommandOutput>('git_push', { cwd: cwd || null, force })
}

/** 会话级 worktree 创建结果（Rust git_worktree_create） */
export interface SessionWorktreeCreated {
  /** worktree 绝对路径（会话 --cwd 指向这里） */
  path: string
  /** 新建分支名 wt/<时间戳> */
  branch: string
  sourceCwd: string
  baseCommit: string
}

/**
 * 为项目创建会话级 worktree（对齐 omp /wt 语义）：
 * 新建分支、检出独立目录（~/.omp/wt 下），原检出目录不动。
 *
 * 三种形态：不传 = wt/<时间戳> 新分支（默认）；newBranch = 指定新分支名；
 * checkoutBranch = 检出已有分支（会话直接跑在该分支上）。后两者二选一。
 */
export function gitWorktreeCreate(
  cwd?: string,
  options?: { newBranch?: string; checkoutBranch?: string },
): Promise<SessionWorktreeCreated> {
  return invokeCommand<SessionWorktreeCreated>('git_worktree_create', {
    cwd: cwd || null,
    newBranch: options?.newBranch || null,
    checkoutBranch: options?.checkoutBranch || null,
  })
}

/** 删除 worktree（路径必须在 ~/.omp/wt 内，Rust 侧强校验） */
export function gitWorktreeRemove(cwd: string | undefined, path: string, force = false): Promise<GitCommandOutput> {
  return invokeCommand<GitCommandOutput>('git_worktree_remove', { cwd: cwd || null, path, force })
}

/** 合并 / 变基 / 冲突续作的动作；continue 与 abort 由 Rust 依据仓库标记决定走 merge 还是 rebase */
export type GitOperationAction = 'merge' | 'rebase' | 'continue' | 'abort'

/**
 * 合并 / 变基 / 冲突续作。
 * merge 把 branch 并入当前分支，rebase 把当前分支重放到 branch 上；
 * branch 仅前两种动作需要，且必须是本地分支。
 */
export function gitOperation(
  cwd: string | undefined,
  action: GitOperationAction,
  branch?: string,
): Promise<GitCommandOutput> {
  return invokeCommand<GitCommandOutput>('git_operation', {
    cwd: cwd || null,
    action,
    branch: branch || null,
  })
}

/**
 * 丢弃改动：untracked=true 直接删文件；否则还原已跟踪文件。
 * staged=true 连暂存区一起回到 HEAD（「已暂存」分组的丢弃），
 * 默认只还原工作区、保留 index 里已暂存的部分（「未暂存」分组）。
 */
export function gitDiscard(
  cwd: string | undefined,
  paths: string[],
  untracked: boolean,
  staged = false,
  /** 改名记录的原路径：restore 靠它把被删的原文件恢复回来 */
  originals: string[] = [],
): Promise<GitCommandOutput> {
  return invokeCommand<GitCommandOutput>('git_discard', {
    cwd: cwd || null,
    paths,
    untracked,
    staged,
    originals,
  })
}

/** safe 内容与会话最后快照一致；modified 被其他改动改过；new 会话新建（撤销即删）；deleted 会话删除（撤销即恢复） */
export interface CheckpointFilePreview {
  path: string
  state: 'safe' | 'modified' | 'new' | 'deleted' | 'type-mismatch' | 'read-failed' | 'missing-in-worktree' | 'ignored'
  reason?: string
  action?: 'restore' | 'delete'
}

export interface CheckpointRewindResult {
  ok: boolean
  output: string
  files: CheckpointFilePreview[]
}

  /** 会话检查点：把当前工作区快照到 `refs/omp/checkpoints/<session>/<node>`（tree 对象，不写提交历史）。 */
export interface CheckpointNode {
  name: string
  refName: string
  treeOid: string
  createdAt: number
  kind: string
  files: string[]
}

export interface CheckpointHistoryEntry {
  redoRef: string
  targetRef: string
  verifyRef: string
  paths: string[]
  createdAt: number
}

export interface CheckpointChain {
  sessionKey: string
  entries: CheckpointNode[]
  history: CheckpointHistoryEntry[]
}

export function gitCheckpointSnapshot(cwd: string | undefined, name: string, kind = 'change'): Promise<string> {
  return invokeCommand<string>('git_checkpoint_snapshot', { cwd: cwd || null, name, kind })
}

export function gitCheckpointChain(cwd: string | undefined, session: string): Promise<CheckpointChain> {
  return invokeCommand<CheckpointChain>('git_checkpoint_chain', { cwd: cwd || null, session })
}

export function gitCheckpointRecordRewind(
  cwd: string | undefined,
  session: string,
  redoRef: string,
  targetRef: string,
  verifyRef: string,
  paths: string[],
): Promise<GitCommandOutput> {
  return invokeCommand<GitCommandOutput>('git_checkpoint_record_rewind', {
    cwd: cwd || null, session, redoRef, targetRef, verifyRef, paths,
  })
}

export function gitCheckpointDropRewind(cwd: string | undefined, session: string, redoRef: string, paths?: string[]): Promise<GitCommandOutput> {
  return invokeCommand<GitCommandOutput>('git_checkpoint_drop_rewind', { cwd: cwd || null, session, redoRef, paths: paths ?? null })
}

/** 撤销前预检：逐文件比较当前内容与会话最后快照，不写文件 */
export function gitCheckpointPreview(
  cwd: string | undefined,
  verifyRef: string,
  paths: string[],
): Promise<CheckpointFilePreview[]> {
  return invokeCommand<CheckpointFilePreview[]>('git_checkpoint_preview', {
    cwd: cwd || null,
    verifyRef,
    paths,
  })
}

/** 把文件恢复到 targetRef（dryRun 只预检不写；verifyRef 用于安全校验） */
export function gitCheckpointRewind(
  cwd: string | undefined,
  targetRef: string,
  verifyRef: string | null,
  paths: string[],
  dryRun: boolean,
): Promise<CheckpointRewindResult> {
  return invokeCommand<CheckpointRewindResult>('git_checkpoint_rewind', {
    cwd: cwd || null,
    targetRef,
    verifyRef,
    paths,
    dryRun,
  })
}

/**
 * 仓库远端地址（`remote.origin.url`），已规整成可跨平台比对的形态：
 * 去 `.git`、去尾斜杠、`git@host:path` 与 `https://host/path` 统一成 `host/path`。
 *
 * 会话同步用它做项目身份：同一仓库在两台机器上必然算出同一个值，
 * 而绝对路径（`F:\x` 与 `/home/x`）一定不同。非 git 仓库返回空串。
 */
export function gitRemoteUrl(cwd?: string): Promise<string> {
  return invokeCommand<string>('git_remote_url', { cwd: cwd || null })
}

/** 单文件 unified diff。section 决定比哪一侧：staged / unstaged / untracked / branch */
export function gitDiff(cwd: string | undefined, path: string, section: string): Promise<GitDiffResult> {
  return invokeCommand<GitDiffResult>('git_diff', { cwd: cwd || null, path, section })
}

/** 本地分支相对上游的差异文件列表（等价于「这个 PR 改了什么」） */
export function gitBranchChanges(cwd?: string): Promise<GitFileChange[]> {
  return invokeCommand<GitFileChange[]>('git_branch_changes', { cwd: cwd || null })
}

/** 删除命令 / 钩子 / 工具（Rust 侧做扫描根目录边界校验） */
export function deleteResource(path: string, cwd?: string): Promise<void> {
  return invokeCommand('delete_resource', { path, cwd: cwd || null })
}

export interface CommandDraft {
  name: string
  description: string
  argumentHint?: string
  content: string
  scope?: 'user' | 'project'
  cwd?: string
}

/** 新建 / 覆盖斜杠命令：<cfg>/commands/<name>.md */
export function saveCommand(draft: CommandDraft): Promise<void> {
  return invokeCommand('save_command', {
    name: draft.name,
    description: draft.description,
    argumentHint: draft.argumentHint ?? '',
    content: draft.content,
    scope: draft.scope ?? null,
    cwd: draft.cwd ?? null,
  })
}

export interface HookDraft {
  hookType: 'pre' | 'post'
  /** 目标工具名（`*` = 所有工具） */
  tool: string
  content: string
  scope?: 'user' | 'project'
  cwd?: string
}

/** 新建 / 覆盖钩子脚本：<cfg>/hooks/<pre|post>/<tool>.sh */
export function saveHook(draft: HookDraft): Promise<void> {
  return invokeCommand('save_hook', {
    hookType: draft.hookType,
    tool: draft.tool,
    content: draft.content,
    scope: draft.scope ?? null,
    cwd: draft.cwd ?? null,
  })
}

export interface ToolDraft {
  name: string
  kind: 'json' | 'md' | 'script'
  description: string
  content?: string
  scope?: 'user' | 'project'
  cwd?: string
}

/** 新建 / 覆盖自定义工具：<cfg>/tools/<name>.{json,md,ts} */
export function saveTool(draft: ToolDraft): Promise<void> {
  return invokeCommand('save_tool', {
    name: draft.name,
    kind: draft.kind,
    description: draft.description,
    content: draft.content ?? '',
    scope: draft.scope ?? null,
    cwd: draft.cwd ?? null,
  })
}

/* ---------- 模型连接测试 / 配置导入导出 ---------- */

export function testProviderConnection(baseUrl: string, apiKey?: string): Promise<TestConnectionResult> {
  return invokeCommand('test_provider_connection', { baseUrl, apiKey: apiKey || undefined })
}

/**
 * 探测单个模型当前是否可用：Rust 侧从 models.yml 取凭据，发一次最小 completion。
 * 只供自动降级后的恢复判断使用；凭据不回传前端。
 */
export function probeModelHealth(selector: string): Promise<ProbeModelHealthResult> {
  return invokeCommand<ProbeModelHealthResult>('probe_model_health', { selector })
}

/** 「拉取模型」：GET {baseUrl}/models 读回供应商真实模型 id 清单（Rust 侧发起，免 CORS） */
export function listProviderModels(baseUrl: string, apiKey?: string, api?: string): Promise<ProviderModelsResult> {
  return invokeCommand<ProviderModelsResult>('list_provider_models', {
    baseUrl,
    apiKey: apiKey || null,
    api: api || null,
  })
}

export function exportModelsConfig(path: string): Promise<void> {
  return invokeCommand('export_models_config', { path })
}

/* ---------- OpenRouter 模型目录（上下文 / 输出 / 能力的真实来源） ---------- */

/**
 * 按模型 id 批量查询 OpenRouter 目录：供应商 `GET /models` 只回 id 清单，
 * 上下文长度与能力靠这里补全（拉取模型列表、导入供应商后调用）。
 */
export function lookupModelMetadata(ids: string[]): Promise<ModelMetadataResult> {
  return invokeCommand<ModelMetadataResult>('lookup_model_metadata', { ids })
}

/** OpenRouter 目录状态；refresh = true 强制重拉（设置页「立即更新」） */
export function openrouterCatalogStatus(refresh = false): Promise<OpenRouterCatalogStatus> {
  return invokeCommand<OpenRouterCatalogStatus>('openrouter_catalog_status', { refresh })
}

/* ---------- 通用配额查询 ---------- */

/** 读取全部配额源配置（落应用私有配置目录，凭据不进 localStorage） */
export function quotaSourcesGet(): Promise<QuotaSource[]> {
  return invokeCommand('quota_sources_get')
}

/** 整体覆盖配额源列表（设置页保存） */
export function quotaSourcesSet(sources: QuotaSource[]): Promise<void> {
  return invokeCommand('quota_sources_set', { sources })
}

/**
 * 「试查询」：拿草稿直接查一次，不落盘（设置页即时验证配置对不对）。
 *
 * `includeTrace` 为真时连原始响应与脚本日志一起返回（设置页要展示它们）；
 * 轮询与其它调用方传假，省掉那份可能几十 KB 的载荷。
 */
export function quotaQueryTest(source: QuotaSource, includeTrace = false): Promise<QuotaQueryTrace> {
  return invokeCommand('quota_query_test', { source, includeTrace })
}

/**
 * 「变量」弹窗：这条源全部可用占位符的实际取值 + 渲染后的请求。
 *
 * 返回明文凭据（API Key / 登录 token），是这条命令的整个目的；它在远程端
 * 分级表里是 deny，只能在桌面端本地调用。
 */
export function quotaScriptVars(preset: string, source: QuotaSource): Promise<QuotaScriptVars> {
  return invokeCommand('quota_script_vars', { preset, source })
}

/**
 * 该 preset 的默认提取脚本（Rust 生成）。
 *
 * 前端不存一份脚本副本：四家适配器的解析逻辑只有 Rust 一份实现，
 * 两边各抄一份必然漂移（用户改 Rust 修了 bug，前端默认脚本还是老的）。
 * 用户没改过脚本时编辑器显示的就是这份，保存时也不必把它写进配置。
 */
export function quotaDefaultScript(preset: string, source: QuotaSource): Promise<string> {
  return invokeCommand('quota_default_script', { preset, source })
}

/** 悬浮球窗口：懒创建，之后仅 show/hide */
export function floatBallSet(visible: boolean): Promise<void> {
  return invokeCommand('float_ball_set', { visible })
}

/** 悬停信息面板：显示 / 收起 / 关闭（✕，含取消固定） */
export function showFloatPanel(): Promise<void> {
  return invokeCommand('show_float_panel')
}

export function hideFloatPanel(): Promise<void> {
  return invokeCommand('hide_float_panel')
}

export function closeFloatPanel(): Promise<void> {
  return invokeCommand('close_float_panel')
}

/** 切换面板固定态，返回固定后的状态 */
export function toggleFloatPanelPin(): Promise<boolean> {
  return invokeCommand<boolean>('toggle_float_panel_pin')
}

/**
 * 悬浮球右键菜单：在鼠标处弹出原生菜单（球窗口只有 64×64，HTML 浮层会被裁掉）。
 * 文案按当前语言传入；选择结果由 Rust 侧直接执行（隐藏 / 固定 / 唤起主窗口 /
 * 切默认供应商），前端不需要再处理一次。
 */
export function floatOpenMenu(labels: {
  hide: string
  pin: string
  showMain: string
  switchProvider: string
}): Promise<void> {
  return invokeCommand('float_open_menu', { labels })
}

export function floatPanelPinned(): Promise<boolean> {
  return invokeCommand<boolean>('float_panel_pinned')
}

/** 球上鼠标进入：告诉信息面板「鼠标还在球上」（经后端广播到面板窗口） */
export function emitBallEnter(): Promise<void> {
  return invokeCommand('ball_enter')
}

/** 球上鼠标离开：通知信息面板延迟收起（经后端广播到面板窗口） */
export function emitBallLeave(): Promise<void> {
  return invokeCommand('ball_leave')
}

/** 对话完成提示音（Windows 系统声音方案的默认响声；非 Windows 为 no-op） */
export function playDoneSound(): Promise<void> {
  return invokeCommand('play_done_sound')
}

/** 最近一次广播的配额（悬浮球/面板挂载立即出数） */
export function lastQuota<T>(): Promise<T | null> {
  return invokeCommand<T | null>('last_quota')
}

/**
 * 主窗口轮询到最新配额后广播：更新托盘，并推给悬浮球 / 面板两个小窗
 * （单一数据源，小窗不再各自请求 API）。
 */
export function broadcastQuota(payload: unknown): Promise<void> {
  return invokeCommand('broadcast_quota', { payload })
}

/** 面板按内容 resize 后重摆位置（贴底时长高的面板要收回屏幕内） */
export function floatPanelReposition(): Promise<void> {
  return invokeCommand('float_panel_reposition')
}

/** 手动刷新全部启用的配额源（悬浮面板刷新按钮）：Rust 侧查询并广播，面板/球/托盘即时更新 */
export function quotaRefreshAll(): Promise<void> {
  return invokeCommand('quota_refresh_all')
}

/**
 * 读取智谱 Coding Plan 可重置额度（zcode.z.ai 的 coding-plan/reset/status）。
 *
 * `accountProfile` 决定读**哪个账号**的登录态：重置次数是账号级资源，
 * 同一家第二个账号要能各自看各自的次数——共用一把会话就是看错账。
 */
export function zcodeResetStatus(accountProfile: string): Promise<ResetStatus> {
  return invokeCommand<ResetStatus>('zcode_reset_status', { accountProfile })
}

/** 执行一次重置。幂等键由 Rust 生成：同一次操作重发不会二次扣额度。 */
export function zcodeResetUse(
  accountProfile: string,
  resetType: string,
  idempotencyKey: string,
): Promise<ResetResult> {
  return invokeCommand<ResetResult>('zcode_reset_use', { accountProfile, resetType, idempotencyKey })
}

/**
 * 一条线该用哪个登录档案（前端「去登录」据此派生捕获档案）。
 *
 * 规则只有 Rust 侧一份实现：前端自己算必然与 Rust 漂移（按 A 登录、按 B 取数，
 * 登录成功却仍说未登录）。
 */
export function quotaLoginProfile(
  preset: string,
  providerId: string,
  accountProfile?: string,
): Promise<QuotaLoginProfile> {
  return invokeCommand<QuotaLoginProfile>('quota_login_profile', {
    preset,
    providerId,
    accountProfile: accountProfile ?? null,
  })
}

/** 生成重置幂等键（一次点击一个键，失败重试时复用同一个） */
export function zcodeResetIdempotencyKey(): Promise<string> {
  return invokeCommand<string>('zcode_reset_idempotency_key')
}

/**
 * 全部内置登录器预设 id（Rust 侧 `auth_presets::all`）。
 *
 * 前端不写死这份列表：新加一种登录形态时只改 Rust，前端下拉自动多一项。
 */
export function quotaAuthFlows(): Promise<string[]> {
  return invokeCommand<string[]>('quota_auth_flows')
}

/**
 * 这条源的登录态状态。返回值是 `unused` / `none` / `expired` / `unknown:<id>` /
 * `valid:<剩余秒数>` 五种之一——用字符串而不是枚举，是为了 Rust 侧加状态时
 * 前端不会因为不认识的变体整个报错（未知值按「查不到」处理即可）。
 */
export function quotaAuthSessionStatus(source: QuotaSource): Promise<string> {
  return invokeCommand<string>('quota_auth_session_status', { source })
}

/** 清掉这条源的会话缓存（「重新登录」按钮：下次查询会重新走一遍登录） */
export function quotaAuthSessionClear(source: QuotaSource): Promise<void> {
  return invokeCommand('quota_auth_session_clear', { source })
}


/* ---------- MiniMax 编程套餐：额度重置券 ---------- */

/**
 * 读取 MiniMax 可用重置券（网关的 backend/account/reset_card/list，只含未过期的）。
 *
 * `accountProfile` 决定读**哪个账号**的登录态：券是账号级资源，同一家第二个账号
 * 要能各自看各自的券——共用一把会话就是看错账。
 */
export function minimaxResetStatus(accountProfile: string): Promise<MinimaxResetStatus> {
  return invokeCommand<MinimaxResetStatus>('minimax_reset_status', { accountProfile })
}

/**
 * 消耗一张重置券。
 *
 * 传**整张卡**：use 真正回传的幂等键与来源标签（outBizNo / sourceType）
 * 都是卡自带字段，拆开传容易拿 cardId 冒充幂等键（实测会被服务端回 NOT_FOUND）。
 * 失败重试复用同一张卡即可：服务端按 outBizNo 去重，重发回 REPLAYED 不二次扣。
 */
export function minimaxResetUse(
  accountProfile: string,
  card: MinimaxResetCard,
): Promise<MinimaxResetResult> {
  return invokeCommand<MinimaxResetResult>('minimax_reset_use', { accountProfile, card })
}

/* ---------- MiniMax 编程套餐：积分余额 ---------- */

/**
 * 读取积分余额与「积分自动消耗」开关。
 *
 * 与重置券共用同一套控制台登录态（同样按 `accountProfile` 取该账号自己的）：
 * 未登录时 Rust 侧直接报错，调用方按「先去登录」处理（面板上有登录入口）。
 */
export function minimaxCreditStatus(accountProfile: string): Promise<MinimaxCreditStatus> {
  return invokeCommand<MinimaxCreditStatus>('minimax_credit_status', { accountProfile })
}

/**
 * 写入「积分自动消耗」开关。返回值是服务端回读值，调用方据此同步 UI，
 * 写失败时它是旧值，不必再补一次读。
 */
export function minimaxCreditSetFallback(
  accountProfile: string,
  enabled: boolean,
): Promise<MinimaxCreditFallbackResult> {
  return invokeCommand<MinimaxCreditFallbackResult>('minimax_credit_set_fallback', {
    accountProfile,
    enabled,
  })
}
/**
 * 发起 z.ai 站 OAuth 授权，返回要在系统浏览器里打开的授权页地址。
 *
 * `site` 区分国内版（bigmodel，默认）与国际版（zai）：两个 provider 的 tokenUrl
 * 相同但签发的 token 不同类，拿国内站的 token 打国际站的业务面会被拒。
 *
 * 与 `openLoginCapture` 的分工：后者抓的是「登录态 token」（给重置额度用），
 * 这里换的是「该账号名下的 zcode-api-key」——系数类活动投放在 billing 平面，
 * 只有 bigmodel 站的 key 时 billing 平面恒空。
 *
 * `providerId` 是当前编辑的供应商：Rust 侧按它解析账号档案，会话写进自己的桶，
 * 同一家的第二个账号各登各的（解析规则只在 Rust 侧有一份实现）。
 */
export function zaiOauthStart(site: 'bigmodel' | 'zai' | undefined, providerId: string): Promise<ZaiOauthStart> {
  return invokeCommand<ZaiOauthStart>('zai_oauth_start', { provider: site ?? null, providerId })
}

/**
 * 查一次授权状态。`done` 时带 apiKey（只回主窗口）与该账号可领取的套餐。
 * 单次网络抖动被 Rust 侧吞成 `pending`，所以前端按 pending 继续等即可。
 */
export function zaiOauthPoll(): Promise<ZaiOauthPollResult> {
  return invokeCommand<ZaiOauthPollResult>('zai_oauth_poll')
}

/**
 * 查某个供应商的 z.ai 登录态是否可用（探活 `agent/configs`）。
 *
 * ZCode 的 JWT 不带 exp，单看载荷判不出是否失效，所以以「服务端还认不认」为准。
 * `providerId` 决定读哪个账号档案：不传供应商就读不到正确的那把会话
 * （曾经因为这个参数缺失，界面上显示的是别家账号的登录态）。
 */
export function zaiAuthStatus(providerId: string): Promise<ZaiAuthStatus> {
  return invokeCommand<ZaiAuthStatus>('zai_auth_status', { providerId })
}

/** 本地 ZCode 套餐通道转发器（127.0.0.1）的端口与令牌；未启动时 reject */
export function zcodeProxyInfo(): Promise<ZcodeProxyInfo> {
  return invokeCommand<ZcodeProxyInfo>('zcode_proxy_info')
}

/* ---------- MiniMax Code 通道的自建 OAuth 登录（设备码流程） ---------- */

/** 发起设备码授权：返回授权页地址与用户码（浏览器里完成授权） */
export function minimaxCodeLoginStart(
  region: 'cn' | 'en',
  providerId: string,
): Promise<MinimaxCodeLoginStart> {
  return invokeCommand<MinimaxCodeLoginStart>('minimax_code_login_start', { region, providerId })
}

/** 轮询一次授权结果：pending / done（凭据已在 Rust 侧落盘）/ failed */
export function minimaxCodeLoginPoll(): Promise<MinimaxCodeLoginPoll> {
  return invokeCommand<MinimaxCodeLoginPoll>('minimax_code_login_poll')
}

/** 登录态只读状态（形态，不含 token 明文）；按供应商读各自账号档案的凭据 */
export function minimaxCodeAuthStatus(providerId: string): Promise<MinimaxCodeAuthStatus> {
  return invokeCommand<MinimaxCodeAuthStatus>('minimax_code_auth_status', { providerId })
}

/**
 * 打开指定供应商的登录窗口，登录后按配置字段自动抓取 token 落盘（token 不回 webview）。
 *
 * `templateProviderId`：目标供应商还没有捕获档案时，以它的档案为模板派生一条
 * （同一家第二个账号走这条路：登录页与取回字段一样，只有账号不同）。
 */
export function openLoginCapture(providerId: string, templateProviderId?: string): Promise<void> {
  return invokeCommand('open_login_capture', { providerId, templateProviderId: templateProviderId ?? null })
}

/** 读取登录捕获档案（各供应商的登录页地址与取回字段） */
export function loginCaptureProfilesGet(): Promise<LoginCaptureProfile[]> {
  return invokeCommand<LoginCaptureProfile[]>('login_capture_profiles_get')
}

/** 保存登录捕获档案 */
export function loginCaptureProfilesSet(profiles: LoginCaptureProfile[]): Promise<void> {
  return invokeCommand('login_capture_profiles_set', { profiles })
}

/** 已保存登录凭据的元信息（按供应商；不含 token 值） */
export function accountTokenStatus(): Promise<
  Record<string, { source?: string; capturedAt?: string; accountLabel?: string }> | null
> {
  return invokeCommand('account_token_status')
}

// 悬浮球拖动不走 startDragging：球窗是 WS_POPUP，系统 modal 拖动在它上面不产生位移，
// 改用 floatBallDragBegin/End（Rust 侧跟随系统光标）。

/** 托盘/悬浮球唤起主窗口 */
export function showMainWindow(): Promise<void> {
  return invokeCommand('show_main_window')
}

export function autostartEnabled(): Promise<boolean> {
  return invokeCommand('autostart_enabled')
}

export function autostartSet(enable: boolean): Promise<void> {
  return invokeCommand('autostart_set', { enable })
}

/* ---------- 网络代理 ---------- */

/** 代理配置：真身在应用私有配置目录（凭据段不进 localStorage），这里读回显 */
export function proxySettingsGet(): Promise<ProxySettings> {
  return invokeCommand<ProxySettings>('proxy_settings_get')
}

/** 保存代理配置：Rust 侧落盘 + 生效（SOCKS 会重建本地桥） */
export function proxySettingsSet(settings: ProxySettings): Promise<ProxySettings> {
  return invokeCommand<ProxySettings>('proxy_settings_set', { settings })
}

/**
 * 测试代理连通性。传**当前填写的值**而非已保存的配置——测试的意义就是先验证再保存。
 * SOCKS 由 Rust 复用本地桥同一条握手路径测，不用前端探测。
 */
export function proxyTestConnection(settings: ProxySettings): Promise<ProxyTestResult> {
  return invokeCommand<ProxyTestResult>('proxy_test_connection', { settings })
}

/**
 * 重启应用：与托盘「重启」同一条路径（Rust 侧先清场再拉起）。
 * 代理只在会话进程启动时注入，改完代理必须重启才能让设置真正生效。
 */
export function appRestart(): Promise<void> {
  return invokeCommand('app_restart')
}

/* ---------- 远程控制 ---------- */

/** 状态快照：设置面板与侧栏入口的唯一数据源。 */
export function remoteSnapshot(): Promise<RemoteSnapshot> {
  return invokeCommand<RemoteSnapshot>('remote_snapshot')
}

/**
 * 写配置。参数传 `undefined` 表示该项不变——注册码不需要每次都回传，
 * 留空即保持已存的值。
 */
export function remoteUpdateConfig(options: {
  relayUrl?: string
  deviceSecret?: string
  roomTtlDays?: number
  viewOnly?: boolean
  /** 注册码编号（哪一把码）。留空 = 走兼容路径逐个比对。 */
  enrollId?: string
}): Promise<RemoteSnapshot> {
  return invokeCommand<RemoteSnapshot>('remote_update_config', {
    relayUrl: options.relayUrl ?? null,
    deviceSecret: options.deviceSecret ?? null,
    roomTtlDays: options.roomTtlDays ?? null,
    viewOnly: options.viewOnly ?? null,
    enrollId: options.enrollId ?? null,
  })
}

/**
 * 清掉本机设备密钥，下次连接用注册码重新注册一枚。
 *
 * 用于「设备密钥疑似泄露」或「换了中转服务但地址没改」——这两种都会表现为
 * 「明明配了却连不上」，没有这个出口就只能手删配置文件。
 */
export function remoteResetEnrollment(): Promise<RemoteSnapshot> {
  return invokeCommand<RemoteSnapshot>('remote_reset_enrollment')
}

export function remoteSetEnabled(enabled: boolean): Promise<RemoteSnapshot> {
  return invokeCommand<RemoteSnapshot>('remote_set_enabled', { enabled })
}

/** 换密钥 = 刷新二维码。旧地址立即作废，已连的手机当场断开。 */
export function remoteRefresh(): Promise<RemoteSnapshot> {
  return invokeCommand<RemoteSnapshot>('remote_refresh')
}

/**
 * 推送会话列表。桌面端渲染层是唯一知道「有哪些会话、叫什么、在不在跑」的地方，
 * 中转与手机都靠这张表渲染首页 —— 它们都不认识本地会话。
 *
 * `sidebar` 是侧栏外观账本（项目顺序 / 归档 / 置顶 / 改名 / 失败水位线）。
 * 远程端没有桌面那份 localStorage，缺了它列表顺序与可见性就与桌面不一致。
 * 不传 = 旧行为（只发会话条目），供测试与降级路径使用。
 */
export function remotePublishIndex(tabs: RemoteTab[], sidebar?: SidebarSnapshot): Promise<void> {
  return invokeCommand<void>('remote_publish_index', { tabs, sidebar })
}

/**
 * 切换验证码方式。自定义码非法时后端直接拒绝并给出原因（`reject` 的文案），
 * 不做静默兜底——静默降级会让用户以为有二次确认而实际没有。
 */
export function remoteSetCode(mode: RemoteCodeMode, customCode?: string): Promise<RemoteSnapshot> {
  return invokeCommand<RemoteSnapshot>('remote_set_code', {
    mode,
    customCode: customCode ?? null,
  })
}

/* ---------- 共享模型配置同步 ---------- */

/**
 * 开/关模型配置同步。默认关：它会把供应商配置（含 API Key，加密后）推送到中转服务。
 */
export function remoteSetModelsSyncEnabled(enabled: boolean): Promise<RemoteSnapshot> {
  return invokeCommand<RemoteSnapshot>('remote_set_models_sync_enabled', { enabled })
}

/**
 * 设置同步密钥（口令）。空串 = 清除，清除后推送/拉取都会拒绝执行。
 *
 * 密钥不回显：界面上只需要「已设置」这个结论，与设备密钥同款处理。
 */
export function remoteSetModelsSyncKey(key: string): Promise<RemoteSnapshot> {
  return invokeCommand<RemoteSnapshot>('remote_set_models_sync_key', { key })
}

/**
 * 拉取共享配置并写入本机 models.yml。
 *
 * 解密失败（密钥不匹配 / 数据损坏）会 reject——绝不静默跳过，
 * 否则用户会以为同步成功而本机配置没变。
 */
export function remoteModelsPull(): Promise<ModelsPullReport> {
  return invokeCommand<ModelsPullReport>('remote_models_pull')
}

/**
 * 推送本机配置。`baseRevision` 取本地记账（首次为 0），`force` 是用户在
 * 冲突确认框里按过「仍要覆盖」后的重推。
 */
export function remoteModelsPush(baseRevision: number, force: boolean): Promise<ModelsPushReport> {
  return invokeCommand<ModelsPushReport>('remote_models_push', { baseRevision, force })
}

/* ---------- 会话包同步 ---------- */

/** 开/关会话同步。默认关：打开后会话归档（加密）才会推到中转服务。 */
export function remoteSetSessionSyncEnabled(enabled: boolean): Promise<RemoteSnapshot> {
  return invokeCommand<RemoteSnapshot>('remote_set_session_sync_enabled', { enabled })
}

/** 设置会话同步口令。空串 = 清除，清除后推送/拉取都会拒绝执行。 */
export function remoteSetSessionSyncKey(key: string): Promise<RemoteSnapshot> {
  return invokeCommand<RemoteSnapshot>('remote_set_session_sync_key', { key })
}

/** 列出本组已同步的会话包（只有索引，不含内容）。 */
export function remoteSessionList(): Promise<SessionPackMeta[]> {
  return invokeCommand<SessionPackMeta[]>('remote_session_list')
}

/**
 * 打包一个本机会话并推送到远端。
 *
 * `sessionFile` 是 `listSessions` 给出的绝对路径；`projectKey` 由调用方
 * 用 `gitRemoteUrl` 算好后传入（非 git 项目退化为项目目录名）。
 */
export function remoteSessionPush(options: {
  sessionFile: string
  projectKey: string
  projectName: string
  cwd: string
  title: string
}): Promise<SessionPushReport> {
  return invokeCommand<SessionPushReport>('remote_session_push', {
    sessionFile: options.sessionFile,
    projectKey: options.projectKey,
    projectName: options.projectName,
    cwd: options.cwd,
    title: options.title,
  })
}

/**
 * 拉取一个会话包并落地到 `cwd`。
 *
 * 落地由 `omp session unpack` 完成：重写会话头 cwd、搬运 artifacts 与
 * 图片 blob、追加迁移说明，因此历史里的旧绝对路径由引擎负责解释。
 */
export function remoteSessionPull(sessionId: string, cwd: string): Promise<SessionPullReport> {
  return invokeCommand<SessionPullReport>('remote_session_pull', { sessionId, cwd })
}

/** 查询哪些会话正被运行中的 omp 持有（自动同步据此跳过正在写的会话）。 */
export function sessionLeaseProbe(sessionIds: string[]): Promise<string[]> {
  return invokeCommand<string[]>('session_lease_probe', { sessionIds })
}

// ============ 技能 / MCP 市场 ============
//
// 命令只接受来源 + 条目标识；下载地址与配置归一化都在 Rust 侧完成。技能预览会
// 在 app data 的暂存区写文件，但不落到技能目录——安装是单独的一步。

/** 技能市场检索：`query` 为空时按来源的默认榜单 */
export function searchSkillMarket(source: SkillMarketSource, query: string, page = 1): Promise<SkillMarketPage> {
  return invokeCommand<SkillMarketPage>('market_skill_search', { source, query, page })
}

/** 下载到暂存区并审计；返回预览（不落技能目录） */
export function previewSkillMarketEntry(
  source: SkillMarketSource,
  id: string,
  scope: PluginScope,
  cwd?: string,
): Promise<SkillMarketPreview> {
  return invokeCommand<SkillMarketPreview>('market_skill_preview', { source, id, scope, cwd: cwd || null })
}

/** 可选的 AI 深度审查：起一次性 omp 扫描会话，只追加 findings（不降级规则层结论） */
export function deepScanSkillMarketEntry(
  stagingId: string,
  scope: PluginScope,
  cwd?: string,
  model?: string,
): Promise<SkillMarketPreview> {
  return invokeCommand<SkillMarketPreview>('market_skill_deep_scan', {
    stagingId,
    scope,
    cwd: cwd || null,
    model: model || null,
  })
}

/** 安装暂存区里的技能；risky 需 `acceptRisky`，同名覆盖需 `force`（先备份） */
export function installSkillMarketEntry(
  stagingId: string,
  scope: PluginScope,
  cwd: string | undefined,
  acceptRisky: boolean,
  force: boolean,
): Promise<SkillMarketInstallOutcome> {
  return invokeCommand<SkillMarketInstallOutcome>('market_skill_install', {
    stagingId,
    scope,
    cwd: cwd || null,
    acceptRisky,
    force,
  })
}

export function searchMcpMarket(source: McpMarketSource, query: string, page = 1): Promise<McpMarketPage> {
  return invokeCommand<McpMarketPage>('market_mcp_search', { source, query, page })
}

export function previewMcpMarketEntry(source: McpMarketSource, id: string, cwd?: string): Promise<McpMarketPreview> {
  return invokeCommand<McpMarketPreview>('market_mcp_preview', { source, id, cwd: cwd || null })
}

/** 安装 MCP：`expectedHash` 来自预览，配置在预览之后变了会被拒绝 */
export function installMcpMarketEntry(
  source: McpMarketSource,
  id: string,
  expectedHash: string,
  scope: 'user' | 'project',
  cwd: string | undefined,
  acceptRisky: boolean,
  serverName: string,
  inputs: Record<string, string>,
): Promise<McpMarketInstallOutcome> {
  return invokeCommand<McpMarketInstallOutcome>('market_mcp_install', {
    source,
    id,
    expectedHash,
    scope,
    cwd: cwd || null,
    acceptRisky,
    serverName,
    inputs,
  })
}

export function getMarketSources(): Promise<MarketSources> {
  return invokeCommand<MarketSources>('market_sources_get')
}

/** `skillhubKey` 省略 = 不改；空串 = 清除 */
export function setMarketSources(disabled: string[], skillhubKey?: string): Promise<MarketSources> {
  return invokeCommand<MarketSources>('market_sources_set', { disabled, skillhubKey: skillhubKey ?? null })
}
