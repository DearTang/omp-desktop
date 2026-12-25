/**
 * 会话内后台工作流（pi-dynamic-workflows 插件）的进度模型。
 *
 * 插件把每次运行写成 omp 会话的 custom entry（pi-dynamic-workflows:progress）：
 * 每条只带**变化了的** header 字段与变化了的 agent 增量，时间戳在 entry.timestamp。
 * 本模块负责把增量条目归并成展示态，并提供「仍在运行 / 需要轮询 / 陈旧」判定。
 * 纯函数、无 IO，方便单测与界面复用。
 */

export const WORKFLOW_PROGRESS_CUSTOM_TYPE = 'pi-dynamic-workflows:progress'
/** running 超过 1 小时没有新条目即视为陈旧（与会话回收的一小时保护口径同档） */
export const WORKFLOW_STALE_MS = 60 * 60_000
/** 终态运行保留条数：插件自己保留 20 条，这里收紧到 5 条，避免消息流尾部挂一长串历史 */
export const MAX_TERMINAL_WORKFLOW_RUNS = 5

export interface WorkflowAgentProgress {
  id: string
  label: string
  status: string
  phase?: string
  model?: string
  tokens?: number
  estimatedTokens?: boolean
  promptPreview?: string
  resultPreview?: string
  error?: string
  sessionFile?: string
}

export interface WorkflowRunProgress {
  runId: string
  name: string
  status: string
  cwd?: string
  currentPhase?: string
  agentCount: number
  runningCount: number
  doneCount: number
  errorCount: number
  tokens?: number
  estimatedTokens?: boolean
  cost?: number
  durationMs?: number
  resultPreview?: string
  error?: string
  agents: WorkflowAgentProgress[]
  /** 最后一条进度的时间（entry.timestamp 毫秒）；缺失为 0（按陈旧处理） */
  updatedAt: number
}

export type WorkflowRunDisplayState =
  | 'running'
  | 'paused'
  | 'completed'
  | 'failed'
  | 'aborted'
  | 'interrupted'
  | 'unknown'

export function isWorkflowTerminalStatus(status: string): boolean {
  return status === 'completed' || status === 'failed' || status === 'aborted'
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

function finite(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function flag(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined
}

/** 插件写的是数字 id（1、2…），宽松归一成字符串作归并键 */
function idOf(value: unknown): string | undefined {
  if (typeof value === 'string' && value) return value
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return undefined
}

/** 条目时间戳 → 毫秒（ISO 字符串或数字）；非法/缺失返回 0 */
function timestampOf(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value) {
    const parsed = Date.parse(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return 0
}

function mergeAgent(
  previous: WorkflowAgentProgress | undefined,
  id: string,
  raw: Record<string, unknown>,
): WorkflowAgentProgress {
  const next: WorkflowAgentProgress = previous ? { ...previous } : { id, label: id, status: 'pending' }
  const label = text(raw.label)
  if (label !== undefined) next.label = label
  const status = text(raw.status)
  if (status !== undefined) next.status = status
  const phase = text(raw.phase)
  if (phase !== undefined) next.phase = phase
  const model = text(raw.model)
  if (model !== undefined) next.model = model
  const tokens = finite(raw.tokens)
  if (tokens !== undefined) next.tokens = tokens
  const estimatedTokens = flag(raw.estimatedTokens)
  if (estimatedTokens !== undefined) next.estimatedTokens = estimatedTokens
  const promptPreview = text(raw.promptPreview)
  if (promptPreview !== undefined) next.promptPreview = promptPreview
  const resultPreview = text(raw.resultPreview)
  if (resultPreview !== undefined) next.resultPreview = resultPreview
  const error = text(raw.error)
  if (error !== undefined) next.error = error
  const sessionFile = text(raw.sessionFile)
  if (sessionFile !== undefined) next.sessionFile = sessionFile
  return next
}

function sameAgent(a: WorkflowAgentProgress, b: WorkflowAgentProgress): boolean {
  return (
    a.id === b.id &&
    a.label === b.label &&
    a.status === b.status &&
    a.phase === b.phase &&
    a.model === b.model &&
    a.tokens === b.tokens &&
    a.estimatedTokens === b.estimatedTokens &&
    a.promptPreview === b.promptPreview &&
    a.resultPreview === b.resultPreview &&
    a.error === b.error &&
    a.sessionFile === b.sessionFile
  )
}

function sameRun(a: WorkflowRunProgress, b: WorkflowRunProgress): boolean {
  return (
    a.runId === b.runId &&
    a.name === b.name &&
    a.status === b.status &&
    a.cwd === b.cwd &&
    a.currentPhase === b.currentPhase &&
    a.agentCount === b.agentCount &&
    a.runningCount === b.runningCount &&
    a.doneCount === b.doneCount &&
    a.errorCount === b.errorCount &&
    a.tokens === b.tokens &&
    a.estimatedTokens === b.estimatedTokens &&
    a.cost === b.cost &&
    a.durationMs === b.durationMs &&
    a.resultPreview === b.resultPreview &&
    a.error === b.error &&
    a.updatedAt === b.updatedAt &&
    a.agents.length === b.agents.length &&
    a.agents.every((agent, index) => sameAgent(agent, b.agents[index]))
  )
}

/** header 字段后到非 undefined 覆盖；agents 按 id 增量归并 */
function mergeRun(
  existing: WorkflowRunProgress | undefined,
  runId: string,
  data: Record<string, unknown>,
  updatedAt: number,
): WorkflowRunProgress {
  const merged: WorkflowRunProgress = existing
    ? { ...existing, agents: existing.agents.slice() }
    : {
        runId,
        name: runId,
        status: 'running',
        agentCount: 0,
        runningCount: 0,
        doneCount: 0,
        errorCount: 0,
        agents: [],
        updatedAt: 0,
      }

  const name = text(data.name)
  if (name !== undefined) merged.name = name
  const status = text(data.status)
  if (status !== undefined) merged.status = status
  const cwd = text(data.cwd)
  if (cwd !== undefined) merged.cwd = cwd
  const currentPhase = text(data.currentPhase)
  if (currentPhase !== undefined) merged.currentPhase = currentPhase
  const agentCount = finite(data.agentCount)
  if (agentCount !== undefined) merged.agentCount = agentCount
  const runningCount = finite(data.runningCount)
  if (runningCount !== undefined) merged.runningCount = runningCount
  const doneCount = finite(data.doneCount)
  if (doneCount !== undefined) merged.doneCount = doneCount
  const errorCount = finite(data.errorCount)
  if (errorCount !== undefined) merged.errorCount = errorCount
  const tokens = finite(data.tokens)
  if (tokens !== undefined) merged.tokens = tokens
  const estimatedTokens = flag(data.estimatedTokens)
  if (estimatedTokens !== undefined) merged.estimatedTokens = estimatedTokens
  const cost = finite(data.cost)
  if (cost !== undefined) merged.cost = cost
  const durationMs = finite(data.durationMs)
  if (durationMs !== undefined) merged.durationMs = durationMs
  const resultPreview = text(data.resultPreview)
  if (resultPreview !== undefined) merged.resultPreview = resultPreview
  const error = text(data.error)
  if (error !== undefined) merged.error = error
  // 时间戳单调前进：增量条目按会话顺序返回，乱序/缺时间戳不回退新鲜度
  if (updatedAt > merged.updatedAt) merged.updatedAt = updatedAt

  const rawAgents = Array.isArray(data.agents) ? data.agents : []
  for (const raw of rawAgents) {
    if (!isRecord(raw)) continue
    const id = idOf(raw.id)
    if (!id) continue
    const index = merged.agents.findIndex((agent) => agent.id === id)
    const previous = index >= 0 ? merged.agents[index] : undefined
    const agent = mergeAgent(previous, id, raw)
    if (previous && sameAgent(previous, agent)) continue
    if (index >= 0) merged.agents[index] = agent
    else merged.agents.push(agent)
  }
  return merged
}

function pruneTerminalRuns(runs: WorkflowRunProgress[]): WorkflowRunProgress[] {
  const terminal = runs
    .filter((run) => isWorkflowTerminalStatus(run.status))
    .sort((a, b) => a.updatedAt - b.updatedAt)
  if (terminal.length <= MAX_TERMINAL_WORKFLOW_RUNS) return runs
  const drop = new Set(terminal.slice(0, terminal.length - MAX_TERMINAL_WORKFLOW_RUNS).map((run) => run.runId))
  return runs.filter((run) => !drop.has(run.runId))
}

/**
 * 把 get_entries 返回的条目归并进现有运行列表。
 *
 * - 只认 `type === 'custom'` 且 `customType === 'pi-dynamic-workflows:progress'`；
 * - `data.deleted === true` 移除该运行；
 * - 没有任何实际变化时返回原数组引用（调用方据此避免无谓写 reactive state）；
 * - 终态运行超过 {@link MAX_TERMINAL_WORKFLOW_RUNS} 条时丢弃最旧的。
 */
export function mergeWorkflowProgress(
  runs: WorkflowRunProgress[],
  entries: readonly unknown[],
): WorkflowRunProgress[] {
  let next: WorkflowRunProgress[] | null = null
  const current = (): WorkflowRunProgress[] => (next ??= runs.slice())
  for (const entry of entries) {
    if (!isRecord(entry)) continue
    if (entry.type !== 'custom' || entry.customType !== WORKFLOW_PROGRESS_CUSTOM_TYPE) continue
    const data = entry.data
    if (!isRecord(data)) continue
    const runId = text(data.runId)
    if (!runId) continue
    const list = current()
    if (data.deleted === true) {
      const index = list.findIndex((run) => run.runId === runId)
      if (index >= 0) list.splice(index, 1)
      continue
    }
    const index = list.findIndex((run) => run.runId === runId)
    const existing = index >= 0 ? list[index] : undefined
    const merged = mergeRun(existing, runId, data, timestampOf(entry.timestamp))
    if (existing) {
      if (!sameRun(existing, merged)) list[index] = merged
    } else {
      list.push(merged)
    }
  }
  if (!next) return runs
  const pruned = pruneTerminalRuns(next)
  if (pruned.length === runs.length && pruned.every((run, index) => run === runs[index])) return runs
  return pruned
}

/**
 * 条目是否属于本次进程启动之后且未陈旧。
 *
 * 两个上界缺一不可：
 * - `updatedAt >= processStartedAt`：resume 恢复的历史里可能残留上次没跑完的 running
 *   条目（进程已经死了），不能当成本次还在跑；
 * - `now - updatedAt < WORKFLOW_STALE_MS`：本次会话里卡死/丢失收尾的 running 一小时后放行。
 */
export function isWorkflowRunFresh(run: WorkflowRunProgress, processStartedAt: number, now = Date.now()): boolean {
  if (!run.updatedAt || run.updatedAt <= 0) return false
  if (processStartedAt > 0 && run.updatedAt < processStartedAt) return false
  return now - run.updatedAt < WORKFLOW_STALE_MS
}

/** 仍在运行：计会话忙、侧栏运行态、输入栏计时 */
export function isWorkflowRunLive(run: WorkflowRunProgress, processStartedAt: number, now = Date.now()): boolean {
  return run.status === 'running' && isWorkflowRunFresh(run, processStartedAt, now)
}

/** 需要继续增量轮询：running 或 paused（paused 不算忙，但外部唤醒后状态还会变） */
export function isWorkflowRunPolling(run: WorkflowRunProgress, processStartedAt: number, now = Date.now()): boolean {
  return (run.status === 'running' || run.status === 'paused') && isWorkflowRunFresh(run, processStartedAt, now)
}

export function hasRunningWorkflow(
  runs: readonly WorkflowRunProgress[] | undefined,
  processStartedAt: number,
  now = Date.now(),
  processExited = false,
): boolean {
  if (processExited) return false
  return (runs ?? []).some((run) => isWorkflowRunLive(run, processStartedAt, now))
}

/** 展示态：running 且不新鲜 → interrupted（已中断）；其余原样，未知值归 unknown */
export function workflowRunDisplayState(
  run: WorkflowRunProgress,
  processStartedAt: number,
  now = Date.now(),
  processExited = false,
): WorkflowRunDisplayState {
  if (run.status === 'running') {
    return !processExited && isWorkflowRunFresh(run, processStartedAt, now) ? 'running' : 'interrupted'
  }
  if (run.status === 'paused') return processExited ? 'interrupted' : 'paused'
  if (run.status === 'completed' || run.status === 'failed' || run.status === 'aborted') return run.status
  return 'unknown'
}

/** 会话流里展示哪一次运行：优先仍在运行的，否则最近更新的一次 */
export function pickWorkflowRun(
  runs: readonly WorkflowRunProgress[] | undefined,
  processStartedAt: number,
  now = Date.now(),
  processExited = false,
): WorkflowRunProgress | null {
  let live: WorkflowRunProgress | null = null
  let latest: WorkflowRunProgress | null = null
  for (const run of runs ?? []) {
    if (!processExited && isWorkflowRunLive(run, processStartedAt, now) && (!live || run.updatedAt > live.updatedAt)) {
      live = run
    }
    if (!latest || run.updatedAt > latest.updatedAt) latest = run
  }
  return live ?? latest
}
