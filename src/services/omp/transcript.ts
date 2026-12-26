/**
 * OMP RPC 帧 → 会话视图模型的纯归并逻辑。
 *
 * 输入是宽松的 NDJSON 帧字段（Record<string, unknown>），输出强类型的
 * TranscriptState；全部函数可独立单测（tests/omp-transcript.test.ts）。
 * 协议字段参考 omp 官方文档 docs/rpc.md，未知字段一律容忍忽略。
 */
import { toRaw } from 'vue'
import type {
  OmpAskOption,
  OmpAskQuestion,
  OmpFormDeck,
  OmpFormDeckCard,
  OmpFormField,
  OmpFormMedia,
  OmpFormOption,
  OmpFormSection,
  OmpGoal,
  OmpGoalState,
  OmpGoalStatus,
  OmpLoopCondition,
  OmpLoopLimit,
  OmpLoopState,
  OmpModelInfo,
  OmpSlashCommand,
  OmpThinkingSpec,
  OmpUiRequest,
  RawFrame,
} from '@/api/omp/types'
import { stripModeDirective, stripSkillExpansion } from '@/config/ompPrompts'
import { i18n } from '@/languages'
import { logWarn } from '../logger'
import { explainError } from './error-explain'
import type { WorkflowRunProgress } from './workflow-progress'

/** 会话文件变更账本不随消息保留窗口裁剪；只收文件修改工具的轻量终态记录。 */
const FILE_CHANGE_TOOL = /^(?:write|write_file|edit|edit_file|apply_patch|str_replace|str_replace_editor|replace)$/i
const MAX_FILE_CHANGE_RECORDS = 2048

/** 文件修改工具名单；会话变更清单与转录账本共用，避免两处分类漂移。 */
export function isFileChangeTool(name: string): boolean {
  return FILE_CHANGE_TOOL.test(name)
}

const FILE_CHANGE_ARGS_MAX_CHARS = 8192
const FILE_CHANGE_PATH_KEYS = ['path', 'file_path', 'filePath', 'filename', 'file'] as const

/** 文件变更账本只保留路径定位所需的参数；整份文件正文/补丁不常驻。 */
function compactFileChangeArgs(argsText: string): string {
  if (argsText.length <= FILE_CHANGE_ARGS_MAX_CHARS) return argsText
  try {
    const value: unknown = JSON.parse(argsText)
    if (!value || typeof value !== 'object' || Array.isArray(value)) return ''
    const args = value as Record<string, unknown>
    const out: Record<string, unknown> = {}
    for (const key of FILE_CHANGE_PATH_KEYS) {
      const entry = args[key]
      if (typeof entry === 'string') out[key] = entry
    }
    if (Array.isArray(args.edits)) {
      out.edits = args.edits.slice(0, 64).map((item) => {
        if (!item || typeof item !== 'object' || Array.isArray(item)) return null
        const source = item as Record<string, unknown>
        const edit: Record<string, unknown> = {}
        for (const key of ['path', 'file_path', 'filePath']) {
          const entry = source[key]
          if (typeof entry === 'string') edit[key] = entry
        }
        return edit
      })
    }
    for (const key of ['patch', 'input']) {
      const entry = args[key]
      if (typeof entry === 'string') out[key] = entry.slice(0, 4096)
    }
    const compact = JSON.stringify(out)
    return compact.length <= FILE_CHANGE_ARGS_MAX_CHARS ? compact : JSON.stringify({ path: out.path ?? out.file_path ?? out.filePath })
  } catch {
    return ''
  }
}

function recordFileChange(state: TranscriptState, tool: ToolCallView): void {
  if (!isFileChangeTool(tool.name) || tool.status === 'running') return
  // 账本只留定位与状态，不把完整输出/图片继续钉在内存里。
  const snapshot: ToolCallView = {
    id: tool.id,
    name: tool.name,
    argsText: compactFileChangeArgs(tool.argsText),
    output: '',
    status: tool.status,
    startedAt: tool.startedAt,
    endedAt: tool.endedAt,
    lastActivityAt: tool.lastActivityAt,
  }
  const index = state.fileChanges.findIndex((item) => item.id === tool.id)
  if (index < 0) {
    state.fileChanges.push(snapshot)
    // shortcut: 只保留最近 2048 次修改调用，防止超长会话账本无限增长。
    if (state.fileChanges.length > MAX_FILE_CHANGE_RECORDS) state.fileChanges.shift()
  } else {
    state.fileChanges[index] = snapshot
  }
}
/** omp 需要用户关注的异步事件（会话落盘被抢占等）→ 宿主弹通知。
 *  这里只暴露一个可注入的钩子：transcript 是纯解析层，被 model-catalog 等
 *  纯逻辑模块间接引入；直接 import MyUI 会把整个 UI 组件库拖进这些模块的
 *  依赖图，单测里表现为模块加载从 3.7s 涨到 33s（进而超时）。 */
type TranscriptNoticeHandler = (payload: { title: string; message: string }) => void
let noticeHandler: TranscriptNoticeHandler | null = null

/** 宿主（真实 UI 层）注册通知出口；不注册时 notice 只进会话流，不弹。 */
export function setTranscriptNoticeHandler(handler: TranscriptNoticeHandler | null): void {
  noticeHandler = handler
}

/**
 * 会话文件出现/变化的出口（与 notice 同一注入风格）。
 *
 * 记账（`desktop-sessions`）依赖 commands 与 session-registry；transcript 是
 * 纯解析层，被 model-catalog 等间接引入，不能直接拖这两条依赖进来。
 * 由 rpc-client 注册实际实现。
 */
type SessionFileObserver = (file: string) => void
let sessionFileObserver: SessionFileObserver | null = null

export function setSessionFileObserver(handler: SessionFileObserver | null): void {
  sessionFileObserver = handler
}

/**
 * 工具参数 / 输出文本的硬上限（字符）。
 *
 * 2026-11-17 OOM 定案（转储 `EBWebView/Crashpad/reports/67669b0b-…dmp`，
 * 20:50 的 msedgewebview2 renderer）：V8 堆在 2480 MB 反复 GC 不降，
 * 最终 `v8_oom.cc:49 V8 javascript OOM` abort。根因是 `ToolCallView.output` /
 * `argsText` 无上限：`tool_execution_update` 每帧 `+=` 增量、终态整段赋值、
 * 历史合并同样累积，全部常驻 `state.messages`。落盘防线
 * （TranscriptRawOutput 的 4000 字节 / 24 行）只挡 DOM 展开，不释放源字符串。
 *
 * 取 256KB：远大于落盘阈值（4KB）与单条正常工具输出，只有异常巨大的输出
 * （整仓 git diff、把二进制 stringify 进 output）才会被裁。裁掉的是**中间的
 * 展示文本**，头部（命令 / 参数意图）与尾部（结论 / 退出码）保留。
 */
const TOOL_TEXT_MAX_CHARS = 256 * 1024

/** 超出上限时保留的头部字符数（参数意图 / 输出开头） */
const TOOL_TEXT_HEAD_CHARS = 192 * 1024

/** 超出上限时保留的尾部字符数（结论 / 退出码在输出末尾） */
const TOOL_TEXT_TAIL_CHARS = 32 * 1024

/**
 * 把工具文本收进上限：未超限原样返回，超限裁成「头 + 标记 + 尾」。
 *
 * 纯函数：判据是**入参长度**而非当前值，所以流式增量路径可以每帧调用
 * （未超限时零成本返回原串，超限后每次追加都重新裁一次，字符串长度有界）。
 */
export function clampToolText(text: string): string {
  if (text.length <= TOOL_TEXT_MAX_CHARS) return text
  const head = text.slice(0, TOOL_TEXT_HEAD_CHARS)
  const tail = text.slice(-TOOL_TEXT_TAIL_CHARS)
  return `${head}\n… [已截断：原文 ${text.length} 字符，仅保留首尾] …\n${tail}`
}

/**
 * 单条正文 / 思考的字符上限（字符）。
 *
 * 工具文本早就有了上限（见上），**正文与思考一直没有**：流式路径每帧 `+=`，
 * 一次异常长的回答（或引擎把整段工具输出回灌进正文）就能把单条消息顶到
 * 几十 MB，而它整条常驻在 `state.messages` 里。
 *
 * 取值与工具文本同档（256KB）：正常回答远不到这个量级；真超了，保留头尾
 * （开头的意图与结尾的结论）比整条留着更安全。
 */
const MESSAGE_TEXT_MAX_CHARS = 256 * 1024

/** 超出上限时保留的头部字符数（正文开头 / 思考开头） */
const MESSAGE_TEXT_HEAD_CHARS = 192 * 1024

/** 超出上限时保留的尾部字符数（结论 / 收尾） */
const MESSAGE_TEXT_TAIL_CHARS = 32 * 1024

/**
 * 把正文 / 思考收进上限：未超限原样返回，超限裁成「头 + 标记 + 尾」。
 *
 * 与 clampToolText 同款，只是上限与文案分开——两者的语义来源不同
 * （工具输出是「原始输出被裁」，正文是「回答被裁」），混用会让提示文案对不上。
 */
function clampMessageText(text: string): string {
  if (text.length <= MESSAGE_TEXT_MAX_CHARS) return text
  const head = text.slice(0, MESSAGE_TEXT_HEAD_CHARS)
  const tail = text.slice(-MESSAGE_TEXT_TAIL_CHARS)
  return `${head}\n… [已截断：原文 ${text.length} 字符，仅保留首尾] …\n${tail}`
}

/**
 * 单张图片载荷的字符上限（字符）。
 *
 * 图片以 data URL / base64 原样进 `ChatMessageImage.data`（见 imagesOfParts），
 * 一张 4K 截图的 base64 就有好几 MB，而它整条常驻在 state 里。实测会话里的
 * 图片多是 `blob:sha256:` 引用（几十字节），base64 只在上游直接给二进制时出现。
 *
 * 超限的载荷直接**丢弃**而不是截断：base64 被截断后解不出图，只会让用户
 * 看到一张坏图，还白占内存。宁可少一张图，也不要为一个坏图把堆撑爆。
 */
const IMAGE_DATA_MAX_CHARS = 8 * 1024 * 1024

/**
 * 单个会话在 JS 堆里的文本预算（字符）。
 *
 * 为什么单条上限不够：单条上限只管住「一条」，管不住「一万条」。2026-11-25
 * 主窗口 renderer 的 V8 OOM（转储 `EBWebView/Crashpad/reports/0db37411-…dmp`：
 * `v8_oom.cc:49 V8 javascript OOM`，V8 堆 2406MB）就是这么来的——会话文本、
 * 工具输出、渲染缓存一起堆到 GB 级，Chromium 直接杀掉 renderer，页面弹出
 * 「内存不足」。
 *
 * 取 8MB：与既有「保留最近 400 条消息」窗口同量级（实测一个 20MB / 3055 条
 * 原始消息的真实会话合并后只有 2.8MB 文本），正常长会话不会被裁；超出后
 * 裁掉最旧的整轮（骨架摘要仍可见、可按需重载），于是单个会话的常驻有界，
 * 32 份快照的总量也跟着有界。
 */
const TRANSCRIPT_TEXT_BUDGET = 8 * 1024 * 1024

/** 更早历史骨架的容量上界：只留索引，不能随会话长度无限增长。 */
export const MAX_HISTORY_TURNS = 512

/**
 * 会话状态里几个「只增不减」的小集合的条数上限。
 *
 * 它们单条都不大，但都跟着会话活到结束（会话退出后还会作为 snapshot 留着）：
 * 侧问记录、子智能体快照、待应答 UI 请求、免交互 UI 请求。历史上都没有上限，
 * 长时间跑的会话能把它们堆到成百上千条——每条还可能带一段结构化结果。
 */
const MAX_BTW_RECORDS = 64
const MAX_SUBAGENT_VIEWS = 128
const MAX_UI_REQUESTS = 32
const MAX_SILENT_REQUESTS = 64

/**
 * 追加后按上限裁掉最旧的条目（返回被裁条数）。
 *
 * 裁最旧而不是最新：这几个集合的语义都是「最近的才有用」（最近一次侧问、
 * 最近一次待应答请求），旧的留着也没人回头看。
 */
function trimToLimit<T>(list: T[], limit: number): number {
  if (list.length <= limit) return 0
  const removed = list.length - limit
  list.splice(0, removed)
  return removed
}

export interface BrowserScreenshotView {
  dest: string
  mimeType?: string
  bytes?: number
}

export interface BrowserDetailsView {
  url?: string
  screenshots?: BrowserScreenshotView[]
}

export function parseBrowserDetails(value: unknown): BrowserDetailsView | undefined {
  if (!isRecord(value)) return undefined
  const screenshots = Array.isArray(value.screenshots)
    ? value.screenshots.flatMap((item) => {
        if (!isRecord(item) || typeof item.dest !== 'string' || !item.dest) return []
        return [{
          dest: item.dest,
          ...(typeof item.mimeType === 'string' ? { mimeType: item.mimeType } : {}),
          ...(typeof item.bytes === 'number' ? { bytes: item.bytes } : {}),
        }]
      })
    : undefined
  const url = typeof value.url === 'string' ? value.url : undefined
  if (!url && !screenshots?.length) return undefined
  return { ...(url ? { url } : {}), ...(screenshots?.length ? { screenshots } : {}) }
}

/**
 * 从一次工具结果里取浏览器信息（URL / 截图）。
 *
 * omp 19.x 把 browser 放进 eval 的 prelude：工具名是 `eval`，URL 只出现在
 * `details.cells[].statusEvents` 里 `op === 'browser'` 的描述行
 * （`browser.open` 拼的 `open <tab> <url>`），`screenshots` 留在单元格内部，
 * 不再进工具结果的 details。旧版本（独立 browser 工具）直接给
 * `details.url / details.screenshots`。
 *
 * status 里的 URL 已被 omp 主动省略 query 与 fragment，够预览定位，不还原。
 */
export function parseBrowserDetailsFromTool(
  toolName: string,
  details: unknown,
): BrowserDetailsView | undefined {
  const name = toolName.toLowerCase()
  // 只认浏览器来源：其他工具的 details 里也可能有 url（例如 read 的 URL 阅读），
  // 放宽会把这些结果误画成「预览」入口。
  if (name !== 'browser' && name !== 'eval') return undefined
  const direct = parseBrowserDetails(details)
  if (direct) return direct
  if (name !== 'eval' || !isRecord(details)) return undefined
  const cells = Array.isArray(details.cells) ? details.cells : []
  let url: string | undefined
  for (const cell of cells) {
    if (!isRecord(cell) || !Array.isArray(cell.statusEvents)) continue
    for (const event of cell.statusEvents) {
      if (!isRecord(event) || event.op !== 'browser') continue
      const match = /(?:^|\s)open\s+.*?(https?:\/\/\S+)\s*$/.exec(
        typeof event.detail === 'string' ? event.detail : '',
      )
      if (match) url = match[1]
    }
  }
  return url ? { url } : undefined
}

export interface ToolCallView {
  id: string
  name: string
  argsText: string
  output: string
  status: 'running' | 'success' | 'error' | 'unknown'
  durationMs?: number
  /** running 起始时刻（客户端时钟）：驱动「已运行 x 分 x 秒」；历史恢复的条目没有此值 */
  startedAt?: number
  /**
   * 该工具**自身**最近一次有动静的时刻（ms）：start / update / end 帧到达时刷新。
   *
   * 存活上界（session-registry 的 hasRunningTool）必须按它判，不能用会话全局
   * lastFrameAt——后者被任何无关帧刷新，会给丢了终态帧的幽灵条目无限续命。
   * 长耗时工具靠 update 帧持续刷新它，因此合法长任务不会被误判成幽灵。
   */
  lastActivityAt?: number
  /** 工具结束时刻（ms）：实时取 tool_execution_end 到达时刻，历史取 toolResult 消息 timestamp。
   *  用途：轮计时证据——被打断时最后一条消息可能没有 completedAt，工具完成时刻是更靠后的结束证据 */
  endedAt?: number
  /**
   * 工具结果携带的图片（content 里的 image 部分）。
   *
   * omp 的 `read`/`inspect_image` 读图、bash 提取 Sixel/Kitty 终端图形、`generate_image`
   * 生成图都会把图片作为工具结果的 content 部分返回。此前这类部分被 stringifyArgs
   * 成一段 JSON 塞进 output，用户在工具卡片里看到的是一坨 base64/引用而不是图片。
   */
  images?: ChatMessageImage[]
  /** omp 内建 browser 的 URL 与最近截图（只从 browser 工具结果提取） */
  browserDetails?: BrowserDetailsView
  /**
   * 工具输出被 omp 裁剪的元数据（18.16 Unreleased 起出现在
   * `tool_execution_end.result.details.meta.truncation`）。
   *
   * 没有它，用户看到一段不完整的输出却没有任何提示—— bash 跑了 8709 行只显示
   * 1001 行，中间 7709 行去哪了无从得知。判据是「键在」（omp 的摘要对象本身
   * 不带 `truncated` 字段，加那道门禁会把真实形态全滤掉），老版本 omp 不发即
   * undefined，工具卡不渲染这行。
   */
  truncation?: ToolOutputTruncation
  /**
   * 仍挂在后台运行的任务（工具结果 `details.async.state === 'running'`）：
   * 调用返回时任务没结束（bash 自动转后台 / eval / task），终态要等同一
   * toolCallId 的 tool_execution_update（`partialResult.details.async.state`
   * 变成 completed / failed / cancelled）。只用于每问小结的「N 个后台任务仍在运行」，
   * 不参与忙碌判定（那个看引擎的 hasPendingAsyncWork，口径不同源不混用）。
   */
  backgroundJob?: BackgroundJobView
}

/** 后台任务标记（ToolCallView.backgroundJob） */
export interface BackgroundJobView {
  /** omp 的 jobId（如 pnpm-exec-5）；老帧缺失时 undefined */
  jobId?: string
  /** 从历史 toolResult 恢复而来（非实时帧置位）：保存期内任务可能已结束，快照可清 */
  restored?: boolean
}

/** 工具输出的裁剪说明（omp truncation 摘要） */
export interface ToolOutputTruncation {
  /** 裁剪方向：middle = 中间省略（保留首尾），head/tail = 单侧截断 */
  direction?: string
  /** 按什么裁的：middle / lines / bytes / chars */
  truncatedBy?: string
  /** 原始总行数 */
  totalLines?: number
  /** 实际输出的行数 */
  outputLines?: number
  /** 被省略掉的行数 */
  elidedLines?: number
  /** 被省略掉的字节数 */
  elidedBytes?: number
  /** 行宽超上限被按列裁掉的行数 */
  columnTruncatedLines?: number
  /** 列宽上限（字符数） */
  columnMax?: number
  /** 列裁涉及的行范围（omp columnTruncatedRange：{first,last}） */
  columnTruncatedRange?: { first?: number; last?: number }
  /** 输出最小化过滤器改写前后的大小（`Minimized: git 120.4KB → 3.2KB`） */
  minimized?: { filter?: string; inputBytes?: number; outputBytes?: number }
}

export interface ChatMessageImage {
  /** image/png 等；omp 未带时按 png 兜底（不影响 data: URL 形态的渲染） */
  mimeType: string
  /** 图片载荷原样保留：`blob:sha256:<hash>` 引用 / 纯 base64 / 已是 data: URL。
   * 解析成可显示 URL 放在渲染层（blob 引用要经 asset protocol 映射本地文件）。 */
  data: string
}

export interface ChatMessage {
  id: string
  /** command = 本地斜杠命令输出（omp 侧不产生 agent 回合，逐条 command_output 帧） */
  role: 'user' | 'assistant' | 'system' | 'command'
  text: string
  thinking: string
  tools: ToolCallView[]
  /** 消息内嵌图片（用户随 prompt 发送的多模态图）。system/command 消息恒缺省，
   * 消费侧一律 `?? []`；实测会话文件里是 blob:sha256 引用 */
  images?: ChatMessageImage[]
  streaming: boolean
  stopReason?: string
  /** 回复提前停止（19.4.1+ 显式上报，旧版由 stopReason=aborted 兜底） */
  interrupted?: boolean
  /** omp 19.4.1+：思考内容块自报耗时（毫秒）；旧消息没有时不估算 */
  thinkingDurationMs?: number
  /** 消息时间（ms）：实时消息优先取帧内 timestamp、历史消息取帧内 timestamp（历史问题面板展示） */
  timestamp?: number
  /** 消息完成时刻（ms）：omp 在 message_end 用本地时钟打的 completedAt（中断/中止同样会打），
   *  实时路径缺帧时退回到达时刻。轮计时的结束证据优先用它，而不是 timestamp（那是请求开始时刻） */
  completedAt?: number
  /** role=command：触发该输出的斜杠命令行，如 `/fast on` */
  command?: string
  /** role=system 且来自扩展的 custom 消息：保留 customType 供渲染层区分
   *  （workflow-result / workflows 是 omp-dynamic-workflows 的运行结果与命令输出） */
  customType?: string
  /** 该条 assistant 消息的 token 消耗（帧内 usage；问题小结 = 轮内各条之和） */
  usage?: number
}

/**
 * 保留窗口外一轮对话的骨架摘要（消息流顶部「更早历史」索引行的数据源）。
 *
 * 长会话默认只把最近 HISTORY_RETAIN_MESSAGES 条留在内存；被裁掉的轮次
 * 折叠成一行「问了什么、量级多大」，内容本体不进内存——用户点名某一轮时
 * 再全量加载并按 timestamp 跳回（合成 id 在裁剪/全量两次加载间不稳定，
 * timestamp 同源于 omp 帧，才是可靠的匹配锚）。
 */
export interface HistoryTurnSummary {
  /** 该轮 user 提问（剥离模式指令、单行化、截断）；段首无 user 时为空串 */
  question: string
  /** 该轮首条消息时间（ms）：全量加载后按 角色+时间戳 定位跳转锚点 */
  timestamp?: number
  /** 轮内消息条数（user + assistant） */
  messageCount: number
  /** 轮内工具调用次数 */
  toolCount: number
  /** 轮耗时（ms）：末条带 completedAt 的 assistant 与轮起点的差；缺证据时 undefined */
  durationMs?: number
}

/**
 * 上下文占用分类（估算 token）：
 * 消息 / 系统工具 / MCP 工具 / 技能 / 系统提示词 / 其他（项目上下文）。
 * 非消息部分按 get_state 的 systemPrompt + dumpTools 内容估算，
 * 消息为「上下文已用 - 非消息」的差额，六项之和恒等于已用量。
 */
export interface ContextBreakdown {
  messages: number
  systemTools: number
  mcpTools: number
  skills: number
  systemPrompt: number
  other: number
}

/**
 * 已挂载到本会话的单个 MCP 工具（name 保留 `mcp__` 前缀原样）。
 *
 * 数据来源有两条，**互不替代**：
 * - `dumpTools`：只有 `rpc-ui` 等把自定义工具当 essential 挂到顶层的会话才有条目，
 *   此时能拿到工具定义，tokens 有意义；
 * - `systemPrompt` 的 MCP 工具清单：普通 `--mode rpc` 会话（hasUI=false）里 MCP 工具
 *   只出现在提示词的清单中，没有定义文本，tokens 记 0（这些字符已计入 systemPrompt
 *   分类，不能重复计）。清单形态随 omp 版本变：18.x 是 `## MCP Tool Routes` 里的
 *   `xd://mcp__…` 设备路由，19.x 是 `## MCP Tool Commands` / `## More commands` 里
 *   反引号包着的 `mcp__…`（见 MCP_DEVICE_REF / MCP_COMMAND_REF）。
 */
export interface McpMountedTool {
  name: string
  /** 工具定义的估算 token；路由推导出来的条目为 0（定义不在会话里） */
  tokens: number
  /**
   * 命名空间聚合条目（omp 19.8.2+ `mcp.namespaceThreshold`）：name 是合成的
   * `mcp__<server>`，这里是聚合进去的工具数；普通条目缺省。
   */
  toolCount?: number
}

/** 按服务器分组的已挂载工具（分组依赖配置里的服务器名，见 groupMcpTools） */
export interface McpServerTools {
  /** 服务器名（配置里的原始名，如 `chrome-devtools`；认不出时回落清洗后的前缀） */
  server: string
  /** 该服务器已挂载的工具名清单（mcp__ 前缀原样保留） */
  tools: string[]
  /** 该服务器已知工具定义的 token 合计（路由推导的条目贡献 0） */
  tokens: number
  /** 工具总数：普通条目每条算 1，命名空间条目按 toolCount 计 */
  toolCount: number
}

/** 服务器名清洗成 omp 工具名片段（mcp/tool-bridge.ts 的 sanitizeMCPToolNamePart） */
function mcpNamePart(name: string): string {
  return (
    name
      .toLowerCase()
      .replace(/[^a-z0-9_]+/g, '_')
      .replace(/_+/g, '_')
      .replace(/^_+|_+$/g, '') || 'server'
  )
}

/**
 * 按配置里的服务器名把已挂载工具分组。
 *
 * 为什么不能只靠「第一个下划线」猜：omp 建工具名时把服务器名清洗成
 * `[a-z0-9_]`（mcp/tool-bridge.ts 的 sanitizeMCPToolNamePart），`chrome-devtools`
 * 因此变成 `chrome_devtools`，工具名 `mcp__chrome_devtools_click` 按首个下划线切出来
 * 是 `chrome`——分组名与配置对不上，「配置了 N 个服务器、挂了几个」永远对不齐。
 * 因此优先按配置名的清洗形式做**最长前缀**匹配，认不出的（配置里没有的服务器）
 * 才回落到首个下划线前的段。
 */
export function groupMcpTools(mounted: readonly McpMountedTool[], configuredNames: readonly string[]): McpServerTools[] {
  const candidates = configuredNames
    .map((name) => ({
      name,
      key: `mcp__${mcpNamePart(name)}_`,
    }))
    // 长名优先：`chrome` 与 `chrome-devtools` 同时存在时不能把后者的工具抢走
    .sort((a, b) => b.key.length - a.key.length)
  const groups = new Map<string, McpServerTools>()
  for (const entry of mounted) {
    if (entry.toolCount !== undefined) {
      // 命名空间条目：name 形如 `mcp__<server>`，服务器名直接取后半段
      const raw = entry.name.slice('mcp__'.length)
      const server = configuredNames.find((name) => mcpNamePart(name) === raw) ?? raw
      const bucket = groups.get(server) ?? { server, tools: [], tokens: 0, toolCount: 0 }
      bucket.tools.push(entry.name)
      bucket.tokens += entry.tokens
      bucket.toolCount += entry.toolCount
      groups.set(server, bucket)
      continue
    }
    const hit = candidates.find((candidate) => entry.name.startsWith(candidate.key))
    const rest = entry.name.slice('mcp__'.length)
    const server = hit?.name ?? rest.substring(0, rest.indexOf('_') > 0 ? rest.indexOf('_') : rest.length)
    const bucket = groups.get(server) ?? { server, tools: [], tokens: 0, toolCount: 0 }
    bucket.tools.push(entry.name)
    bucket.tokens += entry.tokens
    bucket.toolCount += 1
    groups.set(server, bucket)
  }
  return [...groups.values()]
}

/**
 * 提示词里 `xd://mcp__<server>_<tool>` 形式的设备路由（omp 18.x 普通 RPC 会话的挂载面）。
 * 只配合 `matchAll` 使用：matchAll 内部克隆正则，不会踩到 /g 实例的 lastIndex 残留。
 */
export const MCP_DEVICE_REF = /xd:\/\/(mcp__[A-Za-z0-9_]+)/g

/**
 * 提示词里反引号包着的 `mcp__<server>_<tool>`（omp 19.x 的挂载面）。
 *
 * 19.x 去掉了 `xd://` 设备前缀，MCP 工具改写成 `## MCP Tool Commands` /
 * `## More commands` 下的命令清单项（`- "click" → \`mcp__chrome_devtools_click\` — …`）。
 * 只认反引号锚定的名字：清单末尾的占位符 `mcp__<server>__<tool>` 里 `<` 不是合法字符，
 * 因此不会被当成一台不存在的服务器。
 */
export const MCP_COMMAND_REF = /`(mcp__[A-Za-z0-9_]+)`/g

/**
 * 命名空间聚合的 MCP 服务器（omp 19.8.2+ `mcp.namespaceThreshold`，默认 12）。
 *
 * 超过阈值的服务器不再逐个列出工具，而是在 `## More commands (help on demand)` 下
 * 生成一行：`` - `mcp-<server>` — MCP server <servers>: <N> tools as subcommands in groups ... ``。
 * 实测 omp 19.8.11：`mcp-probe13` — MCP server probe13: 13 tools as subcommands in groups auth, cloud。
 * 只有这一行能证明该服务器已挂载，所以单独解析；groupMcpTools 把它归成一条 toolCount=N 的服务器。
 */
export const MCP_NAMESPACE_REF = /`mcp-([A-Za-z0-9][A-Za-z0-9_-]*)`\s+—\s+MCP server [^:\n]+:\s+(\d+) tools? as subcommands/g

/** 本会话累计 token 用量（get_session_stats） */
export interface AgentSessionTokens {
  input: number
  output: number
  reasoning: number
  cacheRead: number
  cacheWrite: number
  total: number
}

/** omp todo 任务状态（tools/todo.ts：pending | in_progress | completed | abandoned | blocked） */
export type TodoStatus = 'pending' | 'in_progress' | 'completed' | 'abandoned' | 'blocked'

export interface TodoItemView {
  content: string
  status: TodoStatus
  /** blocked 时的等待说明 */
  blocker?: string
}

export interface TodoPhaseView {
  name: string
  tasks: TodoItemView[]
}

export interface RuntimeToolView {
  name: string
  description: string
}

export interface AgentStatus {
  model: string
  thinkingLevel: string
  /**
   * 当前模型可选的思考档位（`get_state.thinkingLevels`，omp 19.x 起由引擎直接上报）。
   *
   * 顺序与内容都由 omp 决定（`off`、`auto` 在前，随后是模型自己的 efforts）。
   * 空数组 = 没拿到（极端异常）或模型不支持思考；选择器据此隐藏。
   */
  thinkingLevels: string[]
  streaming: boolean
  /** 引擎正在压缩上下文；压缩期间主回合可能暂时没有新帧，不按卡住恢复。 */
  compacting: boolean
  /** omp 19.4.10+：主回合边界正在等待顾问模型审查赶上，期间不按卡住恢复。 */
  advisorCatchup: boolean
  /** 正在等待的具名顾问列表（默认顾问不列名，此时为空数组）。 */
  advisorCatchupNames: string[]
  /** 本次等待顾问审查开始时刻（ms，0 = 未等待；供忙态与卡死恢复做存活上界）。 */
  advisorCatchupStartedAt: number
  /** 自动恢复状态；只驱动既有消息流占位，不另开面板。 */
  recoveryPhase: 'idle' | 'recovering' | 'failed'
  recoveryAttempt: number
  sessionId: string
  sessionName: string
  sessionFile: string
  contextTokens: number
  contextWindow: number
  contextPercent: number
  tokensPerSecond: number
  messageCount: number
  fastMode: boolean
  /**
   * 引擎上报的极速模式支持判定（get_state.fastModeSupported，omp 19.8.3+）。
   * undefined = 老版本未上报，界面回落到按模型族的启发式判定。
   */
  fastModeSupported?: boolean
  /**
   * 引擎上报的语音听写可用性（get_state.dictationAvailable，omp 19.8.3+）：
   * stt.enabled 已开且离线模式下听写模型角色就绪才算 true。
   * undefined = 老版本未上报，界面按「先引导启用」处理。
   */
  dictationAvailable?: boolean
  exited: boolean
  exitCode: number | null
  /** 上下文分类估算（token） */
  contextBreakdown: ContextBreakdown
  /**
   * 本会话已挂载的 MCP 工具（未分组；分组要点：服务器名清洗后可能含下划线，
   * 只能按配置里的原始名做最长前缀匹配，见 groupMcpTools）。
   *
   * 两条来源合并：`dumpTools` 里有定义的按定义估 token；提示词 `## MCP Tool Routes`
   * 里的 `xd://mcp__…` 路由补足普通 RPC 会话的挂载面（omp 18.x 在 hasUI=false 时把
   * MCP 工具降级成 xd 设备，dumpTools 里一条都没有）。「配置了启用项但这里为空」
   * 才是失败证据；有路由只代表已挂载，可能来自工具缓存。
   */
  mcpMounted: McpMountedTool[]
  /** 本会话注册的非 MCP 工具，来源 get_state.dumpTools；能力面板据此展示底层运行时能力 */
  runtimeTools: RuntimeToolView[]
  /** 本会话累计用量（get_session_stats 拉取，未拉到时为 0） */
  sessionTokens: AgentSessionTokens
  sessionToolCalls: number
  /** 缓存命中率（0-100）：cacheRead / (cacheRead + input) */
  cacheHitRate: number
  sessionStatsReady: boolean
  /** 最近一个回合是否以失败结束（stopReason=error / 扩展错误）：侧栏红点判定 */
  lastRunFailed: boolean
  /** 失败回合的错误码（omp errorStatus，缺省从 errorMessage 解析）：自动重试的匹配依据，0 = 未识别 */
  lastErrorStatus: number
  /** 扩展错误的错误码为 0，但临时故障文本判定只适用于模型请求 */
  lastErrorFromExtension: boolean
  /** 失败发生在哪个回合结束（客户端时钟 ms）：自动重试据此判定「这条失败是否已处理过」，0 = 未失败过 */
  lastFailureAt: number
  /**
   * 失败回合的错误原文（与 lastFailureAt 同批写入，只属于这一次失败）。
   * 自动重试的拦截规则按它做关键字/正则匹配 —— 不能用 state.lastError：那是个
   * 只在失败时写入、成功回合不清空的常驻字段，会把上一轮的旧文本当成这一轮的报文。
   */
  lastErrorText: string
  /** omp 侧排队消息数（用 steer/followUp 直发时由 omp 排队；本地队列见 omp-queue store） */
  queuedMessageCount: number
  /**
   * omp 自身队列的条目快照（get_state.queuedMessages）：
   * `{ steering: string[], followUp: string[], liveSteered: number }`（实测 18.12.1）。
   *
   * 与 `queuedMessageCount` 的分工：那个只给个数（顶栏「OMP 侧队列 n 条」），
   * 这个给内容——用户在 omp 侧排队的消息此前完全不可见，出现「本地队列 0 条、
   * OMP 侧却排了 3 条」时无从判断那些消息是什么、要不要等。
   *
   * 只读。omp 的原生队列操作（promote / remove_queued_message）按**消息文本**寻址，
   * 没有稳定 id，重名即误操作，因此这里不做编辑入口。
   */
  nativeQueue: { steering: string[]; followUp: string[]; liveSteered: number } | null
  /** omp 的三种队列模式（get_state） */
  steeringMode: string
  followUpMode: string
  interruptMode: string
  /**
   * 问题已发出、但还没有任何回应帧到达（assistant 的 message_* / agent_start 都没来）。
   * 这段空窗期界面上此前毫无提示（用户看到自己的提问下面一片空白，不知道任务在不在跑），
   * 由它驱动消息流末尾的「思考中」占位行。
   */
  awaitingResponse: boolean
  /**
   * 后台仍有活干：omp 侧的异步任务（async bash / task 子代理 / eval）或待投递的
   * 结果，会在完成时注入后续回合把会话唤醒。
   *
   * 这是「**会话没在动**」和「**会话做完了**」之间唯一的权威依据。缺了它，
   * 派完子代理干等十七分钟和进程卡死，在界面上长得一模一样（实测：等子代理
   * 17 分 31 秒，界面全程无任何提示）。
   *
   * 取自 omp 的 `get_state.hasPendingAsyncWork` / `session_settled.hasPendingAsyncWork` /
   * `prompt_result.sessionSettled` 三处，任一到达即以该值为准。
   * 第四处是 `agent_end.awaitingAsyncWork`（18.21.0+）：非终态结束时「只有外部工作
   * 能唤醒」的权威标记，同源同义但到得更早（回合一结束就有，不用等 session_settled）。
   */
  hasPendingAsyncWork: boolean
  /**
   * 账号用量限制阶段（get_state.usageLimit，18.6.3+）：wrap-up（收尾宽限）或
   * low_priority（低优先级），带重置时间。null = 不在限流阶段 / omp 版本未上报。
   * 这是「为什么我的回合在降速」的唯一权威来源；接状态条与侧栏提示。
   */
  usageLimit: OmpUsageLimit | null
  /** /slow 低优先级服务层（get_state，18.3.1+）：当前模型是否支持/已开启 */
  slowModeSupported: boolean
  slowModeEnabled: boolean
  /**
   * /slow 的生效范围（get_state.slowModeScope）：'global' = anthropic 账号级开关，
   * 'session' = flex 家族按会话切换；不支持时为空串。
   *
   * 这决定了文案：账号级开关会波及其它会话与终端里的 omp，按会话的只影响本会话。
   */
  slowModeScope: string
  /**
   * omp 引擎自身的自动压缩开关（get_state.autoCompactionEnabled）。
   *
   * 与桌面端的「空闲自动压缩」（useAutoCompact）是两回事：那个由 GUI 在会话空闲时
   * 主动下发 compact；这个由引擎在上下文触顶时自己压缩。两者独立，都要能单独关。
   */
  autoCompactionEnabled: boolean
  /**
   * 引擎正在等自动重试的**退避**（auto_retry_start → 退避到点）。
   *
   * 退避可达数十秒（受 retry.maxDelayMs 约束），期间会话既不在流式也不结束，
   * 用户想停只能靠 abort_retry —— 没有这个标记，界面就无从提供取消入口。
   * 退避结束（重试回合 agent_start）即转假：这段时间 abort_retry 已无效，
   * 取消入口必须跟着收起，否则留一个点了没反应的按钮。
   */
  retrying: boolean
  /**
   * 重试 saga 仍在进行（auto_retry_start → auto_retry_end / 回合终态）。
   *
   * 与 `retrying` 的分工：retrying 只覆盖退避那一段，而退避结束后重试请求
   * 真正在途的等待往往长得多（限流时上游几十秒到几分钟才回首个 token）。
   * 这段时间 `streaming` 虽为真，却可能长时间没有任何 message/tool 帧——界面
   * 此前既无占位也无计时，用户看到的就是「说好 1 秒后重试，然后卡死」
   * （实测报障）。> 0 即 saga 未结束，界面据此持续给出「正在重试（第 a/b 次）」。
   */
  retryAttempt: number
  /** 本次重试 saga 的次数上限（omp maxAttempts），0 = 未上报 */
  retryMaxAttempts: number
  /** 本次重试开始的客户端时刻（ms）：在途期显示「已等待 N 秒」，0 = 无重试 */
  retryStartedAt: number
  /**
   * 本轮重试回合是否已吐出可见产出（正文 / 思考 / 工具卡）。
   *
   * 占位只在「重试已发出、用户还什么都没看到」时有用；一旦有真实内容，
   * 消息本身就在走，再挂一个「正在重试」反而盖住产出。每轮 auto_retry_start
   * 复位，auto_retry_end 一并清掉。
   */
  retryProduced: boolean
  /**
   * 桌面层接管引擎重试：清单内错误码归桌面层独占，引擎随后的 auto_retry_start /
   * auto_retry_end（被中止）都不出文案、不占状态位。由 rpc-client 在失败的
   * message_end 之后按设置写入；auto_retry_end、agent_start 与 clearRetryState 清零。
   */
  retryTakeover: boolean
  /**
   * 自动重试退避的到期时刻（客户端时钟 ms）：0 = 当前没有在等重试。
   *
   * 退避窗口里 awaitingResponse 必为 false、引擎路径下 streaming 也常年不动，
   * 没有它界面就只剩一句静态系统行——首次退避只有 375~500ms，四舍五入成
   * 「0 秒后自动重试」，看起来像倒计时走完了却什么都没发生（用户实测误报卡死）。
   * 引擎路径（auto_retry_start 帧带 delayMs）与桌面端错误码重试（auto-retry.ts
   * 排定时器时）都写它，界面据此在消息流末尾渲染「正在重试」实时倒计时。
   */
  retryDeadline: number
}

/** 用量限制阶段（omp UsageLimitState，按 stage 判别） */
export type OmpUsageLimit =
  | { stage: 'wrap_up'; resetsAtSec?: number; extraUsage: boolean }
  | { stage: 'low_priority'; resetsAtSec: number; allowanceLeftPercent?: number }

/** get_state.usageLimit → 视图（stage 不认识时返回 null，避免误报限流） */
export function parseUsageLimit(raw: unknown): OmpUsageLimit | null {
  if (!isRecord(raw)) return null
  const stage = str(raw, 'stage')
  if (stage === 'wrap_up') {
    const resetsAt = num(raw, 'resetsAtSec')
    return {
      stage: 'wrap_up',
      resetsAtSec: resetsAt !== undefined && resetsAt > 0 ? resetsAt : undefined,
      extraUsage: bool(raw, 'extraUsage') === true,
    }
  }
  if (stage === 'low_priority') {
    const resetsAt = num(raw, 'resetsAtSec')
    if (resetsAt === undefined || resetsAt <= 0) return null
    const allowance = num(raw, 'allowanceLeftPercent')
    return {
      stage: 'low_priority',
      resetsAtSec: resetsAt,
      allowanceLeftPercent: allowance !== undefined && allowance >= 0 && allowance <= 100 ? allowance : undefined,
    }
  }
  return null
}

export interface TranscriptState {
  messages: ChatMessage[]
  /** 已执行的文件修改工具；独立于 messages，重开会话仍可恢复完整清单。 */
  fileChanges: ToolCallView[]
  /** 当前计划任务（get_state.todoPhases：AI 的多阶段任务清单） */
  todos: TodoPhaseView[]
  status: AgentStatus
  uiRequests: OmpUiRequest[]
  /** method 型 UI 请求（setWidget/setStatus/setTitle 等）：不入对话框，由客户端自动应答 */
  silentRequests: Array<{ id: string; method: string }>
  /**
   * 扩展经 `set_editor_text` 请求的输入框预填文本（omp 的 UI 子协议方法之一）。
   *
   * 解析层只存内容与时刻，不替宿主决定是否回填：后台会话也会发这条帧，
   * 直接改输入框会覆盖用户正在写的草稿。采纳由 ComposerBar 在「本会话且草稿为空」
   * 时进行。
   */
  editorPrefill: { text: string; at: number } | null
  /**
   * omp 扩展上报的状态卡（setStatus / setWidget）。
   * 此前这两个方法落在 `silentRequests` 里被直接回空确认丢弃，等于把插件的状态
   * 全部沉底；现在照常自动应答（omp 不等回复），但内容留一份给界面渲染。
   */
  extStatuses: ExtensionWidgetView[]
  extWidgets: ExtensionWidgetLinesView[]
  /** 本会话可用的斜杠命令（available_commands_update / get_available_commands） */
  commands: OmpSlashCommand[]
  models: OmpModelInfo[]
  defaultModelId: string
  /** 会话内子智能体快照（get_subagents / subagent_lifecycle / subagent_progress 归并） */
  subagents: SubagentView[]
  /** 最近一次下发的消息原文（斜杠命令输出标注来源） */
  lastPrompt: string
  /**
   * 内部斜杠命令（桌面端代替用户下发的维护命令，如 `/mcp reload`）。
   *
   * 这类命令的 `command_output` 不进转录：消息流里不该出现用户没输入过的命令
   * 和它的英文回显，结果由宿主的 toast 呈现。下一次 `prompt()` 会重置此标记。
   */
  silentCommand: boolean
  lastError: string
  /** 最近一次收到 omp 事件帧的时间戳（空闲自动压缩的活跃判定；0 = 尚无活动） */
  lastFrameAt: number
  /**
   * 保留窗口外被裁掉的历史轮次骨架（trimOldestTurns 折叠登记，loadHistory 开跑时清零）。
   * 只有小体量摘要，内容本体不进内存——这是「看得见更早聊了什么」与「reactive
   * 数组内存可控」的折中。全量加载（retainAll）不产生裁剪，此数组自然为空。
   */
  historyTurns: HistoryTurnSummary[]
  /**
   * 侧问（btw）记录：`btw_record` 全量覆盖 + `btw_delta` 追加。
   *
   * 与主转录彻底分离——btw 的回答不进 messages，也不会成为模型的上下文；
   * 这是 omp 侧就有的隔离，我们只是把它的记录镜像到 UI。
   */
  btw: BtwRecordView[]
  /** 目标模式（get_state.goal / goal_updated）：null = 本会话没有目标 */
  goal: OmpGoalState | null
  /** 循环模式（get_state.loop / loop_updated，19.8.7+）：null = 未开启 */
  loop: OmpLoopState | null
  /**
   * 会话内后台工作流（pi-dynamic-workflows 插件）的运行进度。
   * 由 get_entries 的 custom entry 归并而来（见 workflow-progress.ts），
   * 不进 messages；界面用它渲染进度卡、任务面板与运行状态。
   */
  workflowRuns: WorkflowRunProgress[]
}

/** shell 类工具名：dev-squad 等技能经 `bash` 跑 `workflow --script …` 启动后台工作流 */
const SHELL_TOOL_NAMES: Record<string, true> = { bash: true, shell: true, sh: true, powershell: true, cmd: true }

/**
 * shell 命令行里是否在调 `workflow` CLI。只看命令段开头的可执行名（可带路径/环境变量前缀），
 * 避免把 `git commit -m "workflow --…"` 这类正文误判成工作流调用而白拉一次全量条目。
 */
function shellInvokesWorkflowCli(argsText: string): boolean {
  let command = argsText
  try {
    const parsed: unknown = JSON.parse(argsText)
    if (isRecord(parsed) && typeof parsed.command === 'string') command = parsed.command
  } catch {
    // 参数文本截断或非 JSON：退回原文匹配
  }
  return /(?:^|&&|\|\||[;|(\n])\s*(?:[A-Za-z_]\w*=\S*\s+)*(?:[^\s&|;()]*[\\/])?workflow(?:\.exe)?\s+--/i.test(command)
}

/**
 * 会话里是否出现过工作流调用迹象：首次全量拉 get_entries 的门槛。
 * 普通会话没有工作流却每次全量拉条目开销大（长会话可达数 MB），
 * 只在工具卡里看到 workflow / eval 调 workflow / shell 命令行跑 workflow CLI 时才拉。
 */
export function hasWorkflowTrace(messages: readonly ChatMessage[]): boolean {
  return messages.some((message) =>
    (message.tools ?? []).some((tool) => {
      const name = (tool.name ?? '').toLowerCase()
      if (name.includes('workflow')) return true
      const argsText = tool.argsText ?? ''
      if (name === 'eval') return /workflow/i.test(argsText)
      return SHELL_TOOL_NAMES[name] === true && shellInvokesWorkflowCli(argsText)
    }),
  )
}

export function createTranscriptState(): TranscriptState {
  return {
    messages: [],
    fileChanges: [],
    todos: [],
    status: {
      model: '',
      thinkingLevel: '',
      thinkingLevels: [],
      streaming: false,
      compacting: false,
      advisorCatchup: false,
      advisorCatchupNames: [],
      advisorCatchupStartedAt: 0,
      recoveryPhase: 'idle',
      recoveryAttempt: 0,
      sessionId: '',
      sessionName: '',
      sessionFile: '',
      contextTokens: 0,
      contextWindow: 0,
      contextPercent: 0,
      tokensPerSecond: 0,
      messageCount: 0,
      fastMode: false,
      exited: false,
      exitCode: null,
      contextBreakdown: {
        messages: 0,
        systemTools: 0,
        mcpTools: 0,
        skills: 0,
        systemPrompt: 0,
        other: 0,
      },
      mcpMounted: [],
      runtimeTools: [],
      sessionTokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      sessionToolCalls: 0,
      cacheHitRate: 0,
      sessionStatsReady: false,
      lastRunFailed: false,
      lastErrorStatus: 0,
      lastErrorFromExtension: false,
      lastFailureAt: 0,
      lastErrorText: '',
      queuedMessageCount: 0,
      nativeQueue: null,
      steeringMode: '',
      followUpMode: '',
      interruptMode: '',
      awaitingResponse: false,
      hasPendingAsyncWork: false,
      usageLimit: null,
      slowModeSupported: false,
      slowModeEnabled: false,
      slowModeScope: '',
      autoCompactionEnabled: true,
      retrying: false,
      retryAttempt: 0,
      retryMaxAttempts: 0,
      retryStartedAt: 0,
      retryProduced: false,
      retryTakeover: false,
      retryDeadline: 0,
    },
    uiRequests: [],
    silentRequests: [],
    editorPrefill: null,
    extStatuses: [],
    extWidgets: [],
    commands: [],
    models: [],
    defaultModelId: '',
    subagents: [],
    lastPrompt: '',
    silentCommand: false,
    lastError: '',
    lastFrameAt: 0,
    historyTurns: [],
    btw: [],
    goal: null,
    loop: null,
    workflowRuns: [],
  }
}

/**
 * 免交互的 method 型请求：宿主直接回空确认即可。
 *
 * - setWidget / setStatus / setTitle / setApproval：纯状态上报，omp 不等回复。
 * - set_editor_text：把一段文本塞进编辑框。**必须静默**——它不在 UI_KINDS 里，
 *   落进去会被当成未知请求弹一个没有语义的对话框，把扩展的「预填提示词」
 *   功能变成骚扰。
 * - cancel：取消另一个挂起的 UI 请求（带 targetId）。同样必须静默：它不是
 *   「有话要问用户」，是请求之间的取消信号，弹窗会造成死等。
 *
 * 静态字面量表用 Record（键是编译期已知的 method 名，无运行时增删）。
 */
const SILENT_UI_METHODS: Record<string, true> = {
  setWidget: true,
  setStatus: true,
  setTitle: true,
  setApproval: true,
  set_editor_text: true,
  cancel: true,
}

/** 响应帧兼容两代字段名：文档 ok+payload，实测 v18 可能是 success+data */
export function responseOutcome(frame: RawFrame): { ok: boolean; payload: Record<string, unknown> } {
  const okFlag = typeof frame.success === 'boolean' ? frame.success : frame.ok === true
  const rawPayload = frame.data ?? frame.payload
  return {
    ok: okFlag,
    payload: rawPayload && typeof rawPayload === 'object' && !Array.isArray(rawPayload) ? (rawPayload as Record<string, unknown>) : {},
  }
}

/* ---------- 宽松字段读取工具 ---------- */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function field(record: RawFrame, key: string): unknown {
  return record[key]
}

function sub(record: RawFrame, key: string): Record<string, unknown> | null {
  const value = field(record, key)
  return isRecord(value) ? value : null
}

/** usage 对象 → token 总数：优先 total，缺则按分量求和；无有效值返回 null */
function usageTotalOf(usage: Record<string, unknown> | null): number | null {
  if (!usage) return null
  const total = num(usage, 'total')
  if (typeof total === 'number' && total > 0) return total
  const input = num(usage, 'input') ?? 0
  const output = num(usage, 'output') ?? 0
  const cacheRead = num(usage, 'cacheRead', 'cache_read') ?? 0
  const cacheWrite = num(usage, 'cacheWrite', 'cache_write') ?? 0
  const sum = input + output + cacheRead + cacheWrite
  return sum > 0 ? sum : null
}

export function str(record: RawFrame, ...keys: string[]): string {
  for (const key of keys) {
    const value = field(record, key)
    if (typeof value === 'string') return value
    if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  }
  return ''
}

function num(record: RawFrame, ...keys: string[]): number | undefined {
  for (const key of keys) {
    const value = field(record, key)
    if (typeof value === 'number' && Number.isFinite(value)) return value
  }
  return undefined
}

export function bool(record: RawFrame, ...keys: string[]): boolean | undefined {
  for (const key of keys) {
    const value = field(record, key)
    if (typeof value === 'boolean') return value
  }
  return undefined
}

export function list(record: RawFrame, key: string): unknown[] | null {
  const value = field(record, key)
  return Array.isArray(value) ? value : null
}

/** 帧内字符串数组 → `string[]`，全非字符串或空数组时返回 undefined */
export function stringsOf(raw: unknown[] | null): string[] | undefined {
  const items = (raw ?? []).filter((item): item is string => typeof item === 'string' && item.length > 0)
  return items.length ? items : undefined
}

function modelLabel(value: unknown): string {
  if (typeof value === 'string') return value
  if (isRecord(value)) return str(value, 'id', 'name', 'model')
  return ''
}

/**
 * get_state.model / model_changed.model 既可能是字符串，也可能是 `{id, provider, …}` 对象。
 * 归一成 `provider/id` 选择器：同一模型 id 常被多个供应商提供（官网 / 网关 / 编码套餐），
 * 只保留裸 id 会让选择器无法区分，也会让 set_model 缺 provider 而失败。
 * 没有 provider 时退回裸 id（历史测试与降级路径）。
 */
function modelSelector(value: unknown): string {
  const label = modelLabel(value)
  if (!label || !isRecord(value)) return label
  const provider = str(value, 'provider')
  if (!provider || label.includes('/')) return label
  return `${provider}/${label}`
}

/**
 * 模型标识写入：只在「信息不更差」时覆盖，避免同一模型在两个来源间来回跳。
 *
 * 两个来源的字段完整度不同，且到达顺序不固定：
 * - `get_state` / `model_changed` 带 provider（权威，形如 `wu-gateway/glm-5.3-flash`）；
 * - `message_*` 帧的 `message.model` 是**该条消息**的模型（描述过去），只做冷启动
 *   播种（调用方已判空），不再参与覆盖。
 *
 * 若直接赋值，一次「消息帧 → get_state」交替就会让选择器显示名在
 * `provider/id` 与裸 id 之间闪烁。这里按以下规则取舍：
 * - 新值带 provider（含 `/`）→ 一律采纳（信息更全，或确实是换了模型）；
 * - 新值是裸 id → 仅当它与当前值指向**不同**模型时才采纳；同一模型（当前值的
 *   末段与之相同）则保留带 provider 的写法。
 */
function assignModel(status: AgentStatus, next: string): void {
  if (!next) return
  const current = status.model
  if (!current) {
    status.model = next
    return
  }
  if (next.includes('/')) {
    status.model = next
    return
  }
  const currentBare = current.includes('/') ? current.slice(current.indexOf('/') + 1) : current
  if (currentBare !== next) status.model = next
}

/* ---------- 消息定位与内容解析 ---------- */

function findMessage(state: TranscriptState, id: string): ChatMessage | undefined {
  if (!id) return undefined
  return state.messages.find((message) => message.id === id)
}

function ensureMessage(state: TranscriptState, id: string, role: 'user' | 'assistant' | 'system'): ChatMessage {
  const existing = findMessage(state, id)
  if (existing) return existing
  const created: ChatMessage = { id, role, text: '', thinking: '', tools: [], images: [], streaming: true, timestamp: Date.now() }
  state.messages.push(created)
  return created
}

function lastAssistant(state: TranscriptState): ChatMessage | undefined {
  for (let index = state.messages.length - 1; index >= 0; index -= 1) {
    const message = state.messages[index]
    if (message.role === 'assistant') return message
  }
  return undefined
}

/** content 部件（text/thinking/toolCall）→ 消息字段 */
function applyContentParts(message: ChatMessage, parts: unknown[]): void {
  for (const part of parts) {
    if (!isRecord(part)) continue
    const type = str(part, 'type')
    if (type === 'text') {
      message.text = clampMessageText(message.text + str(part, 'text', 'content'))
    } else if (type === 'thinking') {
      message.thinking = clampMessageText(message.thinking + str(part, 'thinking', 'text', 'content'))
      const duration = num(part, 'duration')
      if (duration !== undefined && Number.isFinite(duration) && duration >= 0) {
        message.thinkingDurationMs = (message.thinkingDurationMs ?? 0) + duration
      }
    } else if (type === 'toolCall' || type === 'tool_call' || type === 'toolcall') {
      const tool = upsertTool(message.tools, str(part, 'id'), str(part, 'name') || 'tool')
      tool.argsText = stringifyArgs(field(part, 'arguments') ?? field(part, 'args'))
      tool.status = 'success'
      // 起始锚点延后到调用方给 message 打上 timestamp 之后再补（见
      // mergeHistoryPage 的 backfillToolAnchors）：那时才知道这条消息的历史时刻，
      // 提前用 now 会让「已运行时长」从恢复那一刻算起而非消息真实时间。
    } else if (type === 'toolResult' || type === 'tool_result') {
      const tool = message.tools.find((item) => item.id === str(part, 'id')) ?? message.tools.find((item) => item.id === str(part, 'toolCallId'))
      if (tool) {
        tool.output = clampToolText(tool.output + (toolResultText(field(part, 'content')) || toolResultText(field(part, 'output'))))
        tool.status = str(part, 'status') === 'error' ? 'error' : 'success'
      }
    } else if (type === 'image') {
      ;(message.images ??= []).push(...imagesOfParts([part]))
    }
  }
}

/**
 * 抽取 content 部件里的图片。实测 v18 会话文件的形态：
 * {"type":"image","mimeType":"image/png","data":"blob:sha256:<hash>"} ——
 * omp 把二进制落在 ~/.omp/agent/blobs/<hash>，消息里只存引用；
 * base64 / data: URL 形态也兼容。解析成可显示 URL 放在渲染层
 * （blob 引用要经 asset protocol 映射本地文件）。
 */
function imagesOfParts(parts: unknown[]): ChatMessageImage[] {
  const images: ChatMessageImage[] = []
  for (const part of parts) {
    if (!isRecord(part)) continue
    if (str(part, 'type') !== 'image') continue
    const data = str(part, 'data', 'url', 'src')
    if (!data) continue
    if (data.length > IMAGE_DATA_MAX_CHARS) {
      // 超上限的载荷直接丢弃：base64 截断后解不出图，留着只会得到一张坏图
      // 还白占堆。留日志是为了「图怎么没出来」有据可查。
      logWarn('transcript', '图片载荷超上限，已丢弃', { chars: data.length })
      continue
    }
    images.push({ mimeType: str(part, 'mimeType', 'mime', 'mediaType') || 'image/png', data })
  }
  return images
}

function stringifyArgs(value: unknown): string {
  if (typeof value === 'string') return clampToolText(value)
  if (value === undefined || value === null) return ''
  try {
    return clampToolText(JSON.stringify(value, null, 2))
  } catch {
    return clampToolText(String(value))
  }
}

/**
 * 工具结果里的图片部分（content: [{type:'image', ...}]）。
 * 与 imagesOfParts 同解析规则，但入口是工具结果的任意形态（数组 / {content:[...]} / 裸对象）。
 * 非图片部分不在这里处理——文本仍由 contentText 走 output 通道。
 */
function toolResultImages(value: unknown): ChatMessageImage[] {
  if (Array.isArray(value)) return imagesOfParts(value)
  if (isRecord(value)) {
    const content = value.content
    if (Array.isArray(content)) return imagesOfParts(content)
    // 结果本身就是一个 image 部分（少见但合法）
    if (str(value, 'type') === 'image') return imagesOfParts([value])
  }
  return []
}

/** 工具结果/增量的文本：{content:[{type:'text',text}]} → 拼接文本；字符串原样 */
function contentText(value: unknown): string {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) {
    return value
      .map((part) => {
        if (typeof part === 'string') return part
        if (!isRecord(part)) return ''
        return str(part, 'text', 'content')
      })
      .join('')
  }
  if (isRecord(value)) return contentText(value.content)
  return ''
}

/**
 * 工具结果统一取可读文本：优先 content 文本块，非文本结构保留为原始 JSON。
 *
 * **带 `content` 数组的结果包封不参与 JSON 兜底**：background 命令的
 * tool_execution_update 文本就是空串，`details` 里却是 shell trace 等引擎内部结构，
 * stringify 后用户看到几 KB 的 `{"content":[…],"details":{"trace":…}}`（2026-11-27
 * 实测：缓存里的工具输出整段包封还重复出现两次）。没有文本就返回空串。
 */
export function toolResultText(value: unknown): string {
  const text = contentText(value)
  if (text) return text
  if (isRecord(value) && Array.isArray(value.content)) return ''
  // 纯图片结果不 stringify：整个结构里只有 base64 图片数据，JSON 化后整段进 output，
  // 再经 RPC → Rust → Tauri IPC 到渲染层、常驻 state.messages，并被 save_transcript_output
  // 落一份磁盘文件——而用户要看的是图片本身（已由 toolResultImages 走缩略图通道）。
  if (toolResultImages(value).length > 0) return ''
  return stringifyArgs(value)
}

function upsertTool(tools: ToolCallView[], id: string, name: string): ToolCallView {
  const existing = tools.find((tool) => tool.id === id)
  if (existing) return existing
  const created: ToolCallView = { id, name, argsText: '', output: '', status: 'running' }
  tools.push(created)
  return created
}

/**
 * `tool_execution_end.result.details` → 裁剪说明；没有裁剪信息返回 null。
 *
 * omp 的两处落点（18.16 实测）：
 * - `meta.truncation`：中间省略（保留首尾）与单侧截断，带
 *   `{direction, truncatedBy, totalLines, outputLines, elidedLines, elidedBytes}`；
 * - `meta.limits.columnTruncated`：行宽超过 `maxColumn` 被按列裁掉，带
 *   `{maxColumn, unit, lines?: {first, last}}`。**行数不在这个子对象里**——omp 的
 *   summary 把 `columnTruncatedLines` 与 `columnMax` 并列在顶层，而
 *   `truncationFromSummary` 只把后两组键搬进 limits，行数留在 summary 顶层，
 *   因此这里两处都试（`details.columnTruncatedLines` 优先）。
 *
 * **判据是「键在」而非 `truncated: true`**：omp 这个摘要对象本身就不带 `truncated`
 * 字段（cli.js `truncationFromSummary` 只写 direction/truncatedBy/totalLines/…），
 * 加那道门禁会把真实形态全滤掉。老版本 omp 两者都不发，返回 null 即不渲染提示。
 *
 * 两处同时存在时都保留——「省略了 7709 行」与「另有 3 行超宽被裁」是两件独立的事，
 * 合成一条会让用户漏掉其中一半。
 */
export function parseToolTruncation(details: unknown): ToolOutputTruncation | null {
  if (!isRecord(details)) return null
  const meta = details.meta
  if (!isRecord(meta)) return null
  const truncation: ToolOutputTruncation = {}
  const t = meta.truncation
  if (isRecord(t)) {
    truncation.direction = str(t, 'direction') || undefined
    truncation.truncatedBy = str(t, 'truncatedBy') || undefined
    truncation.totalLines = num(t, 'totalLines')
    truncation.outputLines = num(t, 'outputLines')
    truncation.elidedLines = num(t, 'elidedLines')
    truncation.elidedBytes = num(t, 'elidedBytes')
  }
  const limits = meta.limits
  const column = isRecord(limits) ? limits.columnTruncated : undefined
  if (isRecord(column)) {
    truncation.columnMax = num(column, 'maxColumn')
    truncation.columnTruncatedLines = num(details, 'columnTruncatedLines') ?? num(column, 'columnTruncatedLines')
    const range = column.lines
    if (isRecord(range)) {
      truncation.columnTruncatedRange = {
        first: num(range, 'first'),
        last: num(range, 'last'),
      }
    }
  }
  const minimized = meta.minimized
  if (isRecord(minimized)) {
    truncation.minimized = {
      filter: str(minimized, 'filter') || undefined,
      inputBytes: num(minimized, 'inputBytes'),
      outputBytes: num(minimized, 'outputBytes'),
    }
  }
  return Object.keys(truncation).length ? truncation : null
}


/* ---------- extension 的 setStatus / setWidget ----------
 *
 * omp 扩展通过 ctx.ui.setStatus / ctx.ui.setWidget 上报自己的状态，帧形态是
 * `extension_ui_request` + method 名。此前它们落进 SILENT_UI_METHODS 被直接回空确认丢弃——
 * 于是插件装得再多，用户也从界面看不到它到底在干什么。
 *
 * 上界与清洗口径对齐 apoc/omp-desktop 的实测（它们在两侧各实现一遍，见
 * docs/architecture/extension-widgets.md）：每类 32 个 key、key 长 200 UTF-8 字节、
 * 每个 widget 50 行、行内 500 字符。
 *
 * ⚠️ 已知缺口：Rust 侧没有副本。后台 tab 的帧在事件 journal 溢出（256 行 / 8MiB）
 * 之后会在激活时被丢弃，而 omp 没有查询当前 widget 的命令——那种情况下卡片会缺项。
 * 要补齐得在 Rust 的 stdout reader 里维护 ExtUiState 副本，属独立一轮工作。
 */

/** 清洗后单行文本的字符上限（含省略号） */
export const EXT_WIDGET_LINE_MAX = 500
/** 每个 widget 的行数上限，超出的计入 more */
export const EXT_WIDGET_LINES_MAX = 50
/** 每类（statuses / widgets）的 key 数量上限 */
export const EXT_WIDGET_KEYS_MAX = 32
/** key 的 UTF-8 字节上限，超长直接忽略该次上报 */
export const EXT_WIDGET_KEY_BYTES_MAX = 200

export interface ExtensionWidgetView {
  key: string
  /** setStatus 的单行文本 */
  text: string
}

export interface ExtensionWidgetLinesView {
  key: string
  lines: string[]
  /** 被行数上限截掉的行数 */
  more: number
}

/**
 * 剥掉控制序列与 ANSI 转义，只留可读文本。
 *
 * 实测（apoc 版对 18.x 取证）：`ctx.ui.theme.fg` 无论有没有 TTY 都会发 truecolor /
 * 256 色 SGR + `ESC[39m`，OSC 8 超链接把整条 URL 塞进序列里。直接渲染就是一屏乱码，
 * 而 URL 可能很长——正则必须能吞掉「ESC 到终结符为止」的一整段，而不是逐字符匹配。
 *
 * 保留 \t 与 \n（多行 widget 要靠换行分行），其余 C0/C1 控制字符一律丢弃。
 */
export function stripExtensionAnsi(raw: string): string {
  return raw
    // OSC（ESC ] … BEL / ESC \ ）：超链接与其它的字符串型序列
    .replace(/\x1b\][\s\S]*?(?:\x07|\x1b\\)/g, '')
    // CSI（ESC [ … 末字节 @-~）：SGR 颜色、光标操作等
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    // 两字符转义：ESC + 中间字节(0x20-0x2F) + 终结字节(0x30-0x7E)，如 ESC ( B 选字符集。
    // 中间字节这段不能漏——ESC ( B 的 '(' 是 0x28，不在 0x40-0x5F 那个区间里。
    .replace(/\x1b[\x20-\x2f]*[\x30-\x7e]/g, '')
    // 落单的 ESC
    .replace(/\x1b/g, '')
    // C0（保留 \t \n \r）与 C1 控制字符
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g, '')
    .trim()
}

/** 按字符（不是字节）截断，超长补省略号——避免半个代理对 */
export function clipExtensionText(text: string, max = EXT_WIDGET_LINE_MAX): string {
  if (text.length <= max) return text
  return `${text.slice(0, Math.max(0, max - 1))}…`
}

/** UTF-8 字节长度（key 的上界按字节算，与上游口径一致） */
function utf8Bytes(text: string): number {
  return new TextEncoder().encode(text).length
}

/**
 * 按 key 覆盖式写入：首次出现的位置保留（卡片不会在界面上跳来跳去）。
 * 与 omp TUI 的做法不同——TUI 按 key 排序且被替换的 widget 会挪到末尾，
 * 桌面端保留原位更符合「同一个插件的状态一直挂在同一个地方」的直觉。
 */
function upsertExtEntry<T extends { key: string }>(entries: T[], entry: T): void {
  const index = entries.findIndex((item) => item.key === entry.key)
  if (index >= 0) entries.splice(index, 1, entry)
  else if (entries.length < EXT_WIDGET_KEYS_MAX) entries.push(entry)
}

/**
 * setStatus 帧 → 状态卡。`statusText` 缺失即删除该 key
 * （omp 靠 undefined 让 JSON.stringify 整个丢掉该字段，与删除同义）。
 */
function applyExtStatus(state: TranscriptState, frame: RawFrame): void {
  const key = str(frame, 'statusKey', 'widgetKey', 'key')
  if (!key || utf8Bytes(key) > EXT_WIDGET_KEY_BYTES_MAX) return
  const rawText = frame.statusText
  const text = typeof rawText === 'string' ? clipExtensionText(stripExtensionAnsi(rawText)) : ''
  if (!text) {
    const index = state.extStatuses.findIndex((item) => item.key === key)
    if (index >= 0) state.extStatuses.splice(index, 1)
    return
  }
  upsertExtEntry(state.extStatuses, { key, text })
}

/**
 * setWidget 帧 → 多行卡片。`widgetLines` 非数组即删除该 key；
 * 非字符串行直接跳过（与上游同口径），行数超限计入 more 而不静默丢弃。
 */
function applyExtWidget(state: TranscriptState, frame: RawFrame): void {
  const key = str(frame, 'widgetKey', 'statusKey', 'key')
  if (!key || utf8Bytes(key) > EXT_WIDGET_KEY_BYTES_MAX) return
  const rawLines = frame.widgetLines
  const index = state.extWidgets.findIndex((item) => item.key === key)
  if (!Array.isArray(rawLines)) {
    if (index >= 0) state.extWidgets.splice(index, 1)
    return
  }
  const lines: string[] = []
  let more = 0
  for (const line of rawLines) {
    if (typeof line !== 'string') continue
    const cleaned = clipExtensionText(stripExtensionAnsi(line))
    if (!cleaned) continue
    if (lines.length >= EXT_WIDGET_LINES_MAX) more += 1
    else lines.push(cleaned)
  }
  if (lines.length === 0) {
    if (index >= 0) state.extWidgets.splice(index, 1)
    return
  }
  upsertExtEntry(state.extWidgets, { key, lines, more })
}
/**
 * set_editor_text 帧 → 宿主可采纳的编辑框预填文本。
 *
 * 与 setStatus / setWidget 同款分工：解析层只清洗并存进状态，**不碰输入框**——
 * 后台会话随时可能发这条帧（用户已经切到别的会话），无脑回填会覆盖别人正在写的
 * 草稿。采纳与否、是否只对当前会话生效，都由 ComposerBar 判断。
 */
function applyEditorText(state: TranscriptState, frame: RawFrame): void {
  const raw = frame.text
  if (typeof raw !== 'string' || !raw.trim()) return
  state.editorPrefill = {
    text: clipExtensionText(stripExtensionAnsi(raw)),
    at: Date.now(),
  }
}
/* ---------- extension_ui_request ---------- */

const UI_KINDS = ['select', 'confirm', 'input', 'editor', 'notify', 'open_url', 'ask', 'form'] as const

/* ---------- form（omp 19.1.0+ 的 ask 工具载荷） ----------
 *
 * 帧形态（dist/cli.js 的 Rpl，协议 schema FormUiRequest）：
 * `{ type:'extension_ui_request', id, method:'form', html, timeout? }`，
 * 没有 title/message/options——全部语义都在模型写的 `<form>` 里。宿主应答
 * `extension_ui_response { id, data }`，data 以控件 name 为键。
 *
 * 解析对齐 omp 侧 uH/Zts 的语义（choice/text 两类、checked 即推荐答案、
 * hidden 不上屏但 omp 会用默认值兜），但刻意不做完整复刻：omp 的表单模型
 * 还带 sections/tables/images，宿主只渲染控件与文字说明，其余忽略。
 */

/** 解析容忍的表单上限：omp 侧 64MiB 帧上限，但渲染侧几十 KB 已是极限 */
const FORM_HTML_MAX = 512 * 1024
/** 表单插图的 src 上限：正常 URL / data URI 远小于此，超长视为畸形 */
const FORM_MEDIA_SRC_MAX = 4096
/** 内联 SVG 的 HTML 上限：超过就当没这张图，避免一份畸形节点撑爆弹窗 */
const FORM_MEDIA_SVG_MAX = 64 * 1024

/** label/legend 文本压平成一行 */
function flattenLabel(el: Element): string {
  return (el.textContent ?? '').replace(/\s+/g, ' ').trim()
}

/** name 兜底展示名：branch_on_open → branch on open（omp #w 同款） */
function fallbackLabel(name: string): string {
  return name.replace(/[_-]+/g, ' ').trim()
}

/** booldeck 卡片正文里的块级标签：前后各加一个换行（纯文本卡片也保留段落感） */
const DECK_BLOCK_TAGS: Record<string, true> = {
  p: true, div: true, section: true, article: true, ul: true, ol: true, li: true,
  table: true, tr: true, blockquote: true, pre: true, h1: true, h2: true, h3: true,
  h4: true, h5: true, h6: true, summary: true, details: true, hr: true,
}

/** input[type] 里不构成表单控件的白名单（对齐 omp 的 Q5c 忽略表） */
const NON_FIELD_INPUT_TYPES: Record<string, true> = {
  button: true,
  submit: true,
  reset: true,
  image: true,
  file: true,
  color: true,
  date: true,
  time: true,
  'datetime-local': true,
  month: true,
  week: true,
  password: true,
}

/**
 * 解析一段 `<form>` HTML 为分区字段模型。
 *
 * 规则（宽容优先——模型生成的 HTML 不可控，任何畸形都只丢该控件，不抛）：
 * - 控件 = input（radio/checkbox/text/number…）/ select / textarea；无 name 的丢弃
 * - 同名 radio/checkbox 合并为一个 choice 字段（与 omp 的同组合并一致）
 * - 控件的展示名取「包住它的 label 文字」；label 缺失用 name 兜底
 * - fieldset legend 作为分区标题；顶层控件归入无标题分区
 * - `<img>` / `<svg>` 作为分区插图收集（omp 的 ask 表单支持图片与内联图）
 * - checked/selected/value 即模型的推荐答案（提交前的初值）
 * - DOMParser 不可用（非渲染环境）时返回空分区，调用方按降级处理
 */
export function parseFormHtml(html: string): OmpFormSection[] {
  return parseFormPayload(html).sections
}

/**
 * 解析表单 HTML：普通控件 → 分区字段（`sections`）；`<booldeck>` → 卡片
 * （`deck`，omp 19.7+ 的快速确认形态，与控件互斥）。空 html / 超限 / 无
 * DOM 环境返回空，由调用方按降级处理。
 */
export function parseFormPayload(html: string): { sections: OmpFormSection[]; deck?: OmpFormDeck } {
  const empty: { sections: OmpFormSection[]; deck?: OmpFormDeck } = { sections: [] }
  if (!html.trim() || html.length > FORM_HTML_MAX || typeof DOMParser === 'undefined') return empty
  let doc: Document
  try {
    doc = new DOMParser().parseFromString(html, 'text/html')
  } catch {
    return empty
  }
  const root = doc.querySelector('form') ?? doc.body
  if (!root) return empty

  const sections: OmpFormSection[] = []
  const deckCards: OmpFormDeckCard[] = []
  const fieldsByName = new Map<string, OmpFormField>()
  /** select 控件来源的字段：omp 的 Other 只加在 radio/checkbox 组上，select 不支持 */
  const selectBacked = new WeakSet<OmpFormField>()
  let current: OmpFormSection = { title: '', fields: [], media: [] }
  const openSection = (title: string): void => {
    if (current.fields.length === 0 && current.media.length === 0 && !current.title) {
      current.title = title
      return
    }
    current = { title, fields: [], media: [] }
    sections.push(current)
  }
  sections.push(current)

  /** 找控件的正主 label：祖先链上最近的 <label>（含 input 的文字） */
  const labelOf = (el: Element): string => {
    for (let node = el.parentElement; node && node !== root.parentElement; node = node.parentElement) {
      if (node.localName === 'label') {
        // textContent 只取文本节点：内嵌 input 的 value 属性不会混进 label 文字
        return flattenLabel(node)
      }
      if (node.localName === 'fieldset' || node.localName === 'form') break
    }
    return ''
  }

  const registerField = (field: OmpFormField): void => {
    const existing = fieldsByName.get(field.name)
    // 同名 radio/checkbox：并入既有 choice（html 的同组写法是多个同 name 的 input）
    if (existing && existing.kind === 'choice' && field.kind === 'choice' && existing.multi === field.multi) {
      existing.options.push(...field.options)
      existing.required ||= field.required
      if (!existing.label) existing.label = field.label
      return
    }
    fieldsByName.set(field.name, field)
    current.fields.push(field)
  }

  const controlOf = (el: Element): OmpFormField | null => {
    const name = el.getAttribute('name') ?? ''
    const required = el.hasAttribute('required')
    const label = labelOf(el)
    const local = el.localName
    if (local === 'select') {
      const options: OmpFormOption[] = []
      let anyChecked = false
      for (const option of Array.from(el.querySelectorAll('option'))) {
        const text = flattenLabel(option)
        const value = option.getAttribute('value') ?? text
        const checked = option.hasAttribute('selected')
        anyChecked ||= checked
        options.push({ label: text, value, checked, disabled: option.hasAttribute('disabled') })
      }
      // 单选 select 未标 selected：omp 侧会选中第一个非 disabled 项，同样预选
      const multi = el.hasAttribute('multiple')
      if (!multi && !anyChecked) {
        const first = options.find((option) => !option.disabled)
        if (first) first.checked = true
      }
      const field: OmpFormField = {
        name,
        label: label || fallbackLabel(name),
        kind: 'choice',
        multi,
        multiline: false,
        numeric: false,
        options,
        other: false,
        value: '',
        placeholder: el.getAttribute('placeholder') ?? '',
        required,
      }
      selectBacked.add(field)
      return field
    }
    if (local === 'textarea') {
      return {
        name,
        label: label || fallbackLabel(name),
        kind: 'text',
        multi: false,
        multiline: true,
        numeric: false,
        options: [],
        other: false,
        value: (el.textContent ?? '').replace(/^\r?\n/, ''),
        placeholder: el.getAttribute('placeholder') ?? '',
        required,
      }
    }
    // input
    const type = (el.getAttribute('type') ?? 'text').toLowerCase()
    if (NON_FIELD_INPUT_TYPES[type] || type === 'hidden') return null
    const value = el.getAttribute('value') ?? ''
    if (type === 'radio' || type === 'checkbox') {
      return {
        name,
        label: label || fallbackLabel(name),
        kind: 'choice',
        multi: type === 'checkbox',
        multiline: false,
        numeric: false,
        options: [
          {
            label: label || value || fallbackLabel(name),
            value: value || 'on',
            checked: el.hasAttribute('checked'),
            disabled: el.hasAttribute('disabled'),
          },
        ],
        other: false,
        value: '',
        placeholder: '',
        required,
      }
    }
    return {
      name,
      label: label || fallbackLabel(name),
      kind: 'text',
      multi: false,
      multiline: false,
      numeric: type === 'number' || type === 'range',
      options: [],
      other: false,
      value,
      placeholder: el.getAttribute('placeholder') ?? '',
      required,
    }
  }

  const deckLabel = (raw: string | null): string => (raw ?? '').replace(/\s+/g, ' ').trim()
  /** booldeck 卡片正文：块级标签之间换行、<br> 换行；插图交给 media */
  // shortcut: 卡片正文只压成纯文本，mermaid 图与表格不单独渲染（表格按空格拼一行），
  // 用户要求卡片里的图能画出来时再补渲染层
  const deckCardText = (el: Element): string => {
    const out: string[] = []
    const visit = (node: Node): void => {
      if (node.nodeType === 3) {
        out.push(node.textContent ?? '')
        return
      }
      if (node.nodeType !== 1) return
      const childEl = node as Element
      const tag = childEl.localName
      if (tag === 'svg' || tag === 'img') return
      if (tag === 'br') {
        out.push('\n')
        return
      }
      if (tag === 'td' || tag === 'th') out.push(' ')
      const wrap = DECK_BLOCK_TAGS[tag] === true
      if (wrap) out.push('\n')
      for (const child of Array.from(childEl.childNodes)) visit(child)
      if (wrap) out.push('\n')
    }
    for (const child of Array.from(el.childNodes)) visit(child)
    return out.join('').replace(/[^\S\n]+/g, ' ').replace(/ *\n */g, '\n').replace(/\n{3,}/g, '\n\n').trim()
  }
  const collectDeckMedia = (parent: Element, into: OmpFormMedia[]): void => {
    for (const el of Array.from(parent.children)) {
      const tag = el.localName
      if (tag === 'svg') {
        const markup = el.outerHTML
        if (markup.length <= FORM_MEDIA_SVG_MAX) into.push({ kind: 'svg', markup })
        continue
      }
      if (tag === 'img') {
        const src = (el.getAttribute('src') ?? '').trim()
        if (src && src.length <= FORM_MEDIA_SRC_MAX) {
          into.push({ kind: 'img', src, alt: (el.getAttribute('alt') ?? '').trim().slice(0, 200) })
        }
        continue
      }
      collectDeckMedia(el, into)
    }
  }
  /** `<booldeck>`：每张 `<card>` 是一张 yes/no 卡片；card 级 yes/no 覆盖 deck 级 */
  const collectDeck = (deckEl: Element): void => {
    const deckYes = deckLabel(deckEl.getAttribute('yes')) || 'Yes'
    const deckNo = deckLabel(deckEl.getAttribute('no')) || 'No'
    for (const card of Array.from(deckEl.querySelectorAll('card'))) {
      const media: OmpFormMedia[] = []
      collectDeckMedia(card, media)
      deckCards.push({
        name: card.getAttribute('name') ?? '',
        text: deckCardText(card),
        media,
        yes: deckLabel(card.getAttribute('yes')) || deckYes,
        no: deckLabel(card.getAttribute('no')) || deckNo,
      })
    }
  }

  // 深度优先遍历：fieldset 开新分区（legend 是标题），控件按出现顺序入当前分区
  const walk = (parent: Element): void => {
    for (const el of Array.from(parent.children)) {
      const local = el.localName
      if (local === 'fieldset') {
        const legend = el.querySelector('legend')
        openSection(legend ? flattenLabel(legend) : '')
        walk(el)
        // fieldset 可以嵌套：回到外层时续开一个空标题分区接住后续控件
        openSection('')
        continue
      }
      if (local === 'booldeck') {
        collectDeck(el)
        continue
      }
      if (local === 'input' || local === 'select' || local === 'textarea') {
        const field = controlOf(el)
        if (field && field.name) registerField(field)
        continue
      }
      // 插图：只收图像本身，不递归子节点（<picture>/<svg> 的包装层在下面的 walk 里）
      if (local === 'img') {
        const src = (el.getAttribute('src') ?? '').trim()
        if (src && src.length <= FORM_MEDIA_SRC_MAX) {
          current.media.push({ kind: 'img', src, alt: (el.getAttribute('alt') ?? '').trim().slice(0, 200) })
        }
        continue
      }
      if (local === 'svg') {
        const markup = el.outerHTML
        if (markup.length <= FORM_MEDIA_SVG_MAX) current.media.push({ kind: 'svg', markup })
        continue
      }
      walk(el)
    }
  }
  walk(root)
  // 与 omp parseHtmlForm 同规则：radio/checkbox 组（选项 ≥ 2、非 select）自动带
  // 「Other」自由回答；组里已有 Other 行时不再提供，避免两个入口抢同一个答案。
  for (const section of sections) {
    for (const field of section.fields) {
      if (field.kind !== 'choice' || selectBacked.has(field)) continue
      field.other =
        field.options.length >= 2 &&
        !field.options.some((option) => /^\s*other\b/i.test(option.label))
    }
  }
  return {
    sections: sections.filter((section) => section.fields.length > 0 || section.media.length > 0),
    deck: deckCards.length > 0 ? { cards: deckCards } : undefined,
  }
}

/** ask 请求的问题清单解析（questions[].options[].label 是应答身份，必须原样保留） */
function parseAskQuestions(raw: unknown): OmpAskQuestion[] {
  const questions: OmpAskQuestion[] = []
  if (!Array.isArray(raw)) return questions
  for (const item of raw) {
    if (!isRecord(item)) continue
    const id = str(item, 'id')
    if (!id) continue
    const options: OmpAskOption[] = []
    for (const option of list(item, 'options') ?? []) {
      if (typeof option === 'string') {
        options.push({ label: option })
        continue
      }
      if (!isRecord(option)) continue
      const label = str(option, 'label')
      if (!label) continue
      options.push({ label, description: str(option, 'description') || undefined })
    }
    const recommended = num(item, 'recommended')
    questions.push({
      id,
      question: str(item, 'question'),
      header: str(item, 'header') || undefined,
      options,
      multi: bool(item, 'multi') === true,
      recommended:
        recommended !== undefined && Number.isSafeInteger(recommended) && recommended >= 0 ? recommended : undefined,
    })
  }
  return questions
}

function parseUiRequest(record: RawFrame): OmpUiRequest {
  const rawKind = str(record, 'kind', 'method', 'uiKind')
  let kind = (UI_KINDS as readonly string[]).includes(rawKind)
    ? (rawKind as OmpUiRequest['kind'])
    : 'unknown'
  // 带 questions 的帧一律按 ask 归一：omp 的 ask 语义由 questions 数组承载
  // （协议注释明言 "hosts always offer free text besides options"）。若上游
  // 以 method:'select' + questions 的组合发来（harness 层转换的形态），
  // 走 select 分支会用顶层 options 渲染——那里没有 Other 过滤、也没有
  // 自定义回答卡，正是用户报的「Other 选项仍在、无输入框」的形态
  // （2026-11-19 定案实验：圆点选项 + 仅取消按钮 = select 分支 footer）。
  if (kind !== 'ask' && (list(record, 'questions') ?? []).length > 0) {
    kind = 'ask'
  }
  const options: OmpUiRequest['options'] = []
  const rawOptions = list(record, 'options') ?? list(record, 'choices')
  // optionDetails：与 options **位置对齐**的描述数组（omp 只在「至少一项有描述」时才发，
  // 见 rpc.md：hosts that do not render descriptions can continue using options alone）。
  // 它是补齐通道而非唯一来源——options 里的对象形态本来就可能自带 description，
  // 两条路都走，谁有值用谁（对象自带优先，它与 label 同源、不会错位）。
  const rawDetails = list(record, 'optionDetails')
  for (let index = 0; index < (rawOptions ?? []).length; index += 1) {
    const raw = (rawOptions ?? [])[index]
    const detail = rawDetails?.[index]
    const detailDescription = isRecord(detail) ? str(detail, 'description') || undefined : undefined
    if (typeof raw === 'string') {
      options.push({ label: raw, value: raw, description: detailDescription })
    } else if (isRecord(raw)) {
      options.push({
        label: str(raw, 'label', 'name', 'title', 'value'),
        value: str(raw, 'value', 'id', 'name'),
        description: str(raw, 'description', 'hint') || detailDescription,
      })
    }
  }
  // initialIndex：调用方建议的初始焦点。只做形态校验（非负整数）——越界由消费端
  // （UiRequestDialog 的 watch）按选项数收敛，解析层拿不到选项数；负数/小数直接丢。
  const initialIndexValue = num(record, 'initialIndex')
  return {
    id: str(record, 'id', 'requestId'),
    kind,
    title: str(record, 'title', 'heading') || 'OMP',
    message: str(record, 'message', 'text', 'content', 'body'),
    options,
    initialIndex:
      initialIndexValue !== undefined && Number.isSafeInteger(initialIndexValue) && initialIndexValue >= 0
        ? initialIndexValue
        : undefined,
    // harness ask 的多选形态（omp 逐题转 select 携带）：不解析这些字段的
    // 宿主会把多选渲染成「点一项即交卷」——勾选状态与收卷动作全丢。
    selectionMarker: str(record, 'selectionMarker', 'selection_marker') || undefined,
    checkedIndices: (list(record, 'checkedIndices') ?? list(record, 'checked_indices'))
      ?.filter((item): item is number => typeof item === 'number'),
    markableCount:
      typeof field(record, 'markableCount') === 'number'
        ? (field(record, 'markableCount') as number)
        : undefined,
    url: str(record, 'url', 'link') || undefined,
    // 显式权限审批标记（omp 19.5.1+ RPC select 携带 approval: true）
    approval: kind === 'select' && bool(record, 'approval') === true ? true : undefined,
    // 掩码请求（ctx.ui.input({ secret: true })）：只在 input 上有意义，其它类型忽略
    secret: kind === 'input' && bool(record, 'secret') === true ? true : undefined,
    // form 的原始 HTML 与解析结果：仅 form 请求携带（omp 19.1.0+ 的 ask 工具）
    formHtml: kind === 'form' ? str(record, 'html') || undefined : undefined,
    form: kind === 'form' ? parseFormPayload(str(record, 'html')) : undefined,
    questions: kind === 'ask' ? parseAskQuestions(field(record, 'questions')) : undefined,
    requestedAt: Date.now(),
  }
}

/* ---------- 状态快照 / 模型列表 / 历史 ---------- */

export function applySnapshot(state: TranscriptState, snapshot: unknown): void {
  if (!isRecord(snapshot)) return
  const status = state.status
  const modelLabelValue = modelSelector(snapshot.model)
  if (modelLabelValue) assignModel(status, modelLabelValue)
  if (typeof snapshot.thinkingLevel === 'string') status.thinkingLevel = snapshot.thinkingLevel
  // 思考档位以引擎上报为准：omp 19.x 的 get_state.thinkingLevels 已含
  // off/auto 与当前模型自己的 efforts，不再由桌面端按模型名猜。
  if (Array.isArray(snapshot.thinkingLevels)) {
    const levels: string[] = []
    for (const level of snapshot.thinkingLevels) {
      if (typeof level !== 'string') continue
      const trimmed = level.trim()
      if (trimmed && !levels.includes(trimmed)) levels.push(trimmed)
    }
    status.thinkingLevels = levels
  }
  if (typeof snapshot.isStreaming === 'boolean') status.streaming = snapshot.isStreaming
  if (snapshot.isSettled === true || snapshot.isStreaming === false) clearAdvisorCatchup(status)
  if (typeof snapshot.sessionId === 'string') status.sessionId = snapshot.sessionId
  if (typeof snapshot.sessionName === 'string') status.sessionName = snapshot.sessionName
  if (typeof snapshot.sessionFile === 'string') {
    status.sessionFile = snapshot.sessionFile
    // 会话此刻归桌面端所有：记账后才会出现在「只显示桌面端会话」的列表里
    sessionFileObserver?.(snapshot.sessionFile)
  }
  if (typeof snapshot.fastMode === 'boolean') status.fastMode = snapshot.fastMode
  if (typeof snapshot.fastModeEnabled === 'boolean') status.fastMode = snapshot.fastModeEnabled
  // 能力判定以引擎上报为准（19.8.3+）：缺键保持 undefined，让界面回落到启发式
  if (typeof snapshot.fastModeSupported === 'boolean') status.fastModeSupported = snapshot.fastModeSupported
  if (typeof snapshot.dictationAvailable === 'boolean') status.dictationAvailable = snapshot.dictationAvailable
  if (typeof snapshot.tokensPerSecond === 'number') status.tokensPerSecond = snapshot.tokensPerSecond
  if (typeof snapshot.messageCount === 'number') status.messageCount = snapshot.messageCount
  if (typeof snapshot.queuedMessageCount === 'number') status.queuedMessageCount = snapshot.queuedMessageCount
  // omp 原生队列条目：键缺失 = 老版本 omp 不带，此时保持 null（界面整块不渲染，
  // 而不是用空数组冒充「队列为空」——两者含义完全不同）
  const queued = snapshot.queuedMessages
  if (isRecord(queued)) {
    const steering = stringsOf(list(queued, 'steering'))
    const followUp = stringsOf(list(queued, 'followUp'))
    const liveSteered = num(queued, 'liveSteered')
    status.nativeQueue = {
      steering: steering ?? [],
      followUp: followUp ?? [],
      liveSteered: liveSteered ?? 0,
    }
  }
  if (typeof snapshot.steeringMode === 'string') status.steeringMode = snapshot.steeringMode
  if (typeof snapshot.followUpMode === 'string') status.followUpMode = snapshot.followUpMode
  if (typeof snapshot.interruptMode === 'string') status.interruptMode = snapshot.interruptMode
  // 后台任务在途标记：重开会话时靠它复原「这个会话在等子代理」的侧栏提示
  if (typeof snapshot.hasPendingAsyncWork === 'boolean') {
    status.hasPendingAsyncWork = snapshot.hasPendingAsyncWork
    // 快照说没有在途工作：历史恢复的「仍在运行」标记已陈旧（任务在会话未挂载期间
    // 结束，结束记录 custom/job_result 不进 get_messages_page），清掉；实时帧置位的
    // 标记仍由各自的终态 update 帧精确清除，不在这里动。
    if (!snapshot.hasPendingAsyncWork) clearRestoredBackgroundJobs(state)
  }
  // 用量限制阶段：get_state 是权威全量快照，**键缺失即当前无限制**。
  //
  // omp 的 getUsageLimitState() 在「不在限流阶段」时走裸 `return`（undefined），
  // 而 JSON.stringify 会丢掉值为 undefined 的键（实测：真实 get_state 响应里根本没有
  // usageLimit 键）。也就是说 omp 用「省略键」表达限流已解除，不是发 null。
  // 此前写成 `if ('usageLimit' in snapshot)` 是照抄 goal 的写法，但 goal 有 `?? null`
  // 兜底（键缺失=旧版、null=确实没有），usageLimit 没有这层保护——结果限额重置后
  // 芯片会一直挂着，本会话剩余时间里持续误报「我还在限流」。
  status.usageLimit = parseUsageLimit(snapshot.usageLimit)
  // /slow 低优先级（18.3.1+）：同理，键缺失 = 当前模型不支持（非 anthropic / 无 flex 层），
  // slowModeScope 也只有支持时才有值。
  status.slowModeSupported = snapshot.slowModeSupported === true
  status.slowModeEnabled = snapshot.slowModeEnabled === true
  status.slowModeScope = typeof snapshot.slowModeScope === 'string' ? snapshot.slowModeScope : ''
  // 引擎自动压缩开关（compaction.enabled 的会话内镜像）：字段缺省保持现值
  if (typeof snapshot.autoCompactionEnabled === 'boolean') {
    status.autoCompactionEnabled = snapshot.autoCompactionEnabled
  }
  applyContextUsage(state, snapshot.contextUsage)
  applyContextSources(state, snapshot)
  if (Array.isArray(snapshot.todoPhases)) state.todos = parseTodoPhases(snapshot.todoPhases)
  // goal：只在快照**带了该键**时更新——旧版 omp 没有这个字段，若无条件赋值会把
  // 事件帧刚建立的目标擦掉。而值为 null 是有效信息（确实没有目标），必须据此清空，
  // 所以这里判「键是否存在」而非「值真不真」（presentField 会把 null 当缺失，不适用）。
  if ('goal' in snapshot) state.goal = parseGoalState(snapshot.goal)
  // loop：同 goal 的键存在判据——旧版 omp 没有该字段，null 才是「确实未开启」
  if ('loop' in snapshot) state.loop = parseLoopState(snapshot.loop)
}

const TODO_STATUSES: readonly TodoStatus[] = ['pending', 'in_progress', 'completed', 'abandoned', 'blocked']

/** get_state.todoPhases → 视图模型（阶段名 + 任务项，未知状态按 pending 处理） */
export function parseTodoPhases(raw: unknown[]): TodoPhaseView[] {
  const phases: TodoPhaseView[] = []
  for (const phase of raw) {
    if (!isRecord(phase)) continue
    const tasks: TodoItemView[] = []
    for (const task of list(phase, 'tasks') ?? []) {
      if (!isRecord(task)) continue
      const content = str(task, 'content')
      if (!content) continue
      const status = str(task, 'status') as TodoStatus
      tasks.push({
        content,
        status: TODO_STATUSES.includes(status) ? status : 'pending',
        blocker: str(task, 'blocker') || undefined,
      })
    }
    phases.push({ name: str(phase, 'name'), tasks })
  }
  return phases
}

/** 上下文窗口占用（get_state / get_session_stats 同构字段） */
function applyContextUsage(state: TranscriptState, usage: unknown): void {
  if (!isRecord(usage)) return
  const status = state.status
  if (typeof usage.tokens === 'number') status.contextTokens = usage.tokens
  if (typeof usage.contextWindow === 'number') status.contextWindow = usage.contextWindow
  if (typeof usage.percent === 'number') status.contextPercent = usage.percent
  syncMessageTokens(status)
}

/**
 * 会话统计（get_session_stats → data）：本会话累计 token、工具调用数、缓存命中率。
 *
 * 注意这里的 total 是**引擎当前消息数组**的累加值，压缩后会缩水 ——
 * 所以状态条上的累计数字不用它，改用 jsonl 账本（api/omp/commands 的 sessionUsage）。
 * 这里保留原始值，供缓存命中率等仍需引擎口径的地方使用。
 */
export function applySessionStats(state: TranscriptState, stats: unknown): void {
  if (!isRecord(stats)) return
  const status = state.status
  const tokens = isRecord(stats.tokens) ? stats.tokens : {}
  status.sessionTokens = {
    input: num(tokens, 'input') ?? 0,
    output: num(tokens, 'output') ?? 0,
    reasoning: num(tokens, 'reasoning') ?? 0,
    cacheRead: num(tokens, 'cacheRead') ?? 0,
    cacheWrite: num(tokens, 'cacheWrite') ?? 0,
    total: num(tokens, 'total') ?? 0,
  }
  status.sessionToolCalls = num(stats, 'toolCalls') ?? 0
  status.cacheHitRate = cacheHitRateOf(status.sessionTokens)
  status.sessionStatsReady = true
  applyContextUsage(state, stats.contextUsage)
}

/** 缓存命中率（%）：读缓存 token 占「读缓存 + 未命中输入」之比 */
function cacheHitRateOf(tokens: AgentSessionTokens): number {
  const total = tokens.cacheRead + tokens.input
  if (total <= 0) return 0
  return (tokens.cacheRead / total) * 100
}

/* ---------- 上下文明细估算 ---------- */

const CJK_RANGES: ReadonlyArray<readonly [number, number]> = [
  [0x2e80, 0x2eff], // 部首补充
  [0x3000, 0x303f], // 中日韩符号与标点
  [0x3040, 0x30ff], // 假名
  [0x3400, 0x4dbf], // 扩展 A
  [0x4e00, 0x9fff], // 基本区
  [0xf900, 0xfaff], // 兼容表意
  [0xff00, 0xffef], // 全角符号
  [0x20000, 0x3ffff], // 扩展 B 及以后
]

function isCjk(code: number): boolean {
  return CJK_RANGES.some(([start, end]) => code >= start && code <= end)
}

/**
 * token 数粗估：CJK 约 1 token/字，其余按 4 字符/token。
 * 仅用于上下文明细的占比展示（omp 自身也将其标注为 estimate），不能用于计费。
 */
export function estimateTokens(text: string): number {
  if (!text) return 0
  let cjk = 0
  let rest = 0
  for (const char of text) {
    if (isCjk(char.codePointAt(0) ?? 0)) cjk += 1
    else rest += 1
  }
  return cjk + Math.ceil(rest / 4)
}

/** 系统提示词主体中的技能区块（omp 模板固定用 <skills> 包裹） */
const SKILLS_BLOCK = /<skills>[\s\S]*?<\/skills>/

/** 按 get_state 的 systemPrompt + dumpTools 估算非消息分类（消息取差额，保证合计等于已用） */
function applyContextSources(state: TranscriptState, snapshot: RawFrame): void {
  const parts = list(snapshot, 'systemPrompt')
  const tools = list(snapshot, 'dumpTools')
  if (!parts && !tools) return
  const breakdown = state.status.contextBreakdown

  if (parts) {
    const texts = parts.filter((part): part is string => typeof part === 'string')
    const [head = '', ...rest] = texts
    const matched = SKILLS_BLOCK.exec(head)
    breakdown.skills = estimateTokens(matched ? matched[0] : '')
    breakdown.systemPrompt = estimateTokens(matched ? head.replace(SKILLS_BLOCK, '') : head)
    breakdown.other = estimateTokens(rest.join('\n'))
  }

  let systemTools = 0
  let mcpTools = 0
  const mounted = new Map<string, McpMountedTool>()
  const runtimeTools: RuntimeToolView[] = []
  const seenRuntimeTools = new Set<string>()
  if (tools) {
    for (const tool of tools) {
      if (!isRecord(tool)) continue
      const tokens =
        estimateTokens(str(tool, 'name')) +
        estimateTokens(str(tool, 'description')) +
        estimateTokens(stringifyArgs(field(tool, 'parameters')))
      const name = str(tool, 'name')
      const description = str(tool, 'description')
      if (name.startsWith('mcp__')) {
        mcpTools += tokens
        mounted.set(name, { name, tokens })
      } else {
        systemTools += tokens
        if (name && !seenRuntimeTools.has(name)) {
          seenRuntimeTools.add(name)
          runtimeTools.push({ name, description })
        }
      }
    }
    breakdown.systemTools = systemTools
    breakdown.mcpTools = mcpTools
    state.status.runtimeTools = runtimeTools
  }

  // 普通 RPC 会话（hasUI=false）的 MCP 工具只出现在提示词的命令清单里，dumpTools 没有它们。
  // 这些文本已整段计入 systemPrompt 分类，token 因此记 0——再算进 MCP 分类会让六类之和
  // 超过实际已用（差额项被压成 0）。清单形态随 omp 版本变，两种都要扫：
  // 18.x 的 `xd://` 设备路由与 19.x 的反引号命令名。
  if (parts) {
    for (const text of parts) {
      if (typeof text !== 'string') continue
      if (text.includes('mcp__')) {
        for (const pattern of [MCP_DEVICE_REF, MCP_COMMAND_REF]) {
          for (const match of text.matchAll(pattern)) {
            if (!mounted.has(match[1])) mounted.set(match[1], { name: match[1], tokens: 0 })
          }
        }
      }
      // 19.8.2+ 命名空间聚合：超阈值服务器只留 `mcp-<server>` 命令行，没有 mcp__ 工具名
      if (text.includes('MCP server')) {
        for (const match of text.matchAll(MCP_NAMESPACE_REF)) {
          const key = `mcp__${match[1]}`
          const toolCount = Number(match[2])
          if (!mounted.has(key) && toolCount > 0) mounted.set(key, { name: key, tokens: 0, toolCount })
        }
      }
    }
  }

  // 顺序按首次出现：dumpTools 在前（有定义），路由补足；跨快照重放稳定
  state.status.mcpMounted = [...mounted.values()]
  syncMessageTokens(state.status)
}

/** 消息列为差额项：上下文已用减去其余五类 */
function syncMessageTokens(status: AgentStatus): void {
  const breakdown = status.contextBreakdown
  const nonMessage =
    breakdown.systemTools + breakdown.mcpTools + breakdown.skills + breakdown.systemPrompt + breakdown.other
  breakdown.messages = Math.max(0, Math.round(status.contextTokens) - nonMessage)
}

export function applyModels(state: TranscriptState, models: unknown, defaultId: unknown): void {
  if (Array.isArray(models)) {
    state.models = models.filter(isRecord).map((record) => {
      // api 与 identity.class 供极速模式支持判定（对齐 omp serviceTierFamily）
      const identity = sub(record, 'identity')
      return {
        id: str(record, 'id', 'model'),
        provider: str(record, 'provider') || undefined,
        name: str(record, 'name', 'label') || undefined,
        contextWindow: num(record, 'contextWindow'),
        maxTokens: num(record, 'maxTokens'),
        reasoning: bool(record, 'reasoning'),
        api: str(record, 'api') || undefined,
        identityClass: identity ? str(identity, 'class') || undefined : undefined,
        // 输入模态（['text'] / ['text','image']…）：能力标签的来源，omp 逐模型上报
        input: stringsOf(list(record, 'input')),
        // 思考强度描述：omp 逐模型上报的权威清单（此前被丢弃，只能靠模型名正则猜）
        thinking: parseThinkingSpec(sub(record, 'thinking')),
      }
    })
  }
  if (typeof defaultId === 'string') state.defaultModelId = defaultId
}

/**
 * `Model.thinking` → 视图模型；缺失或空壳时返回 undefined。
 *
 * **两种来源形态都要认**（实测）：
 * - RPC `get_available_models`：对象 `{mode, efforts:[…], defaultLevel, requiresEffort, …}`；
 * - CLI `omp models --json`：裸数组 `["low","high","max"]`（欢迎页用的是这条通道）。
 *
 * `efforts` 是权威清单（omp 侧 `Wa(model)` 直接返回 `model.thinking?.efforts ?? []`）。
 */
export function parseThinkingSpec(raw: unknown): OmpThinkingSpec | undefined {
  if (!raw) return undefined
  // CLI 形态：裸等级数组
  if (Array.isArray(raw)) {
    const efforts = raw.filter((item): item is string => typeof item === 'string')
    return efforts.length ? { efforts } : undefined
  }
  if (!isRecord(raw)) return undefined
  const stringMap = (value: Record<string, unknown> | null): Record<string, string> | undefined => {
    if (!value) return undefined
    const entries = Object.entries(value).filter(([, item]) => typeof item === 'string')
    return entries.length ? (Object.fromEntries(entries) as Record<string, string>) : undefined
  }
  const efforts = list(raw, 'efforts')?.filter((item): item is string => typeof item === 'string')
  const spec: OmpThinkingSpec = {
    mode: str(raw, 'mode') || undefined,
    efforts: efforts?.length ? efforts : undefined,
    defaultLevel: str(raw, 'defaultLevel') || undefined,
    requiresEffort: bool(raw, 'requiresEffort'),
    effortMap: stringMap(sub(raw, 'effortMap')),
    effortRouting: stringMap(sub(raw, 'effortRouting')),
    suppressWhenOff: bool(raw, 'suppressWhenOff'),
  }
  // 全字段皆空视作「无思考信息」：不要留一个空壳对象，否则「是否支持思考」判定会失真
  const empty =
    !spec.mode &&
    !spec.efforts &&
    !spec.defaultLevel &&
    spec.requiresEffort === undefined &&
    !spec.effortMap &&
    !spec.effortRouting &&
    spec.suppressWhenOff === undefined
  return empty ? undefined : spec
}

/** 帧内时间戳 → ms（ISO 字符串 / 秒 / 毫秒均可），不可解析返回 undefined */
function timestampOf(raw: Record<string, unknown>): number | undefined {
  const value = raw['timestamp'] ?? raw['createdAt']
  if (typeof value === 'number') return value > 1e12 ? value : value * 1000
  if (typeof value === 'string') {
    const parsed = Date.parse(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return undefined
}

/** 帧内完成时刻 → ms：omp 的 message_end 本地时钟戳（completedAt），解析失败返回 undefined */
function completedAtOf(raw: Record<string, unknown>): number | undefined {
  const value = raw['completedAt'] ?? raw['completed_at']
  if (typeof value === 'number') return value > 1e12 ? value : value * 1000
  if (typeof value === 'string') {
    const parsed = Date.parse(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return undefined
}

/**
 * get_messages_page → 补充历史消息（按 id 去重，追加在尾部）。
 *
 * 实测 v18 的分页消息**没有 id 字段**（只有 role/content/timestamp/…）：
 * 直接透传会得到一串空 id（Vue key 冲突、轮小结锚点全部串位），这里用
 * `hist-<序号>` 合成稳定 id（序号跨页累加，重复加载同一会话时幂等）。
 *
 * 计时证据一并带出：assistant 消息的 `completedAt`（omp 在 message_end 打的本地完成时刻）
 * 与 toolResult 消息的 `timestamp`（挂回发起该调用的工具卡，作为被打断轮的结束证据）。
 */
/** omp 19.x 折叠历史工具调用后写入 assistant 文本的占位摘要（原始 toolCall 块已移除，但分页仍会带出 toolResult）。 */
const COLLAPSED_TOOL_CALLS_MARKER = /\[collapsed \d+ tool calls?\b/i

export function mergeHistoryPage(
  state: TranscriptState,
  messages: unknown,
  startIndex = state.messages.length,
): void {
  if (!Array.isArray(messages)) return
  let index = startIndex
  // 判据取「上一条 assistant 是否折叠」而不是整段历史：既覆盖分页顺序里 toolResult
  // 紧跟折叠 assistant 的常态，又保留折叠块之后真实丢卡的诊断能力。
  let previousAssistantCollapsed = false
  for (let i = state.messages.length - 1; i >= 0; i -= 1) {
    if (state.messages[i].role !== 'assistant') continue
    previousAssistantCollapsed = COLLAPSED_TOOL_CALLS_MARKER.test(state.messages[i].text)
    break
  }
  for (const raw of messages) {
    if (!isRecord(raw)) continue
    // 磁盘 entry 形态（type:"custom_message"）没有 role：此前整条被丢弃，
    // 历史恢复后用户用 /skill: 发的问题直接消失。只给这几类补 role——
    // 其它 custom 条目（tool_execution_start 等）本来就没有正文，补成 custom
    // 只会凭空多出「引擎提示（note）」行。
    const entryType = str(raw, 'type')
    const customType = str(raw, 'customType')
    const raw2 =
      entryType === 'custom_message' && (customType === 'skill-prompt' || customType === 'launch-completion')
        ? { ...raw, role: 'custom' }
        : raw
    const role = str(raw2, 'role')
    index += 1
    if (pushSkillPromptMessage(state, raw2)) continue
    if (role === 'toolResult') {
      // 工具结果不是独立消息：结束时刻挂回对应工具卡（轮计时证据）
      const resultCallId = str(raw, 'toolCallId', 'id')
      const tool = findToolByCallId(state, resultCallId)
      if (tool) {
        const content = field(raw, 'content')
        const output = toolResultText(content) || toolResultText(field(raw, 'output'))
        if (output) tool.output = clampToolText(output)
        // 图片部分同样要收：历史恢复后工具卡片的图片不能丢
        const images = toolResultImages(content)
        if (images.length) tool.images = images
        const endedAt = timestampOf(raw)
        tool.endedAt = endedAt ?? tool.endedAt
        tool.status = bool(raw, 'isError') ? 'error' : 'success'
        // 历史恢复：磁盘定格的 async.state=running 说明记录时任务仍在跑；但任务可能在
        // 会话未挂载期间结束（结束记录 custom/job_result 不在 get_messages_page 里），
        // 所以只在快照尚未到达、或快照说仍有在途工作时恢复；随后 applySnapshot 的
        // hasPendingAsyncWork=false 会清掉陈旧的 restored 标记。
        if (state.status.sessionId === '' || state.status.hasPendingAsyncWork === true) {
          applyBackgroundJobState(tool, field(raw, 'details'), true)
        }
        recordFileChange(state, tool)
        // 给恢复出来的条目补**起始**锚点：没有它，hasRunningTool 只能靠会话
        // lastFrameAt 兜底（无关帧也能给它续命），极端情况下两个锚点都缺就判「不忙」
        // ——恢复会话的工具从此在存活上界里没有自己的位置。
        // 取结束时刻而非 now：历史条目的「已运行时长」从这一帧才算起，
        // 与实时路径「start 帧到达即记」的语义一致（都是该条目第一次有时刻证据）。
        tool.startedAt ??= endedAt ?? Date.now()
      } else if (resultCallId && !previousAssistantCollapsed) {
        // 历史分页丢 toolResult 与实时路径不同：这里没有 nearestRunningTool 兜底
        // （历史页不该有 running 卡），但纯静默丢弃会让「恢复会话后工具输出丢了」
        // 无从排查——至少留一条日志（ocr 第三轮审计）。
        // omp 已折叠 toolCall 块的会话会保留孤立 toolResult，属正常形态，跳过告警防一次加载刷数百条 WARN。
        logWarn('transcript', '历史 toolResult 挂靠失败（找不到对应工具卡）', { toolCallId: resultCallId })
      }
      continue
    }
    if (role !== 'user' && role !== 'assistant') {
      // 结构性条目（压缩摘要 / 分支摘要 / custom 等）此前一律丢弃：
      // 压缩过的长会话恢复后看不到压缩点，分支摘要凭空消失。
      // 收敛成一行系统提示，语义不冒充模型发言。
      if (ENGINE_NOTE_LABELS[role]) {
        pushEngineNote(state, raw2, ENGINE_NOTE_LABELS[role], engineNoteKind(role))
      }
      continue
    }
    const timestamp = timestampOf(raw)
    const completedAt = completedAtOf(raw)
    // 去重：带 id 的按 id；实测 v18 分页消息没有 id，退回「角色 + 时间戳」签名
    const rawId = str(raw, 'id')
    if (rawId) {
      if (findMessage(state, rawId)) continue
    } else if (timestamp !== undefined && state.messages.some((message) => message.role === role && message.timestamp === timestamp)) {
      continue
    }
    const message: ChatMessage = { id: rawId || `hist-${index}`, role, text: '', thinking: '', tools: [], images: [], streaming: false }
    const content = field(raw, 'content')
    if (typeof content === 'string') {
      message.text = clampMessageText(content)
    } else if (Array.isArray(content)) {
      applyContentParts(message, content)
    }
    message.timestamp = timestamp
    message.completedAt = completedAt
    // stopReason 必须随历史保留：计划待确认判定靠它区分「完整输出」与「失败/中断的半截消息」
    const stopReason = str(raw, 'stopReason', 'stop_reason')
    if (stopReason) message.stopReason = stopReason
    message.interrupted = bool(raw, 'interrupted') === true || stopReason === 'aborted'
    // 起始锚点此刻才可补：applyContentParts 建条目时 message.timestamp 还是
    // undefined（上面才赋值），历史时刻拿不到。没有锚点的条目在 hasRunningTool
    // 里只能靠会话 lastFrameAt 兜底，两个都缺时直接判「不忙」（见那里的注释）。
    for (const tool of message.tools) {
      tool.startedAt ??= timestamp ?? Date.now()
      tool.lastActivityAt ??= tool.startedAt
      tool.endedAt ??= completedAt ?? timestamp
      recordFileChange(state, tool)
    }
    const usage = sub(raw, 'usage')
    const tokens = usageTotalOf(usage)
    if (tokens !== null) message.usage = tokens
    if (role === 'assistant') previousAssistantCollapsed = COLLAPSED_TOOL_CALLS_MARKER.test(message.text)
    state.messages.push(message)
  }
  // 历史合并是「一次性灌入」的入口：分页可能带回整段会话，超预算时在此裁掉最旧的整轮。
  enforceTextBudget(state)
}

/**
 * 丢掉开头若干条消息，但**只切在 user 边界上**。
 *
 * 为什么不能随便切：`mergeHistoryPage` 会把 toolResult 挂回它所属的 assistant 消息
 * 上的工具卡。若把某轮的 assistant 丢了、而它的 toolResult 还在页里，那条工具输出
 * 就会静默消失。只从 user 边界往前丢就必然整轮整轮地丢——保留区的第一条永远是 user，
 * 之后到达的 toolResult 必然属于区内某一轮，不会被孤立。
 *
 * 被裁掉的轮次同时折叠成骨架摘要登记进 `state.historyTurns`（「更早历史」索引）：
 * 裁剪不再是无声消失，用户看得见更早聊了什么、点名时再全量加载。
 *
 * 返回实际保留的条数；切不出边界（单轮就超过窗口）时原样返回，长轮次不被腰斩。
 */
export function trimOldestTurns(state: TranscriptState, keep: number): number {
  const messages = state.messages
  if (keep <= 0 || messages.length <= keep) return messages.length
  // 从后往前数够 keep 条，再回退到最近的一个 user 边界
  let cut = messages.length - keep
  while (cut > 0 && messages[cut].role !== 'user') cut -= 1
  if (cut <= 0) return messages.length
  appendHistoryTurns(state, messages.slice(0, cut))
  state.messages = messages.slice(cut)
  return state.messages.length
}

/** 骨架只保留最近若干轮，避免长会话越裁反而占越多内存。 */
function appendHistoryTurns(state: TranscriptState, messages: ChatMessage[]): void {
  state.historyTurns.push(...summarizeHistoryTurns(messages))
  if (state.historyTurns.length > MAX_HISTORY_TURNS) {
    state.historyTurns = state.historyTurns.slice(-MAX_HISTORY_TURNS)
  }
}

/**
 * 一条消息占用的字符数（正文 + 思考 + 工具入参/输出 + 图片载荷）。
 *
 * 读的是**原始对象**（toRaw）：生产里 state 是 reactive 的，逐个属性读都要过
 * Proxy get——1400 条消息 / 7000 张工具卡的全量统计实测 7.9ms/次，流式每帧
 * 调就是主线程的四分之一时间。toRaw 拿到同一批底层对象，属性读是普通读，
 * 实测快一个数量级（值与代理上的完全一致，reactive 代理读写的就是它）。
 */
function messageTextChars(message: ChatMessage): number {
  const raw = toRaw(message)
  let total = raw.text.length + raw.thinking.length
  for (const tool of raw.tools) {
    total += tool.argsText.length + tool.output.length
    for (const image of tool.images ?? []) total += image.data.length
  }
  for (const image of raw.images ?? []) total += image.data.length
  return total
}

/**
 * 会话当前占用的文本字符数（见 messageTextChars）。
 * 文件变更账本与历史骨架同样常驻，必须一起计入预算。
 */
export function transcriptTextChars(state: TranscriptState): number {
  let total = 0
  for (const message of toRaw(state.messages)) total += messageTextChars(message)
  for (const change of toRaw(state.fileChanges)) total += change.argsText.length
  for (const turn of toRaw(state.historyTurns)) total += turn.question.length
  return total
}

const IMAGE_TOTAL_BUDGET_CHARS = 32 * 1024 * 1024

/** 全会话图片载荷累计上限：从最旧消息开始移出，保留最近可见的图片。 */
function trimImagesToBudget(state: TranscriptState): void {
  let total = 0
  const messages = state.messages
  for (const message of messages) {
    for (const image of message.images ?? []) total += image.data.length
    for (const tool of message.tools) for (const image of tool.images ?? []) total += image.data.length
  }
  if (total <= IMAGE_TOTAL_BUDGET_CHARS) return
  for (const message of messages) {
    if (total <= IMAGE_TOTAL_BUDGET_CHARS) break
    for (const image of message.images ?? []) {
      total -= image.data.length
      image.data = ''
    }
    for (const tool of message.tools) {
      for (const image of tool.images ?? []) {
        total -= image.data.length
        image.data = ''
      }
    }
  }
}

const OVERSIZED_TEXT_CAP = 256 * 1024
const OVERSIZED_EARLIER_TEXT_CAP = 4096
const OVERSIZED_TRUNCATED_MARKER = '\n… [已截断：超出单轮内存预算] …'

function truncateOversizedText(text: string, cap: number): string {
  if (text.length <= cap) return text
  const keep = Math.max(0, cap - OVERSIZED_TRUNCATED_MARKER.length)
  return `${text.slice(0, keep)}${OVERSIZED_TRUNCATED_MARKER}`
}

/** 单轮自身超预算时的最后防线：保留用户提问与最后助手结论，先丢工具输出/图片/思考。 */
function shrinkOversizedTurn(state: TranscriptState): void {
  const messages = state.messages
  let lastAssistant = -1
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index].role === 'assistant') {
      lastAssistant = index
      break
    }
  }
  let total = transcriptTextChars(state)
  const drop = (chars: number): void => {
    total -= chars
  }
  for (let index = 0; index < messages.length && total > TRANSCRIPT_TEXT_BUDGET; index += 1) {
    const message = messages[index]
    if (message.thinking.length > 0) {
      drop(message.thinking.length)
      message.thinking = ''
    }
    for (const image of message.images ?? []) {
      drop(image.data.length)
      image.data = ''
    }
    message.images = []
    for (const tool of message.tools) {
      if (tool.output.length > 0) {
        drop(tool.output.length)
        tool.output = ''
      }
      for (const image of tool.images ?? []) {
        drop(image.data.length)
        image.data = ''
      }
      tool.images = []
    }
    if (message.role !== 'user' && index !== lastAssistant && message.text.length > OVERSIZED_EARLIER_TEXT_CAP) {
      const next = truncateOversizedText(message.text, OVERSIZED_EARLIER_TEXT_CAP)
      drop(message.text.length - next.length)
      message.text = next
    }
  }
  for (let index = 0; index < messages.length && total > TRANSCRIPT_TEXT_BUDGET; index += 1) {
    const message = messages[index]
    const cap =
      index === lastAssistant || message.role === 'user'
        ? OVERSIZED_TEXT_CAP
        : OVERSIZED_EARLIER_TEXT_CAP
    if (message.text.length > cap) {
      const next = truncateOversizedText(message.text, cap)
      drop(message.text.length - next.length)
      message.text = next
    }
    for (const tool of message.tools) {
      if (tool.argsText.length > OVERSIZED_EARLIER_TEXT_CAP) {
        const next = truncateOversizedText(tool.argsText, OVERSIZED_EARLIER_TEXT_CAP)
        drop(tool.argsText.length - next.length)
        tool.argsText = next
      }
    }
  }
}

/**
 * 会话文本超预算时裁掉最旧的整轮。
 *
 * 与 trimOldestTurns（按条数）同款语义，只是判据换成**字符预算**：
 * 条数少但每条都带 256KB 工具输出时，400 条能轻松上到百 MB。
 *
 * 三条约束：
 * - **按整轮裁**：一轮 = 一个 user 提问到下一个 user 提问之前的全部消息。
 *   toolResult 是挂在 assistant 消息上的工具卡，砍掉 assistant 却留下它的
 *   toolResult，那轮工具输出会凭空消失——所以只能整轮整轮地丢。
 * - **当前轮一定保留**：最后一轮是用户正在看的（哪怕它自己就超预算），
 *   砍它等于把正在看的内容弄丢；单条上限（正文 / 工具文本各 256KB）
 *   已经把单轮的量级压在可接受范围。
 * - 整段会话没有 user 边界（异常数据）：不裁。
 *
 * 被裁的轮次折叠成骨架摘要登记进 `state.historyTurns`——用户在「更早历史」
 * 里仍能看到那轮问了什么，点名时再全量加载。
 *
 * 返回被裁掉的消息条数（0 = 没裁）。
 */
export function enforceTextBudget(state: TranscriptState): number {
  trimImagesToBudget(state)
  if (transcriptTextChars(state) <= TRANSCRIPT_TEXT_BUDGET) return 0
  // 裁到预算的 80%：留出余量，免得下一帧又触发一次裁剪（裁剪本身也要重建数组）。
  const target = Math.floor(TRANSCRIPT_TEXT_BUDGET * 0.8)
  const messages = state.messages
  // 轮起点：每个 user 消息开启一轮
  const starts: number[] = []
  for (let index = 0; index < messages.length; index += 1) {
    if (messages[index].role === 'user') starts.push(index)
  }
  if (starts.length === 0) return 0
  // 从最后一轮往前整轮累加，超预算就停：保留区 = 最后一个装得下的完整轮
  let cut = messages.length
  let kept = 0
  for (let turn = starts.length - 1; turn >= 0; turn -= 1) {
    const start = starts[turn]
    const end = turn + 1 < starts.length ? starts[turn + 1] : messages.length
    let chars = 0
    for (let index = start; index < end; index += 1) chars += messageTextChars(messages[index])
    // 最后一轮无条件保留（cut 还没落到任何轮起点时）
    if (kept + chars > target && cut < messages.length) break
    kept += chars
    cut = start
  }
  // cut = 0 表示「第一轮也得裁」——那等于把会话清空；先对单轮做就地瘦身。
  if (cut <= 0 || cut >= messages.length) {
    shrinkOversizedTurn(state)
    return 0
  }
  appendHistoryTurns(state, messages.slice(0, cut))
  state.messages = messages.slice(cut)
  // 最后一轮本身就可能超预算：裁掉旧轮后仍需就地瘦身，否则每帧都会重新触发裁剪。
  if (transcriptTextChars(state) > TRANSCRIPT_TEXT_BUDGET) shrinkOversizedTurn(state)
  // 留日志：会话被裁是「用户看不到更早的正文了」的可见变化，得有据可查。
  logWarn('transcript', '会话文本超预算，已裁掉最旧的轮次', { removed: cut, chars: transcriptTextChars(state) })
  return cut
}

/** 骨架行的问题文本上限：单行化后截断，索引行只需要「能认出这轮是干嘛的」 */
const HISTORY_TURN_QUESTION_MAX = 80

/**
 * 把一段即将裁出内存的消息按轮（user 边界）折叠成骨架摘要。
 *
 * 输入保证以 user 开头（trimOldestTurns 的边界规则）；例外是会话最开头
 * 的残段（压缩后续写等）可能以 assistant 起头——归为一个无提问的轮，不丢弃。
 * 轮耗时取「末条带 completedAt 的 assistant − 轮起点」：assistant 顺序到达，
 * 后面的 completedAt 覆盖前面的即为轮的真实结束证据。
 */
export function summarizeHistoryTurns(messages: ChatMessage[]): HistoryTurnSummary[] {
  const turns: HistoryTurnSummary[] = []
  let current: HistoryTurnSummary | null = null
  for (const message of messages) {
    if (message.role === 'user' || current === null) {
      current = {
        question:
          message.role === 'user'
            ? singleLineText(stripSkillExpansion(stripModeDirective(message.text))).slice(0, HISTORY_TURN_QUESTION_MAX)
            : '',
        timestamp: message.timestamp,
        messageCount: 0,
        toolCount: 0,
      }
      turns.push(current)
    }
    current.messageCount += 1
    current.toolCount += message.tools.length
    if (message.role === 'assistant' && message.completedAt !== undefined && current.timestamp !== undefined) {
      current.durationMs = Math.max(0, message.completedAt - current.timestamp)
    }
  }
  return turns
}

/** 多行文本压成单行（换行/连续空白折叠成一个空格），供单行索引行展示 */
function singleLineText(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

/** 按 omp 工具调用 id 找工具卡：工具卡挂在发起调用的 assistant 消息上（从后往前找最近的） */
function findToolByCallId(state: TranscriptState, toolCallId: string): ToolCallView | undefined {
  if (!toolCallId) return undefined
  for (let index = state.messages.length - 1; index >= 0; index -= 1) {
    const tool = state.messages[index].tools.find((item) => item.id === toolCallId)
    if (tool) return tool
  }
  return undefined
}
/**
 * 兜底挂靠目标：toolCallId 对不上时，**唯一**一张仍在执行的工具卡；
 * 多张 running 时取与帧时刻最近的那张（仍不唯一则放弃）。
 *
 * 为什么不能只用「唯一一张」：并行多工具在跑时（批量 task 是常态），
 * "最近一张 running" 会把 B 的结果错挂到 A 卡上，并把 A 提前置终态——
 * `hasRunningTool` 随即不再计它，这张卡就永远停在假终态。
 *
 * 时间邻近（`frameTs` 与候选卡 `startedAt` 的差最小）是比"取第一张"更准的
 * 二次筛选：omp 的工具结果帧不带自己的开始时刻，但调用卡记着 start 帧到达的
 * 时刻，同一条 toolCall 的 result 只会紧跟在它那卡之后。帧无时间戳时退化为
 * 「唯一一张」语义（与修复前一致，不引入新丢帧）。
 *
 * 仍不唯一（多张同时邻近）时返回 undefined 交给调用方丢弃，与
 * tool_execution_end 路径（同场景直接丢弃）保持同一口径：宁可丢一条输出，
 * 也不产出错误归属。丢弃记 logWarn——丢帧可从日志发现，不再完全静默。
 */
function nearestRunningTool(
  state: TranscriptState,
  frameTs: number | undefined,
  toolCallId: string,
): ToolCallView | undefined {
  const candidates: ToolCallView[] = []
  for (const message of state.messages) {
    for (const tool of message.tools) {
      if (tool.status === 'running') candidates.push(tool)
    }
  }
  if (candidates.length === 0) return undefined
  if (candidates.length === 1) return candidates[0]
  if (frameTs === undefined) {
    logWarn('transcript', 'toolResult 挂靠失败：多张 running 卡且帧无时间戳', { toolCallId })
    return undefined
  }
  // 帧时刻与各卡起始时刻的距离取最小；并列最小视为「仍不唯一」
  let best: ToolCallView | undefined
  let bestDelta = Number.POSITIVE_INFINITY
  let ties = 0
  for (const tool of candidates) {
    const startedAt = tool.startedAt
    if (!Number.isFinite(startedAt) || (startedAt as number) <= 0) continue
    const delta = Math.abs((startedAt as number) - frameTs)
    if (delta < bestDelta) {
      bestDelta = delta
      best = tool
      ties = 1
    } else if (delta === bestDelta) {
      ties += 1
    }
  }
  if (!best || ties > 1) {
    logWarn('transcript', 'toolResult 挂靠失败：多张 running 卡邻近', { toolCallId, ties })
    return undefined
  }
  return best
}


/**
 * update / end 帧 → 工具卡：先在帧自己指向的那条消息上找，找不到再跨全部消息找。
 *
 * 为什么必须回落（实测 18.11.1 会话 01a143d8 的 121 条 bash 调用无一丢失端态，
 * 落盘侧全正常，只有 GUI 实时投影卡住）：omp 的 RPC `ToolExecutionEndEvent`
 * （`modes/rpc/wire/events.ts:65`）**没有 `messageId` 字段**，只有
 * toolCallId/toolName/result/isError。`targetMessage` 因此回落到「最后一条
 * assistant」——而该助手消息是模型在工具执行期间就开始写的下一条回复，
 * 与发起调用的那条并非同一条。工具卡建在旧消息上，`find` 落空，
 * 终态帧被静默丢弃：条目永远停在 running，转圈永不熄灭
 * （hasLiveWork 又以「有工具 running」为活跃证据，hudIdle 恒假，降级也不触发）。
 *
 * id 是权威键：同一会话内工具调用 id 唯一，跨消息找不会串台；
 * 找不到就照旧什么都不做（帧序列乱序时的正常失败）。
 */
function toolOfFrame(state: TranscriptState, frame: RawFrame): ToolCallView | undefined {
  const id = str(frame, 'toolCallId', 'id')
  return targetMessage(state, frame).tools.find((item) => item.id === id) ?? findToolByCallId(state, id)
}

/* ---------- 事件帧归并 ---------- */

/**
 * 把帧上的布尔字段写进 status.hasPendingAsyncWork。
 *
 * 字段缺失时保持原值——宁可沿用上一次已知的真值，也不因为某一帧没带这个字段
 * 就把「在等子代理」的提示撤掉（那会造成提示闪烁）。
 *
 * @param invert 语义相反的字段用（prompt_result.sessionSettled：false 才表示还有活干）
 */
function assignPendingAsyncWork(
  status: AgentStatus,
  frame: RawFrame,
  field: string,
  invert = false,
): void {
  const raw = bool(frame, field)
  if (raw === undefined) return
  status.hasPendingAsyncWork = invert ? !raw : raw
}

/** agent 帧族的成员清单（applyFrame 按它分派） */
const AGENT_FRAMES = new Set(['agent_start', 'agent_end'])
/** message 帧族的成员清单（applyFrame 按它分派） */
const MESSAGE_FRAMES = new Set(['message_start', 'message_update', 'message_end'])
/** tool 帧族的成员清单（applyFrame 按它分派） */
const TOOL_FRAMES = new Set(['tool_execution_start', 'tool_execution_update', 'tool_execution_end'])
/** session 帧族的成员清单（applyFrame 按它分派） */
const SESSION_FRAMES = new Set(['session_info_update', 'model_changed', 'thinking_level_changed', 'fast_mode_changed', 'available_commands_update'])
/** engine 帧族的成员清单（applyFrame 按它分派） */
const ENGINE_FRAMES = new Set(['auto_compaction_start', 'auto_compaction_end', 'manual_compaction_start', 'manual_compaction_end', 'auto_retry_start', 'auto_retry_end', 'retry_fallback_applied', 'retry_fallback_succeeded', 'command_output', 'prompt_result', 'session_settled', 'todo_updated', 'todo_auto_clear', 'loop_updated', 'notice', 'extension_error', 'ttsr_triggered', 'config_warnings_changed', 'advisor_yielded', 'advisor_catchup_start', 'advisor_catchup_end'])
/** subagent 帧族的成员清单（applyFrame 按它分派） */
const SUBAGENT_FRAMES = new Set(['subagent_lifecycle', 'subagent_progress', 'btw_record', 'btw_delta', 'goal_updated'])
/** extension 帧族的成员清单（applyFrame 按它分派） */
const EXTENSION_FRAMES = new Set(['extension_ui_request'])

/**
 * agent 帧族的处理分支：从 `applyFrame` 逐字搬来的若干 case。
 */
function clearAdvisorCatchup(status: AgentStatus): void {
  status.advisorCatchup = false
  status.advisorCatchupNames = []
  status.advisorCatchupStartedAt = 0
}

function applyAgentEventGroup(state: TranscriptState, frame: RawFrame, type: string): void {
  switch (type) {
    case 'agent_start': {
      state.status.streaming = true
      clearAdvisorCatchup(state.status)
      // 新回合开始 = 退避已结束。auto_retry_end 是正常路径，但退避被新回合顶掉时
      // 它可能永不到达（此时 retrying 会挂到会话结束，而 exited 守卫只覆盖进程死亡）。
      //
      // 只清退避窗口，**不清重试 saga**：重试回合的 agent_start 之后，请求真正在途，
      // 而限流下首个 token 可能要几十秒到几分钟——那正是用户报「说好 1 秒后重试却
      // 卡死」的那一段。saga 由 auto_retry_end / 失败终态 / 用户接管收尾。
      // 起点改记在此刻：占位文案接力（「N 秒后发出请求」 → 「已等待 M 秒」），
      // 两段的计数各自从自己的窗口起算，读起来不会先跳一大截。
      if (state.status.retryStartedAt > 0) state.status.retryStartedAt = Date.now()
      state.status.retrying = false
      state.status.retryDeadline = 0
      // 新回合开始，上一轮失败的「桌面层接管」判定作废
      state.status.retryTakeover = false
      // 新回合开始：清掉上一回合的失败标记（侧栏红点 → 橙点）
      state.status.lastRunFailed = false
      // agent 已经自己动起来了，不再是「空等后台唤醒」——侧栏提示必须跟着撤，
      // 否则会出现「正在跑」与「等后台」两个标记同时亮着。
      state.status.hasPendingAsyncWork = false
      break
    }
    case 'agent_end': {
      // awaitingAsyncWork（18.21.0 起的 agent_end 新字段，与 isTerminal 同帧）：
      // 非终态结束里「只有外部工作能唤醒本次 run」的权威标记——后台任务、
      // 还在跑的子代理或排队的同侪消息。它与 hasPendingAsyncWork 同源同义，
      // 但发在回合结束的那一刻，比等下一帧 session_settled 更早到位。
      // 只在字段存在时写入：老版本 omp 不带它，缺失即保持现值（同 assignPendingAsyncWork）。
      if (bool(frame, 'awaitingAsyncWork') !== undefined) {
        state.status.hasPendingAsyncWork = bool(frame, 'awaitingAsyncWork') === true
      }
      if (bool(frame, 'isTerminal') !== false) {
        state.status.streaming = false
        clearAdvisorCatchup(state.status)
        // 兜底收 saga：某些终止路径（上游直接结束、扩展报错）不发 auto_retry_end，
        // 不清的话 retryStartedAt 会留到下一次失败，把「已等待 N 秒」从旧起点算起。
        // 只清非退避期（retrying=true 说明退避还在，settle 只是上一回合的收尾）。
        if (!state.status.retrying) {
          state.status.retryAttempt = 0
          state.status.retryMaxAttempts = 0
          state.status.retryStartedAt = 0
          state.status.retryProduced = false
        }
      }
      break
    }
  }
}

/**
 * message 帧族的处理分支：从 `applyFrame` 逐字搬来的若干 case。
 */
function applyMessageEventGroup(state: TranscriptState, frame: RawFrame, type: string): void {
  switch (type) {
    case 'message_start':
    case 'message_update':
    case 'message_end': {
      applyMessageEvent(state, type, frame)
      break
    }
  }
}

/**
 * 解析工具结果里的后台任务状态（omp 的 `details.async`）：
 * - `running` = 调用返回时任务仍在后台跑；
 * - `completed / failed / cancelled` = 任务真正结束（同一 toolCallId 的
 *   tool_execution_update 的 `partialResult.details.async.state`）。
 * 普通工具 / 老版本 omp 没有这个结构时返回 undefined（不置位也不清）。
 */
function backgroundJobState(details: unknown): 'running' | 'settled' | undefined {
  if (!isRecord(details)) return undefined
  const asyncJob = details.async
  if (!isRecord(asyncJob)) return undefined
  const state = str(asyncJob, 'state')
  if (state === 'running') return 'running'
  if (state === 'completed' || state === 'failed' || state === 'cancelled') return 'settled'
  return undefined
}

/** 按工具结果 details 置位 / 清除 backgroundJob（实时帧与历史恢复共用同一判据） */
function applyBackgroundJobState(tool: ToolCallView, details: unknown, restored = false): void {
  const state = backgroundJobState(details)
  if (state === 'running') {
    const jobId = isRecord(details) && isRecord(details.async) ? str(details.async, 'jobId') : ''
    tool.backgroundJob = { ...(jobId ? { jobId } : {}), ...(restored ? { restored: true } : {}) }
  } else if (state === 'settled') {
    delete tool.backgroundJob
  }
}

/** 清掉历史恢复的后台任务标记（快照确认已无在途工作时用；实时标记仍由终态 update 帧清） */
function clearRestoredBackgroundJobs(state: TranscriptState): void {
  for (const message of state.messages) {
    for (const tool of message.tools) {
      if (tool.backgroundJob?.restored) delete tool.backgroundJob
    }
  }
}

/**
 * 工具终态：成功标志两套（success 老协议 / isError RPC 契约取反），
 * 都缺失时按 status 文本判，兜底 unknown。
 */
function toolTerminalStatus(
  successFlag: boolean | undefined,
  errorFlag: boolean | undefined,
  statusText: string | undefined,
): 'success' | 'error' | 'unknown' {
  if (successFlag !== undefined) return successFlag ? 'success' : 'error'
  if (errorFlag !== undefined) return errorFlag ? 'error' : 'success'
  if (statusText === 'error' || statusText === 'success') return statusText
  return 'unknown'
}

/**
 * tool 帧族的处理分支：从 `applyFrame` 逐字搬来的若干 case。
 */
function applyToolEventGroup(state: TranscriptState, frame: RawFrame, type: string): void {
  switch (type) {
    case 'tool_execution_start': {
      // RPC 契约键名是 toolCallId/toolName（id/name 是 SDK 事件流老键），两套都认
      const callId = str(frame, 'toolCallId', 'id')
      // start 也先跨消息查重（update/end 已走 toolOfFrame 同口径）：start 帧缺
      // messageId 且期间已有新 assistant 时，targetMessage 会落到新消息上再建一张
      // 同 id 卡——upsertTool 只在同一条消息内查重，旧卡永远停在 running，
      // 界面同 id 两张卡（ocr 第三轮审计）
      const existing = findToolByCallId(state, callId)
      const host = existing && state.messages.find((item) => item.tools.includes(existing))
      const message = host ?? targetMessage(state, frame)
      const tool = existing ?? upsertTool(message.tools, callId, str(frame, 'toolName', 'name') || 'tool')
      tool.argsText = stringifyArgs(field(frame, 'args') ?? field(frame, 'arguments'))
      tool.status = 'running'
      // 记起始时刻（重复 start 帧不覆盖，保证已运行时长单调）
      tool.startedAt ??= Date.now()
      tool.lastActivityAt = Date.now()
      // 工具卡片已经可见 = 有产出了，撤掉「等待回应」与顾问等待占位
      state.status.awaitingResponse = false
      clearAdvisorCatchup(state.status)
      // 重试回合里出现工具卡同样算产出：卡片在走，占位不该再压在上面
      if (state.status.retryStartedAt > 0) state.status.retryProduced = true
      break
    }
    case 'tool_execution_update': {
      const tool = toolOfFrame(state, frame)
      if (tool) {
        // omp 的 partialResult 是当前累积全量快照（bash/streaming-output 每次发完整
        // preview + trace），按覆盖处理；旧键 partialOutput/delta/chunk/output 才是增量。
        // 全量帧逐帧 += 会重复拼接并把渲染进程拖慢（2026-11-17 OOM 定案，见 clampToolText）。
        const partial = field(frame, 'partialResult')
        const full = toolResultText(partial)
        if (full) {
          tool.output = clampToolText(full)
        } else {
          const delta = toolResultText(str(frame, 'partialOutput', 'delta', 'chunk', 'output'))
          if (delta) tool.output = clampToolText(tool.output + delta)
        }
        // 刷新自身活动时刻：存活上界按它判（见 ToolCallView.lastActivityAt）
        tool.lastActivityAt = Date.now()
        // 后台任务结束走同一 toolCallId 的 update 帧（partialResult.details.async 终态）→ 撤标记
        applyBackgroundJobState(tool, isRecord(partial) ? partial.details : undefined)
      }
      break
    }
    case 'tool_execution_end': {
      const tool = toolOfFrame(state, frame)
      if (tool) {
        // RPC 契约输出在 result.content，老帧直接给 output 字符串
  const result = field(frame, 'result')
  const output = toolResultText(result) || str(frame, 'output') || toolResultText(field(frame, 'output'))
  // 终态是纯图片时（toolResultText 返回空串）要**清掉**流式期间累积的 partial 文本：
  // 上一轮修复后终态不再整体覆盖，若只在有文本时赋值，残留的半截 base64 会与缩略图并存
  if (output) tool.output = clampToolText(output)
  else if (toolResultImages(result).length > 0) tool.output = ''
  // 图片部分单独收（read/inspect_image 读图、bash 提取终端图形、generate_image 生成图）
  const images = toolResultImages(result)
        if (images.length) tool.images = images
        const browser = parseBrowserDetailsFromTool(
          tool.name,
          isRecord(result) ? result.details : undefined,
        )
        if (browser) tool.browserDetails = browser
        else delete tool.browserDetails
        tool.status = toolTerminalStatus(
          bool(frame, 'success'),
          bool(frame, 'isError'),
          str(frame, 'status'),
        )
        tool.durationMs = num(frame, 'durationMs', 'duration_ms', 'duration')
        // 裁剪说明：omp 裁过的输出必须在卡片上说明裁了什么，否则用户看到的
        // 是「不完整但没有任何提示」的一段文本（实测 8709 行只显示 1001 行）
        const truncation = parseToolTruncation(isRecord(result) ? result.details : undefined)
        if (truncation) tool.truncation = truncation
        else delete tool.truncation
        // 调用返回时任务仍在后台跑（bash 自动转后台 / eval / task）：details.async.state === 'running'
        applyBackgroundJobState(tool, isRecord(result) ? result.details : undefined)
        // 结束时刻（客户端时钟）：轮计时证据之一（被打断的轮里它常晚于最后一条消息的 completedAt）
        tool.endedAt = Date.now()
        tool.lastActivityAt = tool.endedAt
        recordFileChange(state, tool)
      }
      break
    }
  }
}

/**
 * session 帧族的处理分支：从 `applyFrame` 逐字搬来的若干 case。
 */
function applySessionEventGroup(state: TranscriptState, frame: RawFrame, type: string): void {
  switch (type) {
    case 'session_info_update': {
      state.status.sessionId = str(frame, 'sessionId') || state.status.sessionId
      state.status.sessionName = str(frame, 'sessionName', 'title') || state.status.sessionName
      const file = str(frame, 'sessionFile')
      if (file) {
        state.status.sessionFile = file
        sessionFileObserver?.(file)
      }
      break
    }
    case 'model_changed': {
      assignModel(state.status, modelSelector(field(frame, 'model')))
      break
    }
    case 'thinking_level_changed': {
      state.status.thinkingLevel = str(frame, 'thinkingLevel', 'level') || state.status.thinkingLevel
      break
    }
    case 'fast_mode_changed': {
      state.status.fastMode = bool(frame, 'enabled', 'fastMode') ?? state.status.fastMode
      break
    }
    case 'available_commands_update': {
      applyCommands(state, list(frame, 'commands'))
      break
    }
  }
}

/**
 * engine 帧族的处理分支：从 `applyFrame` 逐字搬来的若干 case。
 */
function applyEngineEventGroup(state: TranscriptState, frame: RawFrame, type: string): void {
  switch (type) {
    case 'auto_compaction_start': {
      state.status.compacting = true
      // 19.5.0 起 compaction.idleEnabled 默认开启：空闲冷恢复触发压缩时给出明确说明，
      // 避免用户看到「上下文接近上限」的旧提示而误解。
      const reason = str(frame, 'reason')
      pushSystem(
        state,
        i18n.global.t(reason === 'idle' ? 'omp.engineCompactIdleRunning' : 'omp.engineCompactRunning'),
      )
      break
    }
    case 'auto_compaction_end': {
      state.status.compacting = false
      // 结束帧带终态：aborted（被中断）/ skipped（无事可做）/ errorMessage（失败）
      // 都可能出现。此前无条件写「压缩完成」，失败与中断也被报成成功——用户按提示
      // 以为上下文已经瘦身，实际没有。
      //
      // 判定顺序：**skipped 优先于 errorMessage**。实测 omp 18.14.0 的形态是
      // `{skipped:true, errorMessage:"Nothing to compact (session too small)"}`——
      // skipped 时 errorMessage 说的是「为什么跳过」，不是「失败原因」。先判
      // errorMessage 会把「无需压缩」误报成「压缩失败」。
      // （omp 自己的 schema 注释也是这个意思：skipped = "There was nothing to
      // compact; errorMessage says why"。）
      const aborted = bool(frame, 'aborted') === true
      const skipped = bool(frame, 'skipped') === true
      const failure = str(frame, 'errorMessage')
      // 三种终态都要有回执：start 已经推过「正在压缩…」，若这里对 aborted/skipped
      // 一声不吭，转录里就留一条永远悬空的进行中提示，用户分不清是还在跑还是已结束。
      if (aborted) pushSystem(state, i18n.global.t('omp.engineCompactCancelled'))
      else if (skipped) {
        // skipped 的 errorMessage 是「为什么跳过」的说明：有就带上，没有就不带
        pushSystem(state, failure ? i18n.global.t('omp.engineCompactSkippedDetail', { detail: failure }) : i18n.global.t('omp.engineCompactSkipped'))
      } else if (failure) pushSystem(state, i18n.global.t('omp.engineCompactFailed', { detail: failure }))
      else pushSystem(state, i18n.global.t('omp.engineCompactDone'))
      break
    }
    case 'manual_compaction_start': {
      state.status.compacting = true
      // 手动压缩（18.13.3+）与自动压缩同构，唯一差别是它**先 abort 当前 live turn**。
      // 没有这行，用户看到的是「回合凭空停了 → 一个压缩完成的 toast」，中间那步
      // 无从解释。mode 是 `/compact <mode>` 的子命令名，带上让用户知道用的哪种压缩。
      const mode = str(frame, 'mode')
      pushSystem(state, mode ? i18n.global.t('omp.manualCompactRunningMode', { mode }) : i18n.global.t('omp.manualCompactRunning'))
      break
    }
    case 'manual_compaction_end': {
      state.status.compacting = false
      // 判定顺序与 auto_compaction_end 完全一致（omp 19.x 的 payload 形状相同）：
      // aborted → skipped → errorMessage → 成功。手动压缩的 skipped 同样带
      // errorMessage（实测 "Nothing to compact (session too small)"），
      // 那句话是「为什么跳过」的解释，不是失败原因。
      const aborted = bool(frame, 'aborted') === true
      const skipped = bool(frame, 'skipped') === true
      const failure = str(frame, 'errorMessage')
      if (aborted) pushSystem(state, i18n.global.t('omp.manualCompactCancelled'))
      else if (skipped) {
        pushSystem(state, failure ? i18n.global.t('omp.manualCompactSkippedDetail', { detail: failure }) : i18n.global.t('omp.manualCompactSkipped'))
      } else if (failure) pushSystem(state, i18n.global.t('omp.manualCompactFailed', { detail: failure }))
      else pushSystem(state, i18n.global.t('omp.manualCompactDone'))
      break
    }
    case 'auto_retry_start': {
      // 桌面层接管：rpc-client 正在中止这次重试，引擎的退避文案与状态位都不该出现
      if (state.status.retryTakeover) break
      // 退避期间会话既不流式也不结束，界面需要据此提供「取消重试」入口
      state.status.retrying = true
      const attempt = num(frame, 'attempt') ?? 0
      const maxAttempts = num(frame, 'maxAttempts') ?? 0
      const delayMs = Math.max(0, num(frame, 'delayMs') ?? 0)
      // saga 信息：退避结束后界面还要靠它继续显示「正在重试（第 a/b 次）」。
      // 重试次数与起始时刻按**首次**一帧记：同一 saga 里 omp 每轮都发
      // auto_retry_start，逐帧覆盖会让「已等待 N 秒」每轮归零。
      if (state.status.retryStartedAt === 0) state.status.retryStartedAt = Date.now()
      state.status.retryAttempt = attempt
      state.status.retryMaxAttempts = maxAttempts
      // 新一轮退避 = 上一轮的产出已作废（omp 会剥掉失败的助手回合重发）
      state.status.retryProduced = false
      // 到期时刻交给界面做实时倒计时；文案里的秒数向上取整且下限 1 —— omp 首次
      // 退避按 500ms×抖动算只有 375~500ms，Math.round 会落成 0，
      // 「0 秒后自动重试」读起来就是倒计时走完了却没动静（本次修复的病灶）。
      state.status.retryDeadline = Date.now() + delayMs
      const delaySec = Math.max(1, Math.ceil(delayMs / 1000))
      pushSystem(
        state,
        i18n.global.t('omp.engineRetryWaiting', {
          attempt: attempt || '?',
          total: maxAttempts || '?',
          seconds: delaySec,
        }),
      )
      break
    }
    case 'auto_retry_end': {
      // 桌面层接管引发的中止不是用户取消：引擎的收尾文案同样静音
      const takenOver = state.status.retryTakeover
      clearRetryState(state)
      if (takenOver) break
      // 三态判定：success=true 报成功；success=false 报取消/失败；**字段缺失报中性**。
      // 旧实现无条件中性「重试结束」；上一轮修复把缺失值落进了「成功」分支——
      // 一旦某版本在异常路径上省略 success，失败会被正面误报，方向与本次修复
      // 要消灭的「失败被抹掉」相反。缺失 ≠ 成功。
      if (bool(frame, 'success') === true) {
        pushSystem(state, i18n.global.t('omp.engineRetryResumed'))
        break
      }
      if (bool(frame, 'success') === false) {
        const detail = str(frame, 'finalError')
        // 只认 omp 自己的终态短句的前缀。omp 唯一的取消文案以 "Retry cancelled" 开头
        // （abortRetry 路径），而 finalError 常常是「本机说明 + 上游原始报错」的拼接，
        // 上游报错里出现 "canceled/cancelled" 很常见（gRPC 的 context canceled、
        // HTTP 客户端 abort 文案）——子串匹配会把真实失败报成「已取消」，失败信号被抹掉。
        // 前缀锚定（不带 $）： omp 自家文案加后缀（句点等）时仍判为取消，而上游拼接
        // 报错几乎不会以这个词开头。
        if (/^retry cancell?ed/i.test(detail.trim())) {
          pushSystem(state, i18n.global.t('omp.engineRetryCancelled'))
          break
        }
        pushSystem(
          state,
          detail
            ? i18n.global.t('omp.engineRetryGaveUp', { detail })
            : i18n.global.t('omp.engineRetryGaveUpNoDetail'),
        )
        break
      }
      pushSystem(state, i18n.global.t('omp.engineRetryEnded'))
      break
    }
    case 'retry_fallback_applied': {
      // 模型降级链生效：omp 因失败换到备选模型。没有这条系统行时，用户只能看到
      // 裸 model_changed 触发的状态刷新，模型变了却不知为何变（18.4.x 起可用）。
      const from = str(frame, 'from')
      const to = str(frame, 'to')
      const role = str(frame, 'role')
      const reason = str(frame, 'reason')
      if (to) {
        // 走 i18n：转录系统行在英文界面下也必须可读（同批其它界面已全部双语）。
        // from 缺失时用 to 占位，避免出现「→ B」这种半截文案。
        const origin = from || to
        pushSystem(
          state,
          role
            ? reason
              ? i18n.global.t('omp.retryFallbackAppliedReason', { from: origin, to, role, reason })
              : i18n.global.t('omp.retryFallbackAppliedRole', { from: origin, to, role })
            : i18n.global.t('omp.retryFallbackApplied', { from: origin, to }),
        )
      }
      break
    }
    case 'retry_fallback_succeeded': {
      const model = str(frame, 'model')
      if (model) pushSystem(state, i18n.global.t('omp.retryFallbackSucceeded', { model }))
      break
    }
    case 'command_output': {
      // 内置斜杠命令的本地输出：不起 agent 回合，也没有 message_* 帧，只有这一路文本
      const text = str(frame, 'text', 'content', 'output', 'message')
      const command = slashLineOf(state.lastPrompt)
      // 内部维护命令（如 `/mcp reload`）不写进消息流：命令是桌面端代发的，回显也是
      // 引擎的实现细节，结果由宿主 toast 呈现。
      if (text && !state.silentCommand) pushCommand(state, text, command)
      // 该路径同样没有任何会清占位的帧（老版本 omp 不发 prompt_result 时的兜底）：
      // 非流式时的本地命令输出一到，就收掉「思考中」
      if (!state.status.streaming) state.status.awaitingResponse = false
      break
    }
    case 'prompt_result': {
      // 内部命令的静默窗口到此为止：下一帧命令输出恢复记账
      state.silentCommand = false
      // 本地斜杠命令的终态标记（agentInvoked=false）：整条路径没有 agent/message 帧，
      // 收到它才能把「思考中」占位收起来
      state.status.awaitingResponse = false
      // 每条被接受的 prompt 恰好发一次。sessionSettled=false 表示「agent 已经让出，
      // 但后台任务还会注入后续回合把它唤醒」——正是「会话静默却仍在进行」的那一态。
      // 注意语义与 hasPendingAsyncWork 相反，这里要取反。
      assignPendingAsyncWork(state.status, frame, 'sessionSettled', true)
      // 终态（18.13.0 起）：status = completed / aborted / error，error 时带结构化
      // { message, provider?, model?, httpStatus?, retryable, code? }。此前整个 error
      // 对象被丢弃，provider 侧失败只能看到 agent_end 的 stopReason=error 消息，
      // 「为什么失败、该不该重试」全靠猜。
      // cost_cap 单列：session.maxCost 触顶后 omp 不再发请求，用户看到的是
      // 「回合没跑完就停了」，不给口径会被当成卡死。
      //
      // 只在**本回合还没有失败行**时补：message_end(stopReason=error) 已经为同一
      // 失败推过一行（lastRunFailed 是它的置位证据），两帧描述的是同一次失败，
      // 各推一行会让会话流里出现两条重复的失败说明。
      const status = str(frame, 'status')
      if (status === 'error' && !state.status.lastRunFailed) {
        const error = field(frame, 'error')
        const message = isRecord(error) ? str(error, 'message') : str(frame, 'error')
        const code = isRecord(error) ? str(error, 'code') : ''
        const detail = message || i18n.global.t('omp.promptResultErrorNoDetail')
        pushSystem(
          state,
          code === 'cost_cap'
            ? i18n.global.t('omp.promptResultCostCap', { detail })
            : i18n.global.t('omp.promptResultError', { detail }),
        )
      }
      // completed / aborted 不补系统行：abort 是用户自己按的，已经有明确意图；
      // completed 的正常结束由 assistant 消息本身呈现。
      break
    }
    case 'session_settled': {
      // 整个 session 静默才是最终兜底；若新一轮已进入 streaming，迟到的旧 settled 不能清掉它的等待态。
      if (!state.status.streaming) {
        state.status.awaitingResponse = false
        clearAdvisorCatchup(state.status)
      }
      // 这帧同时带着「后台是否仍有活干」——settled 不等于做完了，可能只是暂时没有轮次。
      // 丢了它，界面就无法区分「在等子代理」和「卡死」。
      assignPendingAsyncWork(state.status, frame, 'hasPendingAsyncWork')
      break
    }
    case 'todo_updated': {
      // 19.8.7+：清单变化帧直接带完整 phases（除 todo 工具外，/goal、/plan 等引擎侧
      // 改动也走这里），直写面板省一次 get_state 补拉；空数组 = 计划被清空。
      // 解析与快照同一条路径（parseTodoPhases），两处视图不会分叉。
      const phases = list(frame, 'phases')
      if (phases) state.todos = parseTodoPhases(phases)
      break
    }
    case 'todo_auto_clear': {
      // omp 判定计划已作废并清空（无字段帧）：面板必须同步清掉，不能留残影
      state.todos = []
      break
    }
    case 'loop_updated': {
      // 19.8.7+：循环模式变化（开启 / 计数 / 暂停 / 结束），帧内带完整 LoopState 或 null
      state.loop = parseLoopState(field(frame, 'loop'))
      break
    }
    case 'notice': {
      // 动态设备挂载公告（omp 每次挂上 MCP 工具就发一条 `xd://: mounted <工具名,…>`）：
      // 设备清单是技术噪音，MCP 可用性由能力面板单独呈现，不进对话流。
      if (isDeviceRosterNotice(frame, str(frame, 'content', 'text', 'message'))) break
      const raw = str(frame, 'content', 'text', 'message')
      if (raw) {
        const localized = persistenceNoticeText(raw)
        // 未识别的 notice 记样本：omp 换措辞（如设备公告文案漂移那次）时，
        // 日志里有原文可对照，不必再裸起 omp --mode rpc 抓帧。
        // warn 档：默认落盘，用户回传日志即可定位，无需先指导其开 Debug。
        if (!localized) {
          logWarn('transcript', 'notice 未命中已知句式，按原文透传', { source: str(frame, 'source'), text: raw.slice(0, 200) })
        }
        pushSystem(state, localized?.text ?? raw)
        // 会话文件改存他处属于需要用户关注的异步事件 → 右上角通知；
        // 租约守护进程暂时断连（自动重试）与未识别的 notice 只进会话流，不弹窗打扰。
        if (localized?.notify) {
          noticeHandler?.({ title: i18n.global.t('omp.sessionFileDivertedTitle'), message: localized.text })
        }
      }
      break
    }
    case 'extension_error': {
      state.lastError = str(frame, 'error', 'message', 'content') || '扩展执行出错'
      state.status.lastRunFailed = true
      // 失败三件套同批刷新：extension_error 帧不带结构化错误码，
      // 扩展错误不属于模型请求，即使报文命中临时故障特征也不应重试（统一判定只用于模型失败），
      // 但时刻与原文必须属于本次失败——否则 agent_end 收尾时会沿用上一轮模型失败的
      // 旧码与旧报文，拦截规则拿旧文本误判、错误码命中时还会对扩展错误回合安排 /retry
      state.status.lastErrorStatus = 0
      state.status.lastErrorFromExtension = true
      state.status.lastFailureAt = Date.now()
      state.status.lastErrorText = state.lastError
      pushSystem(state, `扩展错误：${state.lastError}`)
      break
    }
    case 'ttsr_triggered': {
      // 时间旅行流规则命中：引擎中断当前流、按规则重发。没有这行，用户只看到
      // 同一段内容重来一遍，完全无从解释。
      const rules = list(frame, 'rules')
      const names = Array.isArray(rules)
        ? rules
            .map((rule) => (isRecord(rule) ? str(rule, 'name', 'id', 'rule') : typeof rule === 'string' ? rule : ''))
            .filter((name) => name.length > 0)
        : []
      pushSystem(state, names.length ? i18n.global.t('omp.ttsrTriggeredRules', { list: names.join(i18n.global.t('omp.listSeparator')) }) : i18n.global.t('omp.ttsrTriggered'))
      break
    }
    case 'config_warnings_changed': {
      // config.yml / 发现层的警告：配置错误的唯一权威来源。不放行时坏配置完全静默。
      const raw = list(frame, 'warnings') ?? list(frame, 'entries')
      const texts = Array.isArray(raw)
        ? raw
            .map((item) => (isRecord(item) ? str(item, 'message', 'text', 'warning', 'key') : typeof item === 'string' ? item : ''))
            .filter((text) => text.length > 0)
        : []
      const fallback = str(frame, 'message', 'text', 'warning')
      const all = fallback && !texts.includes(fallback) ? [fallback, ...texts] : texts
      if (all.length) {
        const detail = all.join(i18n.global.t('omp.sentenceSeparator'))
        pushSystem(state, i18n.global.t('omp.configWarning', { detail }))
        // 配置坏了用户必须知道（不是本回合的问题、不会自己恢复）→ 右上角通知。
        // 沿用 notice 的分工：系统行留痕，通知负责打扰。
        noticeHandler?.({ title: i18n.global.t('omp.configWarningTitle'), message: detail })
      }
      break
    }
    case 'advisor_yielded': {
      // 第二模型审查产出了笔记：笔记本体走 custom 消息（已单独渲染），
      // 这帧只说明「审查确实跑了」，避免用户把那条笔记误当成主模型的自我修正。
      pushSystem(state, i18n.global.t('omp.advisorYielded'))
      break
    }
    case 'advisor_catchup_start': {
      state.status.advisorCatchup = true
      state.status.advisorCatchupNames = stringsOf(list(frame, 'advisors')) ?? []
      state.status.advisorCatchupStartedAt = Date.now()
      break
    }
    case 'advisor_catchup_end': {
      clearAdvisorCatchup(state.status)
      break
    }
  }
}

/**
 * subagent 帧族的处理分支：从 `applyFrame` 逐字搬来的若干 case。
 */
function applySubagentEventGroup(state: TranscriptState, frame: RawFrame, type: string): void {
  switch (type) {
    case 'subagent_lifecycle':
    case 'subagent_progress': {
      applySubagentFrame(state, frame)
      break
    }
    case 'btw_record': {
      // 每次生命周期变化推全量记录（末帧胜出），所以直接覆盖即可；
      // omp 19.4.3+ 把解析出的 steering prompt 放在帧顶层 frame.inject（不在 record 内）
      const record = parseBtwRecord(field(frame, 'record'), str(frame, 'inject'))
      if (record) upsertBtwRecord(state, record)
      break
    }
    case 'btw_delta': {
      applyBtwDelta(state, str(frame, 'recordId'), str(frame, 'delta'))
      break
    }
    case 'goal_updated': {
      // 目标变更（宿主 goal 命令或 agent 自己的 goal 工具）。
      // 帧同时带 goal 与 state（实测），但 state 在契约里是**可选**字段：缺它时退回
      // 用顶层 goal 自己拼，否则一次「只有 goal」的帧会把活动目标静默清空。
      state.goal = parseGoalState(field(frame, 'state')) ?? parseGoalState(frame)
      break
    }
  }
}

/**
 * extension 帧族的处理分支：从 `applyFrame` 逐字搬来的若干 case。
 */
function applyExtensionEventGroup(state: TranscriptState, frame: RawFrame, type: string): void {
  switch (type) {
    case 'extension_ui_request': {
      const method = str(frame, 'method')
      // setStatus / setWidget 是免交互的（omp 不等回复），但内容要留一份给界面渲染：
      // 此前它们只走下面的 silentRequests 分支被丢弃，插件状态全沉底。
      if (method === 'setStatus') applyExtStatus(state, frame)
      else if (method === 'setWidget') applyExtWidget(state, frame)
      // set_editor_text 的正文要真的落到输入框：扩展用它预填提示词，
      // 只静默应答等于把功能扔掉。走与 setStatus 同款的「解析层只留数据」约定：
      // 存进状态，由宿主（ComposerBar）决定要不要采纳。
      if (method === 'set_editor_text') applyEditorText(state, frame)
      if (method && SILENT_UI_METHODS[method]) {
        state.silentRequests.push({ id: str(frame, 'id', 'requestId'), method })
        trimToLimit(state.silentRequests, MAX_SILENT_REQUESTS)
        break
      }
      state.uiRequests.push(parseUiRequest(frame))
      trimToLimit(state.uiRequests, MAX_UI_REQUESTS)
      break
    }
  }
}

/**
 * 应用一帧 omp RPC 事件到转录状态。
 *
 * 原来 34 个 case 挤在一个 340 行的 switch 里：新增帧类型时容易改错分支，
 * 测试也难以穷举。这里按帧族分派到各自的 GROUP 函数，各族互不重叠。
 * 分派表（*_FRAMES）与各函数体内的 case 必须一致——漏一边就是静默丢帧，
 * 而静默丢帧在本文件里有前科（曾因缺 serde alias 丢过 session_open 帧）。
 */
export function applyFrame(state: TranscriptState, frame: RawFrame): void {
  const type = str(frame, 'type')
  // 回合结束：无论有没有产出，都不再等待回应（没产出的失败原因由系统行给出）
  if (type === 'agent_end') state.status.awaitingResponse = false
  if (AGENT_FRAMES.has(type)) applyAgentEventGroup(state, frame, type)
  else if (MESSAGE_FRAMES.has(type)) applyMessageEventGroup(state, frame, type)
  else if (TOOL_FRAMES.has(type)) applyToolEventGroup(state, frame, type)
  else if (SESSION_FRAMES.has(type)) applySessionEventGroup(state, frame, type)
  else if (SUBAGENT_FRAMES.has(type)) applySubagentEventGroup(state, frame, type)
  else if (EXTENSION_FRAMES.has(type)) applyExtensionEventGroup(state, frame, type)
  else if (ENGINE_FRAMES.has(type)) applyEngineEventGroup(state, frame, type)
  // 未识别的 type：保持原 default 分支的 no-op。
  // 只在结构显著增长或回合结束时全量统计；流式分片只追加/更新现有消息，
  // 高频全量扫描会把主线程耗在遍历旧消息上。
  if (
    type === 'agent_start' ||
    type === 'agent_end' ||
    type === 'message_start' ||
    type === 'message_end' ||
    type === 'tool_execution_start' ||
    type === 'tool_execution_end' ||
    type === 'command_output' ||
    type === 'prompt_result' ||
    type === 'notice' ||
    type === 'extension_error' ||
    type === 'auto_compaction_start' ||
    type === 'auto_compaction_end' ||
    type === 'manual_compaction_start' ||
    type === 'manual_compaction_end' ||
    type === 'auto_retry_start' ||
    type === 'auto_retry_end' ||
    type === 'retry_fallback_applied' ||
    type === 'retry_fallback_succeeded' ||
    type === 'ttsr_triggered' ||
    type === 'config_warnings_changed' ||
    type === 'advisor_yielded' ||
    (type === 'session_info_update' && state.messages.length === 0)
  ) {
    enforceTextBudget(state)
  }
}

/** 系统行监听（自动切换引擎等消费方注册）：pushSystem 时回调 */
let systemLineListener: ((text: string) => void) | null = null

export function setSystemLineListener(listener: ((text: string) => void) | null): void {
  systemLineListener = listener
}

/** 供宿主侧（自动重试等引擎）在会话流里插一条系统行：与 omp 自身提示同构 */
export function pushSystemLine(state: TranscriptState, text: string): void {
  pushSystem(state, text)
}

/**
 * 收掉整套重试状态（退避 + saga）。引擎侧由 auto_retry_end 帧驱动，
 * 桌面端错误码重试在自己的取消 / 失败 / 成功出口调用。
 */
export function clearRetryState(state: TranscriptState): void {
  const status = state.status
  status.retrying = false
  status.retryDeadline = 0
  status.retryAttempt = 0
  status.retryMaxAttempts = 0
  status.retryStartedAt = 0
  status.retryProduced = false
  status.retryTakeover = false
}

/**
 * 引擎自己写入转录的**结构性条目** → 一行系统提示。
 *
 * 为什么不能按角色归一：omp 的 AgentMessage 除 user/assistant/system 外还有
 * compactionSummary / branchSummary / custom / hookMessage / fileMention /
 * bashExecution / pythonExecution。历史分页此前只放行 user+assistant，于是压缩过的长会话
 * **恢复后看不到压缩点**——用户既不知道上下文被压过、也看不到摘要；
 * 分支摘要同样凭空消失。实时流里 custom（含 advisor 的审查笔记就是其中一种）
 * 被当普通 assistant 正文渲染，丢了它的语义。
 *
 * 这里把它们收敛成一条可读的系统行而不是正文：这些条目的 content 是结构化摘要，
 * 按 assistant 正文渲染会让模型摘要与模型发言混为一谈。id 沿用条目 id（若有），
 * 使同一批历史重复加载时仍能按 id 去重。
 *
 * 只收这几个角色：fileMention（@ 文件引用正文会重复展示引用内容）、bashExecution /
 * pythonExecution（实时路径已有 tool_execution_* 工具卡承载，重复渲染只会噪音）。
 *
 * 静态角色表用 Record 而非 Set：成员与文案都是编译期字面量，没有运行时增删。
 */
const ENGINE_NOTE_LABELS: Record<string, string> = {
  compactionSummary: 'omp.engineNoteCompaction',
  branchSummary: 'omp.engineNoteBranch',
  custom: 'omp.engineNoteCustom',
  hookMessage: 'omp.engineNoteHook',
}

/**
 * omp 写给模型的内部信封（后台任务完成、迟到的 LSP 诊断、技能触发提示等）：
 * 整条不是给人读的正文，原样落行会把 XML 标签和工具级细节摊进对话。
 */
const SYSTEM_NOTICE_ENVELOPE = /^<system-notice>[\s\S]*<\/system-notice>$/

/**
 * `skill-prompt` 是**用户发起的请求**，不是引擎笔记。
 *
 * omp 把 `/skill:<名> <参数>` 记成 custom 条目（磁盘 entry 形态 type:"custom_message"，
 * 实时/分页是 role:"custom"）：正文是整段 SKILL.md + `User: <参数>`，真正的提问在
 * `details.args` 里。桌面端此前把它当 ENGINE_NOTE_LABELS.custom 渲染成一行
 * 「引擎提示：<整段技能全文>」，于是用户消息在转录、问题历史、会话树里同时消失。
 * 这里按 omp 自己的口径（`isUserRequestEntry`：attribution === "user"）还原成用户消息，
 * 正文与 omp TUI 的 `titleTextFromSkillPrompt` 一致：`/skill:<名> <参数>`。
 *
 * 自动加载的技能（autoloadSkills）同为 skill-prompt，但 display:false 且 attribution
 * 缺省，属于上下文注入，不在此列（仍走引擎笔记，保持不可见）。
 */
function skillPromptText(raw: RawFrame): string | null {
  if (str(raw, 'customType') !== 'skill-prompt') return null
  const details = sub(raw, 'details')
  if (!details) return null
  const name = str(details, 'name').trim()
  if (!name) return null
  const args = str(details, 'args').trim()
  const prompt = str(details, 'prompt').trim()
  // 与 omp skillPromptTitleInput 同序：显式 prompt → 名称+参数 → 名称
  const text = prompt || (args ? `/skill:${name} ${args}` : `/skill:${name}`)
  if (str(raw, 'attribution') === 'user') return text
  // 兜底：omp 未写 attribution 时，只有「可见 + 带用户参数/prompt」才认定为用户请求
  if (!str(raw, 'attribution') && bool(raw, 'display') !== false && (args || prompt)) return text
  return null
}

/**
 * `launch-completion` = 受管后台进程（daemon）的结束通知。
 *
 * omp 记成 custom 条目：正文是英文模板 `Supervised process <名> failed with exit code 127.`，
 * 结构化明细在 `details.daemons`（name / state / exitCode）。此前按通用 custom 渲染成
 * 「引擎提示：Supervised process … failed with exit code 127.」——中英混杂的原始报文，
 * 用户既看不出这是自己拉起的后台进程，也看不出失败原因。判据沿用 omp 自己的
 * （state==='failed' 或 exitCode≠0 即失败），译成中文系统行。
 */
function daemonNoticeText(raw: RawFrame): string | null {
  if (str(raw, 'customType') !== 'launch-completion') return null
  const details = sub(raw, 'details')
  const daemons = details ? list(details, 'daemons') : null
  const lines: string[] = []
  for (const item of daemons ?? []) {
    if (!isRecord(item)) continue
    const name = str(item, 'name').trim()
    if (!name) continue
    const exitCode = num(item, 'exitCode')
    const failed = str(item, 'state') === 'failed' || (exitCode !== undefined && exitCode !== 0)
    const head = i18n.global.t(failed ? 'omp.engineDaemonFailed' : 'omp.engineDaemonCompleted', { name })
    lines.push(exitCode === undefined ? head : `${head}${i18n.global.t('omp.engineDaemonExitCode', { code: exitCode })}`)
  }
  if (lines.length) return lines.join(i18n.global.t('omp.sentenceSeparator'))
  // 没有 details（老版本 omp / 裁剪过的历史）：从英文正文里回捞，不让原始报文漏回界面
  const text = engineNoteText(str(raw, 'content', 'text'))
  const match = /Supervised process\s+(.+?)\s+([a-z]+)(?:\s+with exit code\s+(-?\d+))?/.exec(text)
  if (!match) return null
  const head = i18n.global.t(match[2] === 'failed' || (match[3] !== undefined && match[3] !== '0') ? 'omp.engineDaemonFailed' : 'omp.engineDaemonCompleted', { name: match[1] })
  return match[3] === undefined ? head : `${head}${i18n.global.t('omp.engineDaemonExitCode', { code: match[3] })}`
}

/** 用户发起的 skill 请求 → 一条真正的用户消息；返回 true 表示已接管该条目 */
function pushSkillPromptMessage(state: TranscriptState, raw: RawFrame): boolean {
  const text = skillPromptText(raw)
  if (!text) return false
  const rawId = str(raw, 'id')
  if (rawId && findMessage(state, rawId)) return true
  if (!rawId) {
    // 实时帧无 id 时按尾部同文去重（与 user 分支同口径）
    const last = state.messages[state.messages.length - 1]
    if (last?.role === 'user' && last.text === text) return true
  }
  state.messages.push({
    id: rawId || `skill-user-${state.messages.length}-${Date.now()}`,
    role: 'user',
    text,
    thinking: '',
    tools: [],
    streaming: false,
    timestamp: timestampOf(raw) ?? Date.now(),
  })
  return true
}

function pushEngineNote(state: TranscriptState, raw: RawFrame, fallbackKey: string, kindLabel: string): void {
  // custom 条目的 `display: false` 是 omp 自己的可见性约定：只进模型上下文、不进转录
  // （eval-state-context 等内部 system-reminder 全是这一类），omp TUI 的渲染器同样按它
  // 过滤；这里漏判就会把内部上下文当成人看的提示行摊在对话里。缺省按可见处理。
  if (str(raw, 'role') === 'custom' && bool(raw, 'display') === false) return
  // 工作流扩展的 custom 消息不是引擎笔记：命令输出与后台结果原样展示，
  // 渲染层按 customType 决定样式（结果里的落盘路径/URL 要能点开）。
  const customType = str(raw, 'customType')
  if (customType === 'workflow-result' || customType === 'workflows') {
    pushWorkflowNote(state, raw, customType)
    return
  }
  const rawId = str(raw, 'id')
  if (rawId && findMessage(state, rawId)) return
  const detail = engineNoteText(str(raw, 'summary', 'content', 'text'))
  if (SYSTEM_NOTICE_ENVELOPE.test(detail)) return
  // 受管后台进程的结束通知：译成中文系统行，不套「引擎提示：」这层壳
  const daemon = daemonNoticeText(raw)
  if (daemon) {
    const tail = state.messages.slice(-20)
    if (!rawId && tail.some((message) => message.role === 'system' && message.text === daemon)) return
    pushSystem(state, daemon)
    if (rawId) state.messages[state.messages.length - 1].id = rawId
    return
  }
  const label = i18n.global.t(fallbackKey)
  const text = detail
    ? i18n.global.t('omp.engineNoteWithDetail', { label, detail })
    : i18n.global.t('omp.engineNoteBareKind', { label, kind: kindLabel })
  // 无 id 的笔记在重叠页重复加载时会重复成行。但「角色 + 正文」比 user/assistant 的
  // 「角色 + 时间戳」更激进：同一个钩子跑两次可能输出一模一样的一行，那样会被误吞。
  // 只比对**上一页重叠尾窗**（最近 20 条），重叠重复必然落在这里，合法重复不受影响。
  if (!rawId) {
    const tail = state.messages.slice(-20)
    if (tail.some((message) => message.role === 'system' && message.text === text)) return
  }
  pushSystem(state, text)
  if (rawId) state.messages[state.messages.length - 1].id = rawId
}

/**
 * 扩展自定义消息（customType=workflow-result / workflows）落成一条系统行。
 *
 * 与引擎笔记的区别：正文就是给用户看的产物（后台结果、命令清单），不能套
 * 「引擎提示：」壳，也不做摘要——完整正文留给渲染层的 Markdown 与折叠处理。
 */
function pushWorkflowNote(state: TranscriptState, raw: RawFrame, customType: string): void {
  const rawId = str(raw, 'id')
  if (rawId && findMessage(state, rawId)) return
  const detail = engineNoteText(field(raw, 'content') ?? field(raw, 'text'))
  if (!detail) return
  const text = clampMessageText(detail)
  if (!rawId) {
    const tail = state.messages.slice(-20)
    if (
      tail.some(
        (message) => message.role === 'system' && message.customType === customType && message.text === text,
      )
    ) {
      return
    }
  }
  state.messages.push({
    id: rawId ?? `workflow-${state.messages.length}-${Date.now()}`,
    role: 'system',
    customType,
    text,
    thinking: '',
    tools: [],
    streaming: false,
    timestamp: timestampOf(raw),
  })
}

/** 结构性条目的 content 可能是字符串，也可能是 ContentBlock 数组 */
function engineNoteText(raw: unknown): string {
  if (typeof raw === 'string') return raw.trim()
  if (!Array.isArray(raw)) return ''
  const text = partsToText(raw as unknown[])
  return text.trim()
}

/** compactionSummary / branchSummary 等非消息角色的可读归类（仅用于兜底文案） */
function engineNoteKind(role: string): string {
  // hookMessage 是钩子输出，不是压缩产物——归到 compaction 会让兜底文案写错
  if (role === 'compactionSummary') return 'compaction'
  if (role === 'hookMessage') return 'hook'
  if (role === 'branchSummary') return 'branch'
  return 'note'
}

function pushSystem(state: TranscriptState, text: string): void {
  state.messages.push({
    id: `system-${state.messages.length}-${Date.now()}`,
    role: 'system',
    text,
    thinking: '',
    tools: [],
    streaming: false,
  })
  // 消费方（自动切换引擎等）抛错只丢这一次通知：
  // pushSystem 是在帧归并的调用栈里跑的，冒泡上去会连带打断本帧剩余的处理
  try {
    systemLineListener?.(text)
  } catch {
    // 监听器异常不影响系统行本身已经入列
  }
}

/**
 * omp 的动态设备挂载公告（`notice` 帧，source=`xdev`）。
 *
 * 它只说「哪些工具挂上了」，属于运行期内部事件：新会话一次性挂载几十个 MCP 工具时
 * 会连刷好几行，用户既读不懂也没有可做的动作（MCP 可用性由能力面板呈现）。
 * source 是主判据，正文前缀兜住不带 source 的帧。
 *
 * 实测正文两代：18.x 的 `xd://: mounted <工具名,…>`（卸载同形 unmounted），
 * 以及 19.x 起的 `Tool commands: added/removed <工具名,…>`（omp 换了措辞，
 * 旧正则失配过一次，公告就整条漏回对话流）。
 */
const DEVICE_ROSTER_NOTICE = /^(?:xd:\/\/: (?:un)?mounted|Tool commands: (?:added|removed))\b/

function isDeviceRosterNotice(frame: RawFrame, raw: string): boolean {
  if (str(frame, 'source') === 'xdev') return true
  return DEVICE_ROSTER_NOTICE.test(raw.trim())
}

/**
 * omp 引擎的会话落盘提示（formatPersistenceNotice）译成中文；未识别返回 null。
 *
 * 引擎只给英文原文 + 两个文件路径，桌面端按项目提示规范不得把天书直接甩给用户。
 * 句式随 omp 版本可能变，因此未命中一律返回 null，由调用方回退原文（绝不吞消息）。
 */
function persistenceNoticeText(raw: string): { text: string; notify: boolean } | null {
  const t = i18n.global.t
  // 「写入位置被别的进程占用 → 改存新文件」
  const diverted = raw.match(
    /^Session (.+) is open for writing in another omp process, so this session now saves to (.+) instead of/,
  )
  if (diverted) return { text: t('omp.sessionFileDivertedOpen', { from: diverted[1], to: diverted[2] }), notify: true }
  // 「磁盘上的文件已不是本会话 → 原文件让给别人」
  const replaced = raw.match(
    /^Session (.+) changed on disk and no longer reads as this session; it is left untouched and this session now saves to (.+)\./,
  )
  if (replaced) return { text: t('omp.sessionFileDivertedReplaced', { from: replaced[1], to: replaced[2] }), notify: true }
  // 「第三方持续写入 → 主动让出」
  const contested = raw.match(/^Another program kept writing to session (.+); it is left to that writer and this session now saves to (.+)\./)
  if (contested) return { text: t('omp.sessionFileDivertedContested', { from: contested[1], to: contested[2] }), notify: true }
  // 「租约守护进程暂时断连 → 自动重试，未保存条目留在内存」：仅进会话流，不弹右上角打扰
  if (/^Session persistence failed: Session lease daemon connection was lost\b/.test(raw)) {
    return { text: t('omp.sessionPersistenceLeaseLost'), notify: false }
  }
  return null
}

/** 斜杠命令行：输入首行以 `/` 开头时原样返回（用于标注本地命令输出），否则为空 */
function slashLineOf(prompt: string): string {
  const line = prompt.trim().split('\n')[0] ?? ''
  return line.startsWith('/') ? line : ''
}

/** 本地命令输出块（文本原样呈现，与 omp 终端输出一致） */
function pushCommand(state: TranscriptState, text: string, command: string): void {
  state.messages.push({
    id: `command-${state.messages.length}-${Date.now()}`,
    role: 'command',
    text,
    thinking: '',
    tools: [],
    streaming: false,
    command: command || undefined,
  })
}

/** get_available_commands → 命令清单（与 available_commands_update 同构） */
export function applyCommands(state: TranscriptState, commands: unknown): void {
  if (!Array.isArray(commands)) return
  state.commands = commands.map(parseSlashCommand).filter((item): item is OmpSlashCommand => item !== null)
}

/** available_commands_update / get_available_commands 单条命令（name 无前导 `/`） */
export function parseSlashCommand(raw: unknown): OmpSlashCommand | null {
  const record = isRecord(raw) ? raw : null
  if (!record) return null
  const name = str(record, 'name', 'command')
  if (!name) return null
  const input = sub(record, 'input')
  return {
    name,
    aliases: (list(record, 'aliases') ?? []).filter((item): item is string => typeof item === 'string'),
    description: str(record, 'description'),
    hint: input ? str(input, 'hint') : '',
    subcommands: (list(record, 'subcommands') ?? [])
      .map((item) => (typeof item === 'string' ? item : isRecord(item) ? str(item, 'name') : ''))
      .filter(Boolean),
    source: str(record, 'source'),
  }
}

/** tool_execution_* 事件挂靠的消息：优先 messageId，其次最近 assistant */
function targetMessage(state: TranscriptState, frame: RawFrame): ChatMessage {
  const messageId = str(frame, 'messageId', 'message_id')
  const explicit = messageId ? findMessage(state, messageId) : undefined
  if (explicit) return explicit
  const assistant = lastAssistant(state)
  if (assistant) return assistant
  return ensureMessage(state, `assistant-orphan-${state.messages.length}`, 'assistant')
}

function applyMessageEvent(state: TranscriptState, phase: string, frame: RawFrame): void {
  const message = sub(frame, 'message')
  if (!message) return
  const rawRole = str(message, 'role')
  const role = rawRole === 'user' ? 'user' : rawRole === 'system' ? 'system' : 'assistant'
  // 用户发起的 /skill: 请求（custom + skill-prompt）先还原成用户消息：
  // 它和引擎笔记同属 custom，若不先拦，会被下面的 ENGINE_NOTE_LABELS 当
  // 「引擎提示」整段摊进转录，用户问题在历史/会话树里同时消失。
  // start/update 也要拦：只拦 end 的话这两相会落到 assistant 分支，
  // 把整段 SKILL.md 当成模型正文渲染。
  if (rawRole === 'custom' && skillPromptText(message) !== null) {
    if (phase === 'message_end') pushSkillPromptMessage(state, message)
    return
  }
  // 结构性条目实时到达（custom / compactionSummary / branchSummary）：
  // 此前归一进 assistant，引擎摘要与自定义卡片（advisor 的审查笔记就是其中一种）
  // 被当成模型正文渲染——用户既分不清这是谁说的，也会误以为是模型自己的结论。
  // 与历史分页同口径收敛成一行系统提示。
  if (ENGINE_NOTE_LABELS[rawRole]) {
    // start 相位只占位，end 相位再落最终文本：同一 content 在三相里重复到达。
    if (phase === 'message_end') {
      pushEngineNote(state, message, ENGINE_NOTE_LABELS[rawRole], engineNoteKind(rawRole))
    }
    return
  }
  // 实测 v18：工具结果是独立 message 帧（role=toolResult + toolCallId，content=[{type:'text'}]，
  // 单条可上万字符）。此前 role 归一化把它并进 assistant，text 部件整段进 message.text——
  // 同一份输出在工具卡与正文各渲染一遍（工具卡折叠、正文摊开），正文长度跨界还会把
  // MessageMarkdown 的折叠态反复翻转（「折叠自己打开」的观感来源）。与 tool_execution_end /
  // mergeHistoryPage 同口径挂回工具卡；卡找不到时兜底最近 running 工具，仍无则丢弃，
  // 绝不进正文。
  if (rawRole === 'toolResult' || rawRole === 'tool_result') {
    const resultCallId = str(message, 'toolCallId', 'tool_call_id', 'id')
    const tool =
      findToolByCallId(state, resultCallId) ??
      // 兜底挂靠：传帧时刻供「时间邻近」二次筛选，传 id 供丢弃时记日志
      nearestRunningTool(state, timestampOf(message), resultCallId)
    if (tool) {
      const content = field(message, 'content')
      const output = toolResultText(content) || toolResultText(field(message, 'output'))
      if (output) tool.output = clampToolText(output)
      const images = toolResultImages(content)
      if (images.length) tool.images = images
      // toolResult 消息帧也带 details：工具执行可能没等到 tool_execution_end 就先来了结果
      applyBackgroundJobState(tool, field(message, 'details'))
      // isError **缺键不等于成功**：`bool()` 缺键返回 undefined，直判会把失败
      // 结果翻成 success。此前该分支在 applyMessageEvent 顶部、start/update/end
      // 三相都跑，缺键时更会在流式首帧就把卡钉死。只在 message_end 相位
      // （或 isError 键真实存在）时落终态——终态只有这里才是权威。
      // phase 是完整帧类型（applyMessageEvent 收到的就是 case 的 type）。
      const errorFlag = bool(message, 'isError')
      if (errorFlag !== undefined) {
        tool.status = errorFlag ? 'error' : 'success'
        tool.endedAt = timestampOf(message) ?? Date.now()
      } else if (phase === 'message_end' && tool.status === 'running') {
        // 缺 isError 且没等到 tool_execution_end（仍是 running）才兜底按成功收口；
        // 已终态的保持原值——缺键的 message_end 不比 end 帧更权威，不能把 error 翻回 success
        tool.status = 'success'
        tool.endedAt = timestampOf(message) ?? Date.now()
      }
    }
    return
  }


  // 实测 v18：增量事件在 assistantMessageEvent；文档/回退形态在 data
  const event = sub(frame, 'assistantMessageEvent') ?? sub(frame, 'data')

  const messageModel = modelSelector(field(message, 'model'))
  // per-message model 只做冷启动播种（status.model 空、首个 get_state 未到）：
  // 会话内切模型后，仍在跑的旧回合消息带的是旧模型标识，覆盖进去会让输入栏
  // 在新旧模型之间反复跳——get_state 随后又修回新模型，就是用户实测的闪烁
  if (messageModel && !state.status.model) assignModel(state.status, messageModel)
  // system 消息此前同样漏进 assistant 正文（归一化区分了它，却没有对应分支落到
  // assistant 处理）。系统行才是它的位置：与压缩/重试提示同一形态，不冒充模型发言。
  if (role === 'system') {
    const text = partsToText(field(message, 'content'))
    // start/update/end 三相都可能带同一份 content（与 user 分支同一契约）。
    // 不去重就会把同一句系统提示追加三遍；紧邻的 user 分支为此按尾部文本去重。
    const last = state.messages[state.messages.length - 1]
    if (text && !(last?.role === 'system' && last.text === text)) pushSystem(state, text)
    return
  }


  if (role === 'user') {
    // 用户消息 start/end 均携带完整内容（无 id），按尾部内容去重。
    // 图片比 data 签名（不只是数量）：两帧图数相同但 blob 引用被改写时不应误判为重复
    const userContent = field(message, 'content')
    const text = partsToText(userContent)
    const userImages = Array.isArray(userContent) ? imagesOfParts(userContent) : []
    const userImageSignature = userImages.map((image) => image.data).join('\u0000')
    const last = state.messages[state.messages.length - 1]
    const lastImageSignature = (last?.images ?? []).map((image) => image.data).join('\u0000')
    // 同一发送的 start→end 帧文本相同：原位刷新而不是 append——图片引用可能被 omp
    // 在两帧之间改写（如 base64 → blob:sha256），按签名比对会误判成新消息，用户问题
    // 显示两遍且第一份留 stale 引用；上一条已结束（streaming=false）且内容不同才是新发送
    if (last && last.role === 'user' && last.text === text && (last.streaming || lastImageSignature === userImageSignature)) {
      last.images = userImages
      last.streaming = phase !== 'message_end'
      return
    }
    state.messages.push({
      id: `user-${state.messages.length}-${Date.now()}`,
      role: 'user',
      text,
      thinking: '',
      tools: [],
      images: userImages,
      streaming: phase !== 'message_end',
      // 帧内 timestamp（omp 打的发送时刻）优先，与重开后的历史数据同一时钟
      timestamp: timestampOf(message) ?? Date.now(),
    })
    return
  }

  // assistant：复用最后一条流式中的消息，否则新建（真实帧无 id）
  let target = lastAssistant(state)
  if (!target || !target.streaming) {
    target = ensureMessage(state, `assistant-${state.messages.length}-${Date.now()}`, 'assistant')
  }
  // 帧内 timestamp（omp 打的时刻）优先，与 user 分支同一契约：历史分页合并按
  // 「角色 + 时间戳」去重，实时副本用客户端时钟就永远对不上同一条历史消息
  const frameTimestamp = timestampOf(message)
  if (frameTimestamp !== undefined) target.timestamp = frameTimestamp

  if (Array.isArray(field(message, 'content'))) {
    // 每帧 message.content 是完整累积内容：权威重建（工具卡片 upsert 幂等）。
    // images 同样整体重建：image 部件是 push 非幂等，不重置的话每帧重复追加
    target.text = ''
    target.thinking = ''
    target.thinkingDurationMs = undefined
    target.images = []
    applyContentParts(target, field(message, 'content') as unknown[])
  } else if (event) {
    applyAssistantEventDelta(target, event)
  }

  // 助手开始产出可见内容（思考/正文/工具卡片）→ 「等待回应」与顾问等待占位交给真实内容接管
  if (target.thinking || target.text || target.tools.length) {
    state.status.awaitingResponse = false
    clearAdvisorCatchup(state.status)
    // 重试回合真的开始出内容了：消息流末尾的「重试中」占位让位给正文
    if (state.status.retryStartedAt > 0) state.status.retryProduced = true
  }

  const partial = sub(event ?? {}, 'partial')
  const usage = sub(partial ?? {}, 'usage')
  if (usage && typeof usage.output === 'number') {
    state.status.tokensPerSecond = num(partial ?? {}, 'tokensPerSecond') ?? state.status.tokensPerSecond
  }
  // 逐消息累计 token（问题小结 = 轮内各条之和）：优先 total，缺则按分量求和
  const messageTokens = usageTotalOf(usage)
  if (messageTokens !== null) target.usage = messageTokens
  const stop = str(message, 'stopReason', 'stop_reason')
  if (stop) target.stopReason = stop
  // 19.4.1 部分中断路径只给 stopReason=aborted（实测 Esc），显式标记缺省时据此兜底
  target.interrupted = bool(message, 'interrupted') === true || stop === 'aborted'
  // 回合以错误收尾（stopReason=error/failed 等）：给侧栏红点提供判据；
  // aborted 是用户主动打断，不算失败
  if (phase === 'message_end' && stop && /error|fail/i.test(stop)) {
    state.status.lastRunFailed = true
    // 失败回合的错误码与原文：自动重试按码判定是否重试，并据此组装系统行
    state.status.lastErrorStatus = extractErrorStatus(message)
    state.status.lastErrorFromExtension = false
    state.status.lastFailureAt = Date.now()
    // 报文先瘦身再落状态：限流类报文内嵌每次都不同的 request_id / retry-after，
    // 不剥掉的话 lastError 每次都「变」，上层按文去重失效 → 同一故障连弹一串 toast
    const detail = condenseErrorDetail(str(message, 'errorMessage', 'error', 'message'))
    const code = state.status.lastErrorStatus
    // lastError 与系统行同源：弹窗也要给可执行的中文，不能一处说人话一处甩英文
    const hint = explainError(detail, code)
    state.status.lastErrorText = detail
    state.lastError = hint ? i18n.global.t(hint.key, hint.params) : detail
    // 失败原因必须落在会话流里：此前只写 lastError 不推系统行，
    // 表现为「这一轮什么都没输出、也没有任何报错」（切模型后请求被拒时尤其明显）。
    // 已知失败走 explainError 出可执行的中文说明（英文原文用户无从判断该做什么），
    // 未识别才透传原文；文案与代码同处 omp 对象，双语由词条文件承担。
    const label = code && code !== 0 ? `HTTP ${code}` : stop
    if (hint) {
      pushSystem(state, i18n.global.t(hint.key, hint.params))
    } else {
      pushSystem(state, detail ? `本轮失败（${label}）：${detail}` : `本轮失败（${label}）`)
    }
  }
  if (phase === 'message_end') {
    target.streaming = false
    // 完成时刻：omp 在 message_end 用本地时钟打 completedAt（中断/中止也会打）；缺帧退回到达时刻。
    // 这是轮计时的结束证据——用「消息开始时刻」当结束会把最后一轮生成时间整段丢掉
    target.completedAt = completedAtOf(message) ?? Date.now()
  }
}

/**
 * 失败回合的错误码：omp 在 assistant message 上直接给 errorStatus（实测 429/402 等为数值 HTTP 码），
 * 拿不到时从 errorMessage 文本兜底解析（形如 "429 Rate limit…" / "(status 429)" / "status 429"）。
 * 返回 0 表示未识别；自动重试另对状态码为 0 的明确传输层/临时网关故障作文本判定。
 */
export function extractErrorStatus(message: Record<string, unknown>): number {
  const raw = num(message, 'errorStatus', 'error_status', 'statusCode')
  if (raw !== undefined && Number.isFinite(raw) && raw > 0) return Math.trunc(raw)
  const text = str(message, 'errorMessage', 'error', 'message')
  if (!text) return 0
  // 只认「HTTP 语义」位置上的三位码：开头、status 关键字之后、括号内
  const patterns = [/^\s*(\d{3})\b/, /\bstatus[:\s=]+(\d{3})\b/i, /\((\d{3})\)/]
  for (const pattern of patterns) {
    const match = text.match(pattern)
    if (match) {
      const code = Number(match[1])
      if (code >= 100 && code <= 599) return code
    }
  }
  return 0
}

/**
 * 失败报文瘦身：omp 会把整段 HTTP 响应体原样塞进 errorMessage，智谱限流实测是
 * `429 {"error":{"code":"1308","message":"[1308][已达到 5 小时的使用上限。…][<request_id>]"},"request_id":…} retry-after-ms=N`。
 * 不处理有两个实际后果（2026-10-03 限流风暴实测，一次故障连弹多条 toast 堆在窗口顶部）：
 * 1. 报文里的 request_id / retry-after 每次尝试都不同 → lastError 每次都「变」，
 *    工作台错误提示按文去重失效，同一故障连弹 N 条；
 * 2. toast 与系统行整段 JSON 刷屏，真正的人话（额度何时重置）被淹没。
 * 规则：`<三位码> {…}` 形态解析 JSON 取 error.message（缺省顶层 message）；
 * 再剥掉报文尾部每次变化的 [request_id] 括号段（纯十六进制长串）。解析失败原样返回——宁可长，不能错。
 */
export function condenseErrorDetail(raw: string): string {
  const text = raw.trim()
  if (!text) return ''
  let body = text
  const envelope = /^(\d{3})\s+(\{.*\})(?:\s+retry-after-ms=\d+)?\s*$/s.exec(text)
  if (envelope) {
    try {
      const parsed = JSON.parse(envelope[2]) as { error?: { message?: unknown }; message?: unknown }
      const inner =
        typeof parsed.error?.message === 'string'
          ? parsed.error.message
          : typeof parsed.message === 'string'
            ? parsed.message
            : ''
      if (inner.trim()) body = inner.trim()
    } catch {
      // 非 JSON 或被截断的 JSON：保留原文
    }
  }
  // 尾部 [opaque-id]：纯十六进制且足够长的括号段是 request_id 一类每次变化的追踪号
  return body.replace(/\s*\[[0-9a-f]{12,}\]\s*$/i, '').trim()
}

/** content 部件中的纯文本（用户消息用） */
function partsToText(parts: unknown): string {
  if (typeof parts === 'string') return parts
  if (!Array.isArray(parts)) return ''
  let text = ''
  for (const part of parts) {
    if (isRecord(part) && str(part, 'type') === 'text') text += str(part, 'text', 'content')
  }
  return text
}

/** 无累积 content 时的增量回退路径 */
function applyAssistantEventDelta(target: ChatMessage, event: Record<string, unknown>): void {
  const deltaType = str(event, 'type')
  const delta = str(event, 'delta')
  if (deltaType === 'text_delta' && delta) target.text = clampMessageText(target.text + delta)
  if (deltaType === 'thinking_delta' && delta) target.thinking = clampMessageText(target.thinking + delta)
  if (deltaType === 'toolcall_start' || deltaType === 'tool_call_start') {
    upsertTool(target.tools, str(event, 'id'), str(event, 'name') || 'tool')
  }
  if (deltaType === 'toolcall_delta' || deltaType === 'tool_call_delta') {
    const tool = target.tools.find((item) => item.id === str(event, 'id'))
    if (tool) tool.argsText = clampToolText(tool.argsText + str(event, 'argumentsDelta', 'delta', 'partialArguments'))
  }
}

/* ---------- 侧问（btw：btw_record / btw_delta 帧） ---------- */

/** 侧问话题状态（omp BtwStatus） */
export type BtwStatus = 'running' | 'complete' | 'cancelled' | 'error' | 'interrupted' | 'unknown'

/** 一个侧问话题：首轮问答 + 后续追问 */
export interface BtwRecordView {
  id: string
  question: string
  /** 最新一轮的回答（流式期间由 btw_delta 追加） */
  answer: string
  status: BtwStatus
  createdAt: number
  updatedAt: number
  error?: string
  /** 侧问回答里解析出的可注入指令（`btw.inject` 开启时由 omp 提取） */
  inject?: string
  /** 追问轮次（record 自身是首轮，这里不含首轮） */
  followUps: Array<{ question: string; answer: string; status: BtwStatus }>
}

const BTW_STATUSES = new Set(['running', 'complete', 'cancelled', 'error', 'interrupted'])
const BTW_INJECT_OPEN = '<inject>'
const BTW_INJECT_CLOSE = '</inject>'

function parseBtwStatus(raw: string): BtwStatus {
  return BTW_STATUSES.has(raw) ? (raw as BtwStatus) : 'unknown'
}

interface BtwInjectParts {
  before: string
  inject: string
  after: string
  closed: boolean
}

/**
 * 拆分侧问回答里最后一个已闭合的 `<inject>…</inject>` 块（与 omp btw-history-model 同口径）：
 * 找最后一个 `</inject>` 之前的最后一个 `<inject>`，再配对它之后的第一个 `</inject>`；
 * 正文里顺口提到标签字样不会误吞真正的指令块。
 */
function splitBtwInject(answer: string): BtwInjectParts | undefined {
  const lastClose = answer.lastIndexOf(BTW_INJECT_CLOSE)
  const open = lastClose >= BTW_INJECT_OPEN.length
    ? answer.lastIndexOf(BTW_INJECT_OPEN, lastClose - BTW_INJECT_OPEN.length)
    : -1
  if (open !== -1) {
    const close = answer.indexOf(BTW_INJECT_CLOSE, open + BTW_INJECT_OPEN.length)
    return {
      before: answer.slice(0, open),
      inject: answer.slice(open + BTW_INJECT_OPEN.length, close),
      after: answer.slice(close + BTW_INJECT_CLOSE.length),
      closed: true,
    }
  }
  const streaming = answer.lastIndexOf(BTW_INJECT_OPEN)
  if (streaming === -1) return undefined
  return {
    before: answer.slice(0, streaming),
    inject: answer.slice(streaming + BTW_INJECT_OPEN.length),
    after: '',
    closed: false,
  }
}

/** 从回答正文提取已闭合且非空的 `<inject>…</inject>` 指令文本 */
export function extractBtwInject(answer: string): string | undefined {
  const parts = splitBtwInject(answer)
  const text = parts?.closed ? parts.inject.trim() : ''
  return text || undefined
}

/** 剥离回答正文里已提取成卡片的 `<inject>…</inject>` 块，避免正文裸露标签且与卡片重复 */
export function stripBtwInject(answer: string): string {
  const parts = splitBtwInject(answer)
  if (!parts?.closed || !parts.inject.trim()) return answer
  return [parts.before.trimEnd(), parts.after.trimStart()].filter(Boolean).join('\n\n')
}

/** btw_record.record → 视图。缺 id 返回 null（没有 id 就无法与增量帧归并） */
export function parseBtwRecord(raw: unknown, frameInject?: string): BtwRecordView | null {
  if (!isRecord(raw)) return null
  const id = str(raw, 'id')
  if (!id) return null
  const followUps: BtwRecordView['followUps'] = []
  for (const item of list(raw, 'followUps') ?? []) {
    if (!isRecord(item)) continue
    followUps.push({
      question: str(item, 'question'),
      answer: str(item, 'answer'),
      status: parseBtwStatus(str(item, 'status')),
    })
  }
  const answer = str(raw, 'answer')
  const status = parseBtwStatus(str(raw, 'status'))
  // 优先用帧顶层 inject（btw_record），兼容旧 record.inject；
  // get_btw_history 落盘记录不带顶层 inject，从最新已完结轮次的 <inject> 块兜底提取
  const latest = followUps[followUps.length - 1]
  const latestStatus = latest ? latest.status : status
  const latestAnswer = latest ? latest.answer : answer
  const explicitInject = frameInject?.trim() || str(raw, 'inject').trim()
  const inject = explicitInject || (latestStatus === 'complete' ? extractBtwInject(latestAnswer) : undefined)
  return {
    id,
    question: str(raw, 'question'),
    answer,
    status,
    createdAt: num(raw, 'createdAt') ?? 0,
    updatedAt: num(raw, 'updatedAt') ?? 0,
    error: str(raw, 'error') || undefined,
    inject: inject || undefined,
    followUps,
  }
}

/** 归并一条侧问记录（同 id 覆盖；新 id 追加到末尾） */
export function upsertBtwRecord(state: TranscriptState, record: BtwRecordView): void {
  const index = state.btw.findIndex((item) => item.id === record.id)
  if (index >= 0) state.btw[index] = record
  else state.btw.push(record)
  trimToLimit(state.btw, MAX_BTW_RECORDS)
}

/**
 * btw_delta → 追加到该记录最新一轮的回答。
 *
 * 契约（omp wire/frames.ts）：`btw_delta {recordId, delta}` 的 delta 追加到**最新一轮**
 * 回答——即末条 followUp 存在时追加到它，否则追加到 record.answer。
 * 找不到 recordId 时静默丢弃：增量帧可能早于 btw_record 到达（首帧竞态），
 * 随后的 btw_record 会带来完整内容，不必为它建占位记录。
 */
export function applyBtwDelta(state: TranscriptState, recordId: string, delta: string): void {
  if (!recordId || !delta) return
  const record = state.btw.find((item) => item.id === recordId)
  if (!record) return
  const last = record.followUps[record.followUps.length - 1]
  if (last) last.answer += delta
  else record.answer += delta
}

/* ---------- 目标模式（get_state.goal / goal_updated 帧） ---------- */

const GOAL_STATUSES = new Set(['active', 'paused', 'budget-limited', 'complete', 'dropped'])

/** goal 原始对象 → 视图。缺 id 返回 null（没有 id 无法与事件帧对齐） */
export function parseGoal(raw: unknown): OmpGoal | null {
  if (!isRecord(raw)) return null
  const id = str(raw, 'id')
  if (!id) return null
  const rawStatus = str(raw, 'status')
  const budget = num(raw, 'tokenBudget')
  return {
    id,
    objective: str(raw, 'objective'),
    status: GOAL_STATUSES.has(rawStatus) ? (rawStatus as OmpGoalStatus) : 'unknown',
    tokenBudget: budget !== undefined && budget > 0 ? budget : undefined,
    tokensUsed: num(raw, 'tokensUsed') ?? 0,
    timeUsedSeconds: num(raw, 'timeUsedSeconds') ?? 0,
    createdAt: num(raw, 'createdAt') ?? 0,
    updatedAt: num(raw, 'updatedAt') ?? 0,
  }
}

/**
 * goal_updated.state（或 get_state.goal）→ 视图；`null` 表示没有目标。
 *
 * 三态要分清：外层 `null` 是「无目标」；`goal` 字段为 null 但 state 存在是
 * omp 的正常形态（目标刚被 drop），一律归一成 null 便于 UI 判断。
 */
export function parseGoalState(raw: unknown): OmpGoalState | null {
  if (!isRecord(raw)) return null
  const goal = parseGoal(field(raw, 'goal'))
  if (!goal) return null
  return {
    enabled: bool(raw, 'enabled') === true,
    mode: str(raw, 'mode') === 'exiting' ? 'exiting' : 'active',
    goal,
  }
}

/* ---------- 循环模式（get_state.loop / loop_updated 帧） ---------- */

/** loop_updated.loop（或 get_state.loop）→ 视图；null / 结构非法 = 未开启 */
export function parseLoopState(raw: unknown): OmpLoopState | null {
  if (!isRecord(raw)) return null
  const loopState = str(raw, 'state')
  if (loopState !== 'waiting' && loopState !== 'running' && loopState !== 'paused') return null
  const rawLimit = field(raw, 'limit')
  let limit: OmpLoopLimit | undefined
  if (isRecord(rawLimit)) {
    const kind = str(rawLimit, 'kind')
    if (kind === 'iterations') {
      const initial = num(rawLimit, 'initial')
      const remaining = num(rawLimit, 'remaining')
      if (initial !== undefined && remaining !== undefined) limit = { kind: 'iterations', initial, remaining }
    } else if (kind === 'duration') {
      const durationMs = num(rawLimit, 'durationMs')
      const deadlineMs = num(rawLimit, 'deadlineMs')
      if (durationMs !== undefined && deadlineMs !== undefined) limit = { kind: 'duration', durationMs, deadlineMs }
    }
  }
  const rawCondition = field(raw, 'condition')
  let condition: OmpLoopCondition | undefined
  if (isRecord(rawCondition)) {
    const command = str(rawCondition, 'command')
    if (command) condition = { command, until: bool(rawCondition, 'until') === true }
  }
  return {
    state: loopState,
    ...(limit ? { limit } : {}),
    ...(condition ? { condition } : {}),
  }
}

/* ---------- 子智能体（get_subagents / subagent_* 帧） ---------- */

/** 子智能体运行状态（omp lifecycle: started/completed/failed/aborted，快照层归并为 running） */
export type SubagentStatus = 'running' | 'completed' | 'failed' | 'aborted' | 'unknown'

export interface SubagentView {
  id: string
  index: number
  /** agent 定义名（scout / reviewer / 自定义 agent） */
  agent: string
  description?: string
  status: SubagentStatus
  /** 委派时的任务描述 */
  task?: string
  assignment?: string
  /** 子会话文件路径（转录拉取的 key） */
  sessionFile?: string
  /** 父工具调用关联；兼容 parentToolCallId / parentToolCallID 两代键名 */
  parentToolCallId?: string
  /** 外部 actor、turn 与后台 job 关联；旧协议缺失时保持 undefined */
  actorId?: string
  turnId?: string
  jobId?: string
  /** 是否脱离父回合运行；缺失时不推断 */
  detached?: boolean
  /**
   * 实时进度（subagent_progress.progress / get_subagents 同名字段）。
   *
   * omp 每 150ms 合并下发一次 AgentProgress 快照，里面装着「这只子智能体此刻
   * 在干什么」：当前工具、最近一句意图、自身输出的尾窗。后台/批量派发的 task
   * 工具**派发即返回**，父工具卡没有 tool_execution_update 输出——不接这个字段，
   * 详情面板对正在跑的后台子智能体只能显示「暂无输出」。
   */
  progress?: SubagentLiveProgress
  /** 结构化输出/结果；两种键名互为兜底，并保留原始 JSON 值 */
  structured?: unknown
  structuredResult?: unknown
  /** 终态错误/消息；对象形式的 error 会读取嵌套 message */
  error?: string
  message?: string
  /** 最近一次状态更新时刻（ms） */
  lastUpdate: number
}

/**
 * 子智能体实时进度（AgentProgress 的展示子集）。
 *
 * 只保留界面要用的键：omp 的 AgentProgress 有三十来个字段（extractedToolData /
 * inflightTaskDetails / usage 细分…），整份塞进会话状态纯属内存负担。
 *
 * 计量字段（tokens / cost / requests / toolCount / durationMs / recentTools）是
 * 「这个子代理烧了多少」的权威来源——引擎每次下发完整快照，不取就等于把成本信息
 * 扔掉：只有 UI 面板能补的估算值代替不了引擎实测值。均为可选：老版 omp 不带。
 */
export interface SubagentLiveProgress {
  /** 模型给当前这次调用写的意图说明（比裸工具名可读） */
  lastIntent?: string
  /** 当前正在执行的工具名（工具结束后 omp 会清掉） */
  currentTool?: string
  /** 当前工具的关键参数（omp 已挑好显示用的那个键） */
  currentToolArgs?: string
  /** 子智能体自身输出的尾窗，已翻成时间正序（旧 → 新，最多 8 行） */
  recentOutput: string[]
  /** 路由到的角色名（如 reviewer → "@slow"）；未配置时 omp 不带此键 */
  modelRole?: string
  /** 实际解析到的模型选择器（角色展开后的 provider/model） */
  resolvedModelRoute?: string
  /** 已用模型请求数 */
  requests?: number
  /** 已用 token（引擎口径，含缓存读写） */
  tokens?: number
  /** 已用费用（引擎实测值，按模型的 cost 表折算；无价格表时为 0） */
  cost?: number
  /** 已完成的工具调用数 */
  toolCount?: number
  /** 运行时长（毫秒，引擎墙钟） */
  durationMs?: number
  /** 最近工具调用（omp 保留最近 5 条，最新在数组头；此处翻成正序） */
  recentTools?: SubagentRecentTool[]
}

/** 一条最近工具调用（AgentProgress.recentTools 的展示子集） */
export interface SubagentRecentTool {
  name: string
  args?: string
  intent?: string
  isError?: boolean
}

/**
 * progress 记录 → 视图。
 *
 * recentOutput 在 omp 侧是**时间倒序**（`filtered.slice(-8).reverse()`，最新一行在
 * 数组头）。渲染要从上到下读，且详情面板的贴底逻辑按「末尾是最新」判近底，
 * 所以这里翻成正序。recentTools 同理（omp 侧 unshift 到头部）。
 */
function parseSubagentProgress(raw: RawFrame): SubagentLiveProgress {
  const lines = Array.isArray(field(raw, 'recentOutput'))
    ? (field(raw, 'recentOutput') as unknown[]).filter((line): line is string => typeof line === 'string' && line.length > 0)
    : []
  const recentTools = Array.isArray(field(raw, 'recentTools'))
    ? (field(raw, 'recentTools') as unknown[])
        .filter(isRecord)
        .map((item) => {
          const tool: SubagentRecentTool = { name: str(item, 'tool', 'name') }
          const args = str(item, 'args')
          const intent = str(item, 'intent')
          const isError = bool(item, 'isError')
          if (args) tool.args = args
          if (intent) tool.intent = intent
          if (isError !== undefined) tool.isError = isError
          return tool
        })
        .filter((item) => item.name)
    : []
  return {
    lastIntent: str(raw, 'lastIntent') || undefined,
    currentTool: str(raw, 'currentTool') || undefined,
    currentToolArgs: str(raw, 'currentToolArgs') || undefined,
    recentOutput: lines.slice().reverse(),
    modelRole: str(raw, 'modelRole') || undefined,
    resolvedModelRoute: str(raw, 'resolvedModelRoute') || undefined,
    requests: num(raw, 'requests'),
    tokens: num(raw, 'tokens'),
    cost: num(raw, 'cost'),
    toolCount: num(raw, 'toolCount'),
    durationMs: num(raw, 'durationMs'),
    recentTools: recentTools.length ? recentTools.reverse() : undefined,
  }
}

const SUBAGENT_RUNNING_STATUSES = new Set(['pending', 'started', 'running', 'active'])

function parseSubagentStatus(raw: string): SubagentStatus {
  if (SUBAGENT_RUNNING_STATUSES.has(raw)) return 'running'
  if (raw === 'completed' || raw === 'failed' || raw === 'aborted') return raw
  return 'unknown'
}

function presentField(record: RawFrame, ...keys: string[]): unknown | undefined {
  for (const key of keys) {
    const value = field(record, key)
    if (value !== undefined && value !== null) return value
  }
  return undefined
}

function subagentText(record: RawFrame, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const value = field(record, key)
    if (isRecord(value)) {
      const nested = str(value, 'message', 'error')
      if (nested) return nested
      continue
    }
    if (typeof value === 'string' && value) return value
    if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  }
  return undefined
}

/** 单条快照的可选字段：只返回帧里真实存在的值，缺失字段由 upsert 保留。 */
function subagentOptionalFields(raw: RawFrame): Partial<SubagentView> {
  const fields: Partial<SubagentView> = {}
  const description = str(raw, 'description')
  const task = str(raw, 'task')
  const assignment = str(raw, 'assignment')
  const sessionFile = str(raw, 'sessionFile')
  const parentToolCallId = str(raw, 'parentToolCallId') || str(raw, 'parentToolCallID')
  const actorId = str(raw, 'actorId')
  const turnId = str(raw, 'turnId')
  const jobId = str(raw, 'jobId')
  const detached = bool(raw, 'detached')
  /**
   * 整对象替换（不逐字段合并）：omp 每次发的是完整快照，工具跑完后它会**清掉**
   * currentTool。按字段合并的话旧工具名会一直挂在界面上，看起来像卡住了。
   */
  const progress = sub(raw, 'progress')
  const structured = presentField(raw, 'structured') ?? presentField(raw, 'structuredResult')
  const structuredResult = presentField(raw, 'structuredResult') ?? presentField(raw, 'structured')
  const error = subagentText(raw, 'error') ?? subagentText(raw, 'message')
  const message = subagentText(raw, 'message') ?? subagentText(raw, 'error')
  if (description) fields.description = description
  if (task) fields.task = task
  if (assignment) fields.assignment = assignment
  if (sessionFile) fields.sessionFile = sessionFile
  if (parentToolCallId) fields.parentToolCallId = parentToolCallId
  if (actorId) fields.actorId = actorId
  if (turnId) fields.turnId = turnId
  if (jobId) fields.jobId = jobId
  if (detached !== undefined) fields.detached = detached
  /**
   * progress 的两种缺省都要覆盖：
   * - 帧带 progress 子对象 → 整对象替换（引擎跑完会清掉 currentTool；按字段合并
   *   的话旧工具名会一直挂着，界面看起来像卡住了）；
   * - 帧不带该键（终态 lifecycle 帧就是这种形状）→ 显式写 undefined，否则
   *   `Object.assign` 里没这个键等于保留本地旧值，已完成的子智能体详情面板会
   *   一直挂着「正在用某个工具 / 最近输出」这类运行态残留。
   *
   * 无条件赋值而不是 `if (progress)`：后者正是「整对象替换」漏掉缺省形态的
   * 根因。`sub()` 缺键与非对象都返回 null，两者都该清空，无需区分。
   */
  fields.progress = progress ? parseSubagentProgress(progress) : undefined
  if (structured !== undefined) fields.structured = structured
  if (structuredResult !== undefined) fields.structuredResult = structuredResult
  if (error) fields.error = error
  if (message) fields.message = message
  return fields
}

/** get_subagents / 帧内单条快照 → 视图模型（未知字段容忍；id 缺失返回 null） */
export function parseSubagent(raw: unknown, fallback?: SubagentView): SubagentView | null {
  if (!isRecord(raw)) return null
  const progress = sub(raw, 'progress')
  const id = str(raw, 'id') || str(progress ?? {}, 'id')
  if (!id) return null
  const rawStatus = str(raw, 'status') || str(progress ?? {}, 'status')
  return {
    id,
    index: num(raw, 'index') ?? num(progress ?? {}, 'index') ?? fallback?.index ?? 0,
    agent: str(raw, 'agent') || str(progress ?? {}, 'agent') || fallback?.agent || 'task',
    status: parseSubagentStatus(rawStatus || fallback?.status || ''),
    lastUpdate:
      num(raw, 'lastUpdate', 'last_update') ??
      num(progress ?? {}, 'lastUpdate', 'last_update') ??
      fallback?.lastUpdate ??
      Date.now(),
    ...subagentOptionalFields(progress ?? {}),
    ...subagentOptionalFields(raw),
  }
}

/** 快照 upsert：同 id 覆盖；帧未携带的可选字段保留本地已知值。 */
function upsertSubagent(state: TranscriptState, view: SubagentView): SubagentView {
  const existing = state.subagents.find((item) => item.id === view.id)
  if (existing) return Object.assign(existing, view)
  state.subagents.push(view)
  trimToLimit(state.subagents, MAX_SUBAGENT_VIEWS)
  return view
}

function isTerminalSubagent(item: SubagentView): boolean {
  return item.status === 'completed' || item.status === 'failed' || item.status === 'aborted'
}

/**
 * get_subagents 响应 → 合并服务端当前快照。
 * 同 id 的运行态与字段以服务端为准；服务端已删除、但本地由 lifecycle 记录到终态的项继续保留。
 */
export function applySubagents(state: TranscriptState, raw: unknown): void {
  if (!Array.isArray(raw)) return
  const previous = state.subagents
  const previousById = new Map(previous.map((item) => [item.id, item]))
  const serverIds = new Set<string>()
  const views: SubagentView[] = []
  for (const item of raw) {
    const record = isRecord(item) ? item : null
    const progress = record ? sub(record, 'progress') : null
    const rawId = str(record ?? {}, 'id') || str(progress ?? {}, 'id')
    const view = parseSubagent(item, rawId ? previousById.get(rawId) : undefined)
    if (!view || serverIds.has(view.id)) continue
    serverIds.add(view.id)
    views.push(upsertSubagent(state, view))
  }
  for (const item of previous) {
    if (!serverIds.has(item.id) && isTerminalSubagent(item)) views.push(item)
  }
  state.subagents = views
}

/**
 * subagent_lifecycle / subagent_progress 帧 → 快照归并。
 * 帧形状（omp rpc-subagents）：`{ type, payload: RpcSubagentSnapshot }`。
 * subagent_event 帧是细粒度任务事件，控制台不消费（避免噪音），忽略。
 *
 * 契约差异：lifecycle 带 `id`；部分 progress 只把 id/status 放在 `progress` 或只带 index。
 * 因此先兼容嵌套 progress，再对真正缺少 id 的老 progress 按 index 补描述与关联字段。
 */
export function applySubagentFrame(state: TranscriptState, frame: RawFrame): void {
  const payload = field(frame, 'payload') ?? field(frame, 'subagent')
  const payloadId = isRecord(payload) ? str(payload, 'id') || str(sub(payload, 'progress') ?? {}, 'id') : ''
  const fallback = payloadId ? state.subagents.find((item) => item.id === payloadId) : undefined
  const view = parseSubagent(payload, fallback)
  if (view) {
    upsertSubagent(state, view)
    return
  }
  if (!isRecord(payload)) return
  const progress = sub(payload, 'progress')
  const index = num(payload, 'index') ?? num(progress ?? {}, 'index')
  if (index === undefined) return
  const existing = state.subagents.find((item) => item.index === index)
  if (!existing) return
  Object.assign(existing, subagentOptionalFields(progress ?? {}), subagentOptionalFields(payload))
  existing.lastUpdate = Date.now()
}

/**
 * 子智能体转录（get_subagent_messages.messages，AgentMessage[]）→ 消息行视图。
 * fromByte 参与合成消息 id，保证每页的本地序号不会在跨页时碰撞；已有消息用于
 * 把只出现在后续页的 toolResult 挂回前页 assistant 的工具卡。
 */
export function subagentTranscriptToMessages(
  raw: unknown,
  fromByte = 0,
  existingMessages: ChatMessage[] = [],
): ChatMessage[] {
  if (!Array.isArray(raw)) return []
  const pageStart = Number.isSafeInteger(fromByte) && fromByte >= 0 ? fromByte : 0
  const out: ChatMessage[] = []
  for (const item of raw) {
    if (!isRecord(item)) continue
    const role = str(item, 'role')
    if (role === 'toolResult' || role === 'tool_result') {
      const callId = str(item, 'toolCallId', 'tool_call_id', 'id')
      const tool = findToolIn([...existingMessages, ...out], callId)
      if (tool) {
        const content = field(item, 'content')
        const output = toolResultText(content) || toolResultText(field(item, 'output'))
        if (output) tool.output = clampToolText(output)
        // 子智能体转录里的工具图片同样要收（read 读图等）
        const images = toolResultImages(content)
        if (images.length) tool.images = images
        tool.status = bool(item, 'isError') ? 'error' : 'success'
      }
      continue
    }
    if (role !== 'user' && role !== 'assistant') {
      // 与主转录同口径：子代理自己的压缩摘要 / 分支摘要也收成一行系统提示，
      // 否则子代理面板里那段「它压过什么」同样不可见；custom 的 display:false
      // 是给模型的内部上下文，同样不能摊到面板里。
      if (ENGINE_NOTE_LABELS[role] && !(role === 'custom' && bool(item, 'display') === false)) {
        const daemon = daemonNoticeText(item)
        const note: ChatMessage = {
          id: str(item, 'id') || `sub-${pageStart}-${out.length}`,
          role: 'system',
          text:
            daemon ??
            i18n.global.t('omp.engineNoteWithDetail', {
              label: i18n.global.t(ENGINE_NOTE_LABELS[role]),
              detail: engineNoteText(str(item, 'summary', 'content', 'text')) || i18n.global.t('omp.engineNoteBare'),
            }),
          thinking: '',
          tools: [],
          streaming: false,
        }
        out.push(note)
      }
      continue
    }
    const message: ChatMessage = {
      id: str(item, 'id') || `sub-${pageStart}-${out.length}`,
      role,
      text: '',
      thinking: '',
      tools: [],
      images: [],
      streaming: false,
      timestamp: timestampOf(item),
    }
    const content = field(item, 'content')
    if (typeof content === 'string') {
      message.text = clampMessageText(content)
    } else if (Array.isArray(content)) {
      applyContentParts(message, content)
    }
    out.push(message)
  }
  return out
}

function findToolIn(messages: ChatMessage[], toolCallId: string): ToolCallView | undefined {
  if (!toolCallId) return undefined
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const tool = messages[index].tools.find((item) => item.id === toolCallId)
    if (tool) return tool
  }
  return undefined
}

/* ---------- 会话树（get_tree） ---------- */

export interface SessionTreeNodeView {
  /** omp 会话条目 id（branch(entryId) 的入参） */
  id: string
  parentId: string | null
  role: 'user' | 'assistant'
  /** 文本预览（user = 原文；assistant = 正文拼接，截断由视图层做） */
  text: string
  timestamp?: number
  /** 用户书签标签（label 条目标记，omp TUI 的 Shift+L） */
  label?: string
  children: SessionTreeNodeView[]
  /** 是否在当前活动路径（leaf → 根的祖先链上） */
  active: boolean
  /** 直接子节点数（含 assistant）；大于 1 表示该点存在分叉 */
  branchCount: number
}

export interface SessionTreeView {
  /** 根节点列表（多根 = 会话头部之后的顶级条目）；树形结构，含 children */
  nodes: SessionTreeNodeView[]
  /** 全部节点的扁平清单（时间序近似树序）：视图列表直接消费，不必再递归遍历 */
  allNodes: SessionTreeNodeView[]
  /** 当前活动叶子（null = 空会话） */
  leafId: string | null
  /** leaf → 根的祖先链条目 id（含非消息条目） */
  activePath: Set<string>
}

/** 测试与视图共用：get_tree 的原始节点形状（omp SessionTreeNode） */
export interface RawSessionTreeNode {
  entry: {
    type: string
    id: string
    parentId: string | null
    timestamp: string
    message?: { role: string; content: unknown }
  }
  children?: RawSessionTreeNode[]
  label?: string
}

/**
 * get_tree 响应 → 视图树。
 * 只保留 user / assistant 消息条目（compaction、model_change 等中间条目折叠，
 * 其 children 上提挂到最近消息祖先）；activePath 用**全部**条目的 parentId 链计算，
 * 因为祖先链可能穿过非消息条目。
 *
 * 遍历全部用显式栈迭代：omp 会话树近似线性链（深度≈条目数），本功能就是冲着
 * 超长会话去的（v2 分帧重组正是为此），递归版在几千条深度会爆渲染线程栈。
 */
export function parseSessionTree(rawTree: unknown, rawLeafId: unknown): SessionTreeView {
  const parentOf = new Map<string, string | null>()

  /** 单个原始节点 → 消息节点 / 上提的子列表 / null；不递归 */
  const convert = (raw: unknown): { node: SessionTreeNodeView } | { lifted: unknown[] } | null => {
    if (!isRecord(raw)) return null
    const record = raw as RawFrame
    const entry = sub(record, 'entry')
    const children = Array.isArray(field(record, 'children')) ? (field(record, 'children') as unknown[]) : []
    if (!entry) return children.length ? { lifted: children } : null
    const id = str(entry, 'id')
    const entryTime = str(entry, 'timestamp')
    // 用户发起的 `/skill:` 请求记成 custom_message 条目（不是 role:"user" 消息）：
    // 直接跳过的话，历史问题面板的树里就没有这条提问——面板以树为准，
    // 消息流里有也显示不出来（用户查不到自己刚提的问题）。
    if (str(entry, 'type') === 'custom_message') {
      const skillText = skillPromptText(entry)
      if (!skillText || !id) return children.length ? { lifted: children } : null
      return {
        node: {
          id,
          parentId: parentOf.get(id) ?? null,
          role: 'user',
          text: skillText,
          timestamp: timestampOf(entry) ?? (entryTime ? Date.parse(entryTime) || undefined : undefined),
          label: str(record, 'label') || undefined,
          children: [],
          active: activePath.has(id),
          branchCount: 0,
        },
      }
    }
    if (str(entry, 'type') !== 'message') return children.length ? { lifted: children } : null
    const message = sub(entry, 'message') ?? {}
    const rawRole = str(message, 'role')
    if (!id || (rawRole !== 'user' && rawRole !== 'assistant')) return children.length ? { lifted: children } : null
    const content = field(message, 'content')
    const text = typeof content === 'string' ? content : Array.isArray(content) ? partsToText(content) : ''
    return {
      node: {
        id,
        parentId: parentOf.get(id) ?? null,
        role: rawRole,
        text,
        timestamp: timestampOf(message) ?? (entryTime ? Date.parse(entryTime) || undefined : undefined),
        label: str(record, 'label') || undefined,
        children: [],
        active: activePath.has(id),
        // 全部直接子节点数（含 assistant）：user 问题的一对多回复（重新生成分叉）也算分叉
        branchCount: 0,
      },
    }
  }

  // 先收集全部条目的 parentId（迭代），再从 leafId 回溯出活动路径
  if (Array.isArray(rawTree)) {
    const stack: unknown[] = [...rawTree]
    while (stack.length) {
      const raw = stack.pop()
      if (!isRecord(raw)) continue
      const entry = sub(raw as RawFrame, 'entry')
      if (entry) {
        const id = str(entry, 'id')
        if (id) {
          const parent = field(entry, 'parentId')
          parentOf.set(id, parent === null || parent === undefined ? null : String(parent))
        }
      }
      const children = field(raw, 'children')
      if (Array.isArray(children)) stack.push(...children)
    }
  }

  const leafId = typeof rawLeafId === 'string' && rawLeafId ? rawLeafId : null
  const activePath = new Set<string>()
  let cursor: string | null | undefined = leafId
  while (cursor && !activePath.has(cursor)) {
    // 已访问即停：环路防护（畸形树 parentId 成环时不能把渲染线程转死）
    activePath.add(cursor)
    const parent = parentOf.get(cursor)
    if (parent === undefined || parent === null) break
    cursor = parent
  }

  // 建树（迭代）：待处理项 = { 原始节点, 挂靠父节点 }；非消息条目的 children 上提
  const roots: SessionTreeNodeView[] = []
  const allNodes: SessionTreeNodeView[] = []
  if (Array.isArray(rawTree)) {
    const pending: Array<{ raw: unknown; parent: SessionTreeNodeView | null }> = []
    // 栈是 LIFO：倒序入栈让弹出顺序等于原始顺序（children 同理）
    for (const raw of [...rawTree].reverse()) pending.push({ raw, parent: null })
    while (pending.length) {
      const { raw, parent } = pending.pop()!
      const converted = convert(raw)
      if (converted === null) continue
      if ('node' in converted) {
        const node = converted.node
        if (parent) parent.children.push(node)
        else roots.push(node)
        allNodes.push(node)
        const record = raw as RawFrame
        const children = Array.isArray(field(record, 'children')) ? (field(record, 'children') as unknown[]) : []
        for (const child of [...children].reverse()) pending.push({ raw: child, parent: node })
      } else {
        // 非消息条目：children 上提到最近的挂靠父（根级则成为根候选）
        for (const child of [...converted.lifted].reverse()) pending.push({ raw: child, parent })
      }
    }
  }
  // 扁平清单顺序稳定：按时间排序（建树顺序受栈序影响）
  allNodes.sort((a, b) => (a.timestamp ?? 0) - (b.timestamp ?? 0))
  for (const node of allNodes) node.branchCount = node.children.length

  return { nodes: roots, allNodes, leafId, activePath }
}
