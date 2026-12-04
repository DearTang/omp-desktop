import type { QueuedMessage } from '@/stores/modules/omp-queue'

export interface ConsolidationTask {
  id: string
  text: string
  attachments: string[]
}

export interface ConsolidationGroup {
  id: string
  title: string
  reason: string
  itemIds: string[]
  after: string[]
}

export type ConsolidationFailure = 'invalid-response' | 'too-large'

export class QueueConsolidationError extends Error {
  readonly reason: ConsolidationFailure

  constructor(reason: ConsolidationFailure) {
    super(reason)
    this.name = 'QueueConsolidationError'
    this.reason = reason
  }
}

export const QUEUE_CONSOLIDATION_MAX_CHARS = 60_000
export const QUEUE_CONSOLIDATION_TIMEOUT_MS = 120_000

function stringsOf(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []
}

/** 模型偶尔包代码围栏；只接受一个完整 JSON 对象，不截取数组或解释性文字。 */
export function parseQueueConsolidation(answer: string, sourceIds: readonly string[]): ConsolidationGroup[] {
  if (sourceIds.length < 2 || new Set(sourceIds).size !== sourceIds.length) {
    throw new QueueConsolidationError('invalid-response')
  }
  const match = /^\s*```(?:json)?\s*\r?\n([\s\S]*?)\r?\n```\s*$|^\s*(\{[\s\S]*\})\s*$/.exec(answer)
  const body = match?.[1] ?? match?.[2]
  if (!body) throw new QueueConsolidationError('invalid-response')
  let raw: unknown
  try {
    raw = JSON.parse(body)
  } catch {
    throw new QueueConsolidationError('invalid-response')
  }
  const rows = typeof raw === 'object' && raw !== null && 'groups' in raw && Array.isArray(raw.groups) ? raw.groups : null
  if (!rows?.length || rows.length > sourceIds.length) throw new QueueConsolidationError('invalid-response')

  const ids = new Set(sourceIds)
  const seenItems = new Set<string>()
  const groups: ConsolidationGroup[] = []
  const groupIds = new Set<string>()
  for (const row of rows) {
    if (typeof row !== 'object' || row === null) throw new QueueConsolidationError('invalid-response')
    const id = 'id' in row && typeof row.id === 'string' ? row.id.trim() : ''
    const title = 'title' in row && typeof row.title === 'string' ? row.title.trim() : ''
    const reason = 'reason' in row && typeof row.reason === 'string' ? row.reason.trim() : ''
    const itemIds = 'itemIds' in row ? stringsOf(row.itemIds) : []
    const after = 'after' in row ? stringsOf(row.after) : []
    if (!id || !title || groupIds.has(id) || !itemIds.length) throw new QueueConsolidationError('invalid-response')
    for (const itemId of itemIds) {
      if (!ids.has(itemId) || seenItems.has(itemId)) throw new QueueConsolidationError('invalid-response')
      seenItems.add(itemId)
    }
    groupIds.add(id)
    groups.push({
      id,
      title: Array.from(title).slice(0, 120).join(''),
      reason: Array.from(reason).slice(0, 300).join(''),
      itemIds,
      after: [...new Set(after)],
    })
  }
  if (seenItems.size !== ids.size) throw new QueueConsolidationError('invalid-response')

  // after 是组间先后约束；未知引用、自依赖和环一律拒绝，不静默丢边。
  for (const group of groups) {
    if (group.after.some((id) => !groupIds.has(id) || id === group.id)) {
      throw new QueueConsolidationError('invalid-response')
    }
  }
  const pending = new Map(groups.map((group) => [group.id, new Set(group.after)]))
  const ordered: ConsolidationGroup[] = []
  while (pending.size) {
    const ready = groups.find((group) => pending.has(group.id) && pending.get(group.id)?.size === 0)
    if (!ready) throw new QueueConsolidationError('invalid-response')
    ordered.push(ready)
    pending.delete(ready.id)
    for (const deps of pending.values()) deps.delete(ready.id)
  }
  return ordered
}

export function queueConsolidationInstruction(tasks: readonly ConsolidationTask[], locale: string): string {
  const input = tasks.map(({ id, text, attachments }) => ({ id, text, attachments }))
  const serialized = JSON.stringify(input)
  if (serialized.length > QUEUE_CONSOLIDATION_MAX_CHARS) throw new QueueConsolidationError('too-large')
  const zh = locale.startsWith('zh')
  return zh
    ? [
        '分析以下待提交任务，给出合并成少数执行回合的分组方案。不要执行或修改任务；当前通道若允许读取项目文件，可以读取。',
        '规则：每条任务必须且只能出现一次；信息不足或任务互不相干时单独成组；不要拆分任务，不要改写或补充任务要求。',
        '同一模块、同一接口或同一组文件上的独立小修改可以合并。后一项依赖前一项执行结果时必须分组，并用 after 指定先后顺序。',
        'groups 的排列顺序就是建议执行顺序；无依赖时保持原任务顺序。title 写简短执行主题，reason 写合并或保持独立的理由。',
        '只输出一个 JSON 对象，不要 Markdown 围栏或解释。格式：',
        '{"groups":[{"id":"g1","title":"主题","reason":"理由","itemIds":["任务id"],"after":["必须先完成的组id"]}]}',
        '待提交任务：',
        serialized,
      ].join('\n\n')
    : [
        'Group the following queued tasks into fewer execution turns. Do not execute or modify the tasks; if this channel allows reading project files, you may read them.',
        'Every task must appear exactly once. Keep unrelated or underspecified tasks separate. Never split a task, rewrite it, or add requirements.',
        'Merge independent small changes touching the same module, interface, or files. If a task depends on the result of another, keep separate groups and express the order with after.',
        'The groups array order is the suggested execution order; preserve the original task order when there is no dependency. Use a short title and explain each grouping decision in reason.',
        'Output one JSON object only, with no Markdown fence or prose:',
        '{"groups":[{"id":"g1","title":"Title","reason":"Reason","itemIds":["task-id"],"after":["prerequisite-group-id"]}]}',
        'Queued tasks:',
        serialized,
      ].join('\n\n')
}

/** 合并正文由原始任务生成，模型只决定分组，不能改写用户输入。 */
export function mergedQueueText(items: readonly QueuedMessage[]): string {
  return items.map((item) => item.preview.trim()).join('\n\n')
}
