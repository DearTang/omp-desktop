import { askOnce, OneshotError } from './oneshot'
import type { OmpSession } from './rpc-client'
import type { BtwRecordView } from './transcript'
import {
  QUEUE_CONSOLIDATION_TIMEOUT_MS,
  QueueConsolidationError,
  parseQueueConsolidation,
  queueConsolidationInstruction,
  type ConsolidationGroup,
  type ConsolidationTask,
} from '@/utils/queue-consolidation'

export interface QueueConsolidationOptions {
  cwd: string
  model?: string
  locale: string
  signal?: AbortSignal
}

/** 当前会话已有侧问在跑：交给一次性只读会话，避免抢占用户的侧问通道。 */
export class QueueBtwBusyError extends Error {
  constructor() {
    super('btw busy')
    this.name = 'QueueBtwBusyError'
  }
}

const BTW_POLL_MS = 200

function btwRecordOf(session: OmpSession, marker: string): BtwRecordView | undefined {
  return session.state.btw?.find((record) => record.question.includes(marker))
}

async function cancelBtw(session: OmpSession, recordId?: string): Promise<void> {
  await session.btwCancel(recordId).catch(() => undefined)
}

/** 本地会话优先走侧问：复用当前进程与上下文，不创建一次性 omp 进程。 */
export async function consolidateQueueTasksViaBtw(
  session: OmpSession,
  tasks: readonly ConsolidationTask[],
  options: Pick<QueueConsolidationOptions, 'locale' | 'signal'>,
): Promise<ConsolidationGroup[]> {
  if (tasks.length < 2) throw new QueueConsolidationError('invalid-response')
  if (session.state.btw?.some((record) => record.status === 'running')) throw new QueueBtwBusyError()

  // 标记只用于关联本次侧问记录；用可读前缀，侧问面板里能看出这是自动整合分析。
  const marker = `${options.locale.startsWith('zh') ? '【待提交整合分析' : '[Queue consolidation'} ${Date.now()}-${Math.random().toString(36).slice(2, 8)}${options.locale.startsWith('zh') ? '】' : ']'}`
  const instruction = `${queueConsolidationInstruction(tasks, options.locale)}\n\n${marker}`
  let recordId = ''
  try {
    try {
      await session.btw(instruction)
    } catch (error) {
      // 预检查之后用户抢先开了一个侧问：按 busy 处理，交给一次性只读会话。
      if (error instanceof Error && error.message.includes('/btw question is still running')) {
        throw new QueueBtwBusyError()
      }
      throw error
    }
    await session.btwHistory().catch(() => undefined)
    const deadline = Date.now() + QUEUE_CONSOLIDATION_TIMEOUT_MS
    while (Date.now() < deadline) {
      if (options.signal?.aborted) {
        await cancelBtw(session, recordId)
        throw new OneshotError('cancelled')
      }
      const record = btwRecordOf(session, marker)
      recordId = record?.id ?? recordId
      if (record) {
        if (record.status === 'complete') return parseQueueConsolidation(record.answer, tasks.map((task) => task.id))
        if (record.status === 'cancelled') throw new OneshotError('cancelled')
        if (record.status === 'error' || record.status === 'interrupted' || record.status === 'unknown') {
          throw new OneshotError('failed')
        }
      }
      await new Promise<void>((resolve) => setTimeout(resolve, BTW_POLL_MS))
    }
    await cancelBtw(session, recordId)
    throw new OneshotError('timeout')
  } catch (error) {
    const record = btwRecordOf(session, marker)
    if (record?.status === 'running') await cancelBtw(session, record.id)
    throw error
  }
}

/** 不落盘、不进注册表的只读分析会话；成功、失败、取消与超时均由 askOnce 回收。 */
export async function consolidateQueueTasks(
  tasks: readonly ConsolidationTask[],
  options: QueueConsolidationOptions,
): Promise<ConsolidationGroup[]> {
  if (tasks.length < 2) throw new QueueConsolidationError('invalid-response')
  const instruction = queueConsolidationInstruction(tasks, options.locale)
  const answer = await askOnce(instruction, {
    cwd: options.cwd,
    model: options.model,
    timeoutMs: QUEUE_CONSOLIDATION_TIMEOUT_MS,
    prefix: 'queue-merge',
    thinking: 'minimal',
    allowedTools: ['read', 'grep', 'glob'],
    cliFlags: ['--no-context-files', '--no-rules', '--no-skills', '--no-extensions', '--no-lsp'],
    awaitTurnEnd: true,
    signal: options.signal,
  })
  return parseQueueConsolidation(answer, tasks.map((task) => task.id))
}
