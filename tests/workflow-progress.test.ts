import { describe, expect, it } from 'vitest'
import {
  MAX_TERMINAL_WORKFLOW_RUNS,
  WORKFLOW_PROGRESS_CUSTOM_TYPE,
  WORKFLOW_STALE_MS,
  hasRunningWorkflow,
  isWorkflowRunFresh,
  isWorkflowRunLive,
  isWorkflowRunPolling,
  mergeWorkflowProgress,
  pickWorkflowRun,
  workflowRunDisplayState,
} from '@/services/omp/workflow-progress'
import { workflowAgentRuns } from '@/views/workbench/components/task-hud'

const entry = (id: string, offsetMs: number, data: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
  type: 'custom',
  id,
  timestamp: new Date(Date.UTC(2026, 0, 1) + offsetMs).toISOString(),
  customType: WORKFLOW_PROGRESS_CUSTOM_TYPE,
  data,
  ...extra,
})

describe('mergeWorkflowProgress', () => {
  it('只认工作流 custom 条目；无有效条目返回原引用', () => {
    const runs: never[] = []
    const ignored = [
      { type: 'message', data: { runId: 'r1' } },
      { type: 'custom', customType: 'other', data: { runId: 'r1' } },
      { type: 'custom', customType: WORKFLOW_PROGRESS_CUSTOM_TYPE, data: { status: 'running' } },
    ]
    expect(mergeWorkflowProgress(runs, ignored)).toBe(runs)
  })

  it('初始 header + 增量 agent 归并，未提及的 agent 与字段保留', () => {
    const first = mergeWorkflowProgress([], [
      entry('e1', 0, {
        runId: 'r1',
        name: 'dev-squad',
        status: 'running',
        agentCount: 2,
        runningCount: 2,
        doneCount: 0,
        done: undefined,
        agents: [
          { id: 1, label: 'Intake', status: 'done', resultPreview: '拆出 2 个任务' },
          { id: 2, label: 'Implement', status: 'running' },
        ],
      }),
    ])
    expect(first).toHaveLength(1)
    expect(first[0]).toMatchObject({ runId: 'r1', name: 'dev-squad', status: 'running', agentCount: 2, updatedAt: Date.UTC(2026, 0, 1) })
    expect(first[0].agents.map((a) => [a.id, a.status])).toEqual([
      ['1', 'done'],
      ['2', 'running'],
    ])

    const second = mergeWorkflowProgress(first, [
      entry('e2', 1000, {
        runId: 'r1',
        status: 'completed',
        runningCount: 0,
        doneCount: 2,
        durationMs: 1000,
        agents: [{ id: 2, status: 'done', resultPreview: '完成' }],
      }),
    ])
    expect(second).not.toBe(first)
    expect(second[0]).toMatchObject({
      name: 'dev-squad',
      status: 'completed',
      agentCount: 2,
      runningCount: 0,
      doneCount: 2,
      durationMs: 1000,
      updatedAt: Date.UTC(2026, 0, 1) + 1000,
    })
    // 未在第二条出现的 agent 1 保留，agent 2 字段覆盖且顺序不变
    expect(second[0].agents[0]).toMatchObject({ id: '1', status: 'done', resultPreview: '拆出 2 个任务' })
    expect(second[0].agents[1]).toMatchObject({ id: '2', label: 'Implement', status: 'done', resultPreview: '完成' })
  })

  it('重复条目无变化时返回原引用', () => {
    const one = mergeWorkflowProgress([], [entry('e1', 0, { runId: 'r1', status: 'running', agents: [{ id: 1, status: 'done' }] })])
    // 同一时间戳、同一数据的重放不算变化
    const replay = mergeWorkflowProgress(one, [entry('e1', 0, { runId: 'r1', status: 'running', agents: [{ id: 1, status: 'done' }] })])
    expect(replay).toBe(one)
  })

  it('deleted 信号移除对应运行', () => {
    const one = mergeWorkflowProgress([], [
      entry('e1', 0, { runId: 'r1', status: 'running' }),
      entry('e2', 10, { runId: 'r2', status: 'running' }),
    ])
    const removed = mergeWorkflowProgress(one, [entry('e3', 20, { runId: 'r1', deleted: true })])
    expect(removed.map((run) => run.runId)).toEqual(['r2'])
  })

  it('终态运行超过上限时丢弃最旧的，running 不受影响', () => {
    const entries = []
    for (let i = 0; i < MAX_TERMINAL_WORKFLOW_RUNS + 2; i += 1) {
      entries.push(entry(`t${i}`, i * 1000, { runId: `done-${i}`, status: 'completed' }))
    }
    entries.push(entry('live', 99999, { runId: 'live', status: 'running' }))
    const runs = mergeWorkflowProgress([], entries)
    const terminalIds = runs.filter((run) => run.status === 'completed').map((run) => run.runId)
    expect(terminalIds).toEqual(['done-2', 'done-3', 'done-4', 'done-5', 'done-6'])
    expect(runs.some((run) => run.runId === 'live')).toBe(true)
  })
})

describe('workflow 新鲜度与展示态', () => {
  const processStart = Date.UTC(2026, 0, 1, 0, 0, 0)
  const make = (overrides: Partial<Parameters<typeof isWorkflowRunFresh>[0]> = {}) => ({
    runId: 'r1',
    name: 'r1',
    status: 'running',
    agentCount: 0,
    runningCount: 0,
    doneCount: 0,
    errorCount: 0,
    agents: [],
    updatedAt: processStart + 1000,
    ...overrides,
  })

  it('进程启动前写入或超过陈旧上界都不算新鲜', () => {
    const now = processStart + 2000
    expect(isWorkflowRunFresh(make(), processStart, now)).toBe(true)
    expect(isWorkflowRunFresh(make({ updatedAt: processStart - 1 }), processStart, now)).toBe(false)
    expect(isWorkflowRunFresh(make({ updatedAt: 0 }), processStart, now)).toBe(false)
    expect(isWorkflowRunFresh(make({ updatedAt: processStart + 1000 }), processStart, processStart + 1000 + WORKFLOW_STALE_MS)).toBe(false)
  })

  it('live / polling / hasRunningWorkflow 区分 running 与 paused', () => {
    const now = processStart + 2000
    const running = make()
    const paused = make({ status: 'paused' })
    expect(isWorkflowRunLive(running, processStart, now)).toBe(true)
    expect(isWorkflowRunLive(paused, processStart, now)).toBe(false)
    expect(isWorkflowRunPolling(running, processStart, now)).toBe(true)
    expect(isWorkflowRunPolling(paused, processStart, now)).toBe(true)
    expect(hasRunningWorkflow([paused], processStart, now)).toBe(false)
    expect(hasRunningWorkflow([running], processStart, now)).toBe(true)
    expect(hasRunningWorkflow(undefined, processStart, now)).toBe(false)
  })

  it('展示态：陈旧 running 降级为 interrupted，其余未知归 unknown', () => {
    const now = processStart + 2000
    expect(workflowRunDisplayState(make(), processStart, now)).toBe('running')
    expect(workflowRunDisplayState(make({ updatedAt: processStart - 5000 }), processStart, now)).toBe('interrupted')
    expect(workflowRunDisplayState(make({ status: 'paused' }), processStart, now)).toBe('paused')
    expect(workflowRunDisplayState(make({ status: 'completed' }), processStart, now)).toBe('completed')
    expect(workflowRunDisplayState(make({ status: 'weird' }), processStart, now)).toBe('unknown')
  })

  it('进程已退出时残留的 running/paused 展示为 interrupted，且不再偏好 live、不再计时', () => {
    const now = processStart + 2000
    const running = make()
    const paused = make({ status: 'paused' })
    expect(workflowRunDisplayState(running, processStart, now, true)).toBe('interrupted')
    expect(workflowRunDisplayState(paused, processStart, now, true)).toBe('interrupted')
    expect(workflowRunDisplayState(make({ status: 'completed' }), processStart, now, true)).toBe('completed')
    expect(hasRunningWorkflow([running], processStart, now, true)).toBe(false)

    const olderLive = make({ runId: 'live', updatedAt: processStart + 1000 })
    const newerDone = make({ runId: 'done', status: 'completed', updatedAt: processStart + 2000 })
    expect(pickWorkflowRun([olderLive, newerDone], processStart, now, true)?.runId).toBe('done')
    expect(pickWorkflowRun([olderLive, newerDone], processStart, now)?.runId).toBe('live')
  })

  it('workflowAgentRuns 映射六态，进程退出后 running 智能体降级为 interrupted', () => {
    const now = processStart + 2000
    const run = make({
      agentCount: 4,
      agents: [
        { id: '1', label: 'Intake', status: 'done' },
        { id: '2', label: 'Implement', status: 'running', phase: 'Edit', sessionFile: 'C:/sessions/impl.jsonl' },
        { id: '3', label: 'Review', status: 'error', error: 'oops' },
        { id: '4', label: 'Skip', status: 'skipped' },
      ],
    })
    const live = workflowAgentRuns([run], processStart, now)
    expect(live.map((agent) => agent.status)).toEqual(['success', 'running', 'error', 'unknown'])
    expect(live.map((agent) => agent.state)).toEqual(['success', 'running', 'failed', 'cancelled'])
    expect(live[1]).toMatchObject({
      id: 'wf:r1:2',
      label: 'Implement',
      type: 'Edit',
      background: true,
      source: 'workflow',
      workflowAgentId: '2',
      sessionFile: 'C:/sessions/impl.jsonl',
    })

    const exited = workflowAgentRuns([run], processStart, now, true)
    expect(exited[1].state).toBe('interrupted')
  })

  it('pickWorkflowRun 优先 live，其次 updatedAt 最新；空列表返回 null', () => {
    const now = processStart + 5000
    const oldDone = make({ runId: 'old', status: 'completed', updatedAt: processStart + 1000 })
    const freshDone = make({ runId: 'new', status: 'failed', updatedAt: processStart + 4000 })
    const live = make({ runId: 'live', status: 'running', updatedAt: processStart + 2000 })
    expect(pickWorkflowRun([oldDone, freshDone, live], processStart, now)?.runId).toBe('live')
    expect(pickWorkflowRun([oldDone, freshDone], processStart, now)?.runId).toBe('new')
    expect(pickWorkflowRun([], processStart, now)).toBeNull()
    expect(pickWorkflowRun(undefined, processStart, now)).toBeNull()
  })
})
