import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  QueueConsolidationError,
  mergedQueueText,
  parseQueueConsolidation,
  queueConsolidationInstruction,
} from '@/utils/queue-consolidation'
import { QueueBtwBusyError, consolidateQueueTasks, consolidateQueueTasksViaBtw } from '@/services/omp/queue-consolidator'
import { askOnce } from '@/services/omp/oneshot'
import type { QueuedMessage } from '@/stores/modules/omp-queue'
import type { OmpSession } from '@/services/omp/rpc-client'

vi.mock('@/services/omp/oneshot', () => ({ askOnce: vi.fn() }))

const response = (groups: unknown) => JSON.stringify({ groups })

describe('待提交整合方案解析', () => {
  it('按依赖关系排列分组并保留原始正文', () => {
    const groups = parseQueueConsolidation(response([
      { id: 'g2', title: '再测试', reason: '依赖接口', itemIds: ['b'], after: ['g1'] },
      { id: 'g1', title: '先修接口', reason: '同模块', itemIds: ['a'], after: [] },
    ]), ['a', 'b'])
    expect(groups.map((group) => group.id)).toEqual(['g1', 'g2'])
    const items = [
      { id: 'a', preview: '修改接口' },
      { id: 'b', preview: '补充测试' },
    ] as QueuedMessage[]
    expect(mergedQueueText(items)).toBe('修改接口\n\n补充测试')
  })

  it('允许代码围栏，但拒绝重复、遗漏、未知任务与空分组', () => {
    const valid = response([{ id: 'g1', title: '合并', reason: '', itemIds: ['a', 'b'], after: [] }])
    expect(parseQueueConsolidation(`\`\`\`json\n${valid}\n\`\`\``, ['a', 'b'])).toHaveLength(1)
    const invalid = [
      [{ id: 'g1', title: '一', itemIds: ['a'] }],
      [{ id: 'g1', title: '一', itemIds: ['a'] }, { id: 'g2', title: '二', itemIds: ['a', 'b'] }],
      [{ id: 'g1', title: '一', itemIds: ['x'] }],
      [{ id: 'g1', title: '一', itemIds: [] }],
      [{ id: 'g1', title: '一', itemIds: ['a'] }, { id: 'g2', title: '二', itemIds: ['x', 'b'] }],
    ]
    for (const groups of invalid) expect(() => parseQueueConsolidation(response(groups), ['a', 'b'])).toThrow(QueueConsolidationError)
  })

  it('拒绝未知依赖、自依赖与依赖环', () => {
    const invalid = [
      [{ id: 'g1', title: '一', itemIds: ['a'], after: ['missing'] }],
      [{ id: 'g1', title: '一', itemIds: ['a'], after: ['g1'] }],
      [
        { id: 'g1', title: '一', itemIds: ['a'], after: ['g2'] },
        { id: 'g2', title: '二', itemIds: ['b'], after: ['g1'] },
      ],
    ]
    for (const groups of invalid) expect(() => parseQueueConsolidation(response(groups), ['a', 'b'])).toThrow(QueueConsolidationError)
  })

  it('超长输入与非法 JSON 不截断、不猜测', () => {
    expect(() => queueConsolidationInstruction([{ id: 'a', text: 'x'.repeat(60_001), attachments: [] }], 'zh-CN')).toThrow(/too-large/)
    expect(() => parseQueueConsolidation('方案如下：' + response([]), ['a', 'b'])).toThrow(QueueConsolidationError)
  })
})

describe('侧问整合分析', () => {
  afterEach(() => vi.useRealTimers())

  it('优先复用当前会话侧问，不创建一次性会话', async () => {
    vi.useFakeTimers()
    const records: Array<Record<string, unknown>> = []
    const btw = vi.fn(async (question: string) => {
      records.push({
        id: 'btw-1',
        question,
        answer: '',
        status: 'running',
        createdAt: 1,
        updatedAt: 1,
        followUps: [],
      })
    })
    const session = {
      state: { btw: records },
      btw,
      btwHistory: vi.fn(async () => undefined),
      btwCancel: vi.fn(async () => true),
    } as unknown as OmpSession
    const tasks = [
      { id: 'a', text: '甲', attachments: [] },
      { id: 'b', text: '乙', attachments: [] },
    ]
    const pending = consolidateQueueTasksViaBtw(session, tasks, { locale: 'zh-CN' })
    await vi.advanceTimersByTimeAsync(0)
    expect(btw).toHaveBeenCalledOnce()
    expect(btw.mock.calls[0][0]).toContain('待提交整合分析')
    records[0].status = 'complete'
    records[0].answer = response([{ id: 'g1', title: '合并', itemIds: ['a', 'b'] }])
    await vi.advanceTimersByTimeAsync(250)
    await expect(pending).resolves.toHaveLength(1)
    expect(askOnce).not.toHaveBeenCalled()
  })

  it('用户已有侧问在跑时不抢占通道', async () => {
    const session = {
      state: {
        btw: [{ id: 'user-btw', question: '用户问题', answer: '', status: 'running', createdAt: 1, updatedAt: 1, followUps: [] }],
      },
      btw: vi.fn(async () => undefined),
      btwHistory: vi.fn(async () => undefined),
      btwCancel: vi.fn(async () => true),
    } as unknown as OmpSession
    await expect(consolidateQueueTasksViaBtw(session, [
      { id: 'a', text: '甲', attachments: [] },
      { id: 'b', text: '乙', attachments: [] },
    ], { locale: 'zh-CN' })).rejects.toBeInstanceOf(QueueBtwBusyError)
    expect(session.btw).not.toHaveBeenCalled()
  })

  it('预检查后侧问被抢先启动时也按 busy 回落', async () => {
    const session = {
      state: { btw: [] },
      btw: vi.fn(async () => {
        throw new Error('A /btw question is still running; cancel it first')
      }),
      btwHistory: vi.fn(async () => undefined),
      btwCancel: vi.fn(async () => true),
    } as unknown as OmpSession
    await expect(consolidateQueueTasksViaBtw(session, [
      { id: 'a', text: '甲', attachments: [] },
      { id: 'b', text: '乙', attachments: [] },
    ], { locale: 'zh-CN' })).rejects.toBeInstanceOf(QueueBtwBusyError)
  })
})

describe('只读整合会话', () => {
  beforeEach(() => vi.mocked(askOnce).mockReset())

  it('只允许只读工具，等待回合终态并传取消信号', async () => {
    vi.mocked(askOnce).mockResolvedValue(response([{ id: 'g1', title: '一', itemIds: ['a', 'b'] }]))
    const controller = new AbortController()
    const tasks = [{ id: 'a', text: '甲', attachments: ['a.ts'] }, { id: 'b', text: '乙', attachments: [] }]
    await consolidateQueueTasks(tasks, { cwd: 'F:/repo', model: 'p/m', locale: 'zh-CN', signal: controller.signal })
    const [instruction, options] = vi.mocked(askOnce).mock.calls.at(-1)!
    expect(instruction).toContain('甲')
    expect(instruction).not.toContain('F:/repo/a.ts')
    expect(options).toMatchObject({
      cwd: 'F:/repo',
      model: 'p/m',
      allowedTools: ['read', 'grep', 'glob'],
      awaitTurnEnd: true,
      signal: controller.signal,
    })
    expect(options?.cliFlags).toContain('--no-context-files')
    expect(options?.allowedTools).toEqual(['read', 'grep', 'glob'])
  })
})
