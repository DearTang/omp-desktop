import { describe, expect, it, vi } from 'vitest'
import { OmpSession } from '@/services/omp/rpc-client'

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

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

type Send = (type: string, payload?: Record<string, unknown>, timeoutMs?: number) => Promise<Record<string, unknown>>

function mockSend(session: OmpSession, implementation: Send): void {
  vi.spyOn(session as unknown as { send: Send }, 'send').mockImplementation(implementation)
}

describe('OmpSession 快照 latest-wins', () => {
  it('refreshState 的旧响应不能覆盖较新的模型与上下文快照', async () => {
    const session = new OmpSession('state-generation')
    const older = deferred<Record<string, unknown>>()
    const newer = deferred<Record<string, unknown>>()
    let calls = 0
    mockSend(session, async (type) => {
      if (type !== 'get_state') return {}
      calls += 1
      return calls === 1 ? older.promise : newer.promise
    })

    const oldRequest = session.refreshState()
    const newRequest = session.refreshState()
    newer.resolve({
      state: {
        model: 'provider/new-model',
        contextUsage: { tokens: 90, contextWindow: 100, percent: 90 },
      },
    })
    await newRequest
    older.resolve({
      state: {
        model: 'provider/old-model',
        contextUsage: { tokens: 10, contextWindow: 100, percent: 10 },
      },
    })
    await oldRequest

    expect(session.state.status.model).toBe('provider/new-model')
    expect(session.state.status.contextTokens).toBe(90)
    expect(session.state.status.contextPercent).toBe(90)
  })

  it('refreshSessionStats 的旧响应不能覆盖较新的累计用量与上下文快照', async () => {
    const session = new OmpSession('stats-generation')
    const older = deferred<Record<string, unknown>>()
    const newer = deferred<Record<string, unknown>>()
    let calls = 0
    mockSend(session, async (type) => {
      if (type !== 'get_session_stats') return {}
      calls += 1
      return calls === 1 ? older.promise : newer.promise
    })

    const oldRequest = session.refreshSessionStats()
    const newRequest = session.refreshSessionStats()
    newer.resolve({
      tokens: { input: 200, output: 20, total: 220 },
      toolCalls: 2,
      contextUsage: { tokens: 88, contextWindow: 100, percent: 88 },
    })
    await newRequest
    older.resolve({
      tokens: { input: 10, output: 1, total: 11 },
      toolCalls: 1,
      contextUsage: { tokens: 11, contextWindow: 100, percent: 11 },
    })
    await oldRequest

    expect(session.state.status.sessionTokens.total).toBe(220)
    expect(session.state.status.sessionToolCalls).toBe(2)
    expect(session.state.status.contextTokens).toBe(88)
  })

  it('state 与 stats 交错时，旧请求也不能回写较新的 context 字段', async () => {
    const session = new OmpSession('cross-generation')
    const stateResponse = deferred<Record<string, unknown>>()
    const statsResponse = deferred<Record<string, unknown>>()
    mockSend(session, async (type) => (type === 'get_state' ? stateResponse.promise : statsResponse.promise))

    const stateRequest = session.refreshState()
    const statsRequest = session.refreshSessionStats()
    statsResponse.resolve({
      tokens: { total: 50 },
      contextUsage: { tokens: 50, contextWindow: 100, percent: 50 },
    })
    await statsRequest
    stateResponse.resolve({
      state: {
        model: 'provider/state',
        contextUsage: { tokens: 10, contextWindow: 100, percent: 10 },
      },
    })
    await stateRequest

    expect(session.state.status.contextTokens).toBe(50)
    expect(session.state.status.contextPercent).toBe(50)
    expect(session.state.status.model).toBe('provider/state')
  })

  it('dispose 后仍在途的快照响应不能写回 transcript state', async () => {
    const session = new OmpSession('disposed-generation')
    const pending = deferred<Record<string, unknown>>()
    mockSend(session, async () => pending.promise)

    const request = session.refreshState()
    session.dispose()
    pending.resolve({
      state: {
        model: 'should-not-be-applied',
        contextUsage: { tokens: 77, contextWindow: 100, percent: 77 },
      },
    })
    await request

    expect(session.state.status.model).toBe('')
    expect(session.state.status.contextTokens).toBe(0)
    expect(session.state.status.contextPercent).toBe(0)
  })
})
