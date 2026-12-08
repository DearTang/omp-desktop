/**
 * 「存为流程」：把当前会话的实际处理过程 + 用户填写的用途说明，交给会话模型
 * 整理成技能或动态工作流草稿，供用户审核后才落盘。
 *
 * 生成走会话的侧问（btw）：回答不进主转录，也不会成为会话上下文；同时避免
 * 「为了生成流程再开一条主会话」带来的转录污染与进程管理成本。
 *
 * 这里是纯逻辑 + 一次 RPC 等待：不做语义聚类，也不读全局提问索引——是否值得
 * 沉淀由用户点「存为流程」发起，模型只负责把已发生的工作转成可复用文本。
 */
import type { ChatMessage } from './transcript'
import type { OmpSession } from './rpc-client'
import type { WorkflowDefinition, WorkflowStepDefinition } from '@/api/omp/types'
import { analyzeWorkflowDefinition } from './workflow-definition'

/** 摘要默认上限：提示词要留出模型回答空间，1.2 万字符约 6k token */
const DIGEST_LIMIT = 12_000
/** 单条消息正文上限：一条超长输出不该吃掉整份摘要 */
const DIGEST_MESSAGE_LIMIT = 1_200
/** 摘要里头部保留的预算占比：任务起点（最初的问题与约束）比中间过程更重要 */
const DIGEST_HEAD_RATIO = 0.3

export interface SessionDigest {
  text: string
  /** 摘要实际覆盖的消息条数 */
  messages: number
  /** 是否丢弃了更早/中间的内容 */
  truncated: boolean
}

function clip(text: string, limit: number): string {
  const clean = text.replace(/\s+/g, ' ').trim()
  const chars = Array.from(clean)
  return chars.length > limit ? `${chars.slice(0, limit).join('')}…` : clean
}

/** 一条消息 → 摘要行；工具只留名称与成败，参数与输出正文不进提示词 */
function digestLine(message: ChatMessage): string {
  if (message.role === 'user') return `【用户】${clip(message.text, DIGEST_MESSAGE_LIMIT)}`
  if (message.role !== 'assistant') return ''
  const parts: string[] = []
  if (message.text.trim()) parts.push(`【助手】${clip(message.text, DIGEST_MESSAGE_LIMIT)}`)
  const tools = message.tools
    .slice(0, 8)
    .map((tool) => `${tool.name}(${tool.status === 'error' ? '失败' : '完成'})`)
  if (tools.length) parts.push(`【工具】${tools.join('、')}`)
  return parts.join('\n')
}

/**
 * 会话 → 供模型阅读的处理摘要。
 *
 * 头尾都保留：头部是任务目标与约束，尾部是最终结果与验证；中间过程按条数省略。
 * 内容不够时全部保留，不硬凑。
 */
export function buildSessionDigest(messages: ChatMessage[], limit = DIGEST_LIMIT): SessionDigest {
  const lines = messages.map(digestLine).filter(Boolean)
  if (!lines.length) return { text: '', messages: 0, truncated: false }

  const headBudget = Math.floor(limit * DIGEST_HEAD_RATIO)
  const tailBudget = limit - headBudget
  const head: string[] = []
  let headSize = 0
  let index = 0
  for (; index < lines.length; index += 1) {
    const size = lines[index].length + 1
    if (headSize + size > headBudget) break
    head.push(lines[index])
    headSize += size
  }
  if (index === lines.length) {
    return { text: head.join('\n'), messages: lines.length, truncated: false }
  }

  const tail: string[] = []
  let tailSize = 0
  let end = lines.length
  for (; end > index; end -= 1) {
    const size = lines[end - 1].length + 1
    if (tailSize + size > tailBudget) break
    tail.unshift(lines[end - 1])
    tailSize += size
  }
  const omitted = end - index
  const marker = omitted > 0 ? `…（中间省略 ${omitted} 条消息）…` : ''
  const text = [...head, marker, ...tail].filter(Boolean).join('\n')
  return { text, messages: head.length + tail.length, truncated: true }
}

export function buildFlowComposePrompt(digest: SessionDigest, instruction: string): string {
  return [
    '请把这个会话里已经完成的工作沉淀成可复用的「流程」。',
    '依据只有下面两段内容：会话处理摘要，以及用户对流程用途的说明。不要编造摘要里没有的工具、命令或结论。',
    '',
    '## 会话处理摘要',
    digest.text || '（会话里还没有可用的处理内容）',
    '',
    '## 用户对流程的说明',
    instruction.trim(),
    '',
    '## 输出要求',
    '判断它更适合「技能」还是「动态工作流」：',
    '- 技能：一段可复用的任务说明与步骤（单轮任务，模型按描述自动匹配）。',
    '- 动态工作流：有明确步骤依赖、需要参数或多步编排的任务。',
    '只输出一个 JSON 对象，不要解释，不要输出 JSON 之外的文字。两种形状二选一：',
    '{"kind":"skill","name":"lowercase-ascii-slug","title":"短标题","description":"一句话用途，将进入模型系统提示，必须具体","content":"Markdown 正文：何时使用 / 步骤 / 验证"}',
    '{"kind":"workflow","name":"lowercase-ascii-slug","title":"短标题","description":"一句话用途","definition":{"schemaVersion":1,"name":"lowercase-ascii-slug","description":"一句话用途","steps":[{"id":"step-1","kind":"agent","prompt":"自包含的执行指令"}]}}',
    '',
    '约束：name 只能包含小写字母、数字、点、下划线和连字符；工作流步骤 id 唯一；每个 agent 步骤的 prompt 必须自包含、可独立执行；技能正文与工作流步骤都要写成以后能直接复用的形式。',
  ].join('\n')
}

export type FlowComposeErrorCode = 'unparsable' | 'invalid-skill' | 'invalid-workflow'

export class FlowComposeError extends Error {
  readonly code: FlowComposeErrorCode

  constructor(code: FlowComposeErrorCode, message: string) {
    super(message)
    this.name = 'FlowComposeError'
    this.code = code
  }
}

export interface FlowComposeDraft {
  kind: 'skill' | 'workflow'
  name: string
  title: string
  description: string
  content?: string
  definition?: WorkflowDefinition
}

/** 名称转技能目录可用的 ASCII 标识符；中文等无法转写时退回时间戳兜底 */
export function composeSlug(raw: string): string {
  const slug = raw
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[-._]+|[-._]+$/g, '')
    .slice(0, 60)
  return slug || `flow-${Date.now().toString(36)}`
}

function recordOf(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null
}

function stringOf(value: unknown): string {
  return typeof value === 'string' ? value : ''
}


/** 从模型回答里找出 JSON：优先代码块，其次括号平衡的裸对象 */
export function extractFlowComposeJson(answer: string): unknown {
  const blocks = [...answer.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)].map((match) => match[1])
  const candidates = [...blocks.reverse(), answer]
  for (const candidate of candidates) {
    const start = candidate.indexOf('{')
    if (start < 0) continue
    let depth = 0
    let inString = false
    let escaped = false
    for (let index = start; index < candidate.length; index += 1) {
      const ch = candidate[index]
      if (inString) {
        if (escaped) escaped = false
        else if (ch === '\\') escaped = true
        else if (ch === '"') inString = false
        continue
      }
      if (ch === '"') inString = true
      else if (ch === '{') depth += 1
      else if (ch === '}') {
        depth -= 1
        if (depth === 0) {
          try {
            return JSON.parse(candidate.slice(start, index + 1))
          } catch {
            break
          }
        }
      }
    }
  }
  throw new FlowComposeError('unparsable', '模型回答里没有可解析的 JSON 对象')
}

function normalizeStep(raw: unknown, index: number): WorkflowStepDefinition | null {
  const step = recordOf(raw)
  if (!step) return null
  const kind = stringOf(step.kind) || 'agent'
  if (kind !== 'agent' && kind !== 'report' && kind !== 'artifact' && kind !== 'join') return null
  const id = stringOf(step.id).trim() || `step-${index + 1}`
  const prompt = stringOf(step.prompt)
  if (kind === 'agent' && !prompt.trim()) return null
  return {
    id,
    kind,
    ...(stringOf(step.name).trim() ? { name: stringOf(step.name).trim() } : {}),
    ...(stringOf(step.description).trim() ? { description: stringOf(step.description).trim() } : {}),
    ...(Array.isArray(step.dependsOn) ? { dependsOn: step.dependsOn.filter((item): item is string => typeof item === 'string') } : {}),
    ...(prompt.trim() ? { prompt: prompt.trim() } : {}),
    ...(stringOf(step.agent).trim() ? { agent: stringOf(step.agent) } : {}),
  }
}

/** 模型回答 → 待审核草稿；结构不合法时抛 FlowComposeError（不猜测、不静默兜底） */
export function parseFlowComposeAnswer(answer: string): FlowComposeDraft {
  const root = recordOf(extractFlowComposeJson(answer))
  if (!root) throw new FlowComposeError('unparsable', 'JSON 根节点不是对象')
  const kind = stringOf(root.kind)
  const title = stringOf(root.title).trim()
  const description = stringOf(root.description).trim()
  const name = composeSlug(stringOf(root.name) || title)

  if (kind === 'skill') {
    const content = stringOf(root.content).trim()
    if (!title || !description || Array.from(content).length < 20) {
      throw new FlowComposeError('invalid-skill', '技能缺少标题、描述或足够正文')
    }
    return { kind, name, title, description, content }
  }

  if (kind === 'workflow') {
    const source = recordOf(root.definition)
    if (!source || !title || !description) {
      throw new FlowComposeError('invalid-workflow', '工作流缺少定义、标题或描述')
    }
    const steps = (Array.isArray(source.steps) ? source.steps : [])
      .map((step, index) => normalizeStep(step, index))
      .filter((step): step is WorkflowStepDefinition => step !== null)
    if (!steps.length) throw new FlowComposeError('invalid-workflow', '工作流没有可用步骤')
    const definition: WorkflowDefinition = {
      schemaVersion: 1,
      name: composeSlug(stringOf(source.name) || name),
      description: stringOf(source.description).trim() || description,
      steps,
    }
    const analysis = analyzeWorkflowDefinition(definition)
    if (!analysis.valid) {
      throw new FlowComposeError('invalid-workflow', analysis.diagnostics.map((item) => item.message).join('；'))
    }
    return { kind, name: definition.name, title, description, definition }
  }

  throw new FlowComposeError('unparsable', `未知的流程类型：${kind || '（空）'}`)
}

/** 会话能否生成：远程会话与已退出的进程都没有可用的侧问通道 */
export function flowComposeBlockReason(session: OmpSession | null | undefined): 'no-session' | 'remote' | 'exited' | null {
  if (!session) return 'no-session'
  if (session.remoteHostId || session.backend === 'hermes') return 'remote'
  if (session.isDisposed || session.state.status.exited) return 'exited'
  return null
}

export interface FlowComposeJob {
  promise: Promise<FlowComposeDraft>
  cancel: () => void
}

const POLL_INTERVAL_MS = 300
/** 模型回答超时：侧问通常几十秒内完成，长工作流定义也不该超过 3 分钟 */
const COMPOSE_TIMEOUT_MS = 180_000

/**
 * 发起一次生成：把提示词作为新侧问发给会话，等 btw 记录完成。
 *
 * 只认本次新出现的记录 id；用户正在跑别的侧问时 omp 会拒绝新请求，
 * 这里把错误原样抛出（弹窗提示，不排队、不重试）。
 */
export function startFlowCompose(session: OmpSession, instruction: string, digest: SessionDigest): FlowComposeJob {
  const prompt = buildFlowComposePrompt(digest, instruction)
  const known = new Set(session.state.btw.map((record) => record.id))
  let cancelled = false
  let timer: ReturnType<typeof setTimeout> | null = null
  let wake: (() => void) | null = null

  const promise = (async (): Promise<FlowComposeDraft> => {
    await session.btw(prompt)
    // 只认发起后新出现的记录：历史里同问题的旧回答已 complete，若按问题文本
    // 匹配，重复生成会直接读到上一次的草稿（新记录还没回来就已经返回）
    const latestRecord = () => session.state.btw.filter((item) => !known.has(item.id)).at(-1)
    const deadline = Date.now() + COMPOSE_TIMEOUT_MS
    while (!cancelled) {
      const record = latestRecord()
      if (record) {
        if (record.status === 'complete') return parseFlowComposeAnswer(record.answer)
        if (record.status === 'error' || record.status === 'interrupted') {
          throw new Error(record.error || `侧问未完成（${record.status}）`)
        }
        if (record.status === 'cancelled') throw new Error('已取消')
      }
      if (Date.now() > deadline) {
        const target = latestRecord()
        if (target) void session.btwCancel(target.id).catch(() => undefined)
        throw new Error('生成超时')
      }
      // 项目 lib 停在 ES2023，`Promise.withResolvers` 不可用；resolve 交给 cancel 唤醒
      const delay = new Promise<void>((resolve) => {
        wake = resolve
      })
      timer = setTimeout(() => wake?.(), POLL_INTERVAL_MS)
      await delay
      timer = null
      wake = null
    }
    const target = latestRecord()
    if (target) void session.btwCancel(target.id).catch(() => undefined)
    throw new Error('已取消')
  })()

  return {
    promise,
    cancel: () => {
      cancelled = true
      clearTimeout(timer ?? undefined)
      // 取消时唤醒正在等待的轮询，让循环立刻退出并取消侧问
      wake?.()
    },
  }
}
