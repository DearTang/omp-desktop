import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { OmpSession } from '@/services/omp/rpc-client'

const logger = vi.hoisted(() => ({
  logDebug: vi.fn(),
  logInfo: vi.fn(),
  logWarn: vi.fn(),
  logError: vi.fn(),
}))

vi.mock('@/services/logger', () => logger)

const commands = vi.hoisted(() => ({ sendAgentInput: vi.fn<(tabId: string, payload: string) => Promise<void>>() }))

vi.mock('@/api/omp/commands', () => ({
  sendAgentInput: commands.sendAgentInput,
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

/**
 * 测试接缝：`send` 是 protected，超时回调只在它内部注册；这里取实例上的实现
 * 直接驱动（不通过公开方法间接构造，避免把被测逻辑连同别的前置条件一起跑）。
 * 命名别名而不是内联断言，是为了把「为什么允许越界访问」集中写在一处。
 */
function sendOf(session: OmpSession): Send {
  const seam = session as unknown as { send: Send }
  return seam.send.bind(session)
}

/** 同上：直接注入 response 帧，代替真实 stdin 通道 */
function injectFrame(session: OmpSession, frame: Record<string, unknown>): void {
  const seam = session as unknown as { onFrame: (frame: Record<string, unknown>) => void }
  seam.onFrame(frame)
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-12-03T00:00:00Z'))
  for (const fn of Object.values(logger)) fn.mockReset()
  commands.sendAgentInput.mockReset().mockResolvedValue(undefined)
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('RPC 超时与慢请求日志', () => {
  it('超时日志带等待时长、距最近帧、进程与消息状态', async () => {
    const session = new OmpSession('timeout-context')
    vi.spyOn(session, 'waitUntilReady').mockResolvedValue(undefined)
    session.state.lastFrameAt = Date.now() - 3000

    const pending = sendOf(session)('get_state', {}, 1000).catch((error: unknown) => error)
    await vi.advanceTimersByTimeAsync(1000)
    await pending

    const call = logger.logError.mock.calls.find(
      ([scope, message]) => scope === 'session' && message === 'RPC 请求超时',
    )
    expect(call).toBeTruthy()
    const extra = call![2] as Record<string, unknown>
    expect(extra).toMatchObject({
      requestType: 'get_state',
      code: 'timeout',
      waitedMs: 1000,
      exited: false,
      messageCount: 0,
      pendingCount: 0,
    })
    expect(Number(extra.sinceLastFrameMs)).toBeGreaterThanOrEqual(3000)
  })

  it('成功但超过阈值的 RPC 记一条慢响应 info', async () => {
    const session = new OmpSession('slow-rpc')
    vi.spyOn(session, 'waitUntilReady').mockResolvedValue(undefined)
    commands.sendAgentInput.mockImplementation(async (_tabId, payload) => {
      const frame = JSON.parse(payload) as { id: string }
      setTimeout(() => injectFrame(session, { type: 'response', id: frame.id, success: true, data: {} }), 6000)
    })

    const pending = sendOf(session)('get_state', {}, 60_000)
    await vi.advanceTimersByTimeAsync(6100)
    await pending

    expect(logger.logInfo).toHaveBeenCalledWith(
      'session',
      '慢 RPC 响应',
      expect.objectContaining({ requestType: 'get_state', elapsedMs: 6000 }),
    )
  })

  it('未超过阈值的成功 RPC 不记慢响应日志', async () => {
    const session = new OmpSession('fast-rpc')
    vi.spyOn(session, 'waitUntilReady').mockResolvedValue(undefined)
    commands.sendAgentInput.mockImplementation(async (_tabId, payload) => {
      const frame = JSON.parse(payload) as { id: string }
      setTimeout(() => injectFrame(session, { type: 'response', id: frame.id, success: true, data: {} }), 100)
    })

    const pending = sendOf(session)('get_state', {}, 60_000)
    await vi.advanceTimersByTimeAsync(200)
    await pending

    expect(logger.logInfo).not.toHaveBeenCalledWith('session', '慢 RPC 响应', expect.anything())
  })
})
