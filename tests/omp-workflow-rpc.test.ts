import { afterEach, describe, expect, it, vi } from 'vitest'
import { OmpSession } from '@/services/omp/rpc-client'
import { WORKFLOW_PROGRESS_CUSTOM_TYPE } from '@/services/omp/workflow-progress'

vi.mock('@/api/omp/commands', () => ({
  sendAgentInput: vi.fn(async () => undefined),
  startAgent: vi.fn(async () => undefined),
  stopAgent: vi.fn(async () => undefined),
}))

vi.mock('@/api/omp/bridge', () => ({
  canInvokeCommands: () => true,
  listenChannel: vi.fn(async () => vi.fn()),
  parseFrame: vi.fn((text: string) => JSON.parse(text)),
}))

vi.mock('@/services/omp/pet-bridge', () => ({ notifyPetTool: vi.fn() }))

type Send = (type: string, payload?: Record<string, unknown>, timeoutMs?: number) => Promise<Record<string, unknown>>

interface Internals {
  onFrame(frame: Record<string, unknown>): void
  refreshWorkflowProgress(): Promise<void>
  resetWorkflowProgress(): void
}

function deferred<T>() {
  return Promise.withResolvers<T>()
}

function mockSend(session: OmpSession, implementation: Send) {
  const spy = vi.spyOn(session as unknown as { send: Send }, 'send')
  spy.mockImplementation(implementation)
  return spy
}

function progressEntry(id: string, runId: string, timestamp: number, status = 'completed') {
  return {
    type: 'custom',
    id,
    customType: WORKFLOW_PROGRESS_CUSTOM_TYPE,
    timestamp: new Date(timestamp).toISOString(),
    data: {
      runId,
      name: runId,
      status,
      agentCount: 0,
      runningCount: status === 'running' ? 1 : 0,
      doneCount: 0,
      errorCount: 0,
      agents: [],
    },
  }
}

function startWorkflowTool(session: OmpSession): void {
  const internals = session as unknown as Internals
  internals.onFrame({
    type: 'tool_execution_start',
    toolCallId: 'call-wf',
    toolName: 'workflow',
    args: { code: 'await tool.workflow({})' },
  })
}

afterEach(() => {
  vi.useRealTimers()
})

describe('OmpSession 工作流进度拉取', () => {
  it('tool_execution_start 即触发首次拉取（前台工作流阻塞期间也能看到进度）', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
    const session = new OmpSession('workflow-start')
    const types: string[] = []
    mockSend(session, async (type) => {
      types.push(type)
      if (type === 'get_entries') return { entries: [], leafId: null }
      return {}
    })

    startWorkflowTool(session)
    await vi.advanceTimersByTimeAsync(1000)

    expect(types).toContain('get_entries')
  })

  it('shell 跑 workflow CLI 启动的工作流也能触发首次拉取（dev-squad 经 bash 调用）', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
    const session = new OmpSession('workflow-cli-trace')
    const types: string[] = []
    mockSend(session, async (type) => {
      types.push(type)
      if (type === 'get_entries') return { entries: [], leafId: null }
      return {}
    })
    ;(session as unknown as Internals).onFrame({
      type: 'tool_execution_start',
      toolCallId: 'call-wf-cli',
      toolName: 'bash',
      args: { command: 'workflow --script @C:/skills/dev-squad.js --args @G:/tmp/args.json' },
    })
    await vi.advanceTimersByTimeAsync(1000)
    expect(types).toContain('get_entries')
  })

  it('shell 命令只是正文里提到 workflow 时不触发首次拉取', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
    const session = new OmpSession('workflow-cli-note')
    const types: string[] = []
    mockSend(session, async (type) => {
      types.push(type)
      if (type === 'get_entries') return { entries: [], leafId: null }
      return {}
    })
    ;(session as unknown as Internals).onFrame({
      type: 'tool_execution_start',
      toolCallId: 'call-note',
      toolName: 'bash',
      args: { command: 'git commit -m "note: workflow --script 是 CLI"' },
    })
    await vi.advanceTimersByTimeAsync(1000)
    expect(types).not.toContain('get_entries')
  })

  it('reset 与在途 get_entries 竞态：旧响应丢弃且按新游标重拉', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
    const processStart = Date.now()
    const session = new OmpSession('workflow-race')
    const internals = session as unknown as Internals
    const oldRequest = deferred<Record<string, unknown>>()
    const calls: Array<{ type: string; payload: Record<string, unknown> }> = []
    const spy = mockSend(session, async (type, payload = {}) => {
      calls.push({ type, payload })
      if (type !== 'get_entries') return {}
      if (calls.filter((call) => call.type === 'get_entries').length === 1) return oldRequest.promise
      return { entries: [progressEntry('e-new', 'new-run', processStart + 2000)], leafId: 'e-new' }
    })

    startWorkflowTool(session)
    vi.clearAllTimers()
    const inFlight = internals.refreshWorkflowProgress()
    // reset 自己的 0ms 刷新在旧请求在途期间空跑，旧请求随后带着旧分支结果返回
    internals.resetWorkflowProgress()
    await vi.advanceTimersByTimeAsync(0)
    oldRequest.resolve({
      entries: [progressEntry('e-old', 'old-run', processStart + 1000)],
      leafId: 'e-old',
    })
    await inFlight

    // 旧分支结果不得回写
    expect(session.state.workflowRuns).toEqual([])

    // 收尾自动按新游标重拉，且是全量（不带旧 since）
    await vi.advanceTimersByTimeAsync(0)
    for (let i = 0; i < 5; i += 1) await Promise.resolve()
    const getEntriesCalls = calls.filter((call) => call.type === 'get_entries')
    expect(getEntriesCalls).toHaveLength(2)
    expect(getEntriesCalls[1].payload).toEqual({})
    expect(session.state.workflowRuns.map((run) => run.runId)).toEqual(['new-run'])
    expect(spy).toHaveBeenCalled()
  })
})
