/**
 * 问题（turn）级统计：一次用户提问 = 一轮，含该轮的耗时与 token 消耗。
 *
 * 全部是 messages → 摘要 的纯函数（可独立单测），供两处共用：
 * - 消息流里每轮结束后的「本轮小结」（Tokens / 耗时，进行中黄色、完成绿色）；
 * - 顶部状态条的「本会话用时」= 各轮耗时之和（不含提问之间的空闲时间）。
 *
 * 计时证据（2026-09 重新设计，修「中断后用时缩水」）：
 * - 轮开始 = 用户消息 timestamp；
 * - 轮结束 = 轮内**最晚的证据时刻**：assistant 消息的 completedAt（omp 在 message_end
 *   用本地时钟打点，中断/中止同样会打）＞ 消息 timestamp（那是请求开始时刻）＞ 工具
 *   endedAt（tool_execution_end / 历史 toolResult timestamp——被打断的轮里工具完成
 *   常晚于最后一条消息）；
 * - 进行中的轮叠加当前时刻（`live` 关闭——进程已退出——时不再叠加，避免残留的
 *   streaming 标记让计时永远走）。
 *
 * 同一份数据实时与重开（loadHistory 全量恢复）算出同一结果：证据全部来自 omp
 * 持久化到会话文件的字段，与时钟源无关。
 */
import type { ChatMessage } from './transcript'

export interface TurnSummary {
  /** 该轮最后一条消息的 id：小结行的渲染挂点 */
  anchorId: string
  /** 该轮首条用户消息 id */
  questionId: string
  startAt: number
  endAt: number
  durationMs: number
  /** 轮内 assistant 消息 usage 之和；帧里没有用量数据时为 null（界面只展示耗时） */
  tokens: number | null
  /** 该轮是否仍在进行（任一消息 streaming 或任一工具在跑，且会话仍在生成） */
  running: boolean
  /**
   * 仍在后台运行的任务数（全会话汇总，只挂在最后一轮的小结上，其余轮为 0）：
   * 回答已结束、只剩后台任务在途时，靠它解释「为什么状态还是运行中」。
   */
  backgroundJobs: number
}

export type TurnTranslate = (key: string, params?: Record<string, unknown>) => string

/**
 * 消息流里展示的运行中子智能体（角标 + 下拉清单的最小形状）。
 *
 * 刻意只留 id/label：角标只读这两样，跨组件传递整个 summarizeTools 的返回类型
 * 会把 task-hud 的一堆内部状态一起拖进 MessageRow。
 */
export interface AgentBadgeItem {
  id: string
  label: string
}

/* ---------- 智能计划识别（待确认判定与消息行渲染共用） ---------- */

export const PLAN_HEADINGS = ['## 实施计划', '## Implementation Plan']

/** 助手消息正文带「## 实施计划」标题 → 挂计划卡片 */
export function isPlanMessage(message: { role: string; text: string }): boolean {
  return message.role === 'assistant' && PLAN_HEADINGS.some((heading) => message.text.includes(heading))
}

/** 计划判定只需要消息的这几个字段（ChatMessage 与测试夹具都能传入） */
export interface PlanMessageLike {
  id: string
  role: string
  text: string
  streaming?: boolean
  interrupted?: boolean
  stopReason?: string
  tools?: readonly { status?: string }[]
}

/** 计划卡片挂点：轮末最后一条成功助手消息 */
export interface PlanCardAnchor {
  /** 该轮最后一条助手消息 id（卡片/批注挂在这里） */
  id: string
  /** 是否仍在等用户确认（只有最后一轮、且会话不在生成中） */
  pending: boolean
}

/**
 * 助手消息是否以「未完整收尾」结束：流式中、失败、中断、截断、或停在工具调用上。
 *
 * 重试续写时一轮里会同时有失败半截消息和成功续写消息，所以不能看轮内任意一条，
 * 只看轮末最后一条——它成功收尾，整轮才算输出完整。
 */
function isIncompleteAssistant(message: PlanMessageLike): boolean {
  if (message.streaming === true || message.interrupted === true) return true
  const stop = (message.stopReason ?? '').toLowerCase()
  if (/error|fail/.test(stop) || stop === 'aborted') return true
  if (stop === 'tooluse' || stop === 'tool_use') return true
  if (stop === 'length' || stop === 'maxtokens' || stop === 'max_tokens') return true
  return (message.tools ?? []).some((tool) => tool.status === 'running')
}

/**
 * 每一轮（自 user 消息起）完整产出计划的卡片挂点。
 *
 * 计划正文可能跨多条助手消息：流中断重试时旧失败消息带标题、续写的新消息不再
 * 重复标题。因此按轮合并助手文本判定标题，卡片挂到轮末最后一条成功消息——
 * 挂在含标题的半截消息上会把按钮插进正文中间（用户截图故障）。
 * 轮末未完整收尾（流式 / 失败 / 中断 / 工具未收尾 / 截断）的轮不产生挂点。
 *
 * `live` 表示会话当前仍在生成（streaming / 等回应 / 重试中）：最后一轮此时尚未
 * 定稿，先不给挂点，避免标题刚出现就展示待确认卡片；历史轮不受影响。
 */
export function computePlanCards(
  messages: readonly PlanMessageLike[],
  options: { live?: boolean } = {},
): PlanCardAnchor[] {
  // 每个 user 开启新的一轮（末尾只有 user 时也保留空轮，用来把前一轮降为已确认）
  const turns: PlanMessageLike[][] = []
  let current: PlanMessageLike[] = []
  for (const message of messages) {
    if (message.role === 'user') {
      turns.push(current)
      current = []
      continue
    }
    if (message.role === 'assistant') current.push(message)
  }
  turns.push(current)

  const anchors: PlanCardAnchor[] = []
  turns.forEach((assistants, index) => {
    const last = assistants[assistants.length - 1]
    if (!last || isIncompleteAssistant(last)) return
    if (!assistants.some((message) => isPlanMessage(message))) return
    const isLastTurn = index === turns.length - 1
    if (isLastTurn && options.live === true) return
    anchors.push({ id: last.id, pending: isLastTurn })
  })
  return anchors
}

/**
 * 待确认的计划消息 id：最后一条计划之后还没有新的用户消息（未确认 / 未调整），
 * 且该轮已完整成功收尾。
 *
 * 消息流的计划卡片与侧栏「待确认」标记共用这一个判定，两处不能再各写一份——
 * 现场故障正是两侧判定不一致：会话停在等用户点「按计划执行」，侧栏却毫无提示。
 * 判据读的是消息内容与消息终态；用户确认/调整后追加 user 消息，它自然转假。
 */
export function findPendingPlanId(
  messages: readonly PlanMessageLike[],
  options: { live?: boolean } = {},
): string | null {
  const anchors = computePlanCards(messages, options)
  for (let i = anchors.length - 1; i >= 0; i -= 1) {
    if (anchors[i].pending) return anchors[i].id
  }
  return null
}

/** 消息的计时证据：completedAt（完成时刻）优先，退回 timestamp（开始时刻） */
function evidenceOf(message: ChatMessage): number {
  return Math.max(message.completedAt ?? 0, message.timestamp ?? 0)
}

/** 工具卡的计时证据：工具完成时刻（挂在该消息上的工具可能晚于消息本身结束） */
function toolEvidenceOf(message: ChatMessage): number {
  let latest = 0
  for (const tool of message.tools) {
    if (tool.endedAt !== undefined && tool.endedAt > latest) latest = tool.endedAt
  }
  return latest
}

/** 切分问题轮：每个 user 消息开启一轮，到下一个 user 消息前结束 */
export function computeTurnSummaries(
  messages: ChatMessage[],
  now: number,
  options: { live?: boolean } = {},
): TurnSummary[] {
  const live = options.live !== false
  const turns: TurnSummary[] = []
  let start: ChatMessage | null = null
  let items: ChatMessage[] = []
  // 后台任务属于会话不属于某一轮（detached 任务跨轮存活）：总数只挂在最后一轮小结上
  const backgroundJobs = messages.reduce(
    (total, message) => total + message.tools.filter((tool) => tool.backgroundJob !== undefined).length,
    0,
  )

  const flush = (): void => {
    if (!start) return
    // 只有提问、还没有任何回应的轮不出小结（避免在用户消息下面挂一行空数据）
    const replies = items.filter((item) => item.role === 'assistant')
    if (replies.length === 0) {
      start = null
      items = []
      return
    }
    const busy =
      replies.some((item) => item.streaming) ||
      replies.some((item) => item.tools.some((tool) => tool.status === 'running'))
    const running = live && busy
    const last = items[items.length - 1]
    // 结束 = 轮内最晚证据时刻；一条证据都没有时退回当前时刻（保持旧兜底行为）
    let endAt = 0
    for (const item of items) endAt = Math.max(endAt, evidenceOf(item), toolEvidenceOf(item))
    if (endAt === 0) endAt = last.timestamp ?? now
    if (running) endAt = Math.max(endAt, now)
    const startAt = start.timestamp ?? endAt
    const tokens = replies.reduce<number | null>((sum, item) => {
      if (typeof item.usage !== 'number' || item.usage <= 0) return sum
      return (sum ?? 0) + item.usage
    }, null)
    turns.push({
      anchorId: last.id,
      questionId: start.id,
      startAt,
      endAt,
      durationMs: Math.max(0, endAt - startAt),
      tokens,
      running,
      backgroundJobs: 0,
    })
    start = null
    items = []
  }

  for (const message of messages) {
    if (message.role === 'user') {
      flush()
      start = message
      items = [message]
      continue
    }
    // 会话开头的 system / command 输出不归属任何问题；轮中出现的 system 不截断
    if (!start) continue
    if (message.role === 'assistant') items.push(message)
  }
  flush()
  if (turns.length && backgroundJobs > 0) turns[turns.length - 1].backgroundJobs = backgroundJobs
  return turns
}

/** 会话累计用时 = 各轮耗时之和（进行中的轮已按当前时刻实时累计） */
export function sumTurnDuration(turns: TurnSummary[]): number {
  return turns.reduce((total, turn) => total + turn.durationMs, 0)
}

/**
 * 会话平均输出速度（token/秒）。
 * 与界面上另一个「当前速度」（引擎上报的瞬时 tokensPerSecond）是两回事：
 * 那个只在有 partial.usage 的帧里刷新，反映的是**这一刻**的吐字快慢，
 * 遇到工具调用/思考就会掉到接近 0 甚至停更；这个用「累计 token ÷ 累计用时」，
 * 反映整个会话的体面速度，不随某一瞬的卡顿跳变。
 *
 * 任一输入缺失（非正数）都返回 0 而不是 Infinity/NaN：调用方直接拿它做 v-if 判定。
 */
export function averageTokensPerSecond(tokens: number, elapsedMs: number): number {
  if (!Number.isFinite(tokens) || !Number.isFinite(elapsedMs)) return 0
  if (tokens <= 0 || elapsedMs <= 0) return 0
  return tokens / (elapsedMs / 1000)
}

/**
 * 天时分秒长格式（跳过为 0 的前置单位）：42秒 / 2分5秒 / 1天2时3分4秒。
 * 单位文案走 i18n（omp.durDay / durHour / hudMin / hudSec），中英文各自成句。
 */
export function formatDurationLong(ms: number, t: TurnTranslate): string {
  const total = Math.max(0, Math.floor(ms / 1000))
  if (total < 1) return t('omp.hudLess1s')
  const days = Math.floor(total / 86_400)
  const hours = Math.floor((total % 86_400) / 3_600)
  const minutes = Math.floor((total % 3_600) / 60)
  const seconds = total % 60
  if (days > 0) {
    const head = `${t('omp.durDay', { n: days })}${hours > 0 ? t('omp.durHour', { n: hours }) : ''}`
    const tail = minutes > 0 || seconds > 0 ? `${t('omp.hudMin', { m: minutes, s: seconds })}` : ''
    return `${head}${tail}`
  }
  if (hours > 0) return `${t('omp.durHour', { n: hours })}${t('omp.hudMin', { m: minutes, s: seconds })}`
  return minutes > 0 ? t('omp.hudMin', { m: minutes, s: seconds }) : t('omp.hudSec', { n: seconds })
}
