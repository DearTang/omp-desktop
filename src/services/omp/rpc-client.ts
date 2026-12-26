/**
 * 单个 agent 会话标签的 RPC 客户端。
 *
 * 职责：与 Rust 侧的 `omp --mode rpc` 子进程一一对应——
 * 启动/停止子进程、按标签过滤事件帧、命令-响应关联（id 配对 + 超时）、
 * 把事件帧归并进响应式的 TranscriptState。
 */
import { reactive, ref } from 'vue'
import { i18n } from '@/languages'
import { notify, toast } from '@/components/MyUI'
import { logError, logInfo, logWarn } from '@/services/logger'
import { listenChannel, parseFrame } from '@/api/omp/bridge'
import {
  getLargeFrameChunk,
  getSessionHistoryPage,
  searchSessionHistory,
  sendAgentInput,
  setApprovalOverlay,
  setSessionAgentModelOverrides,
  startAgent,
  stopAgent,
} from '@/api/omp/commands'
import type { OmpGoalState, OmpImageContent, OmpLoginProvider, OmpLogoutAccount, RawFrame } from '@/api/omp/types'
import { isDictationFrame } from './dictation'
import {
  applyCommands,
  applyFrame,
  applyModels,
  applySessionStats,
  applySnapshot,
  applySubagents,
  createTranscriptState,
  hasWorkflowTrace,
  list,
  mergeHistoryPage,
  bool,
  parseBtwRecord,
  parseGoalState,
  parseSessionTree,
  responseOutcome,
  setTranscriptNoticeHandler,
  setSessionFileObserver,
  str,
  stringsOf,
  subagentTranscriptToMessages,
  trimOldestTurns,
} from './transcript'
import type { BtwRecordView, ChatMessage, SessionTreeView, TodoPhaseView, TranscriptState } from './transcript'
import { notifyPetTool } from './pet-bridge'
import { reportDesktopToolStart } from './desktop-activity'
import { reportEmptyToolArgs } from './empty-tool-args'
import { reportUiRequestFrame, reportWorkflowTerminal } from './session-notice'
import {
  isWorkflowRunFresh,
  isWorkflowRunPolling,
  isWorkflowTerminalStatus,
  mergeWorkflowProgress,
} from './workflow-progress'
import { MESSAGE_UPDATES_MODE, SESSION_EVENT_ALLOWLIST } from './session-events'
import { stashSessionTodos } from './session-registry'
import { markOwnedSession } from './desktop-sessions'
import { useOmpSettingsStore } from '@/stores/modules/omp-settings'
import { autoAskAnswers, autoFormData, shouldAutoAnswerAsk, type OmpChatMode } from '@/config/ompPrompts'
import type { OmpApprovalMode } from '@/config/ompSettings'
import type { SessionRecovery } from './session-recovery'

// transcript 只负责解析，通知出口由宿主（本层，已知 UI 组件库）注入：
// 解析层若直接 import MyUI，会把整个组件库拖进所有间接依赖它的纯逻辑模块
// （model-catalog 就是其中之一），单测加载时间从 3.7s 涨到 33s 并超时。
setTranscriptNoticeHandler(({ title, message }) => notify({ title, message, type: 'warning' }))
// 会话记账同理：解析层只报 sessionFile，写白名单由这一层负责
setSessionFileObserver(markOwnedSession)

export type StreamBehavior = 'steer' | 'followUp'

export interface OmpSessionStartOptions {
  cwd: string
  /** 源项目配置发现路径；不改变 cwd 与可写边界 */
  projectPath?: string
  model?: string
  resume?: string
  thinking?: string
  /** 本次会话费用上限（USD）；Rust 映射为 --max-cost，留空不限制 */
  maxCost?: number
  /** 原样透传的 CLI flags（Rust 端只接受 -- 开头的项）；会话自动命名用 --no-session 阻止落盘 */
  cliFlags?: string[]
  /**
   * 项目的附加工作区目录（绝对路径）→ Rust 端逐条 `--add-dir`，一个会话跨多个根。
   * 启动时确定，运行中不可增删（omp 无对应 RPC 通道）。
   */
  extraDirs?: string[]
  excludedTools?: string[]
  /** 精确内置工具白名单；与 --no-tools 搭配，禁用默认工具集、MCP、扩展、LSP 与记忆。 */
  allowedTools?: string[]
  /** 追加到 omp 系统提示词的文本（输出语言等静默偏好） */
  appendSystemPrompt?: string
  /** HTTP 代理地址（Rust 端注入 HTTP(S)_PROXY 环境变量） */
  proxy?: string
  /** 路径护栏允许列表（JSON 字符串数组）；非空时挂载护栏扩展，越界写入会被真拦下 */
  guardPaths?: string
  /** 护栏文案的界面语言（`zh-CN` / `en`）；缺省时扩展按中文输出 */
  guardLocale?: string
  /** 引擎级工具审批档位（always-ask | write | yolo）：Rust 端写进本会话的 --config overlay
   *  并随进程下发；omp 的配置 watcher 会热重载该文件，运行中切档不需要重启 */
  approvalMode?: string
  /** 本会话的子代理模型覆写（键 `*` 由 Rust 展开为全部已发现子代理） */
  agentModelOverrides?: Record<string, string>
  /**
   * 本会话允许使用的专家团成员（子智能体名白名单）。
   *
   * `undefined` = 项目没绑定专家团，不控制。有值时 Rust 端反算成 overlay 的
   * `task.disabledAgents`（已装全部 `team-` 成员 − 这份名单），只收窄团队型
   * 子智能体；用户手写与散装导入的角色不受影响。启动时确定，改绑定要重开会话。
   */
  expertAgents?: string[]
  /**
   * 本会话允许加载的 MCP 服务器名（白名单，如 `['dbx']`；默认空 = 一个都不加载）。
   *
   * Rust 端反算成本会话 overlay 的 `disabledExtensions`：写入「全部已登记服务器 −
   * 这份名单」的 `mcp:<name>`，omp 建工具集时直接跳过——不 spawn 进程、不挂工具。
   * **不是**热设置：omp 只在启动时读一次名单，改完必须重启会话才生效，
   * 所以切换入口一律走「重启本会话」。
   */
  mcpAllowed?: string[]
  remoteHostId?: string
  remoteWorkspace?: string
  remoteForce?: boolean
}

interface PendingRequest {
  resolve: (payload: Record<string, unknown>) => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout>
  type: string
  /** 发出时刻：超时判定与慢请求统计都要它（原先只用于超时，无从判断等了多久） */
  sentAt: number
}

const DEFAULT_TIMEOUT_MS = 180_000
/** 工作流进度：帧触发后的合并延时（节流，连续帧只拉一次） */
const WORKFLOW_REFRESH_DELAY_MS = 1_000
/** 有活跃（running/paused）工作流时的增量轮询间隔 */
const WORKFLOW_POLL_INTERVAL_MS = 2_000

/** get_entries 返回的最后一条 entry id（下一轮增量拉取的游标） */
function lastWorkflowEntryId(entries: readonly unknown[]): string | null {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index] as { id?: unknown } | null
    if (entry && typeof entry === 'object' && typeof entry.id === 'string' && entry.id) return entry.id
  }
  return null
}
/** 慢 RPC 阈值：超过它记一条 info，用于发现引擎侧慢性卡顿（UI 卡死另有窗口错误日志） */
const SLOW_RPC_MS = 5_000
/**
 * 命令清单拉取超时：可选增强，等不到就退回内置兜底清单。
 * omp 启动本身要约 3s，启动瞬间并发下发的命令要到 ready 之后才被处理（实测总耗时约 7-8s），
 * 所以给足余量；它已不在会话启动的关键路径上，超时只影响 `/` 补全清单。
 */
const COMMANDS_TIMEOUT_MS = 30_000
/** 听写启动超时：含首次下载约 800 MB 语音模型，对齐 omp 协议上限 600 秒 */
const DICTATION_START_TIMEOUT_MS = 600_000
/**
 * 启动期模型/命令/统计刷新的兜底下发延时：首条用户输入写入管道后立即下发，
 * 没有用户输入的会话（打开历史会话）等这么久再发。
 */
const STARTUP_REFRESH_FALLBACK_MS = 1_000
/** omp 侧归为"用户输入"的 RPC 命令：启动期刷新必须排到它们之后（见 deferStartupRefresh） */
const USER_INPUT_COMMANDS: Record<string, true> = { prompt: true, steer: true, follow_up: true, abort_and_prompt: true }
/**
 * omp RPC ready 握手超时：防止启动异常时所有待发送命令永久等待。
 *
 * **不是"启动慢"的判据**。实测（2026-11-19，Windows + bun 直启）：omp 在
 * `runRpcMode` 入口第一句就写 ready 帧，从 spawn 到首帧的耗时分布是
 * 单会话稳定态 7.1–8.6s、冷启动 17.8s，但并发起多个会话 / 机器被别的活占满时
 * 会成倍恶化——同一天实测到 45s 零帧。旧值 30s 把这些"进程正常、只是慢"的
 * 会话判成启动失败（omp 侧日志显示它们随后都正常跑起来了），用户看到的是
 * 误报的「会话启动超时」。
 *
 * 真正的启动失败由 `omp-exit` 通道负责：进程退出时 `onFrame` 立即
 * `failReady('会话在 ready 前退出')`，不必等这里的超时。所以这个值只兜
 * 「进程既没 ready 也没退出」的极端情况，给足 180s。
 */
const READY_TIMEOUT_MS = 180_000
/** OAuth 登录全程（浏览器授权 + 粘贴回调）用户操作时间不可控，给足 10 分钟 */
const LOGIN_TIMEOUT_MS = 600_000
/**
 * 每页请求条数。注意这只是**请求值**：omp 侧还有字节上限
 * （MAX_RPC_MESSAGE_PAGE_BYTES = 768 KiB，见 rpc-messages.ts），大消息会话里
 * 字节上限先于条数生效 —— 实测 5 KB/条时一页只装得下约 140 条，达不到这里的 256。
 * 所以任何「256 × N = 总条数」的估算都不成立，别再用它推算能翻多少页。
 * 256 是 omp 公开文档（get_messages_page：limit 接受 1~256）的上限。
 */
const HISTORY_PAGE_LIMIT = 256
/**
 * 分页兜底上限。真死循环（cursor 不前进）由下面的 seenCursors 直接拦掉，
 * 这两个只是防「会话被反复追加、永远追不上」的极端情况，不是容量规划。
 * 实测最大会话约 3000 条 ≈ 22 页；2000 页对应 ~40 万条，10 分钟墙钟则先于它触发。
 */
const HISTORY_MAX_PAGES = 2000
const HISTORY_MAX_ELAPSED_MS = 10 * 60_000
/**
 * 默认只保留最近这么多条消息。
 *
 * 大动辄数千条、数 MB，全部塞进 reactive 数组的内存开销远超收益；而用户开一个
 * 长会话真正要看的是最近那几轮。丢掉多少会在提示条上写明，并留「查看完整会话」。
 * 注意这只是**内存**口径：分页照样翻到末尾，所以进度与「共多少条」始终是真实的。
 */
const HISTORY_RETAIN_MESSAGES = 400
/** 瞬时错误（会话正忙 / 分页途中被追加）的重试次数与退避 */
const HISTORY_RETRY_LIMIT = 3
const HISTORY_RETRY_BACKOFF_MS = 400

/**
 * 分页被会话占用的瞬时错误判定。
 *
 * omp 对 get_messages_page 的忙态回的是 code=session_busy + 文本
 * "Cannot page messages while the session is changing"（流式/压缩期间都算忙），
 * cursor 过期是 code=stale_cursor + "RPC message cursor is stale"。
 * omp 自家 SDK 把这四种形态一律当可重试瞬时错误（见 pi-coding-agent rpc-messages.ts），
 * 这里对齐：code 优先，文本兜底（老版本帧里 code 可能缺席）。
 */
function isTransientHistoryError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null | undefined)?.code
  if (code === 'session_busy' || code === 'stale_cursor') return true
  const text = error instanceof Error ? error.message : String(error)
  return (
    text.includes('session_busy') ||
    text.includes('stale_cursor') ||
    text.includes('Cannot page messages while the session is changing') ||
    text.includes('RPC message cursor is stale')
  )
}

/** 分页忙态（会话正在流式/压缩）：可向用户解释并等待，与硬错误区分开 */
function isHistoryBusyError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null | undefined)?.code
  if (code === 'session_busy') return true
  const text = error instanceof Error ? error.message : String(error)
  return text.includes('session_busy') || text.includes('Cannot page messages while the session is changing')
}

/**
 * 老版本 omp 不认识某条命令。
 *
 * omp 的兜底分支回 `{command: <type>, error: "Unknown command: <type>"}`（不带 code），
 * 所以要靠文本判定——用于「新命令优先、旧版回退老命令」的降级路径。
 */
export function isUnknownCommandError(error: unknown): boolean {
  const text = error instanceof Error ? error.message : String(error)
  return text.includes('Unknown command:')
}

/** RPC v2 传输分片的单片上限（omp RpcFrameDecoder：256 KiB） */
const RPC_CHUNK_SIZE = 256 * 1024
/** RPC v2 逻辑帧总量上限（omp RpcFrameDecoder：64 MiB） */
const RPC_MAX_CHUNK_BYTES = 64 * 1024 * 1024
/** v2 只有超过 1 MiB 传输上限的逻辑帧才会进入分片序列 */
const RPC_MIN_CHUNK_BYTES = 1024 * 1024
/** 每轮结束后的会话统计刷新延迟：等 omp 落盘用量后再拉，避免拿到过期数据 */
const STATS_REFRESH_DELAY_MS = 400

/**
 * todo 工具收尾帧（计划任务只在 get_state 里，需要据此补拉）。
 * RPC 契约里工具名字段是 `toolName`（toolCallId/toolName/result/isError），
 * `name` 是 SDK 事件流的老键名——两个都认。
 */
function isTodoFrame(frame: RawFrame): boolean {
  if (frame.type !== 'tool_execution_end') return false
  const name = (str(frame, 'toolName', 'name') || '').toLowerCase()
  return name === 'todo' || name === 'todos' || name === 'todowrite' || name === 'todo_write' || name === 'tasks'
}

/** 去掉会改写上下文占用/来源的字段；跨 state/stats 请求只保留仍然可信的部分。 */
function withoutContextSnapshot(value: unknown): unknown {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return value
  const copy = { ...(value as Record<string, unknown>) }
  delete copy.contextUsage
  delete copy.systemPrompt
  delete copy.dumpTools
  return copy
}

/**
 * 模型 selector → omp `set_model` 的载荷（**纯函数，可单测**）。
 *
 * omp 的 RPC 契约是分开的 `provider` + `modelId`（服务端按这两字段精确匹配：
 * `models.find(m => m.provider === provider && m.id === modelId)`）。只发 `{ model }`
 * 会让两边都是 undefined，恒定返回 `Model not found: undefined/undefined`，切换静默失败。
 *
 * selector 支持两种写法：
 * - `provider/id`：直接拆开；
 * - 裸 `id`：用可用模型清单反查归属供应商（同名模型跨供应商时以清单第一项为准），
 *   查不到则返回 null —— 由调用方报错，绝不静默发一个注定失败的请求。
 */
export function setModelPayload(
  selector: string,
  available: ReadonlyArray<{ id: string; provider?: string }>,
): { provider: string; modelId: string } | null {
  const trimmed = selector.trim()
  if (!trimmed) return null
  const slash = trimmed.indexOf('/')
  if (slash > 0) {
    const provider = trimmed.slice(0, slash)
    const modelId = trimmed.slice(slash + 1)
    if (!modelId) return null
    return { provider, modelId }
  }
  const owner = available.find((item) => item.id === trimmed)?.provider
  if (!owner) return null
  return { provider: owner, modelId: trimmed }
}

/**
 * get_login_providers 响应 → 登录通道清单（**纯函数，可单测**）。
 * 未知字段容忍：缺 id 的条目丢弃；available/authenticated 缺省按 false 处理。
 */
export function parseLoginProviders(raw: unknown): OmpLoginProvider[] {
  if (!Array.isArray(raw)) return []
  const providers: OmpLoginProvider[] = []
  for (const item of raw) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) continue
    const record = item as Record<string, unknown>
    const id = typeof record.id === 'string' ? record.id : ''
    if (!id) continue
    providers.push({
      id,
      name: typeof record.name === 'string' && record.name ? record.name : id,
      available: record.available === true,
      authenticated: record.authenticated === true,
    })
  }
  return providers
}

/**
 * get_logout_accounts 响应 → 可登出凭据清单（**纯函数，可单测**）。
 * 未知字段容忍：缺 credentialId（非整数）的条目丢弃——没有它就没法执行登出。
 * active 的排前面，便于 UI 把「正在用的那条」摆在显眼位置。
 */
export function parseLogoutAccounts(raw: unknown): OmpLogoutAccount[] {
  if (!Array.isArray(raw)) return []
  const accounts: OmpLogoutAccount[] = []
  for (const item of raw) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) continue
    const record = item as Record<string, unknown>
    const credentialId = record.credentialId
    if (typeof credentialId !== 'number' || !Number.isSafeInteger(credentialId)) continue
    const provider = typeof record.provider === 'string' ? record.provider : ''
    accounts.push({
      credentialId,
      provider,
      label: typeof record.label === 'string' && record.label ? record.label : provider,
      detail: typeof record.detail === 'string' ? record.detail : '',
      type: record.type === 'oauth' ? 'oauth' : 'api_key',
      active: record.active === true,
    })
  }
  accounts.sort((a, b) => Number(b.active) - Number(a.active))
  return accounts
}

/**
 * 协议 v2 的 rpc_chunk 分片重组（**纯类，可单测**，对齐 omp RpcFrameDecoder）：
 * omp 在 v2 下把超过 1MiB 的逻辑帧按 256KiB 切成 `{type:'rpc_chunk', chunkId, index,
 * count, byteLength, data(base64)}` 物理帧序列；收齐后拼字节 → UTF-8 → JSON。
 * 重组失败（乱序/中断/长度不符/解码失败）丢弃该序列并记 warn——大帧通常是
 * get_tree 这类可重拉的响应，不能让坏序列拖垮整个帧流。
 */
export class RpcChunkReassembler {
  private pending: {
    chunkId: string
    count: number
    byteLength: number
    nextIndex: number
    bytes: Uint8Array[]
    received: number
  } | null = null

  /** 送入一个物理帧；返回重组完成的逻辑帧（普通帧原样透传，分片未收齐/失败返回 null） */
  push(frame: RawFrame): RawFrame | null {
    if (frame.type !== 'rpc_chunk') {
      // 普通帧插入分片序列中间 = 序列已坏：清掉残片，帧本身照常透传
      if (this.pending) {
        this.pending = null
        logWarn('session', 'rpc_chunk 序列被普通帧中断，已丢弃残片')
      }
      return frame
    }
    const chunkId = typeof frame.chunkId === 'string' ? frame.chunkId : ''
    const index = typeof frame.index === 'number' && Number.isSafeInteger(frame.index) ? frame.index : -1
    const count = typeof frame.count === 'number' && Number.isSafeInteger(frame.count) ? frame.count : 0
    const byteLength =
      typeof frame.byteLength === 'number' && Number.isSafeInteger(frame.byteLength) ? frame.byteLength : -1
    const data = typeof frame.data === 'string' ? frame.data : ''
    const maxCount = Math.ceil(RPC_MAX_CHUNK_BYTES / RPC_CHUNK_SIZE)
    if (
      !chunkId ||
      chunkId.length > 128 ||
      count < 2 ||
      count > maxCount ||
      index < 0 ||
      index >= count ||
      !data ||
      byteLength < RPC_MIN_CHUNK_BYTES ||
      byteLength > RPC_MAX_CHUNK_BYTES
    ) {
      this.pending = null
      return null
    }
    let chunk: Uint8Array
    try {
      chunk = decodeBase64Bytes(data)
    } catch {
      this.pending = null
      return null
    }
    if (chunk.byteLength === 0 || chunk.byteLength > RPC_CHUNK_SIZE) {
      this.pending = null
      return null
    }

    // index=0 始终代表一个新序列：omp 可能在前一序列尚未收齐时因重试/重连
    // 直接开始下一条；不能因为残留 pending 而把新序列的首片丢掉。
    if (index === 0) {
      if (this.pending) {
        logWarn('session', 'rpc_chunk 收到新序列首片，已丢弃旧残片', { chunkId })
      }
      this.pending = { chunkId, count, byteLength, nextIndex: 0, bytes: [], received: 0 }
    } else if (!this.pending) {
      return null
    }

    const pending = this.pending
    if (pending.chunkId !== chunkId || pending.count !== count || pending.byteLength !== byteLength || pending.nextIndex !== index) {
      this.pending = null
      logWarn('session', 'rpc_chunk 序列不连续，已丢弃残片', { chunkId, index })
      return null
    }
    // 先按声明长度做累计上限检查，再接收当前片；避免异常 count/length
    // 让 pending 在真正收齐前无限吃掉内存。
    if (pending.received > pending.byteLength - chunk.byteLength) {
      this.pending = null
      logWarn('session', 'rpc_chunk 累计长度超过声明，已丢弃', { chunkId })
      return null
    }
    pending.bytes.push(chunk)
    pending.received += chunk.byteLength
    pending.nextIndex += 1
    if (pending.nextIndex < pending.count) return null
    this.pending = null
    if (pending.received !== pending.byteLength) {
      logWarn('session', 'rpc_chunk 重组长度与声明不符，已丢弃', { chunkId })
      return null
    }
    try {
      const total = new Uint8Array(pending.received)
      let offset = 0
      for (const part of pending.bytes) {
        total.set(part, offset)
        offset += part.byteLength
      }
      const logical = parseFrame(new TextDecoder('utf-8', { fatal: true }).decode(total))
      return logical
    } catch (error) {
      logWarn('session', 'rpc_chunk 重组解码失败', { chunkId, message: error instanceof Error ? error.message : String(error) })
      return null
    }
  }

  reset(): void {
    this.pending = null
  }
}

/** base64 → 字节（校验字符、canonical 形式与长度，对齐 omp decodeBase64 的严格度） */
function decodeBase64Bytes(data: string): Uint8Array {
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(data)) {
    throw new Error('invalid base64')
  }
  const binary = atob(data)
  let canonical = ''
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) {
    const byte = binary.charCodeAt(i)
    bytes[i] = byte
    canonical += String.fromCharCode(byte)
  }
  if (btoa(canonical) !== data) throw new Error('invalid base64')
  return bytes
}

export class OmpSession {
  readonly tabId: string
  readonly state: TranscriptState = reactive(createTranscriptState())
  /** 会话对象创建时刻：早于它写入工作流的 running 条目属于历史残留，不算本次运行 */
  readonly processStartedAt = Date.now()
  /** 本会话启动时确定的文件修改根目录；用于把工具路径归一为可预览位置。 */
  fileChangeRoots: Array<{ path: string }> = []

  /**
   * 远程镜像会话（桌面端旁观手机/浏览器端经命令代理起的会话）。
   *
   * 镜像会话**不主动下发任何 RPC 之外的动作**：所有自动行为（回合结束补拉
   * 状态/用量、todo 变化补拉、config_update 补拉模型、ask 自动应答、静默 UI
   * 应答）一律跳过，由发起端负责——两端各挂一份就是双发（自动重试各发一次
   * prompt、越界压缩各压一次）。桌面用户显式发起的动作（发消息/切模式/停止）
   * 照常，与发起端共享同一个 omp 进程的 stdin。
   *
   * 判据用显式字段而不是 tabId 前缀：前缀是字符串约定，新增一类客户端会话
   * （`ctx-opt-` / `evo-` / `sched-` …）时必然漏判，而漏判的表现是静默双发。
   */
  readonly mirrored: boolean
  /** 会话来源；omp 为缺省，Hermes 由适配器覆盖。 */
  readonly backend: 'omp' | 'hermes' = 'omp'
  /** 本进程的启动费用上限（USD）；undefined = 不限制，不写全局设置 */
  maxCost?: number
  /**
   * 本会话是否以「精简模式」启动（会话级属性，镜像到桌面侧 session-lean.json）。
   * 供自动重试/自动切换等只管 OmpSession 的服务判断切模型时是否保持精简中档。
   */
  lean = false

  /**
   * 本会话当前对话模式（会话级覆盖）：由创建方按全局默认（settings.chatMode）赋初值，
   * 会话内模式下拉只改这里，不回写全局默认。null = 尚未初始化（发送时回落全局默认）。
   *
   * 一个选择器同时决定两个维度：本字段供提示词注入，引擎级审批档位由
   * `CHAT_MODE_APPROVAL_TIER` 映射出（`switchApprovalTier` 在会话运行中同步）。
   *
   * **必须经 ref 暴露**：类的普通属性赋值不产生 Vue 依赖，读取它的 computed
   * （输入栏模式下拉、状态条档位 chip）不会重算——切模式时赋值成功了，界面却
   * 停在旧档（曾表现为「怎么点都是完全访问」）。与下面的 readyState 同一理由。
   */
  private readonly chatModeState = ref<OmpChatMode | null>(null)

  get chatMode(): OmpChatMode | null {
    return this.chatModeState.value
  }

  set chatMode(value: OmpChatMode | null) {
    this.chatModeState.value = value
  }

  /**
   * 已下发给本会话的模式指令签名（`${mode}|${smart}`，见 pendingModeDirectiveKeys）：
   * 档位或智能计划开关任一变化，下一条消息整组重发指令。null = 还没发过。
   */
  modeSignature: string | null = null

  /** 上下文里是否留有生效的模式指令（决定切回无指令状态时是否补恢复指令） */
  modeDirectiveSent = false

  /** omp 子进程的 stderr 累积（omp-log 通道）：启动失败（模型不存在等）诊断用 */
  stderrText = ''

  /**
   * 启动时的工作区目录。远程控制的会话列表要显示它（手机端列表按工作区组织），
   * 而 transcript 状态里没有这个字段——Rust 侧只透传帧，不带启动参数。
   *
   * **必须经 ref 暴露**：MCP 默认集按 cwd 取（useMcpDefaultSet 的缓存键），而
   * cwd 在 `start()` 里才赋值（TranscriptPane 先挂载、后启动）——普通属性赋值
   * 不产生 Vue 依赖，能力面板会一直用挂载时的空 cwd 算默认集，把全局启用的
   * 服务器全标成「设置页已排除」。与 chatMode 同一理由。
   */
  private readonly cwdState = ref('')
  private readonly remoteHostState = ref('')
  private readonly remoteWorkspaceState = ref('')

  get remoteHostId(): string {
    return this.remoteHostState.value
  }

  get remoteWorkspace(): string {
    return this.remoteWorkspaceState.value
  }

  protected setRemoteIdentity(hostId: string, workspace: string): void {
    this.remoteHostState.value = hostId
    this.remoteWorkspaceState.value = workspace
  }

  get cwd(): string {
    return this.cwdState.value
  }

  set cwd(value: string) {
    this.cwdState.value = value
  }

  /** 协议 v2 rpc_chunk 分片重组器（会话内单例：分片序列跨多帧有状态） */
  private readonly chunkReassembler = new RpcChunkReassembler()

  /** stderr 累积上限：诊断只取首行，长会话里无限追加会白白吃掉内存 */
  private static readonly STDERR_LIMIT = 64 * 1024

  /**
   * 回合开始回调（agent_start 且此前空闲）：会话运行记录据此写下「进行中」。
   * 与 onTurnEnd 配对——中间若是应用被强杀，记录会停在「进行中」，下次启动即判定异常关闭。
   */
  onTurnStart?: () => void

  /**
   * 回合结束回调（agent_end 之后）：自动重试引擎据此判定「刚结束的回合是否失败」。
   * 参数是该回合是否以 error 收尾（status.lastRunFailed）。
   */
  onTurnEnd?: (failed: boolean, terminal?: boolean) => void

  /** 用户接管回调（发消息 / 打断 / 插话）：自动重试引擎据此撤销等待中的重试 */
  onUserInput?: () => void

  /**
   * 模型切换回调（`set_model` 成功之后）：自动重试引擎据此把旧模型的重试链条
   * 交接给新模型。切换可能发生在重试的等待期或请求在途期，旧链条不会自己知道
   * 换了模型；不接管的话，它到点用新模型重发一次失败回合，而那时用户可能已经
   * 在输入框里做了别的打算。
   */
  onModelSwitched?: () => void

  /**
   * 引擎让路判定（失败的 message_end 之后询问）：返回 true 表示这个错误码归桌面层
   * 独占重试 —— 引擎随后的 auto_retry_start 会被 abort_retry 中止，回合以失败终态
   * 交回桌面层。只有挂了自动重试的会话才回答 true（镜像会话的重试归发起端）。
   */
  shouldTakeOverEngineRetry?: () => boolean

  /**
   * 语音听写帧回调（`dictation_state` / `dictation_transcript` / `dictation_end`）：
   * omp 侧这三类帧绕过事件过滤直达宿主，不进转录，只喂给输入栏的听写状态。
   */
  onDictation?: (frame: RawFrame) => void
  /** 动态计算本会话子代理模型覆写（用于「同主模型」在启动后与切模型后热同步 overlay） */
  resolveAgentModelOverrides?: (activeModel: string) => Record<string, string>
  private lastAgentModelOverridesKey = ''

  /**
   * 用户主动打断标记：abort/abortAndPrompt 会把当前回合作废，
   * 这类收尾不该触发自动重试（用户已表达「不要这轮」）。
   * 新回合开始（agent_start）时复位——否则空闲时按下的 abort 会一直挂着，
   * 把下一轮真实的失败也误判成「用户不要」。
   */
  protected userAborted = false
  private recoveryState: SessionRecovery | null = null

  private seq = 0
  private pending = new Map<string, PendingRequest>()
  private unlisteners: Array<() => void> = []
  protected started = false
  private disposed = false

  /** 协议 ready 状态用 ref 持有：宿主 computed 能追踪，不把生命周期字段塞进 transcript。 */
  private readonly readyState = ref(false)
  private readySettled = false
  private readyTimer: ReturnType<typeof setTimeout> | null = null
  private readonly readyPromise: Promise<void>
  private resolveReady!: () => void
  private rejectReady!: (error: Error) => void
  /** 宿主初始状态/历史加载完成后才允许用户消息真正下发。 */
  private initialLoadPromise: Promise<void> = Promise.resolve()
  /** 正在 waitForInputReady 排队等待下发的用户输入数（防冷启动期间被当成空闲误杀）。 */
  private pendingInputs = 0

  private statsTimer: ReturnType<typeof setTimeout> | null = null
  private stateTimer: ReturnType<typeof setTimeout> | null = null
  /** 启动期刷新的兜底定时器与待发标记（见 deferStartupRefresh） */
  private startupRefreshTimer: ReturnType<typeof setTimeout> | null = null
  private startupRefreshPending = false
  /** 工作流进度：get_entries 游标（最后一条 entry id；null = 尚未全量拉过） */
  private workflowCursor: string | null = null
  private workflowPollTimer: ReturnType<typeof setInterval> | null = null
  private workflowFetchTimer: ReturnType<typeof setTimeout> | null = null
  private workflowFetchInFlight = false
  /** 历史重载/分支切换递增：旧 epoch 的在途 get_entries 响应必须丢弃 */
  private workflowEpoch = 0

  /**
   * runtime 释放通知（自然退出或主动 dispose 共用）。
   * 注册表用它把 live OmpSession 降级成有界 snapshot；transcript 仍留在对象上供回看。
   */
  onRuntimeRelease?: (reason: string) => void

  onExit?: (code: number | null) => void

  /** 各类状态快照的 latest-wins 代数：旧 RPC 响应不得回写新状态。 */
  private stateSnapshotGeneration = 0
  private modelsSnapshotGeneration = 0
  private commandsSnapshotGeneration = 0
  private statsSnapshotGeneration = 0
  private subagentsSnapshotGeneration = 0
  /** state/stats 都会写 context 字段，单独记录其跨请求的 latest-wins 代数。 */
  private contextSnapshotGeneration = 0

  constructor(tabId: string, options?: { mirrored?: boolean }) {
    this.tabId = tabId
    this.mirrored = options?.mirrored === true
    this.readyPromise = new Promise<void>((resolve, reject) => {
      this.resolveReady = resolve
      this.rejectReady = reject
    })
    // 启动失败时可能没有 send() 等待者；先挂一个内部 catch，避免 deferred reject 变成未处理拒绝。
    void this.readyPromise.catch(() => undefined)
  }

  /** omp 已发出 ready 握手帧。 */
  get isReady(): boolean {
    return this.readyState.value
  }

  /**
   * 会话正在冷启动握手、历史初始分页加载或有待发输入排队等待就绪。
   * 三项都有硬性上界（READY_TIMEOUT_MS / HISTORY_MAX_ELAPSED_MS / releaseRuntime 清零），
   * 不会永久锁死空闲回收，但能挡住 enforceLiveLimit 把刚启动几秒的新会话当空闲杀掉。
   */
  get isStarting(): boolean {
    if (this.disposed || this.state.status.exitCode !== null) return false
    return (this.started && !this.readySettled) || this.pendingInputs > 0 || this.historyProgress.value.loading
  }

  /** 宿主把初始状态与历史加载 promise 交给会话；用户发送会自动等待它。 */
  setInitialLoadPromise(promise: Promise<void>): void {
    this.initialLoadPromise = promise
  }

  /** 等待协议 ready。尚未调用 start() 时立即失败，不留下悬挂 promise。 */
  waitUntilReady(): Promise<void> {
    if (!this.started) return Promise.reject(new Error('会话尚未启动'))
    return this.readyPromise
  }

  /** 用户动作的真正下发闸门：协议 ready + 宿主初始数据加载均完成。 */
  async waitForInputReady(): Promise<void> {
    await this.waitUntilReady()
    await this.initialLoadPromise
    if (this.disposed || this.state.status.exited) throw new Error('会话已退出')
  }

  protected markReady(): void {
    if (this.readySettled) return
    this.readySettled = true
    this.readyState.value = true
    if (this.readyTimer !== null) {
      clearTimeout(this.readyTimer)
      this.readyTimer = null
    }
    this.resolveReady()
  }

  protected failReady(reason: string): void {
    if (this.readyTimer !== null) {
      clearTimeout(this.readyTimer)
      this.readyTimer = null
    }
    if (this.readySettled) return
    this.readySettled = true
    this.readyState.value = false
    this.rejectReady(new Error(reason))
  }

  async start(options: OmpSessionStartOptions): Promise<void> {
    if (this.started) return
    this.started = true

    await this.bindChannels()
    if (this.disposed) {
      // 启动期间会话被关闭：releaseRuntime 已跑过（它因 disposed 早退，不会清这批新监听），
      // 这里补撤并中止 spawn——否则会留下无人监听的监听闭包和一个孤儿进程。
      for (const off of this.unlisteners) {
        try {
          off()
        } catch {
          // 回滚失败不影响中止
        }
      }
      this.unlisteners = []
      return
    }
    this.cwd = options.cwd
    this.fileChangeRoots = [options.cwd, ...(options.extraDirs ?? [])].map((path) => ({ path }))
    this.maxCost = options.maxCost
    this.remoteHostState.value = options.remoteHostId || ''
    this.remoteWorkspaceState.value = options.remoteWorkspace || ''

    this.readyTimer = setTimeout(() => this.failReady('会话引擎迟迟未就绪（进程仍在运行，可再等待或重开会话）'), READY_TIMEOUT_MS)
    try {
      await startAgent({
        tabId: this.tabId,
        cwd: options.cwd,
        projectPath: options.projectPath || undefined,
        model: options.model || undefined,
        resume: options.resume || undefined,
        thinking: options.thinking || undefined,
        maxCost: options.maxCost,
        cliFlags: options.cliFlags?.length ? options.cliFlags : undefined,
        extraDirs: options.extraDirs?.length ? options.extraDirs : undefined,
        excludedTools: options.excludedTools?.length ? options.excludedTools : undefined,
        // undefined 与 [] 语义不同：[] 是「一个工具都不要」，不能折成 undefined。
        allowedTools: options.allowedTools,
        appendSystemPrompt: options.appendSystemPrompt?.trim() || undefined,
        proxy: options.proxy || undefined,
        guardPaths: options.guardPaths?.trim() || undefined,
        guardLocale: options.guardLocale || undefined,
        approvalMode: options.approvalMode || undefined,
        agentModelOverrides:
          options.agentModelOverrides && Object.keys(options.agentModelOverrides).length
            ? options.agentModelOverrides
            : undefined,
        expertAgents: options.expertAgents?.length ? options.expertAgents : undefined,
        // 空数组是有效值（全禁），不能折成 undefined：undefined = 不做白名单控制
        mcpAllowed: options.mcpAllowed,
        remoteHostId: options.remoteHostId,
        remoteWorkspace: options.remoteWorkspace,
        remoteForce: options.remoteForce,
      })
    } catch (error) {
      this.failReady(error instanceof Error ? error.message : String(error))
      throw error
    }
    this.lastAgentModelOverridesKey = JSON.stringify(options.agentModelOverrides ?? {})
    // 会话（含 resume 恢复的历史会话）以启动时刻作为空闲计时起点
    this.state.lastFrameAt = Date.now()
    // 协商 RPC 协议 v2：让 omp 对超过 1MiB 的大响应（长会话的 get_tree / 命令清单）
    // 走 rpc_chunk 分帧而不是直接报 "exceeded the transport limit"。旧版 omp 无此命令，
    // 失败静默留在 v1（此时大响应会被 omp 侧判失败，对应面板给出加载错误，不影响会话本身）。
    void this.send('negotiate_protocol', { protocolVersion: 2 }).catch(() => undefined)
    // 事件白名单：只让 omp 下发我们真正消费的会话事件（未列出的 cache_warming_* 等
    // 一律挡在 omp 侧，省 IPC 与渲染开销）。清单见 services/omp/session-events.ts。
    // 控制帧（extension_ui_request 等）天然绕过该过滤，登录与确认弹窗不受影响——见
    // services/omp/session-events.ts 的文件头取证说明。
    // messageUpdates 显式传 'full'：与 Rust 侧 MessageUpdateCoalescer 的「取最新一帧」
    // 实现绑定；改 'delta' 必须同步改合流器，否则静默丢字。
    void this.send('set_event_filter', { events: [...SESSION_EVENT_ALLOWLIST], messageUpdates: MESSAGE_UPDATES_MODE }).catch(
      () => undefined,
    )
    // 订阅子智能体事件帧（subagent_lifecycle/progress → state.subagents）。
    // 档位取 'progress'：'events' 档还会推原始会话事件（subagent_event），而
    // transcript.ts 明确忽略它（避免噪音），多推纯属浪费。
    // 旧版 omp 无此命令：失败静默（子智能体控制台退化为打开时手动刷新）。
    void this.send('set_subagent_subscription', { level: 'progress' })
      .then(() => this.refreshSubagents())
      .catch(() => undefined)
    // 会话内后台工作流（pi-dynamic-workflows）进度：历史可能已带 running 的进度条目，
    // 启动后补拉一次，别让上一轮遗留的 running 在界面上接着显示（新鲜度按进程启动时刻过滤）
    this.scheduleWorkflowRefresh(0)
    // 开启 ask 批量问答：开启后 omp 把一次 ask 工具调用的全部问题打包成一个
    // extension_ui_request（method:'ask'）下发，宿主一次答完，替代逐条串行弹窗。
    // 旧版 omp 无此命令 → 失败静默，继续走原有的逐条 select/input 路径（功能自然降级）。
    void this.setAskDialog(true).catch(() => undefined)
  }

  /**
   * 绑定三个事件通道（omp-frame / omp-log / omp-exit）。
   *
   * 从 `start()` 里抽出来给两条路共用：本地起进程的 `start()`，与远程镜像的
   * `attach()`（进程由手机侧经命令代理起好，桌面只当观众）。抽的时候保持
   * 原样：逐个注册、失败回滚，`this.unlisteners` 要三个都成功才赋值。
   */
  private async bindChannels(): Promise<void> {
    const offs: Array<() => void> = []
    try {
      offs.push(
        await listenChannel('omp-frame', (payload) => {
          if (payload.tabId !== this.tabId) return
          const frame = parseFrame(String(payload.frame ?? ''))
          if (!frame) return
          // 大帧取回是异步的：串行化帧处理，避免后续帧抢在它前面改写会话状态。
          this.frameChain = this.frameChain.then(() => this.handleFrame(frame)).catch((error: unknown) => {
            logWarn('session', '处理 omp 帧失败', {
              tabId: this.tabId,
              message: error instanceof Error ? error.message : String(error),
            })
          })
        }),
      )
      offs.push(
        await listenChannel('omp-log', (payload) => {
          if (payload.tabId !== this.tabId) return
          // 只留尾部：诊断读的是最近一次失败原因，超限时截掉开头而不是无限增长
          this.stderrText = (this.stderrText + `${String(payload.line ?? '')}\n`).slice(
            -OmpSession.STDERR_LIMIT,
          )
        }),
      )
      offs.push(
        await listenChannel('omp-exit', (payload) => {
          if (payload.tabId !== this.tabId) return
          // 主动关闭（dispose → stopAgent）也会触发退出事件：不再回调 onExit，避免误报「异常退出」
          if (this.disposed) return
          const code = typeof payload.code === 'number' ? payload.code : null
          const detail = typeof payload.detail === 'string' ? payload.detail.trim() : ''
          if (detail && code !== null && code !== 0) {
            this.stderrText = `${detail}\n${this.stderrText}`.slice(-OmpSession.STDERR_LIMIT)
          }
          this.state.status.exited = true
          this.state.status.exitCode = code
          this.state.status.streaming = false
          this.readyState.value = false
          // 进程已死：占位不能留着转（否则永远转不完）
          this.state.status.awaitingResponse = false
          this.state.status.advisorCatchup = false
          this.state.status.advisorCatchupNames = []
          this.state.status.advisorCatchupStartedAt = 0
          // ready 前退出时，正在等待的用户发送要立即失败，不能等握手超时。
          this.failReady('会话在 ready 前退出')
          // 进程已死：在途命令立即失败，不能挂到各自 30-180s 超时
          this.failAllPending('omp 进程已退出')
          try {
            this.onExit?.(code)
          } finally {
            // 自然退出后保留 transcript 供查看，但立即释放 RPC runtime 与监听闭包。
            this.releaseRuntime('omp 进程已退出')
          }
        }),
      )
    } catch (error) {
      for (const off of offs) {
        try {
          off()
        } catch {
          // 回滚失败不影响原始错误继续上抛
        }
      }
      this.started = false
      throw error
    }
    this.unlisteners = offs
  }

  /**
   * 镜像模式：挂到一个**已经在跑**的 omp 进程上（不 spawn、不发 negotiate 等启动命令）。
   *
   * 用途是远程控制：手机/浏览器端经 `__cmd__` 命令代理起会话（`agent_start`），
   * 桌面端事后建一个同 tabId 的 `OmpSession` 当观众。Rust 本来就把 omp 每帧
   * `emit_to("main", "omp-frame", …)`，桌面缺的只是「谁来听」——本方法补上监听，
   * 因此零新增流量、零协议改动。
   *
   * **ready 帧在绑定前就 emit 过了**（进程由手机侧启动），等不到，必须手动置位：
   * 否则本会话的任何 RPC（补拉 get_state / 历史）都会挂到 30s 超时。
   *
   * 镜像会话的一切自动行为都由发起端负责（自动重试、越界兜底压缩、状态补拉、
   * 静默 UI 应答），`onFrame` 按 `mirrored` 逐个跳过；桌面用户显式发起的动作
   * （发消息、切模式、停止）照常走，与发起端共享同一个 stdin。
   */
  async attach(cwd: string): Promise<void> {
    if (this.started) return
    this.started = true
    await this.bindChannels()
    if (this.disposed) {
      // 同 start：挂载期间被关闭时补撤刚绑定的三个通道，避免监听闭包泄漏
      for (const off of this.unlisteners) {
        try {
          off()
        } catch {
          // 回滚失败不影响中止
        }
      }
      this.unlisteners = []
      return
    }
    this.cwd = cwd
    this.state.lastFrameAt = Date.now()
    // 进程已在跑：握手早已完成，直接置位（见方法头说明）
    this.markReady()
  }

  /**
   * 切换本会话的引擎级审批档位：改写该会话的 `--config` overlay 文件即可，
   * omp 的配置 watcher 会热重载它，之后每次工具执行都按新档位判定——**不需要
   * 重启会话**（旧实现只能重启整个 agent，等的就是那几秒）。
   *
   * 会话进程还没起来时返回 false：启动时 Rust 会按 `approvalMode` 选项落盘，
   * 档位已经在那里了，不需要再改。调用方据此决定要不要弹「已切换」提示——
   * 进程已不在时弹一个"成功"再紧跟一个"发送失败"，是两条互相矛盾的反馈。
   *
   * 失败同样返回 false，但**已自行弹 toast**（AGENTS.md「操作即时反馈 → toast」）：
   * 状态条 chip 读的是本地映射值，改写失败时它照样显示新档位，用户会以为切了
   * 而引擎没切——这正是本轮改动想消灭的「界面与引擎各说各话」，静默吞错等于
   * 把它换个地方复刻。
   */
  async switchApprovalTier(tier: OmpApprovalMode): Promise<boolean> {
    // 进程未起 / runtime 已释放：启动时 Rust 会按当前 chatMode 组参下发，档位已经在
    // 那里，不需要也不该再改（overlay 文件此时还不存在或已被清理）。
    if (!this.started || this.disposed) return false
    // ready 之前静默 return 是错的：spawn 已按**旧** chatMode 组参、档位也在启动时
    // 写进了 overlay，而界面已经显示新档位 —— 正是本方法注释要消灭的
    // 「界面与引擎各说各话」。等 ready 到位后再改一次即可对齐。
    //
    // 用 `await` 而不是 `.then(() => this.switchApprovalTier(tier))` 递归：
    // runtime 释放后 `readyState` 被置回 false，而 `readyPromise` 早已 resolve
    // （failReady 对 settled 的 promise 是空操作），递归版本会在微任务里
    // 永远重入、饿死事件循环——已退出会话的模式按钮因此能把界面点死。
    if (!this.readyState.value) {
      try {
        await this.readyPromise
      } catch {
        return false
      }
      // 等到的 ready 之后 runtime 可能又被释放：再判一次，不满足就放弃（上面已判 disposed）
      if (!this.readyState.value || this.disposed) return false
    }
    try {
      await setApprovalOverlay(this.tabId, tier)
      return true
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      logWarn('session', `切审批档位失败 tab=${this.tabId} tier=${tier}`, { detail: reason })
      toast(i18n.global.t('common.actionFailed', { reason }), { type: 'error' })
      return false
    }
  }

  /** 宿主设置的自动恢复器；只在本机 omp 会话启用。 */
  get recovery(): SessionRecovery | null {
    return this.recoveryState
  }

  setRecovery(recovery: SessionRecovery): void {
    this.recoveryState = recovery
  }

  /** 回合开始或收到有效帧时通知自动恢复器。 */
  protected notifyRecovery(type: string): void {
    this.recoveryState?.frame(type)
  }

  dispose(): void {
    if (this.disposed) return
    this.releaseRuntime('会话已关闭')
    void stopAgent(this.tabId).catch(() => undefined)
  }

  /**
   * 等待会话真正停掉（停止命令返回即止）。
   *
   * `dispose()` 只是发起停止、不等它完成：重开远端会话时旧会话的远端租约往往
   * 还没释放，新会话取锁会撞上「另一台 ompDesktop 正在使用」——持有者其实就是
   * 刚关掉的自己。需要「停干净再开」的路径（如自动重开）必须 await 这个。
   */
  async stopAndWait(): Promise<void> {
    if (!this.disposed) {
      this.releaseRuntime('会话已关闭')
    }
    try {
      await stopAgent(this.tabId)
    } catch {
      // 停止失败不阻断调用方：进程可能已经自己退出了
    }
  }

  /** 只释放运行时资源，保留 transcript / stderr 等供退出后的界面回看。 */
  protected releaseRuntime(reason: string): void {
    if (this.disposed) return
    this.disposed = true
    // 先作废所有快照代数：dispose 之后即使 RPC promise 正常 resolve，也不能再写 reactive state。
    this.stateSnapshotGeneration += 1
    this.modelsSnapshotGeneration += 1
    this.commandsSnapshotGeneration += 1
    this.statsSnapshotGeneration += 1
    this.subagentsSnapshotGeneration += 1
    this.contextSnapshotGeneration += 1
    this.historyGen += 1
    // 计划任务是 omp 进程内存态，--resume 不恢复；释放时按 sessionId 暂存最后全量，
    // resume 重建初始加载完成后由工作台取回（见 session-registry.takeStashedTodos）。
    if (this.state.status.sessionId && this.state.todos.length > 0) {
      stashSessionTodos(this.state.status.sessionId, this.state.todos)
    }
    this.recoveryState?.dispose()
    this.recoveryState = null
    this.state.status.exited = true
    this.state.status.streaming = false
    this.state.status.awaitingResponse = false
    this.state.status.advisorCatchup = false
    this.state.status.advisorCatchupNames = []
    this.state.status.advisorCatchupStartedAt = 0
    this.state.status.recoveryPhase = 'idle'
    this.state.status.recoveryAttempt = 0
    this.failReady(reason)
    this.readyState.value = false
    if (this.statsTimer !== null) clearTimeout(this.statsTimer)
    this.statsTimer = null
    if (this.stateTimer !== null) clearTimeout(this.stateTimer)
    this.stateTimer = null
    if (this.startupRefreshTimer !== null) {
      clearTimeout(this.startupRefreshTimer)
      this.startupRefreshTimer = null
    }
    this.startupRefreshPending = false
    if (this.workflowPollTimer !== null) clearInterval(this.workflowPollTimer)
    this.workflowPollTimer = null
    if (this.workflowFetchTimer !== null) clearTimeout(this.workflowFetchTimer)
    this.workflowFetchTimer = null
    this.workflowFetchInFlight = false
    for (const off of this.unlisteners) off()
    this.unlisteners = []
    this.chunkReassembler.reset()
    this.failAllPending(reason)
    this.initialLoadPromise = Promise.resolve()
    this.pendingInputs = 0
    try {
      this.onRuntimeRelease?.(reason)
    } catch (error) {
      // runtime 释放不能被宿主回调异常打断；否则 listener/pending 可能来不及收尾。
      logWarn('session', 'runtime release callback failed', { message: error instanceof Error ? error.message : String(error) })
    }
  }

  /** 清算全部未决请求（进程退出/会话关闭）：立即 reject，不等各自超时 */
  private failAllPending(reason: string): void {
    for (const [id, request] of this.pending) {
      clearTimeout(request.timer)
      // 会话关闭时在途请求被清算属预期，记 warn：它不代表功能故障
      logWarn('session', 'RPC 请求失败', { tabId: this.tabId, requestType: request.type, requestId: id, code: 'runtime_released', message: reason })
      request.reject(new Error(reason))
    }
    this.pending.clear()
  }

  get isDisposed(): boolean {
    return this.disposed
  }

  /**
   * 宿主回调逐个隔离。omp-frame 走的是多会话共享通道，回调抛错若不接住，
   * 会连带吞掉本帧剩余的收尾逻辑（用量补拉、状态刷新、重试判定），
   * 更糟的是它还会冒泡到 dispatch 层，让其它会话这一帧也收不到。
   */
  private safeCallback<T extends unknown[]>(tag: string, fn: ((...args: T) => void) | undefined, ...args: T): void {
    if (!fn) return
    try {
      fn(...args)
    } catch (error) {
      logWarn('session', `回调 ${tag} 抛错`, { message: String(error) })
    }
  }

  /** 同上，但作用于无参的内部收尾动作 */
  private safeVoid(tag: string, fn: () => void): void {
    try {
      fn()
    } catch (error) {
      logWarn('session', `收尾动作 ${tag} 抛错`, { message: String(error) })
    }
  }

  /** 事件重放时同一错误只记一条；只按事件/调用/回合身份去重，不用错误摘要。 */
  private readonly loggedFrameErrors = new Set<string>()
  private loggedFrameErrorSequence = 0

  private logFrameError(frame: RawFrame): void {
    const isToolError = frame.type === 'tool_execution_end' && (
      frame.success === false || frame.isError === true || frame.status === 'error'
    )
    const isPromptError = frame.type === 'prompt_result' && frame.status === 'error'
    if (!isToolError && !isPromptError && frame.type !== 'extension_error') return
    const error = frame.error
    const errorRecord = typeof error === 'object' && error !== null && !Array.isArray(error)
      ? error as Record<string, unknown>
      : null
    const toolCallId = str(frame, 'toolCallId', 'tool_call_id')
    const summary = str(frame, 'errorMessage', 'error', 'message', 'content')
      || (errorRecord ? str(errorRecord, 'message') : '')
      || (typeof error === 'string' ? error : '')
      || '命令执行失败'
    const sessionId = str(frame, 'sessionId') || this.state.status.sessionId
    const identity = toolCallId || str(frame, 'eventId', 'id', 'turnId', 'promptId', 'requestId')
      || `unidentified-${++this.loggedFrameErrorSequence}`
    const key = `${frame.type}:${sessionId}:${identity}`
    if (this.loggedFrameErrors.has(key)) return
    if (this.loggedFrameErrors.size >= 512) this.loggedFrameErrors.clear()
    this.loggedFrameErrors.add(key)
    // 工具非零退出属会话内预期事件（模型或用户自己发的命令失败），记 warn；
    // 只有 provider/扩展侧的错误才是应用故障，保持 error
    const record = isToolError ? logWarn : logError
    record('session', '会话事件错误', {
      tabId: this.tabId,
      sessionId,
      toolCallId: toolCallId || undefined,
      toolName: str(frame, 'toolName', 'name') || undefined,
      requestType: frame.type,
      code: str(frame, 'code', 'httpStatus') || (errorRecord ? str(errorRecord, 'code', 'httpStatus') : '') || frame.type,
      message: summary.slice(0, 400),
    })
  }

  protected onFrame(frame: RawFrame): void {
    // listener 注销与 Tauri 退出事件之间可能还有一帧在途；释放后不再归并任何帧。
    if (this.disposed) return
    this.logFrameError(frame)
    if (frame.type === 'ready') {
      this.markReady()
      return
    }
    if (frame.type === 'response' && typeof frame.id === 'string') {
      this.resolvePending(frame.id, frame)
      return
    }
    // 听写帧是草稿通道：不进转录归并（applyFrame 会把它当未知帧丢掉），直接交给输入栏
    if (isDictationFrame(frame)) {
      this.onDictation?.(frame)
      return
    }
    // applyFrame 会把 agent_start 的 streaming 置 true，先取「是否从空闲进入新回合」
    const wasStreaming = this.state.status.streaming
    this.state.lastFrameAt = Date.now()
    try {
      applyFrame(this.state, frame)
    } catch (error) {
      // 解析层抛错只丢这一帧：不能连带吞掉下面回合收尾/用量补拉那一串逻辑
      logWarn('session', '归并帧失败', { type: frame.type, message: String(error) })
      return
    }
    if (frame.type === 'extension_ui_request') {
      this.safeVoid('sessionNotice', () => reportUiRequestFrame(this, frame))
    }
    this.notifyRecovery(String(frame.type))
    // 桌面层独占清单内错误码的重试：失败的 message_end 先问一次「这个码归不归桌面层管」，
    // 答案挂在状态上 —— 紧随其到的 auto_retry_start 在 transcript 里只认状态。
    if (frame.type === 'message_end') {
      this.state.status.retryTakeover =
        this.state.status.lastRunFailed && this.shouldTakeOverEngineRetry?.() === true
    }
    // 引擎正要退避后重发：立即中止它的重试，回合以失败终态交回桌面层
    if (frame.type === 'auto_retry_start' && this.state.status.retryTakeover) {
      this.abortRetry().catch((error: unknown) =>
        logWarn('session', '接管引擎重试失败', { detail: error instanceof Error ? error.message : String(error) }),
      )
    }
    // 以下补拉/自动应答全是为「本端是会话所有者」准备的：镜像会话（手机/浏览器
    // 端经命令代理起的会话）跳过这些会下发 RPC 的动作，由发起端做，两端各挂一份
    // 就是双发——回合结束各补拉一次 get_state、越界各压一次 compact、ask 各答一次。
    // 但**本地回调不跳过**（onTurnStart / onTurnEnd / 桌宠）：完成提醒与运行记录
    // 是桌面用户知道手机会话跑完、失败的唯一来源，不存在与手机双发的问题。
    const mirrored = this.mirrored
    if (!mirrored) this.safeVoid('autoAnswerAsk', () => this.autoAnswerAsk(frame))
    // 从空闲进入的新回合（排队消息 / 定时触发等未经 prompt() 的问题）同样按新问题处理
    if (frame.type === 'agent_start' && !wasStreaming) {
      this.recoveryState?.beginTurn()
      // 新回合开始：清掉「用户已打断」标记（回合收尾不该触发自动重试；用户主动打断不算失败）
      this.userAborted = false
      // todo_reminder 的 episode 由 attempt=1 识别；omp 的 continuation 也可能发
      // agent_start，不能在这里把同一 episode 的提醒状态重置。
      // 运行记录写「进行中」：若应用中途被关掉，这条记录会留给下次启动判定异常关闭
      this.safeVoid('onTurnStart', () => this.onTurnStart?.())
    }
    // 工具调用开始 → 桌宠即时小动作（petdex 官方桌面端要靠本地 hook 服务器收这个，
    // 我们直接在 omp 事件流的宿主侧转发；工具名字段两套都认，见 isTodoFrame）
    const startedTool = str(frame, 'toolName', 'name')
    if (frame.type === 'tool_execution_start' && startedTool) {
      void notifyPetTool(startedTool)
      // 桌面操作提示：命中内置技能 pc 的动作，在右下角小窗说明会话与目标
      reportDesktopToolStart(this.tabId, startedTool, frame)
    }
    // 模型发出 arguments={} 被校验拒绝、且连续出现时，在会话流里说明真实原因
    if (frame.type === 'tool_execution_end') {
      this.safeVoid('emptyToolArgs', () => reportEmptyToolArgs(this, frame))
    }
    if (!mirrored) this.safeVoid('flushSilentRequests', () => this.flushSilentRequests())
    if (frame.type === 'message_end' || frame.type === 'agent_end') this.scheduleStatsRefresh()
    // 工作流进度写入的是会话 custom entry，没有专属事件帧：工具开始/结束、
    // 回合结束与命令终态后增量拉一次 get_entries（1s 节流；无工作流迹象时不发）。
    // 必须包含 tool_execution_start：前台工作流（background:false）会阻塞到跑完，
    // 只在结束帧触发的话整个运行期间都看不到进度。
    if (
      frame.type === 'tool_execution_start' ||
      frame.type === 'tool_execution_end' ||
      frame.type === 'agent_end' ||
      frame.type === 'prompt_result'
    ) {
      this.scheduleWorkflowRefresh()
    }
    // 回合收尾：把「本轮是否失败」交给自动重试引擎（用户主动打断不算失败）
    if (frame.type === 'agent_end') {
      const failed = this.state.status.lastRunFailed && !this.userAborted
      const terminal = typeof frame.isTerminal === 'boolean' ? frame.isTerminal : true
      this.userAborted = false
      this.safeVoid('onTurnEnd', () => this.onTurnEnd?.(failed, terminal))
    }
    // 计划任务（todoPhases）只在 get_state 里，没有推送帧：
    // todo 工具收尾、turn_end（每个 turn 一把工具跑完）、回合首尾都补拉，
    // 保证「跟着开发过程实时更新进度」。不再按问题清空——计划是会话级的。
    if (
      frame.type === 'agent_start' ||
      frame.type === 'turn_end' ||
      frame.type === 'agent_end' ||
      isTodoFrame(frame)
    ) {
      this.scheduleStateRefresh()
    }
    // model_changed / thinking_level_changed 帧不带数据（实测就是 `{"type":"model_changed"}`）：
    // 只能补拉 get_state 才能拿到新模型（status.model 是输入栏选择器的数据源）
    if (frame.type === 'model_changed' || frame.type === 'thinking_level_changed') {
      this.scheduleStateRefresh()
    }
    // 本地斜杠命令（/compact、/model 等）不起 agent 回合，没有 message_*/agent_end 帧：
    // 用量与状态只能在这里补拉，否则上下文状态条会停在命令执行前的数字（看起来「没反应」）。
    // prompt_result 是这类命令的终态帧（agentInvoked=false），一并兜住
    if (frame.type === 'command_output' || frame.type === 'prompt_result') {
      this.scheduleStatsRefresh()
      this.scheduleStateRefresh()
    }
    // 外部改了 omp 配置（models.yml 等，CLI 或编辑器）：模型清单与状态实时跟上，不等下次开会话
    if (frame.type === 'config_update') {
      void this.refreshModels().catch(() => undefined)
      this.scheduleStateRefresh()
    }
  }

  /** 每轮结束（含中断）后刷新会话用量；防抖合并连续帧 */
  private scheduleStatsRefresh(): void {
    // 镜像会话由发起端补拉：本端也拉就是双发（见 onFrame 的 mirrored 说明）
    if (this.disposed || this.mirrored) return
    if (this.statsTimer !== null) clearTimeout(this.statsTimer)
    this.statsTimer = setTimeout(() => {
      this.statsTimer = null
      void this.refreshSessionStats().catch(() => undefined)
    }, STATS_REFRESH_DELAY_MS)
  }

  /** 计划任务变化后补拉 get_state（todoPhases） */
  private scheduleStateRefresh(): void {
    if (this.disposed || this.mirrored) return
    if (this.stateTimer !== null) clearTimeout(this.stateTimer)
    this.stateTimer = setTimeout(() => {
      this.stateTimer = null
      void this.refreshState().catch(() => undefined)
    }, STATS_REFRESH_DELAY_MS)
  }

  /** 节流触发一次工作流进度增量拉取（帧驱动；无活跃运行时不轮询） */
  private scheduleWorkflowRefresh(delay = WORKFLOW_REFRESH_DELAY_MS): void {
    if (this.disposed || this.mirrored) return
    if (this.workflowFetchTimer !== null) clearTimeout(this.workflowFetchTimer)
    this.workflowFetchTimer = setTimeout(() => {
      this.workflowFetchTimer = null
      void this.refreshWorkflowProgress()
    }, delay)
  }

  /**
   * 拉取会话内工作流进度（get_entries）。
   *
   * - 首次全量：仅当消息里出现工作流工具 / eval / shell 跑 `workflow` CLI 的迹象
   *   （hasWorkflowTrace）才发，普通会话不承受数 MB 的条目扫描；
   * - 之后按游标增量（since = 上一条 entry id）；
   * - `unknown_since`（分支/rewind 后原游标不在当前路径）→ 清游标与旧运行，全量重拉一次；
   * - 旧版 omp 无 get_entries、或失败 → 静默（工作流进度只是增强展示）。
   */
  private async refreshWorkflowProgress(): Promise<void> {
    if (this.disposed || this.mirrored || this.workflowFetchInFlight) return
    if (this.workflowCursor === null && !hasWorkflowTrace(this.state.messages)) return
    const epoch = this.workflowEpoch
    this.workflowFetchInFlight = true
    try {
      await this.fetchWorkflowEntries(false, epoch)
    } finally {
      this.workflowFetchInFlight = false
      // 拉取期间历史被重载（reset 已递增 epoch）：旧响应丢弃，按新游标补拉一次；
      // reset 自己排的 0ms 刷新若在在途期间空跑也会丢，必须在这里重排。
      if (epoch !== this.workflowEpoch && !this.disposed && !this.mirrored) this.scheduleWorkflowRefresh(0)
    }
  }

  private async fetchWorkflowEntries(retried: boolean, epoch: number): Promise<void> {
    const payload: Record<string, unknown> = this.workflowCursor ? { since: this.workflowCursor } : {}
    let data: Record<string, unknown>
    try {
      data = await this.send('get_entries', payload)
    } catch (error) {
      if (this.disposed || this.mirrored || epoch !== this.workflowEpoch) return
      const code = (error as { code?: unknown } | null)?.code
      if (!retried && code === 'unknown_since' && this.workflowCursor !== null) {
        // 游标失效说明当前路径变了：旧分支的运行一并作废，全量重拉一次
        this.workflowCursor = null
        this.state.workflowRuns = []
        this.syncWorkflowPolling()
        await this.fetchWorkflowEntries(true, epoch)
      }
      return
    }
    if (this.disposed || this.mirrored || epoch !== this.workflowEpoch) return
    const entries = Array.isArray(data.entries) ? data.entries : []
    const cursor = lastWorkflowEntryId(entries)
    if (cursor !== null) this.workflowCursor = cursor
    const before = this.state.workflowRuns
    const merged = mergeWorkflowProgress(before, entries)
    if (merged !== before) {
      for (const run of merged) {
        if (!isWorkflowTerminalStatus(run.status)) continue
        const previous = before.find((item) => item.runId === run.runId)
        if (!previous || previous.status !== 'running') continue
        // 只有本次进程启动后观察到仍在运行的，才把 running→终态当成一次结束事件通知
        if (!isWorkflowRunFresh(previous, this.processStartedAt)) continue
        this.safeVoid('workflowNotice', () => reportWorkflowTerminal(this, run))
      }
      this.state.workflowRuns = merged
    }
    this.syncWorkflowPolling()
  }

  /** 有 running/paused 且新鲜的运行时开 2s 增量轮询；全部终态或释放后停 */
  private syncWorkflowPolling(): void {
    const active =
      !this.disposed && !this.mirrored && this.state.workflowRuns.some((run) => isWorkflowRunPolling(run, this.processStartedAt))
    if (active) {
      if (this.workflowPollTimer === null) {
        this.workflowPollTimer = setInterval(() => {
          void this.refreshWorkflowProgress()
        }, WORKFLOW_POLL_INTERVAL_MS)
      }
      return
    }
    if (this.workflowPollTimer !== null) {
      clearInterval(this.workflowPollTimer)
      this.workflowPollTimer = null
    }
  }

  /** 历史重载/分支切换后清掉工作流游标与旧运行，并按需重新全量拉取 */
  private resetWorkflowProgress(): void {
    this.workflowEpoch += 1
    this.workflowCursor = null
    if (this.state.workflowRuns.length > 0) this.state.workflowRuns = []
    this.syncWorkflowPolling()
    this.scheduleWorkflowRefresh(0)
  }
  /** method 型 UI 请求（setWidget 等）不入对话框，直接回空确认 */
  private flushSilentRequests(): void {
    if (this.state.silentRequests.length === 0) return
    const pending = [...this.state.silentRequests]
    this.state.silentRequests = []
    for (const request of pending) {
      void this.notify('extension_ui_response', { id: request.id, confirmed: true }).catch(() => undefined)
    }
  }

  protected resolvePending(id: string, frame: RawFrame): void {
    const request = this.pending.get(id)
    if (!request) return
    this.pending.delete(id)
    clearTimeout(request.timer)
    const outcome = responseOutcome(frame)
    if (outcome.ok) {
      // 慢响应：超过阈值记一条 info。失败/超时已有 error，这里只补「成功但慢」，
      // 它往往是 UI 线程被布局阻塞或引擎侧排队的第一手证据
      const elapsedMs = Date.now() - request.sentAt
      if (elapsedMs >= SLOW_RPC_MS) {
        logInfo('session', '慢 RPC 响应', { tabId: this.tabId, requestType: request.type, requestId: id, elapsedMs })
      }
      request.resolve(outcome.payload)
    } else {
      const code = typeof frame.code === 'string' ? frame.code : 'request_failed'
      const error = new Error(typeof frame.error === 'string' ? frame.error : '命令执行失败')
      // omp 的错误帧带 machine-readable code（如 get_messages_page 忙态的 session_busy），
      // 只透传文本会把可重试判定逼成字符串匹配；code 挂上，调用方按语义处理
      if (typeof frame.code === 'string') (error as Error & { code?: string }).code = frame.code
      logError('session', 'RPC 响应失败', { operation: request.type, tabId: this.tabId, requestType: request.type, requestId: id, code, message: error.message })
      request.reject(error)
    }
  }

  protected async send(type: string, payload: Record<string, unknown> = {}, timeoutMs = DEFAULT_TIMEOUT_MS): Promise<Record<string, unknown>> {
    // omp 进程启动与 RPC ready 是两件事：ready 之前不把命令写进 stdin。
    await this.waitUntilReady()
    if (this.disposed || this.state.status.exited) throw new Error('会话已退出')
    // extension_ui_response 等协议要求帧 id 回显 UI 请求的原 id（payload.id）。
    // pending 键必须与实际发出的帧 id 同源——此前信封 id 被 payload 展开覆盖，
    // 导致响应帧永远配不上 pending、每个应答都挂满超时
    const id = typeof payload.id === 'string' ? payload.id : `ui-${this.seq++}`
    const sentAt = Date.now()
    const promise = new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        // 超时有三类成因，仅凭 requestType 分不出：UI 线程卡死（帧到了但没被处理）、
        // 引擎卡死（长时间无任何帧）、进程已退出。带上这三项才能直接从日志定性。
        const lastFrameAt = this.state.lastFrameAt
        logError('session', 'RPC 请求超时', {
          operation: type,
          tabId: this.tabId,
          requestType: type,
          requestId: id,
          code: 'timeout',
          waitedMs: Date.now() - sentAt,
          sinceLastFrameMs: lastFrameAt > 0 ? Date.now() - lastFrameAt : -1,
          exited: this.state.status.exited,
          messageCount: this.state.messages.length,
          pendingCount: this.pending.size,
        })
        reject(new Error(`命令 ${type} 超时`))
      }, timeoutMs)
      this.pending.set(id, { resolve, reject, timer, type, sentAt })
    })
    // 响应帧可能先于 sendAgentInput 的 IPC 返回到达并 reject 这个 promise：
    // 此刻它还没 return 给调用方，没有任何 rejection handler，浏览器会记一条
    // 「未处理的 Promise 拒绝」。预挂空 catch 只标记已处理，await 它的人仍收到拒绝。
    void promise.catch(() => undefined)
    try {
      await sendAgentInput(this.tabId, JSON.stringify({ id, type, ...payload }))
    } catch (error) {
      // 写 stdin 失败：立即清掉 pending 与定时器，不留到超时
      const request = this.pending.get(id)
      if (request) {
        clearTimeout(request.timer)
        this.pending.delete(id)
      }
      logError('session', 'RPC stdin 写入失败', { operation: type, tabId: this.tabId, requestType: type, requestId: id, code: 'stdin_failed', message: error instanceof Error ? error.message : String(error) })
      throw error
    }
    // 用户输入已写入管道：启动期刷新紧随其后下发，不挡在首条消息前面（见 deferStartupRefresh）
    if (USER_INPUT_COMMANDS[type]) this.flushStartupRefresh()
    return promise
  }

  /**
   * 只写 stdin、不建 pending 的一次性下发。
   *
   * `extension_ui_response` 是协议上的单向应答：实测 omp 从不回响应帧
   * （2026-12 日志取证：7 天内 796 条 `RPC 请求超时` 全是该类型，零成功回帧）。
   * 用 `send` 等它只会在 8 秒后超时落一条 ERROR，还会把已自动应答的 ask
   * 请求按「应答未确认」退回弹窗。UI 应答按尽力而为处理，只有写 stdin
   * 本身失败才算失败。
   */
  protected async notify(type: string, payload: Record<string, unknown> = {}): Promise<void> {
    await this.waitUntilReady()
    if (this.disposed || this.state.status.exited) throw new Error('会话已退出')
    const id = typeof payload.id === 'string' ? payload.id : `ui-${this.seq++}`
    await sendAgentInput(this.tabId, JSON.stringify({ id, type, ...payload }))
  }

  /* ---------- 面向页面的命令封装 ---------- */

  async prompt(
    message: string,
    behavior: StreamBehavior = 'followUp',
    images?: OmpImageContent[],
    silent = false,
  ): Promise<void> {
    // 用户意图先记录；真正写入 RPC 前仍要等 omp ready 与宿主初始加载结束。
    this.onUserInput?.()
    this.pendingInputs += 1
    try {
      await this.waitForInputReady()
      if (!this.state.status.streaming) this.recoveryState?.beginTurn()
      // 记录原文：本地斜杠命令的输出帧不带命令名，用它标注输出块来源。
      // silent 的内部命令（`/mcp reload` 等）连输出一起静默，见 state.silentCommand。
      this.state.lastPrompt = message
      this.state.silentCommand = silent
      // 问题已发出、等首个回应帧：这段空窗期界面上要有「思考中」占位，
      // 否则用户消息下面一片空白，看不出任务在不在跑
      this.state.status.awaitingResponse = true
    } finally {
      this.pendingInputs = Math.max(0, this.pendingInputs - 1)
    }
    try {
      await this.send('prompt', {
        message,
        streamingBehavior: behavior,
        ...(images?.length ? { images } : {}),
      })
    } catch (error) {
      // 发送失败：不能留着永远转不完的占位（失败原因由调用方 toast）
      this.state.status.awaitingResponse = false
      throw error
    }
    // 任务面板是会话级计划，跨回合常驻：新问题开始不预清空，
    // 计划随 todo 工具 / turn_end 实时刷新
    this.scheduleStateRefresh()
  }

  /** 打断当前回合并立即发送（队列的「立即执行」；omp abort_and_prompt） */
  async abortAndPrompt(message: string, images?: OmpImageContent[]): Promise<void> {
    // 用户已用新消息顶掉这一轮：被打断回合的收尾不该触发自动重试
    this.onUserInput?.()
    this.pendingInputs += 1
    try {
      await this.waitForInputReady()
      this.recoveryState?.beginTurn()
      this.userAborted = true
      this.state.lastPrompt = message
      this.state.status.awaitingResponse = true
    } finally {
      this.pendingInputs = Math.max(0, this.pendingInputs - 1)
    }
    try {
      await this.send('abort_and_prompt', {
        message,
        ...(images?.length ? { images } : {}),
      })
    } catch (error) {
      this.state.status.awaitingResponse = false
      throw error
    }
    this.scheduleStateRefresh()
  }

  /** 追加一条「插话」（omp steer）：立即插入当前回合，可打断剩余工具调用 */
  async steer(message: string, images?: OmpImageContent[]): Promise<void> {
    this.onUserInput?.()
    this.pendingInputs += 1
    try {
      await this.waitForInputReady()
      if (!this.state.status.streaming) this.recoveryState?.beginTurn()
      this.state.lastPrompt = message
    } finally {
      this.pendingInputs = Math.max(0, this.pendingInputs - 1)
    }
    await this.send('steer', { message, ...(images?.length ? { images } : {}) })
  }

  /** 追加一条「追问」（omp follow_up）：当前回合结束后再处理（追问属于新问题） */
  async followUp(message: string, images?: OmpImageContent[]): Promise<void> {
    this.onUserInput?.()
    this.pendingInputs += 1
    try {
      await this.waitForInputReady()
      if (!this.state.status.streaming) this.recoveryState?.beginTurn()
      this.state.lastPrompt = message
      // 追问同样要等 omp 起新回合：空窗期也要给出「思考中」占位
      this.state.status.awaitingResponse = true
    } finally {
      this.pendingInputs = Math.max(0, this.pendingInputs - 1)
    }
    try {
      await this.send('follow_up', { message, ...(images?.length ? { images } : {}) })
    } catch (error) {
      this.state.status.awaitingResponse = false
      throw error
    }
    this.scheduleStateRefresh()
  }

  /**
   * 中止当前回合。
   *
   * `abort_bash` 是必需的一并发：omp 的 bash 工具**并发**于常规命令序列化运行
   * （RPC 文档「Shell 是常规命令序列化中的一个例外」），agent 回合被 abort 后
   * 那条命令仍会跑到自然结束。只发 `abort` 时用户会看到「点了停止但命令还在跑」，
   * 长编译 / 长测试尤其明显。两条并发下发：谁先到谁生效，另一条失败（未知命令的
   * 老版本 omp）只记 warn，不影响另一条已生效的路径。
   */
  async abort(): Promise<void> {
    await this.waitForInputReady()
    this.recoveryState?.cancel()
    this.userAborted = true
    await Promise.all([
      this.send('abort'),
      // 老版本 omp 没有 abort_bash；失败只记日志，abort 那条已生效
      this.send('abort_bash').catch((error: unknown) => {
        logWarn('session', 'abort_bash 未生效', { detail: error instanceof Error ? error.message : String(error) })
      }),
    ])
  }

  /**
   * 中止当前回合并**撤回**用户排队的消息（omp RPC `abort_and_restore_queue`，18.13.2+）。
   *
   * 与 `abort()` 的差别就是「撤回」：omp 会先把 steering / followUp 队列里**用户写的**
   * 消息取回来（含尚未记录进转录的插话），再 abort。TUI 的 Esc 自 18.13.2 起走这条
   * 路径——打断不再吞掉排队输入。此前只发 `abort`，omp 侧队列里的消息随之中断丢失
   * （桌面端本地队列有自己的副本，omp 原生队列那条路径没有）。
   *
   * `abort_bash` 仍是必需的并发：omp 的 bash 工具**并发**于常规命令序列化运行，
   * 只发 abort 时那条命令会跑到自然结束，用户看到的是「点了停止但命令还在跑」，
   * 长编译 / 长测试尤其明显（与 `abort()` 同一理由）。
   *
   * 老版本 omp（< 18.13.2）无此命令：返回 null，调用方据此退回裸 `abort()`——
   * 不能让停止按钮在新旧版本上行为不一致，更不能让它直接失效。
   *
   * 返回的文本是队列 chip 原文（omp 已做过斜杠命令/模板展开前的原文匹配，见 RPC 文档
   * `remove_queued_message` 一节），可直接回填进本地队列重发。
   */
  async abortAndRestoreQueue(timeoutMs = DEFAULT_TIMEOUT_MS, preserveRecovery = false): Promise<{ steering: string[]; followUp: string[] } | null> {
    await this.waitForInputReady()
    if (!preserveRecovery) this.recoveryState?.cancel()
    this.userAborted = true
    try {
      const [payload] = await Promise.all([
        this.send('abort_and_restore_queue', {}, timeoutMs),
        // 老版本 omp 没有 abort_bash；失败只记日志，另一条已生效
        this.send('abort_bash').catch((error: unknown) => {
          logWarn('session', 'abort_bash 未生效', { detail: error instanceof Error ? error.message : String(error) })
        }),
      ])
      // 撤回与 abort 在 omp 侧是原子的：命令成功即代表 abort 已完成，不需要再补一条。
      return {
        steering: stringsOf(list(payload, 'steering')) ?? [],
        followUp: stringsOf(list(payload, 'followUp')) ?? [],
      }
    } catch (error) {
      // 老版本 omp：退回裸 abort + abort_bash，与 abort() 完全同路径
      logWarn('session', 'abort_and_restore_queue 未生效，退回 abort', {
        detail: error instanceof Error ? error.message : String(error),
      })
      await Promise.all([
        this.send('abort', {}, timeoutMs),
        this.send('abort_bash').catch((bashError: unknown) => {
          logWarn('session', 'abort_bash 未生效', { detail: bashError instanceof Error ? bashError.message : String(bashError) })
        }),
      ])
      return null
    }
  }

  /**
   * 只中止运行中的 shell 命令，不打断 agent 回合（omp abort_bash）。
   *
   * 没有 per-command 粒度：omp 侧 `abortBash(){ this.bash.abort() }` 遍历中止**全部**
   * 运行中的命令，因此调用方在文案上必须说「全部」。失败向上抛——老版本 omp 无此命令，
   * 调用方需要把原因说给用户听，不能像 abort() 那样静音。
   */
  async abortBash(): Promise<void> {
    await this.waitForInputReady()
    await this.send('abort_bash')
  }

  /**
   * 重试最近一个失败回合（自动重试引擎与「重试」按钮共用）。
   *
   * RPC 没有 retry 命令，改写走消息通道的 `/retry`：omp 会剥掉失败的 assistant 回合
   * 并按新回合重新发送请求（实测返回 agentInvoked=true，HTTP 立即重发）。
   * `/retry` 自身也要经 prompt 下发，所以这里不能复用 prompt()（它会改 lastPrompt）。
   *
   * 返回 omp 是否真的开始重试（false = 没有可重试的失败回合）。
   */
  async retryTurn(): Promise<boolean> {
    this.pendingInputs += 1
    try {
      await this.waitForInputReady()
      this.recoveryState?.cancel()
      if (!this.state.status.streaming) this.recoveryState?.beginTurn()
      // 重试同样是「发出后等回应」：空窗期也要有「思考中」占位
      this.state.status.awaitingResponse = true
    } finally {
      this.pendingInputs = Math.max(0, this.pendingInputs - 1)
    }
    let payload: Record<string, unknown>
    try {
      payload = await this.send('prompt', { message: '/retry' })
    } catch (error) {
      this.state.status.awaitingResponse = false
      throw error
    }
    const started = payload.agentInvoked === true
    // 没有可重试的失败回合：omp 不会起新回合，占位必须立刻收起
    if (!started) this.state.status.awaitingResponse = false
    return started
  }

  /**
   * 把暂存的待办写回引擎（omp RPC `set_todos`）。
   *
   * 为什么不能只恢复界面态：`get_state.todoPhases` 是会话状态的唯一数据源，
   * 而 omp 的待办本身是**进程内存态**（--resume 不还原，见 session-registry）。
   * 只把数组塞回 `state.todos` 的后果是界面显示一切正常、引擎侧却是空的：
   * todo 工具下一次调用会基于空列表重建，todo_reminder 也不再触发，
   * 模型不知道自己处在第几步。写回后引擎与界面同源。
   *
   * 失败静默：这是「resume 后的体验补全」，不该让 resume 本身失败。
   */
  async setTodos(phases: TodoPhaseView[]): Promise<void> {
    const payload = phases.map((phase) => ({
      name: phase.name,
      tasks: phase.tasks.map((task) => ({
        content: task.content,
        status: task.status,
        ...(task.blocker ? { blocker: task.blocker } : {}),
      })),
    }))
    await this.send('set_todos', { phases: payload })
  }

  async refreshState(): Promise<void> {
    const generation = ++this.stateSnapshotGeneration
    const contextGeneration = ++this.contextSnapshotGeneration
    const payload = await this.send('get_state')
    // latest-wins：只有当前代数且 runtime 仍存活时，才允许快照写回 state。
    if (this.disposed || generation !== this.stateSnapshotGeneration) return
    // 兼容两种包裹：{state:{...}} 与直接返回 state 本体
    const snapshot = payload.state ?? payload
    applySnapshot(this.state, contextGeneration === this.contextSnapshotGeneration ? snapshot : withoutContextSnapshot(snapshot))
    void this.syncAgentModelOverrides()
  }

  /**
   * 同步本会话 overlay 中的 `task.agentModelOverrides`。
   * 主会话拿到最新活动模型、用户切模型或设置页切换策略时调用；签名无变化时跳过写盘。
   */
  async syncAgentModelOverrides(force = false, activeModelOverride?: string): Promise<void> {
    if (this.disposed || Boolean(this.remoteHostState.value) || !this.resolveAgentModelOverrides) return
    const activeModel = (activeModelOverride ?? this.state.status.model ?? '').trim()
    const next = this.resolveAgentModelOverrides(activeModel)
    const key = JSON.stringify(next)
    if (!force && key === this.lastAgentModelOverridesKey) return
    try {
      await setSessionAgentModelOverrides(this.tabId, next, this.cwd || undefined)
      // 写盘成功才记签名：失败时保留旧值，下一次状态/策略变化会重试
      this.lastAgentModelOverridesKey = key
    } catch {
      // 不抛：调用方多为帧驱动的 void 调用，失败只影响 overlay，下一帧自然重试
    }
  }

  /**
   * 登记启动期的模型/命令/统计刷新，但不立即下发。
   *
   * omp 的 RPC 队列是串行的，而 get_available_models 要等后台模型刷新完成才返回
   * （实测 1.3~10 秒）；启动瞬间就发会把排在后面的首条消息一起挡住。所以改为：
   * 首条用户输入写入管道后紧随其后下发（与首条回合并发），没有用户输入的会话
   * （打开历史会话）由兜底定时器触发。
   */
  deferStartupRefresh(): void {
    if (this.disposed || this.startupRefreshPending) return
    this.startupRefreshPending = true
    void this.waitForInputReady()
      .then(() => {
        if (!this.startupRefreshPending || this.startupRefreshTimer !== null) return
        this.startupRefreshTimer = setTimeout(() => this.flushStartupRefresh(), STARTUP_REFRESH_FALLBACK_MS)
      })
      .catch(() => undefined)
  }

  private flushStartupRefresh(): void {
    if (this.startupRefreshTimer !== null) {
      clearTimeout(this.startupRefreshTimer)
      this.startupRefreshTimer = null
    }
    if (!this.startupRefreshPending || this.disposed) return
    this.startupRefreshPending = false
    void this.refreshModels().catch(() => undefined)
    void this.refreshCommands().catch(() => undefined)
    void this.refreshSessionStats().catch(() => undefined)
  }

  async refreshModels(): Promise<void> {
    const generation = ++this.modelsSnapshotGeneration
    const payload = await this.send('get_available_models')
    if (this.disposed || generation !== this.modelsSnapshotGeneration) return
    applyModels(this.state, payload.models, payload.defaultId)
  }

  /**
   * 拉取可用斜杠命令（启动帧 available_commands_update 之外的兜底通道）。
   * 这是可选增强：调用方必须容错，失败只影响 `/` 补全清单，不影响会话可用性。
   * 超时也给短一些（响应含全部内置 + 技能 + 扩展命令，帧较大），避免半个 pending 挂很久。
   */
  async refreshCommands(timeoutMs = COMMANDS_TIMEOUT_MS): Promise<void> {
    const generation = ++this.commandsSnapshotGeneration
    const payload = await this.send('get_available_commands', {}, timeoutMs)
    if (this.disposed || generation !== this.commandsSnapshotGeneration) return
    applyCommands(this.state, payload.commands)
  }

  /** 拉取本会话累计用量（get_session_stats，omp 侧 `/session` 同源） */
  async refreshSessionStats(): Promise<void> {
    const generation = ++this.statsSnapshotGeneration
    const contextGeneration = ++this.contextSnapshotGeneration
    const payload = await this.send('get_session_stats')
    if (this.disposed || generation !== this.statsSnapshotGeneration) return
    applySessionStats(this.state, contextGeneration === this.contextSnapshotGeneration ? payload : withoutContextSnapshot(payload))
  }

  /**
   * 切换模型。omp 的 RPC 契约是**分开的 provider + modelId**（见 setModelPayload）；
   * 归属查不到时抛错，由调用方提示用户，而不是发一个注定失败的请求。
   */
  async setModel(selector: string): Promise<void> {
    const payload = setModelPayload(selector, this.state.models)
    if (!payload) {
      throw new Error(i18n.global.t('omp.modelSwitchNotFound', { model: selector.trim() }))
    }
    await this.send('set_model', payload)
    // 切换模型成功后立即按目标主模型刷新 overlay（不等待下一帧 get_state）
    const switched = payload.provider ? `${payload.provider}/${payload.modelId}` : selector.trim()
    void this.syncAgentModelOverrides(false, switched)
    this.safeVoid('onModelSwitched', () => this.onModelSwitched?.())
  }

  async setThinkingLevel(level: string): Promise<void> {
    await this.send('set_thinking_level', { level })
  }

  async setFastMode(enabled: boolean): Promise<void> {
    await this.send('set_fast_mode', { enabled })
  }

  /**
   * 低优先级服务层（omp `/slow`，18.3.1+）：更便宜但更慢的服务档位。
   *
   * omp 侧对不支持的模型直接报错（`Slow mode is unavailable for the current model.`），
   * 与 set_fast_mode 同构，调用方负责回滚乐观更新。
   */
  async setSlowMode(enabled: boolean): Promise<boolean> {
    const payload = await this.send('set_slow_mode', { enabled })
    return payload.enabled === true
  }

  /**
   * omp 引擎自身的自动压缩开关（compaction.enabled 的会话内覆盖）。
   *
   * 与桌面端「空闲自动压缩」不同：那个由 GUI 在空闲时主动 compact，这个由引擎在
   * 上下文触顶时自己压缩。关掉它只影响本会话，不改用户 settings。
   *
   * **不回写本地状态**：响应只回 { command }，没有新值可依；而调用方（ContextPanel →
   * TranscriptPane）已经做了乐观写入，两处都写就成了同一字段的两个写者——
   * 快速连点两次时，先发的响应晚到会把后点的状态覆盖成相反值。写入只由调用方负责。
   */
  async setAutoCompaction(enabled: boolean): Promise<void> {
    await this.send('set_auto_compaction', { enabled })
  }

  /**
   * 取消引擎正在等待的自动重试退避（omp abort_retry）。
   *
   * 退避可长达数十秒，期间会话不流式也不结束；没有这个入口用户只能干等。
   * 取消会引来 `auto_retry_end {success:false, finalError:"Retry cancelled"}`。
   */
  async abortRetry(): Promise<void> {
    await this.send('abort_retry')
  }

  /** omp 侧队列出队粒度：one-at-a-time 每回合一条 / all 整队一次 */
  async setSteeringMode(mode: 'all' | 'one-at-a-time'): Promise<void> {
    await this.send('set_steering_mode', { mode })
  }

  async setFollowUpMode(mode: 'all' | 'one-at-a-time'): Promise<void> {
    await this.send('set_follow_up_mode', { mode })
  }

  /** 插话时机：immediate 工具调用之间即可打断 / wait 回合结束后 */
  async setInterruptMode(mode: 'immediate' | 'wait'): Promise<void> {
    await this.send('set_interrupt_mode', { mode })
  }

  async compact(): Promise<void> {
    await this.waitForInputReady()
    await this.send('compact')
  }

  /** omp 19.4.1+：清空上下文但保留会话身份、标题、模型与转录文件；返回移除的消息数 */
  async clearContext(): Promise<number> {
    await this.waitForInputReady()
    const payload = await this.send('clear_context')
    return typeof payload.droppedCount === 'number' && Number.isFinite(payload.droppedCount) ? payload.droppedCount : 0
  }

  async renameSession(name: string): Promise<void> {
    await this.send('set_session_name', { name })
  }

  /**
   * 导出会话为独立 HTML（omp RPC export_html，响应 { path }）。
   * outputPath 建议显式给：omp 缺省会写进自身 cwd（即会话工程目录根），
   * 不是用户可预期的落点——由调用方按会话文件位置推导。
   */
  async exportHtml(outputPath: string): Promise<string> {
    const payload = await this.send('export_html', { outputPath })
    return typeof payload.path === 'string' ? payload.path : ''
  }

  /**
   * 开始语音听写：omp 进程自己采本机麦克风，识别文本经 `dictation_*` 帧流回（见 onDictation），
   * 只填草稿不发送。`dictation_start` 要等麦克风真正开始录才回响应：首次使用还要先下载
   * 本地语音模型（约 800 MB），omp 协议给的上限是 600 秒，不能让按钮 15 秒就假超时；
   * 准备阶段可取消，设备被占用或权限被拒时 omp 会直接回错误，不必靠短超时兜底。
   */
  async startDictation(captureId: string): Promise<void> {
    await this.send('dictation_start', { captureId }, DICTATION_START_TIMEOUT_MS)
  }

  /** 停止听写；响应里的 `text` 是本次采集的完整文本 */
  async stopDictation(): Promise<{ text: string; error?: string }> {
    const payload = await this.send('dictation_stop')
    const text = typeof payload.text === 'string' ? payload.text : ''
    const error = typeof payload.error === 'string' && payload.error ? payload.error : undefined
    return error ? { text, error } : { text }
  }

  /** 生成交接文档并就地压缩（omp RPC handoff；omp 侧拒绝流式中调用） */
  async handoff(customInstructions?: string): Promise<Record<string, unknown>> {
    await this.waitForInputReady()
    return this.send('handoff', customInstructions ? { customInstructions } : {})
  }

  async respondUi(requestId: string, fields: Record<string, unknown>): Promise<void> {
    this.state.uiRequests = this.state.uiRequests.filter((request) => request.id !== requestId)
    // UI 应答是单向帧（见 notify）：只写 stdin、不等响应帧；写失败只记 warn，不向上抛
    await this.notify('extension_ui_response', { id: requestId, ...fields }).catch((error) => {
      logWarn('session', 'extension_ui_response 应答未确认', { requestId, message: error instanceof Error ? error.message : String(error) })
    })
  }

  /**
   * 完全访问档：ask 提问由宿主直接作答，不弹卡片。
   *
   * 为什么不在 UiRequestDialog 里拦：那是「已经弹出来之后」才有的组件，晚了一步，
   * 用户仍会看到卡片闪现；而且档位是会话属性，判断必须发生在帧入口。
   *
   * ask 工具的 `approval="read"`，不经过审批档位（read 级任何档位都放行），
   * 所以 yolo 只关掉了工具审批弹窗，提问照旧——这正是「完全访问与自动编辑没区别」的来源。
   *
   * 失败时必须把请求放回队列：omp 会一直等这条 extension_ui_response（ask.timeout
   * 默认关，没有兜底超时），静默丢弃等于整轮挂死，比多弹一次窗糟糕得多。
   */
  private autoAnswerAsk(frame: RawFrame): void {
    if (frame.type !== 'extension_ui_request') return
    const method = str(frame, 'method')
    if (method !== 'ask' && method !== 'form') return
    if (!shouldAutoAnswerAsk(this.resolvedChatMode())) return
    const requestId = str(frame, 'id', 'requestId')
    const request = this.state.uiRequests.find((item) => item.id === requestId && item.kind === method)
    if (!request) return
    // form（omp 19.1.0+ 的 ask 工具）：按字段初值提交（checked/selected/value 即
    // 模型的推荐答案，与 omp 超时提交的 defaults 同源）；必填没有初值时留给用户——
    // 自动交空表单等于替用户回了一句没有信息的话，不是载荷失败。
    if (method === 'form') {
      // `<booldeck>` 卡片没有模型预选值（每张的 true/false 都要人拍板），不自动答——
      // sections 为空时 autoFormData 也会返回 null，这里显式挡一道免得语义只靠巧合
      if (request.form?.deck?.cards.length) return
      const data = autoFormData(request.form?.sections ?? [])
      if (!data) return
      this.state.uiRequests = this.state.uiRequests.filter((item) => item.id !== requestId)
      void this.notify('extension_ui_response', { id: requestId, data }).catch((error) => {
        logWarn('session', '完全访问档自动应答 form 失败，退回弹窗', {
          requestId,
          message: error instanceof Error ? error.message : String(error),
        })
        if (!this.state.uiRequests.some((item) => item.id === requestId)) this.state.uiRequests.push(request)
      })
      return
    }
    const answers = autoAskAnswers(request.questions, i18n.global.t('omp.askAutoAnswerNote'))
    this.state.uiRequests = this.state.uiRequests.filter((item) => item.id !== requestId)
    void this.notify('extension_ui_response', { id: requestId, answers }).catch((error) => {
      logWarn('session', '完全访问档自动应答 ask 失败，退回弹窗', {
        requestId,
        message: error instanceof Error ? error.message : String(error),
      })
      if (!this.state.uiRequests.some((item) => item.id === requestId)) this.state.uiRequests.push(request)
    })
  }

  /** 会话当前档位；未显式设过时回落全局默认（与启动组参 `chatMode ?? settings.chatMode` 同口径） */
  private resolvedChatMode(): OmpChatMode | null {
    if (this.chatMode) return this.chatMode
    try {
      return useOmpSettingsStore().chatMode ?? null
    } catch {
      // 没有 pinia（单测 / 预览）：按未设置处理，不自动应答
      return null
    }
  }

  /**
   * 拉取会话全量历史（get_messages_page 按 cursor 向后翻页）。
   *
   * 契约（实测 v18）：请求 `{ cursor?, limit }`，响应 `{ messages, nextCursor?, totalMessages }`；
   * 页从最老消息开始向后推进，`nextCursor` 缺席即到尾。此前实现发的是 `before`、读的是
   * `hasMore`/`nextBefore` —— omp 两边都不认识，循环在第一页后即 break，长会话只加载
   * 到前 200 条原始消息，「本会话用时」与消息流在中断/重开后大幅缩水（实测 2.6h → 0.8h）。
   *
   * 翻页期间 omp 会因 streaming/compacting 拒绝（session_busy）：这里直接失败，
   * 由调用方静默容错（历史是打开会话时的增强，不是关键路径）。
   *
   * historyGen：分支切换（reloadTranscript）会作废在途的分页循环——树面板允许在
   * 非流式但初始分页未完时分支，两路并发写 messages 会把新旧路径混在一条流里。
   */
  protected historyGen = 0

  private resyncing = false
  private frameChain: Promise<void> = Promise.resolve()
  private readonly largeFramesInFlight = new Set<string>()

  /**
   * 历史加载状态，供提示条展示。
   * - loaded/total：已翻到的条数 / 引擎通告的总量（**引擎口径**：含 toolResult 等
   *   不单独成条的原始消息）；
   * - retained：当前实际留在内存里、真正渲染出来的条数（toolResult 已并入所属
   *   工具卡，故必然小于 loaded）；
   * - truncated：确实有内容被保留窗口裁掉，用户可主动「查看完整会话」；
   * - error：最近一次加载失败的展示文案（空 = 无失败）。放在会话状态而非
   *   组件局部 ref：初始加载 / 「查看完整会话」/ 分支重载三条路径共用同一个提示条。
   *
   * retained 与 loaded 口径不同，**不可直接比大小**（见 loadHistory 里 truncated 的判据）。
   */
  readonly historyProgress = ref({ loading: false, loaded: 0, total: 0, retained: 0, truncated: false, error: '' })

  private async handleFrame(frame: RawFrame): Promise<void> {
    if (frame.type === '__omp_large_frame') {
      await this.receiveLargeFrame(frame)
      return
    }
    if (frame.type === '__omp_resync') {
      void this.resyncAfterOverflow(str(frame, 'reason') || 'unknown')
      return
    }
    // 协议 v2：超 1MiB 的逻辑帧被切成 rpc_chunk 物理帧序列，先重组再归并
    const logical = this.chunkReassembler.push(frame)
    if (logical) this.onFrame(logical)
  }

  /** 大帧信封：Rust 已把 >8MiB 的关键帧落盘，这里分块取回并重组后走正常帧处理。 */
  private async receiveLargeFrame(frame: RawFrame): Promise<void> {
    const token = str(frame, 'token')
    const byteLength = Number(frame['byteLength'])
    if (!token || !Number.isSafeInteger(byteLength) || byteLength <= 0 || byteLength > 64 * 1024 * 1024) return
    if (this.largeFramesInFlight.has(token)) return
    this.largeFramesInFlight.add(token)
    try {
      const decoder = new TextDecoder()
      let offset = 0
      let text = ''
      while (offset < byteLength) {
        const chunk = await getLargeFrameChunk(token, offset)
        if (typeof chunk !== 'string' || chunk.length === 0) throw new Error('empty large frame chunk')
        const binary = atob(chunk)
        const bytes = new Uint8Array(binary.length)
        for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i)
        if (bytes.length === 0) throw new Error('empty large frame chunk')
        offset += bytes.length
        if (offset > byteLength) throw new Error('large frame exceeded declared length')
        text += decoder.decode(bytes, { stream: offset < byteLength })
      }
      if (this.disposed) return
      const logical = parseFrame(text)
      if (logical) this.onFrame(logical)
    } catch (error) {
      logWarn('session', '大帧取回失败，触发会话重同步', {
        tabId: this.tabId,
        message: error instanceof Error ? error.message : String(error),
      })
      void this.resyncAfterOverflow('large_frame_unavailable')
    } finally {
      this.largeFramesInFlight.delete(token)
    }
  }

  /** 暂存配额耗尽：实时帧可能已丢，等界面恢复后从会话文件重读状态与尾页。 */
  private async resyncAfterOverflow(reason: string): Promise<void> {
    if (this.disposed || this.resyncing) return
    this.resyncing = true
    logWarn('session', 'RPC 投递溢出后重同步', { tabId: this.tabId, reason })
    try {
      await this.refreshState()
      await this.loadHistory()
    } catch (error) {
      logWarn('session', 'RPC 溢出重同步失败', {
        tabId: this.tabId,
        message: error instanceof Error ? error.message : String(error),
      })
    } finally {
      this.resyncing = false
    }
  }

  /**
   * 拉取历史。
   *
   * 分两件事：
   * 1. **翻到 nextCursor 为空为止**。早先这里有 20 页硬上限，超出部分被静默丢弃，
   *    用户表现为「刚发的对话不见了」且没有任何提示——宁可慢，不能少。
   * 2. **默认只保留最近 HISTORY_RETAIN_MESSAGES 条**。大动辄数千条，
   *    全部塞进 reactive 数组的内存开销远超收益；合并完成后丢掉更早的整轮。
   *    丢多少一定会在提示条上写明，并留「查看完整会话」的入口。
   *
   * 翻页**离屏累积、最后一并提交**：分页从最老一页开始，逐页写进渲染态会让
   * 渲染窗口一路「贴旧追新」——打开历史会话先看到最老的 200 条，视口再被每页
   * 新内容推到最新（omp 的 get_messages_page 只支持从头翻，没有尾部游标）。
   * 翻页期间 state.messages 保持为空，UI 走「正在加载历史 x/y」占位
   * （TranscriptPane 的 historyBusy 分支），翻完一次性渲染并停在最新内容。
   *
   * 累积发生在**非响应式 scratch** 上：每页 merge 后立即按保留窗口/文本预算裁剪，
   * 内存峰值只剩保留窗口 + 单轮大小。此前把全部原始页攒在数组里、翻完再一次性
   * merge 成 reactive 消息，67MB / 11129 条的超大会话峰值把 WebView2 渲染进程
   * 打爆（0x8007139F 后窗口僵死）；裁剪必须发生在合并过程中，不能等最后。
   */
  async loadHistory(options: { retainAll?: boolean } = {}): Promise<void> {
    const gen = this.historyGen
    if (this.disposed) return
    const retainAll = options.retainAll === true
    const progress = this.historyProgress
    let cursor: string | undefined
    let totalMessages: number | undefined
    let loadedMessages = 0
    const seenCursors = new Set<string>()
    const startedAt = Date.now()
    // 骨架索引随每次分页重建（分支重载 / 全量重拉都走这里）；全量（retainAll）
    // 不产生裁剪，重置后自然为空，「更早历史」索引行随之消失
    this.state.historyTurns = []
    progress.value = { loading: true, loaded: 0, total: 0, retained: 0, truncated: false, error: '' }
    // 离屏累积：mergeHistoryPage 只依赖 messages/fileChanges/status，status 共用引用
    // 保持与直接合并进 this.state 时同口径的读取。
    const scratch = createTranscriptState()
    scratch.status = this.state.status
    try {
      // 默认只读会话文件尾页：避免从最老页翻到末尾把全量历史搬过 RPC 与渲染进程。
      // 老桌面 / 无会话文件 / 显式查看完整历史时回退原有 omp 分页。
      const sessionFile = String(this.state.status.sessionFile ?? '')
      if (!retainAll && sessionFile) {
        try {
          const page = await getSessionHistoryPage(sessionFile)
          if (this.disposed || this.historyGen !== gen) return
          mergeHistoryPage(scratch, page.messages)
          this.state.messages = scratch.messages
          this.state.historyTurns = scratch.historyTurns
          this.state.fileChanges = scratch.fileChanges
          progress.value = {
            loading: true,
            loaded: page.messages.length,
            total: page.totalMessages,
            retained: scratch.messages.length,
            truncated: page.hasMore,
            error: '',
          }
          this.resetWorkflowProgress()
          return
        } catch (error) {
          logWarn('session', 'Rust 尾页历史不可用，回退 omp 分页', {
            tabId: this.tabId,
            message: error instanceof Error ? error.message : String(error),
          })
        }
      }
      let reachedEnd = false
      for (let page = 0; page < HISTORY_MAX_PAGES && !reachedEnd; page += 1) {
        if (this.disposed || this.historyGen !== gen) return
        if (Date.now() - startedAt > HISTORY_MAX_ELAPSED_MS) {
          throw new Error('RPC message pagination exceeded the time budget')
        }
        if (cursor !== undefined) {
          if (seenCursors.has(cursor)) throw new Error('RPC message pagination repeated a cursor')
          seenCursors.add(cursor)
        }
        const payload = await this.sendHistoryPage(cursor)
        if (this.disposed || this.historyGen !== gen) return
        const advertisedTotal = payload.totalMessages
        if (!Number.isSafeInteger(advertisedTotal) || (advertisedTotal as number) < 0) {
          throw new Error('RPC message pagination returned an invalid total')
        }
        if (totalMessages !== undefined && totalMessages !== advertisedTotal) {
          throw new Error('RPC message pagination returned an inconsistent total')
        }
        totalMessages = advertisedTotal as number
        if (!Array.isArray(payload.messages)) throw new Error('RPC message pagination returned invalid messages')
        loadedMessages += payload.messages.length
        if (loadedMessages > totalMessages) throw new Error('RPC message pagination exceeded the advertised total')
        // 逐页合并并即时裁剪：不把全量历史对象留在内存里等最后一次合并
        mergeHistoryPage(scratch, payload.messages)
        if (!retainAll) trimOldestTurns(scratch, HISTORY_RETAIN_MESSAGES)
        // 每页只刷新「翻到哪」：进度条与占位文案的 loaded/total 保持真实，
        // retained/truncated 等合并后再定（加载中 UI 只读 loaded/total）
        progress.value = {
          loading: true,
          loaded: loadedMessages,
          total: totalMessages,
          retained: 0,
          truncated: false,
          error: '',
        }
        // 新旧契约都认：优先 nextCursor（v18 实际字段），旧字段 nextBefore 仅作兜底
        const next =
          typeof payload.nextCursor === 'string' && payload.nextCursor
            ? payload.nextCursor
            : typeof payload.nextBefore === 'string' || typeof payload.nextBefore === 'number'
              ? String(payload.nextBefore)
              : undefined
        if (next === undefined) {
          if (loadedMessages !== totalMessages) {
            throw new Error('RPC message pagination ended before the advertised total')
          }
          reachedEnd = true
        } else {
          if (next === cursor || seenCursors.has(next)) throw new Error('RPC message pagination repeated a cursor')
          cursor = next
        }
      }
      if (!reachedEnd) throw new Error('RPC message pagination exceeded the page budget')
      // 一次性提交离屏结果。mergeHistoryPage 的 toolResult 回挂、去重签名、锚点
      // 补齐都是整会话口径的，逐页喂给它们与一次性喂等价（toolResult 属于同轮的
      // 窗口内 assistant，轮次按 user 边界整轮裁剪，不会被切开）。
      // **必须在 await 之后复查 gen**：分支切换 / 会话切换已把 state.messages 换过，
      // 迟到的提交会把整份旧会话内容灌进新会话（此前被 pty-exit 同型 bug 咬过，
      // 这里补的是同一类守卫）。
      if (this.disposed || this.historyGen !== gen) return
      this.state.messages = scratch.messages
      this.state.historyTurns = scratch.historyTurns
      this.state.fileChanges = scratch.fileChanges
      const retained = scratch.messages.length
      progress.value = {
        loading: true,
        loaded: loadedMessages,
        total: totalMessages as number,
        retained,
        // 截断判据必须与 retained 同口径：**只认「确实裁掉了内容」**（骨架索引非空）。
        // 此前拿 retained（渲染条数，toolResult 已并入工具卡不单独成条）与
        // loadedMessages（omp 原始消息数，含 toolResult）比大小，两个口径本就不同：
        // 实测本仓会话 623 条原始消息只渲染 308 条，恒为 true —— 于是每次都谎报
        // 「未完整加载」、永远挂着「查看完整会话」，点完还是同一个数字，看着像卡住。
        truncated: scratch.historyTurns.length > 0,
        error: '',
      }
      this.resetWorkflowProgress()
    } catch (error) {
      // 失败文案写进会话状态：忙态给可行动的人话（等本轮结束再重试），其余原样透出；
      // 此前点击「查看完整会话」的失败只落进组件局部 ref，初始加载失败更是只进日志，
      // 两条路都到不了用户眼前。日志同步落一份，方便事后取证
      if (this.historyGen === gen) {
        progress.value = {
          ...progress.value,
          loading: false,
          error: isHistoryBusyError(error)
            ? i18n.global.t('omp.historyBusy')
            : error instanceof Error
              ? error.message
              : String(error),
        }
      }
      logWarn('session', '历史分页失败', {
        tabId: this.tabId,
        message: error instanceof Error ? error.message : String(error),
      })
      throw error
    } finally {
      if (this.historyGen === gen) progress.value = { ...progress.value, loading: false }
    }
  }

  /**
   * 只加载包含指定提问的历史页（早期提问跳转用）。
   * 先流式搜索活动分支定位命中页，再只取该页替换当前窗口，避免全量历史进内存。
   */
  async loadHistoryAroundPrompt(query: string, timestamp?: number): Promise<boolean> {
    const file = String(this.state.status.sessionFile ?? '')
    const needle = query.trim()
    if (!file || !needle) return false
    const searchNeedle = needle.slice(0, 120)
    const needleLower = searchNeedle.toLowerCase()
    const gen = this.historyGen
    const search = await searchSessionHistory(file, searchNeedle, 20)
    const userHits = search.hits.filter((item) => item.role === 'user')
    const hit =
      (timestamp !== undefined && timestamp > 0
        ? userHits.find((item) => item.timestamp === timestamp)
        : undefined) ??
      userHits[0] ??
      search.hits[0]
    if (!hit) return false
    const page = await getSessionHistoryPage(file, hit.cursor, 200)
    if (this.disposed || this.historyGen !== gen) return false
    const scratch = createTranscriptState()
    scratch.status = this.state.status
    mergeHistoryPage(scratch, page.messages)
    const matchedTimestamp = timestamp !== undefined && timestamp > 0 && hit.timestamp === timestamp
    const found = scratch.messages.some((message) => {
      if (message.role !== 'user' || message.text.length === 0) return false
      if (!message.text.toLowerCase().includes(needleLower)) return false
      if (matchedTimestamp && message.timestamp !== undefined && message.timestamp > 0) {
        return message.timestamp === timestamp
      }
      return true
    })
    this.state.messages = scratch.messages
    this.state.historyTurns = scratch.historyTurns
    this.state.fileChanges = scratch.fileChanges
    this.historyProgress.value = {
      loading: false,
      loaded: page.messages.length,
      total: page.totalMessages,
      retained: scratch.messages.length,
      truncated: true,
      error: '',
    }
    return found
  }

  /**
   * 载入完整历史（用户在提示条上点「查看完整会话」）：清掉保留窗口的裁剪再翻一遍。
   *
   * 先备份再清空：翻页失败时按 gen 回滚，只有没有被更新的加载（gen 已变）接管时才还原。
   * 与 reloadTranscript 的区别：这里是**保留窗口内的裁剪**要放开，失败回滚的是本地裁剪；
   * reloadTranscript 是路径已变（旧路径内容已无意义），失败就让它空着、由提示条给重试入口。
   */
  async loadFullHistory(): Promise<void> {
    const gen = ++this.historyGen
    // historyTurns 已被 loadHistory 首行清空，这里只备份 messages：
    // 备份 turns 会让回滚塞回一份「更早历史」索引，与放开保留窗口的语义相反
    const previous = this.state.messages
    const previousChanges = this.state.fileChanges
    this.state.messages = []
    this.state.fileChanges = []
    try {
      await this.loadHistory({ retainAll: true })
    } catch (error) {
      if (this.historyGen === gen && !this.disposed) {
        this.state.messages = previous
        this.state.fileChanges = previousChanges
      }
      throw error
    }
  }

  /**
   * 取一页历史，瞬时错误退避重试。
   *
   * 这两类错误原先直接把整次加载打断、并被上游 allSettled 静默吞掉：
   * - `session_busy`：会话正在流式 / 压缩时 omp 直接拒翻页，重开一个繁忙会话会整个空白；
   * - `stale_cursor`：翻页途中追加了一条消息，后续页的 cursor 校验（含 messageCount）就失效了。
   */
  private async sendHistoryPage(cursor: string | undefined): Promise<Record<string, unknown>> {
    let lastError: unknown
    for (let attempt = 0; attempt <= HISTORY_RETRY_LIMIT; attempt += 1) {
      try {
        return await this.send('get_messages_page', {
          ...(cursor !== undefined ? { cursor } : {}),
          limit: HISTORY_PAGE_LIMIT,
        })
      } catch (error) {
        lastError = error
        if (!isTransientHistoryError(error) || attempt === HISTORY_RETRY_LIMIT) throw error
        if (this.disposed) throw error
        await new Promise((resolve) => setTimeout(resolve, HISTORY_RETRY_BACKOFF_MS * (attempt + 1)))
      }
    }
    throw lastError
  }

  /* ---------- 会话树（分支 / 树导航） ---------- */

  /** 拉取会话树（get_tree：条目父子结构 + 当前活动叶子） */
  async getSessionTree(): Promise<SessionTreeView> {
    const payload = await this.send('get_tree')
    return parseSessionTree(payload.tree, payload.leafId)
  }

  /**
   * 同一会话文件内移动活动叶子（omp RPC navigate_tree，18.13.2+）。
   *
   * 这是「从这里换个方向继续、原路径保留可随时切回」的正确命令：
   * - 文件不变、sessionId 不变（实测 18.16.0：前后 `get_state.sessionFile` 相同），
   *   侧栏不会多出一条会话；
   * - 目标若是 user 消息，叶子落到它的**父位置**并把原文作为 `editorText` 返回
   *   （回填输入栏供修改重发），与 TUI `/tree` 的行为一致；
   * - omp 侧要求空闲：忙碌 / 维护中直接拒绝，故调用方要自己先拦。
   *
   * shortcut: 只传 entryId 不带 summarize——分支摘要选项当前没有 UI 入口，
   * 做「离开路径摘要」时再加回 summarize/customInstructions 与 abortBranchSummary。
   */
  async navigateTree(entryId: string): Promise<{ cancelled: boolean; text: string }> {
    const payload = await this.send('navigate_tree', { entryId })
    return {
      cancelled: payload.cancelled === true,
      text: typeof payload.editorText === 'string' ? payload.editorText : '',
    }
  }

  /**
   * 从指定条目分支到**新的会话文件**（omp RPC branch）。
   *
   * 实测 18.16.0：branch 与 fork 都新建会话文件，sessionId 随之改变
   * （`createBranchedSession`，`session-manager.ts`），差别只在落点与产物——
   * branch 落所选 user 消息的父位置并把原文回填，fork 落所选条目并复制产物。
   * 「原路径仍在树里、可随时切回」的是 navigateTree，不是这里。调用方切完必须
   * 采纳新 id（refreshState + 侧栏补刷），否则运行记录 / 保活 / 会话记忆会留在旧会话上。
   */
  async branchAt(entryId: string): Promise<{ text: string; cancelled: boolean }> {
    const payload = await this.send('branch', { entryId })
    return { text: typeof payload.text === 'string' ? payload.text : '', cancelled: payload.cancelled === true }
  }

  /**
   * 分叉到**新的会话文件**（omp RPC fork）：把历史（到 entryId 为止，省略则整会话）
   * 连同产物写进一个新会话文件，当前会话随即切到那里，原文件保持完整——侧栏因此
   * 会多出一条会话。与 branch 的差别只在落点与是否复制产物（两者都换文件，见 branchAt）。
   *
   * 返回值与 branch 同形：cancelled=true 表示 omp 未执行（无历史可分叉等）；
   * 实测成功的返回是 `{cancelled:false}` 且不带 text。
   */
  async forkAt(entryId?: string): Promise<{ text: string; cancelled: boolean }> {
    const payload = await this.send('fork', entryId ? { entryId } : {})
    return { text: typeof payload.text === 'string' ? payload.text : '', cancelled: payload.cancelled === true }
  }

  /* ---------- 目标模式（goal） ---------- */

  /**
   * 目标读改（omp RPC goal）。
   *
   * op 语义（实测）：
   * - `get`：读当前目标（无目标时返回 `{goal:null, state:null}`）
   * - `create`：建目标，**不会自动起跑 agent**——目标登记后等你下一条消息，
   *   所以 UI 不需要「这会立即开始执行」的告诫；`objective` 必填（缺了 omp 报错）
   * - `pause` / `resume` / `drop`：暂停、恢复、丢弃
   *
   * `token_budget` 是**下划线**参数名（omp 命令表如此，实测接受）。
   * 返回归一成 OmpGoalState | null；同时把结果写进 state.goal，
   * 让不依赖 goal_updated 帧的调用路径也能立刻看到变化。
   */
  async goal(
    op: 'get' | 'create' | 'resume' | 'pause' | 'drop',
    options: { objective?: string; tokenBudget?: number } = {},
  ): Promise<OmpGoalState | null> {
    const payload = await this.send('goal', {
      op,
      ...(options.objective ? { objective: options.objective } : {}),
      ...(options.tokenBudget && options.tokenBudget > 0 ? { token_budget: options.tokenBudget } : {}),
    })
    // 应答把 state 放在顶层；缺它就退回用 goal 字段自己拼（老版本可能只回 goal）
    const next = parseGoalState(payload.state) ?? parseGoalState(payload)
    if (!this.disposed) this.state.goal = next
    return next
  }

  /* ---------- 宿主交互能力开关 ---------- */

  /**
   * 开启/关闭 ask 批量问答（omp RPC set_ask_dialog）。
   * 开启后，一次 ask 工具调用的全部问题打包成单个 extension_ui_request（method:'ask'）
   * 下发，宿主一次答完；关闭则退回 omp 默认的逐条 select/input 路径。
   * 返回值是 omp 实际生效的设置（不是我们请求的值）。
   */
  async setAskDialog(enabled: boolean): Promise<boolean> {
    const payload = await this.send('set_ask_dialog', { enabled })
    return payload.enabled === true
  }

  /* ---------- 侧问（btw：主回合不中断的旁路提问） ---------- */
  /**
   * 提一个侧问（omp RPC btw）。
   * `recordId` 省略 = 新话题；给出 = 在该话题下追问。
   * 回答经 btw_delta / btw_record 帧流式回到 state.btw，不进主转录。
   * `inject` 让 omp 在回答里额外起草一段可注入主会话的 steering 指令
   * （btw_record 的 `inject` 字段回传；omp 19.4.3+）。
   */
  async btw(question: string, recordId?: string, inject?: boolean): Promise<void> {
    await this.send('btw', { question, ...(recordId ? { recordId } : {}), ...(inject ? { inject } : {}) })
  }

  /** 取消运行中的侧问（recordId 省略 = 取消当前运行的那个）。返回是否真的取消了 */
  async btwCancel(recordId?: string): Promise<boolean> {
    const payload = await this.send('btw_cancel', recordId ? { recordId } : {})
    return payload.cancelled === true
  }

  /** 侧问历史（新到旧）；用于会话恢复后补齐面板内容 */
  async btwHistory(): Promise<void> {
    const payload = await this.send('get_btw_history')
    const records = payload.records
    if (!Array.isArray(records)) return
    const parsed = records.map((item) => parseBtwRecord(item)).filter((item): item is BtwRecordView => item !== null)
    // 服务端按新到旧返回；面板按时间正序展示，这里翻过来保持「先后」直觉
    this.state.btw = parsed.reverse()
  }

  /**
   * 分支切换后重载消息流：清空本地消息再全量翻页（当前路径已变；在途分页循环作废）。
   * 失败时回滚清空动作（gen 守卫，同 loadFullHistory）：留旧路径的内容好过留一块空白，
   * 失败文案由 historyProgress.error 呈现，用户可从提示条重试。
   * 只回滚 messages：historyTurns 同样已被 loadHistory 重建，回滚它会把旧路径的
   * 「更早历史」索引塞回来。
   */
  async reloadTranscript(): Promise<void> {
    if (this.disposed) return
    const gen = ++this.historyGen
    const previous = this.state.messages
    const previousChanges = this.state.fileChanges
    this.state.messages = []
    this.state.fileChanges = []
    try {
      await this.loadHistory()
    } catch (error) {
      if (this.historyGen === gen && !this.disposed) {
        this.state.messages = previous
        this.state.fileChanges = previousChanges
      }
      throw error
    }
  }

  /* ---------- 子智能体（Agent Hub 数据面） ---------- */

  /** 拉取子智能体当前快照；快照外的本地终态项由 applySubagents 保留 */
  async refreshSubagents(): Promise<void> {
    const generation = ++this.subagentsSnapshotGeneration
    const payload = await this.send('get_subagents')
    if (this.disposed || generation !== this.subagentsSnapshotGeneration) return
    applySubagents(this.state, payload.subagents)
  }

  /**
   * 增量拉取子智能体转录（get_subagent_messages）。
   * 响应含 fromByte/nextByte（字节游标）与 reset（转录文件被截断/替换 → 调用方清空本地缓存重来）。
   * existingMessages 只用于跨页 toolResult 回挂，不会发进 RPC。
   */
  async subagentMessages(selector: {
    subagentId?: string
    sessionFile?: string
    fromByte?: number
    existingMessages?: ChatMessage[]
  }): Promise<{
    sessionFile: string
    fromByte: number
    nextByte: number
    reset: boolean
    messages: ChatMessage[]
  }> {
    const requestedFromByte =
      typeof selector.fromByte === 'number' && Number.isSafeInteger(selector.fromByte) && selector.fromByte >= 0
        ? selector.fromByte
        : undefined
    const payload = await this.send('get_subagent_messages', {
      ...(selector.subagentId ? { subagentId: selector.subagentId } : {}),
      ...(selector.sessionFile ? { sessionFile: selector.sessionFile } : {}),
      ...(requestedFromByte !== undefined ? { fromByte: requestedFromByte } : {}),
    })
    const fromByte = payload.fromByte
    const nextByte = payload.nextByte
    if (
      typeof fromByte !== 'number' ||
      !Number.isSafeInteger(fromByte) ||
      fromByte < 0 ||
      typeof nextByte !== 'number' ||
      !Number.isSafeInteger(nextByte) ||
      nextByte < fromByte
    ) {
      throw new Error('get_subagent_messages returned an invalid byte cursor')
    }
    return {
      sessionFile: typeof payload.sessionFile === 'string' ? payload.sessionFile : '',
      fromByte,
      nextByte,
      reset: payload.reset === true,
      messages: subagentTranscriptToMessages(payload.messages, fromByte, payload.reset === true ? [] : selector.existingMessages),
    }
  }

  /* ---------- Provider 登录（OAuth 订阅服务） ---------- */

  /** OAuth 登录通道清单（get_login_providers：id/name/available/authenticated） */
  async loginProviders(): Promise<OmpLoginProvider[]> {
    const payload = await this.send('get_login_providers')
    return parseLoginProviders(payload.providers)
  }

  /**
   * 发起 Provider 登录（omp RPC login）。omp 会经 extension_ui_request 发出
   * open_url（浏览器授权页，UiRequestDialog 自动打开）与 input（粘贴回调地址/授权码）帧，
   * 全程由现有 UI 请求对话框驱动；进度经 notify 帧弹右上角通知。
   */
  async loginProvider(providerId: string): Promise<void> {
    await this.send('login', { providerId }, LOGIN_TIMEOUT_MS)
  }

  /* ---------- Provider 登出（凭据清除） ---------- */

  /**
   * 该 provider 下可登出的凭据清单（get_logout_accounts）。
   * 一条 provider 可能存有多份凭据（API key 与 OAuth 各一），所以登出是「选一条删」而非
   * 「整供应商清空」。旧版 omp / mock 无此命令时 `accounts` 缺席 → 返回空清单。
   */
  async logoutAccounts(providerId: string): Promise<OmpLogoutAccount[]> {
    const payload = await this.send('get_logout_accounts', { providerId })
    return parseLogoutAccounts(payload.accounts)
  }

  /**
   * 删除一份已存凭据（omp RPC logout）。
   * remainingSource 非空表示仍有其它凭据生效；signOutError（19.4.1+）表示本地已删除，
   * 但供应商未能确认远端撤销，调用方必须区分提示，不能谎报完全登出。
   * 凭据已不存在时 omp 侧返回失败（幂等性由调用方处理：重拉清单即可）。
   */
  async logoutProvider(
    providerId: string,
    credentialId: number,
  ): Promise<{ remainingSource: string; signOutError: string }> {
    const payload = await this.send('logout', { providerId, credentialId })
    return {
      remainingSource: typeof payload.remainingSource === 'string' ? payload.remainingSource : '',
      signOutError: typeof payload.signOutError === 'string' ? payload.signOutError : '',
    }
  }

  /* ---------- 子智能体控制 ---------- */

  /**
   * 硬取消一个运行中的子智能体（cancel_subagent）。
   * 返回 false = 该子智能体已不在运行（可能刚刚自己结束），不算错误。
   * 状态无需手动改：omp 会推 subagent_lifecycle 帧，applySubagentFrame 负责归并。
   */
  async cancelSubagent(subagentId: string): Promise<boolean> {
    const payload = await this.send('cancel_subagent', { subagentId })
    return payload.cancelled === true
  }

  /**
   * 以「用户身份」给运行中的子智能体发一条引导消息（steer_subagent）。
   * 与主会话的 steer 语义一致：在不打断其当前工具执行的前提下插入指示。
   */
  async steerSubagent(subagentId: string, message: string): Promise<void> {
    await this.send('steer_subagent', { subagentId, message })
  }
}
