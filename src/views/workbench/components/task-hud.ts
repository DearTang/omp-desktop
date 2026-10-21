/**
 * 任务面板（TaskHud）的聚合逻辑：把会话里累积的工具调用拆成「终端 / 智能体」两个区块
 * 的视图模型。「进程」区块直接用 get_state 的 todoPhases，不走这里。
 * 纯函数无副作用，方便单测覆盖解析边界（argsText 可能不是 JSON）。
 *
 * 展示状态词汇表对齐 ZCode 的子代理投影（running/success/failed/cancelled/
 * interrupted/unknown）：raw 工具状态只有四态，这里结合「会话是否空闲」上下文
 * 推导出更准确的六态——回合已结束仍处 running 的调用视为随回合中断。
 */
import { formatIntlDate } from '@/utils/intl'
import type { ChatMessage, SubagentLiveProgress, SubagentView, ToolCallView } from '@/services/omp/transcript'

export interface TerminalRun {
  id: string
  /** 命令摘要（argsText 折叠空白、超长截断）：清单行用，宽度有限 */
  command: string
  /** 命令全文（只折叠空白，不截断）：详情窗口展示 */
  commandFull: string
  /** 原始工具状态（transcript 四态） */
  status: ToolCallView['status']
  /** 展示状态（六态，见 runStateOf） */
  state: AgentRunState
  /** 起始时刻与结束时刻（客户端时钟，历史恢复的条目可能缺失） */
  startedAt?: number
  endedAt?: number
  durationMs?: number
  /** 命令输出全文（tool_execution_update 累积），右侧详情窗口展示 */
  output: string
  /** 参数里带后台执行标记（run_in_background / background: true） */
  background: boolean
}

export interface AgentRun {
  id: string
  /** 智能体标签：参数里的 agent/description/prompt 字段优先，命令原文兜底 */
  label: string
  /** 原始工具状态（transcript 四态） */
  status: ToolCallView['status']
  /** 展示状态（六态，见 runStateOf） */
  state: AgentRunState
  /** 子智能体类型（subagent_type 等参数字段；对齐 ZCode 的 typed subagent） */
  type?: string
  /** 子智能体的任务描述（参数里的 prompt/description 原文，用于详情面板） */
  prompt: string
  /** 起始时刻与耗时：运行中用 startedAt 现算，结束用 durationMs */
  startedAt?: number
  /** 结束时刻：快照命中取其 lastUpdate，否则取工具自身的 endedAt */
  endedAt?: number
  durationMs?: number
  /** 子会话文件路径：转录拉取的第二个键（与 subagentId 互为兜底） */
  sessionFile?: string
  /** 流式输出（tool_execution_update 累积），详情面板展示 */
  output: string
  /**
   * 子智能体实时明细（快照 progress：当前工具、最近意图、自身输出尾窗）。
   *
   * 为什么不能只靠 `output`：后台/批量派发的 task 工具**派发即返回**，父工具卡
   * 根本没有 tool_execution_update，output 恒为空——详情面板对正在跑的子智能体
   * 只能显示「暂无输出，等待子智能体回传…」，实测就是这么一片空白。
   */
  progress?: SubagentLiveProgress
  /** 后台执行（run_in_background）：完成时值得弹通知，前台完成用户本来就看得到 */
  background: boolean
  /**
   * 命中的子智能体快照 id（未命中快照时为 undefined）。
   *
   * 两侧 id 不同域：本条的 `id` 是工具调用 id（或批量条目的 `${toolCallId}#${index}`），
   * 而快照的 `id` 是子智能体自己的 id。详情窗口与「已结束去重」都要按**同一只**
   * 对齐，光靠工具 id 对不上——把快照 id 带出来，调用方才有可比的键。
   */
  subagentId?: string
}

/** 展示状态六态（对齐 ZCode 子代理投影；error 按输出文本细分 failed/cancelled） */
export type AgentRunState = 'running' | 'success' | 'failed' | 'cancelled' | 'interrupted' | 'unknown'
/** 展示状态 → i18n 词条 key（omp.agentState*，任务面板/详情面板/完成通知共用） */
export const AGENT_STATE_LABEL_KEYS: Record<AgentRunState, string> = {
  running: 'omp.agentStateRunning',
  success: 'omp.agentStateSuccess',
  failed: 'omp.agentStateFailed',
  cancelled: 'omp.agentStateCancelled',
  interrupted: 'omp.agentStateInterrupted',
  unknown: 'omp.agentStateUnknown',
}

/**
 * summarizeTools 的会话上下文。
 *
 * idle：回合已结束（非 streaming 或已退出）。
 * subagents：子智能体实时快照（subagent_lifecycle / progress 帧归并的结果）。
 *   必须传——批量/后台派发的 task 工具在**派发那一刻就返回 success**，
 *   工具条目上那个终态是「派发成功」不是「子智能体跑完」。真状态只在快照里，
 *   不接的话面板会把跑了十几分钟的子智能体显示成「耗时 <1s」（用户实测 01a14259）。
 */
export interface SummarizeContext {
  idle?: boolean
  subagents?: SubagentView[]
}

export interface TaskHudSummary {
  terminal: {
    runs: TerminalRun[]
    total: number
    running: number
    /** 已了结（非运行中）的调用数：芯片「已完成/总量」的分子来源 */
    done: number
    background: number
    /** 已结束调用的累计耗时（ms） */
    totalMs: number
  }
  agents: AgentRun[]
}

/** omp 内置工具名 → 面板区块：静态字面量查表，read/edit/eval 等无展示位的不在此列 */
const HUD_TOOL_SECTIONS: Record<string, 'terminal' | 'agents'> = {
  bash: 'terminal',
  task: 'agents',
  subagent: 'agents',
  agent: 'agents',
}

/** 面板认的调用：其余工具（read/edit/eval…）在面板上没有任何展示位 */
function isHudTool(tool: ToolCallView): boolean {
  return HUD_TOOL_SECTIONS[tool.name.toLowerCase()] !== undefined
}

/** 单行截断（按 Unicode 码点，中文不会被腰斩成乱码） */
function compact(text: string, max = 60): string {
  const line = text.replace(/\s+/g, ' ').trim()
  const chars = Array.from(line)
  return chars.length > max ? `${chars.slice(0, max).join('')}…` : line
}

/** argsText（JSON.stringify(value, 2) 的产物）里是否带后台执行标记 */
export function isBackgroundArgs(argsText: string): boolean {
  const normalized = argsText.replace(/\s+/g, ' ')
  return /"(?:run_in_background|background)"?\s*[:=]\s*"?true"?/i.test(normalized)
}

/**
 * bash 工具参数 → 命令行原文（`command` 字段优先，解析失败按原文展示）。
 *
 * 不能直接 compact(argsText)：那是整段参数 JSON（`{ "command": ..., "i": ... }`），
 * 界面上看到的是花括号和键名而不是命令本身。ZCode 的终端行显示的是干净命令行。
 *
 * 只折叠空白，不截断——详情窗口要回答「实际执行了什么」，清单行要宽度可控，
 * 截断由调用方拿 compact() 套一层。
 */
export function terminalCommandFull(argsText: string): string {
  const record = parseArgsRecord(argsText)
  if (record) {
    for (const key of ['command', 'cmd', 'script']) {
      const value = record[key]
      if (typeof value === 'string' && value.trim()) return value.trim().replace(/\s+/g, ' ')
    }
  }
  return argsText.replace(/\s+/g, ' ').trim()
}

/** 失败输出里的中止/取消痕迹（omp abort 后的 tool_execution_end 多为 error 态） */
const CANCELLED_OUTPUT = /abort|cancel|interrupt|中断|取消|中止/i

/**
 * 原始工具状态 + 会话空闲上下文 → 展示状态：
 * - running 且会话已空闲 → interrupted（回合结束仍无终态 = 随回合中断，ZCode 语义里的 lost）；
 * - error 且输出带中止/取消痕迹 → cancelled，否则 failed；
 * - unknown 是收到过终态帧但状态不明确的独立形态，不与中断混淆。
 */
export function runStateOf(run: Pick<ToolCallView, 'status' | 'output'>, idle: boolean): AgentRunState {
  switch (run.status) {
    case 'running':
      return idle ? 'interrupted' : 'running'
    case 'error':
      return CANCELLED_OUTPUT.test(run.output) ? 'cancelled' : 'failed'
    case 'success':
      return 'success'
    default:
      return 'unknown'
  }
}

/** 子智能体快照状态 → 工具卡片展示状态（与 runStateOf 的六态同一词汇表） */
export function subagentStateOf(status: SubagentView['status']): AgentRunState {
  switch (status) {
    case 'running':
      return 'running'
    case 'completed':
      return 'success'
    case 'failed':
      return 'failed'
    case 'aborted':
      return 'cancelled'
    default:
      return 'unknown'
  }
}

/**
 * 子智能体快照 → 命中的那一条快照。
 *
 * 返回快照而非仅状态：调用方还需要它的 `id`（与工具调用 id 不同域，去重/详情
 * 对齐都要用），只回状态的话调用方拿不到这个键，只能再 find 一遍。
 *
 * 找不到时**返回 null 而不是回落到工具终态**：回落会让「快照还没到」（首帧竞态）
 * 与「确实跑完了」两种情况长得一样，面板又会闪回「<1s 完成」。
 *
 * **关联键必须用 parentToolCallId**（omp 在快照里给出「父工具调用关联」）：
 * - 批量条目的本地 id 形如 `${toolCallId}#${index}`，而快照的 `id` 是子智能体
 *   自己的 id（实测形如 `LocalFeatureProbe` / `bg_14`），与工具调用 id 不同域，
 *   拿 `item.id === agentId` 比永远不中；
 * - `index` 每个批次都从 0 开始，同一回合派发两批就会撞号，单靠 index 会把
 *   不同批次的子智能体状态串到一起。
 * 旧协议帧可能没有该字段，故保留 id / index 作为回落。
 */
export function liveSubagent(
  agentId: string,
  subagents: SubagentView[] | undefined,
): SubagentView | null {
  if (!subagents || subagents.length === 0) return null
  // 批量条目的 id 形如 `${toolCallId}#${batchIndex}`
  const hashAt = agentId.lastIndexOf('#')
  if (hashAt > 0) {
    const toolCallId = agentId.slice(0, hashAt)
    const index = Number(agentId.slice(hashAt + 1))
    return (
      subagents.find((item) => item.parentToolCallId === toolCallId && item.index === index) ??
      // 回落只认**确实没有父关联**的旧协议快照：带 parentToolCallId 的已归属别的
      // 工具调用，按裸 index 撞上会把另一批次的状态串进来（index 每批都从 0 起）。
      subagents.find((item) => item.parentToolCallId === undefined && item.index === index) ??
      null
    )
  }
  return (
    subagents.find((item) => item.parentToolCallId === agentId) ??
    subagents.find((item) => item.id === agentId) ??
    null
  )
}

/**
 * 快照态 → 展示态，并套上 idle 降级（与 runStateOf 对工具态的守卫同一口径）。
 *
 * 进程退出（崩溃 / 停止 / 释放）时终态 lifecycle 帧不会再来，快照会永远停在
 * running；此时 hudIdle 已为真，不降级的话条目会一直转且「已运行」持续增长。
 * 降级是安全的：running 快照本身算活跃工作，所以 idle 为真而快照仍 running
 * 只可能是进程已死。
 */
export function liveStateOf(
  live: SubagentView | null,
  idle: boolean,
  fallback: AgentRunState,
): AgentRunState {
  if (!live) return fallback
  const state = subagentStateOf(live.status)
  return idle && state === 'running' ? 'interrupted' : state
}

/**
 * argsText 解析缓存：agentLabel / subagentTypeOf / agentPrompt 三个提取器
 * 都要 JSON.parse 同一份参数文本，任务面板 / 输入栏 / 工作台三处聚合又各跑一遍
 * ——同一字符串在一次流式帧里最多被解析 9 次。按原文缓存后只解析一次；
 * 流式期间参数还在生长时自然失配（新键），按容量淘汰防止累积。
 */
const ARGS_CACHE_LIMIT = 300
const argsCache = new Map<string, Record<string, unknown> | null>()

function parseArgsRecord(argsText: string): Record<string, unknown> | null {
  const cached = argsCache.get(argsText)
  if (cached !== undefined) return cached
  let parsed: Record<string, unknown> | null = null
  try {
    const value: unknown = JSON.parse(argsText)
    if (value && typeof value === 'object' && !Array.isArray(value)) parsed = value as Record<string, unknown>
  } catch {
    // argsText 不是合法 JSON：无结构化字段可提取
  }
  if (argsCache.size >= ARGS_CACHE_LIMIT) {
    const oldest = argsCache.keys().next().value
    if (oldest !== undefined) argsCache.delete(oldest)
  }
  argsCache.set(argsText, parsed)
  return parsed
}

/** task 工具参数 → 子智能体类型（subagent_type 优先，无则缺省） */
export function subagentTypeOf(argsText: string): string | undefined {
  const record = parseArgsRecord(argsText)
  if (record) {
    for (const key of ['subagent_type', 'subagentType', 'type', 'agent', 'subagent']) {
      const value = record[key]
      if (typeof value === 'string' && value.trim()) return compact(value.trim(), 24)
    }
  }
  return undefined
}

/**
 * 批量 task 调用的 `tasks[]` 元素（omp 的 `{context, tasks:[…]}` 形态）。
 *
 * omp 的批量 schema 见 pi-coding-agent `task/types.d.ts`：元素字段只有
 * `agent / name / task / solutionSpace / tools / isolated`，**没有** `run_in_background`
 * ——批量派发天生脱离父回合。缺 tasks 或不是数组时返回 null，调用方退回单条旧行为。
 */
export interface BatchTaskEntry {
  /** 任务标签：name 优先，其次 agent（无名的委派仍是真子智能体，不能退回整段参数） */
  label: string
  /** 子智能体类型（agent 定义名） */
  type?: string
  /** 任务说明原文 */
  prompt: string
}

export function batchTaskEntries(argsText: string): BatchTaskEntry[] | null {
  const record = parseArgsRecord(argsText)
  const tasks = record?.tasks
  if (!Array.isArray(tasks) || tasks.length === 0) return null
  const entries: BatchTaskEntry[] = []
  for (const item of tasks) {
    if (!item || typeof item !== 'object') continue
    const item_ = item as Record<string, unknown>
    const name = typeof item_.name === 'string' ? item_.name.trim() : ''
    const agent = typeof item_.agent === 'string' ? item_.agent.trim() : ''
    const task = typeof item_.task === 'string' ? item_.task.trim() : ''
    entries.push({
      label: compact(name || agent || task || 'task'),
      type: agent ? compact(agent, 24) : undefined,
      prompt: task,
    })
  }
  return entries.length > 0 ? entries : null
}

/** task 工具参数 → 智能体标签：结构化字段优先，解析失败按原文展示 */
export function agentLabel(argsText: string): string {
  const record = parseArgsRecord(argsText)
  if (record) {
    for (const key of ['agent', 'subagent', 'name', 'description', 'prompt']) {
      const value = record[key]
      if (typeof value === 'string' && value.trim()) return compact(value.trim())
    }
  }
  return compact(argsText)
}

/** task 工具参数 → 子智能体任务描述原文（prompt/description 优先，回退参数原文） */
export function agentPrompt(argsText: string): string {
  const record = parseArgsRecord(argsText)
  if (record) {
    for (const key of ['prompt', 'description', 'task']) {
      const value = record[key]
      if (typeof value === 'string' && value.trim()) return value.trim()
    }
  }
  return argsText.trim()
}

/**
 * 子智能体已运行 / 已耗时（ms）。
 *
 * - 有 durationMs：直接用（工具自身的真实耗时）
 * - 没有 durationMs 且**正在跑**：由 startedAt 现算（工具还在进行中，这个值有意义）
 * - 没有 durationMs 且已结束：**返回 undefined（不显示）**
 *
 * 最后一条是必须的：快照接管的条目拿不到真实耗时，只能把 durationMs 留空。
 * 若这里仍然按 startedAt 现算，终态条目就会显示成「距派发至今」——只要同批还有
 * 别的智能体在跑就会继续增长，最后冻结在整批跨度上（不是这一只的耗时）。
 */
export function agentElapsedMs(
  agent: Pick<AgentRun, 'state' | 'startedAt' | 'durationMs'>,
  now: number,
): number | undefined {
  if (typeof agent.durationMs === 'number') return agent.durationMs
  if (agent.state === 'running' && typeof agent.startedAt === 'number') {
    return Math.max(0, now - agent.startedAt)
  }
  return undefined
}

/**
 * 计划任务术语表：AI 写出的任务名 / 阶段名里高频出现的英文词。
 * 对应 i18n 词条 `omp.todoGlossary.<term>`（英文语言包是恒等映射，界面保持原文）。
 * 这是有限词表，不是全文翻译：命中即译、未命中保留原文。
 */
const TODO_TERMS = [
  'analyze', 'analysis', 'audit', 'check', 'validate', 'validation', 'verify', 'verification',
  'inspect', 'review', 'fix', 'fixes', 'resolve', 'refactor', 'refactoring', 'implement',
  'implementation', 'migrate', 'migration', 'optimize', 'optimization', 'polish', 'cleanup',
  'remove', 'rename', 'extract', 'simplify', 'rewrite', 'update', 'upgrade', 'publish',
  'release', 'measure', 'plan', 'planning', 'integrate', 'integration', 'summarize', 'summary',
  'test', 'tests', 'testing', 'benchmark', 'regression', 'document', 'documentation', 'docs',
  'spritesheet', 'assets', 'asset', 'manifest', 'cache', 'caching', 'config', 'configuration',
  'panel', 'sidebar', 'session', 'task', 'tasks', 'types', 'baseline', 'snapshot', 'schema',
  'bug', 'bugs', 'workflow', 'progress', 'status', 'error', 'errors', 'guard', 'fallback', 'retry',
] as const

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * 术语 → 匹配模式（长词优先），两侧排除字母数字与 `_ -`：
 * 避免把 `plan_store` 里的 plan、`TaskList` 里的 Task 当成独立词替换掉。
 */
const TODO_TERM_MATCHERS: Array<{ term: string; pattern: RegExp }> = [...TODO_TERMS]
  .sort((a, b) => b.length - a.length)
  .map((term) => ({
    term,
    pattern: new RegExp(`(?<![A-Za-z0-9_-])${escapeRegExp(term)}(?![A-Za-z0-9_-])`, 'gi'),
  }))

/**
 * 任务名 / 阶段名渲染前的术语映射：命中词表换成 locale 文案，其余原样返回。
 *
 * 只用于「进程」区块的模型产出文本——终端命令、子智能体标签是技术标识符，
 * 翻译会失真且和工具原文对不上，一律不处理。
 * 反引号内的代码片段（若有）保持原样。
 */
export function translateTaskText(text: string, t: HudTranslate): string {
  if (!text) return text
  return text
    .split('`')
    .map((segment, index) => (index % 2 === 1 ? segment : applyGlossary(segment, t)))
    .join('`')
}

function applyGlossary(text: string, t: HudTranslate): string {
  let result = text
  for (const { term, pattern } of TODO_TERM_MATCHERS) {
    const key = `omp.todoGlossary.${term}`
    const value = t(key)
    // 缺失词条（i18n 返回键名）或恒等映射（英文语言包）→ 无需替换
    if (!value || value === key || value.toLowerCase() === term) continue
    result = result.replace(pattern, value)
  }
  return result
}

/**
 * 任务面板的工具调用：**当前问题那一轮；若该轮没有任何面板相关调用，回退到最近
 * 一次有面板活动的轮次**。
 *
 * 为什么要有回退：面板整体显隐取决于三个数据源（todoPhases / 终端 / 智能体）是否
 * 全空（TaskHudPanel 的 `visible`）。严格只取最后一条 user 之后的切片，意味着
 * 「问一句不用工具的话」（如「你好」）就把这三源同时清零、面板整个消失——
 * 用户实测：会话前几轮跑了几十条 bash，末轮只说了句「你好」，任务面板就没了。
 * 待办与命令流水是**会话级资产**，不该因为一次纯问答复就被抹掉。
 *
 * 判据是「面板相关」而非「有没有工具调用」：末轮全是 read/edit/eval 这类
 * 面板根本不展示的调用时，对面板而言等于什么都没发生，而旧判据认为「本轮有活动」
 * 于是不回退 —— 三个数据源照样归零、面板照样消失（用户实测 01a1431e：
 * 末轮 18 次编辑类调用，零 bash / 零 task，面板整块不见了）。
 *
 * 回退一路往前找到「最近有面板活动的轮次」为止（不是只退一轮）：连续追问几句
 * 都不调面板工具是常态，只退一轮仍会撞上同样的空切片。找到就停，不翻更早的历史。
 *
 * 边界：只在「本轮零面板调用」时回退，一旦新一轮产生了面板调用就立刻切回本轮，
 * 所以面板仍然跟着当前问题走（回合首尾切换的效果与原先一致）。
 */
export function currentTurnTools(messages: ChatMessage[]): ToolCallView[] {
  const all = messages.flatMap((message) => message.tools)
  const turns = turnsOf(messages)
  if (turns.length === 0) return all
  const current = turns[turns.length - 1]
  if (current.some(isHudTool)) return current
  // 本轮没有面板相关调用：往前逐轮找，找到最近有面板活动的那一轮就停
  for (let index = turns.length - 2; index >= 0; index -= 1) {
    if (turns[index].some(isHudTool)) return turns[index]
  }
  return all
}

/**
 * 按 user 边界把消息切成轮，每轮一份工具调用。
 *
 * 必须切在轮边界上：此前直接 `slice(userIndex + 1)` 会一路带到会话末尾，
 * 回退找到的那一轮会把其后所有轮次的调用一起捎进来（末轮刚跑过的活儿混进旧轮）。
 * 首段不是 user 消息时（系统提示/压缩后续写）没有归属轮，与原实现一致地丢弃——
 * 这段工具只在「全会话零面板调用」的兜底分支里以 all 的形式回来。
 */
function turnsOf(messages: ChatMessage[]): ToolCallView[][] {
  const turns: ToolCallView[][] = []
  for (const message of messages) {
    if (message.role === 'user') turns.push([])
    else turns[turns.length - 1]?.push(...message.tools)
  }
  return turns
}

/**
 * 子智能体的时间三元组。
 *
 * 快照兜底时不能直接用工具的 endedAt / durationMs：后台与批量派发的 task 工具
 * **派发即返回**，那两个值是「派发耗时」（实测恒 <1s），不是子智能体跑了多久。
 * 引擎的 progress.durationMs 是墙钟实测值，lastUpdate 是快照最后更新时刻，
 * 终态时即结束时刻。用「结束 - 墙钟」反推开始，三者自洽；否则会出现
 * 「开始 11:01、结束 10:57、耗时 1分36秒」这种自相矛盾的读数。
 *
 * 缺引擎墙钟（老版 omp）时退回工具自己的时间（前台的派发是阻塞的，那份可信）；
 * 运行中 lastUpdate 只是「最后一次进展」，不能当结束时刻。
 */
function subagentTiming(
  live: SubagentView | null,
  fallback: Pick<ToolCallView, 'startedAt' | 'endedAt' | 'durationMs'>,
): Pick<AgentRun, 'startedAt' | 'endedAt' | 'durationMs'> {
  if (!live) return { startedAt: fallback.startedAt, endedAt: fallback.endedAt, durationMs: fallback.durationMs }
  const engineMs = live.progress?.durationMs
  const endedAt = live.status === 'running' ? undefined : live.lastUpdate
  const startedAt =
    endedAt !== undefined && typeof engineMs === 'number' && engineMs >= 0 ? endedAt - engineMs : fallback.startedAt
  // 快照在场时工具耗时是「派发耗时」：引擎没报墙钟就留空，不拿它冒充运行时长
  return { startedAt, endedAt, durationMs: typeof engineMs === 'number' ? engineMs : undefined }
}

/** 把会话消息里累积的工具调用聚合成任务面板的终端 / 智能体视图模型 */
export function summarizeTools(tools: ToolCallView[], context: SummarizeContext = {}): TaskHudSummary {
  const idle = context.idle === true
  const subagents = context.subagents
  const terminalRuns: TerminalRun[] = []
  const agents: AgentRun[] = []
  for (const tool of tools) {
    const state = runStateOf(tool, idle)
    const section = HUD_TOOL_SECTIONS[tool.name.toLowerCase()]
    if (section === 'terminal') {
      terminalRuns.push({
        id: tool.id,
        command: compact(terminalCommandFull(tool.argsText)),
        commandFull: terminalCommandFull(tool.argsText),
        status: tool.status,
        state,
        startedAt: tool.startedAt,
        endedAt: tool.endedAt,
        durationMs: tool.durationMs,
        output: tool.output,
        background: isBackgroundArgs(tool.argsText),
      })
    } else if (section === 'agents') {
      // 批量 task 一次派发多只：逐只成条，否则面板/角标/完成通知全部只算 1（实锤见会话 01a13e52）
      const batch = batchTaskEntries(tool.argsText)
      if (batch) {
        for (const [index, entry] of batch.entries()) {
          const id = `${tool.id}#${index}`
          // 批量派发的 task 工具**派发即返回**：工具条目上的 success 是「派发成功」，
          // 子智能体还在后台跑。真状态只在子智能体快照里，优先用它。
          const live = liveSubagent(id, subagents)
          agents.push({
            id,
            label: entry.label,
            status: tool.status,
            state: liveStateOf(live, idle, state),
            type: entry.type,
            prompt: entry.prompt,
            // 时间三元组同源（开始/结束/耗时相互自洽），不再各取一处
            ...subagentTiming(live, tool),
            sessionFile: live?.sessionFile,
            output: tool.output,
            progress: live?.progress,
            // 批量 schema 无 run_in_background：派发即后台，否则后台完成通知永远不触发
            background: true,
            subagentId: live?.id,
          })
        }
        continue
      }
      // 单条派发：**后台**（run_in_background）派发即返回，真状态只在快照里；
      // 前台派发的工具调用本身阻塞到子智能体结束，工具态（含 idle→interrupted 降级）
      // 才是权威——让滞后的快照覆盖会把已结束的前台任务翻回 running。
      const live = liveSubagent(tool.id, subagents)
      const background = isBackgroundArgs(tool.argsText)
      agents.push({
        id: tool.id,
        label: agentLabel(tool.argsText),
        status: tool.status,
        state: background ? liveStateOf(live, idle, state) : state,
        type: subagentTypeOf(tool.argsText),
        prompt: agentPrompt(tool.argsText),
        // 后台派发的时间归快照管（派发耗时恒 <1s，不可信）；
        // 前台派发是阻塞调用，工具自己的起止与耗时才是真实值。
        ...(background ? subagentTiming(live, tool) : { startedAt: tool.startedAt, endedAt: tool.endedAt, durationMs: tool.durationMs }),
        sessionFile: live?.sessionFile,
        output: tool.output,
        progress: live?.progress,
        background,
        subagentId: live?.id,
      })
    }
  }
  return {
    terminal: {
      runs: terminalRuns,
      total: terminalRuns.length,
      running: terminalRuns.filter((run) => run.state === 'running').length,
      // 芯片的「已完成/总量」：非运行中即算已了结（成功/失败/取消/中断各按自己的状态色展示）
      done: terminalRuns.filter((run) => run.state !== 'running').length,
      background: terminalRuns.filter((run) => run.background).length,
      totalMs: terminalRuns.reduce((sum, run) => sum + (run.durationMs ?? 0), 0),
    },
    agents,
  }
}

/** i18n 文案函数的最小形态（vue-i18n 的 t 兼容此签名） */
export type HudTranslate = (key: string, params?: Record<string, unknown>) => string

/** 时刻展示：本地 HH:mm:ss（详情面板的「开始 / 结束」两格；固定 24 小时制，窄栏不放 AM/PM） */
export function formatClockTime(ms: number): string {
  return formatIntlDate(ms, { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false })
}
