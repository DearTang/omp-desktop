/**
 * 启动期刷新的下发顺序：omp 的 RPC 队列是串行的，get_available_models 要等后台模型刷新
 * （实测 1.3~10 秒）。启动瞬间就发会把首条消息挡在后面，所以刷新必须排到用户输入之后。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const commands = vi.hoisted(() => ({
  startAgent: vi.fn(async () => undefined),
  stopAgent: vi.fn(async () => undefined),
  sendAgentInput: vi.fn(async (_tabId: string, _line: string) => undefined),
}))

const bridge = vi.hoisted(() => ({
  handlers: {} as Record<string, (payload: unknown) => void>,
  off: vi.fn(),
}))

vi.mock('@/api/omp/bridge', () => ({
  canInvokeCommands: () => true,
  getTauriWindowLabel: () => 'main',
  isTauriRuntime: () => false,
  listenChannel: vi.fn(async (channel: string, handler: (payload: unknown) => void) => {
    bridge.handlers[channel] = handler
    return bridge.off
  }),
  parseFrame: (text: string) => JSON.parse(text),
}))

vi.mock('@/api/omp/commands', () => commands)
vi.mock('@/services/omp/pet-bridge', () => ({ notifyPetTool: vi.fn() }))

import { OmpSession } from '@/services/omp/rpc-client'

const REFRESH_TYPES = ['get_available_models', 'get_available_commands', 'get_session_stats']

/** 按 stdin 写入顺序取出各帧的 type（negotiate_protocol 是握手，不计） */
function writtenTypes(): string[] {
  return commands.sendAgentInput.mock.calls
    .map(([, line]) => (JSON.parse(line) as { type: string }).type)
    .filter((type) => type !== 'negotiate_protocol')
}

async function startedSession(tabId: string): Promise<OmpSession> {
  const session = new OmpSession(tabId)
  await session.start({ cwd: 'C:/work' })
  session.deferStartupRefresh()
  bridge.handlers['omp-frame']?.({ tabId, frame: JSON.stringify({ type: 'ready' }) })
  await vi.advanceTimersByTimeAsync(0)
  return session
}

beforeEach(() => {
  vi.useFakeTimers()
  for (const key of Object.keys(bridge.handlers)) delete bridge.handlers[key]
  commands.sendAgentInput.mockClear()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('启动期刷新排在首条消息之后', () => {
  it('就绪后不立即发刷新；首条 prompt 写入后三个刷新紧随其后', async () => {
    const session = await startedSession('order-prompt')
    expect(writtenTypes().filter((type) => REFRESH_TYPES.includes(type))).toEqual([])

    void session.prompt('首条消息').catch(() => undefined)
    await vi.advanceTimersByTimeAsync(0)

    const types = writtenTypes()
    const promptAt = types.indexOf('prompt')
    expect(promptAt).toBeGreaterThanOrEqual(0)
    for (const type of REFRESH_TYPES) {
      expect(types.indexOf(type), `${type} 应排在 prompt 之后`).toBeGreaterThan(promptAt)
    }
    expect(types.filter((type) => REFRESH_TYPES.includes(type))).toHaveLength(REFRESH_TYPES.length)
    session.dispose()
  })

  it('没有用户输入时由兜底定时器发出，且只发一次', async () => {
    const session = await startedSession('order-fallback')
    session.deferStartupRefresh()

    await vi.advanceTimersByTimeAsync(999)
    expect(writtenTypes().filter((type) => REFRESH_TYPES.includes(type))).toEqual([])

    await vi.advanceTimersByTimeAsync(1)
    const types = writtenTypes()
    for (const type of REFRESH_TYPES) {
      expect(types.filter((item) => item === type)).toHaveLength(1)
    }
    session.dispose()
  })

  it('首条消息先入队后，兜底定时器不再重复发', async () => {
    const session = await startedSession('order-once')
    void session.prompt('首条消息').catch(() => undefined)
    await vi.advanceTimersByTimeAsync(5_000)

    const types = writtenTypes()
    for (const type of REFRESH_TYPES) {
      expect(types.filter((item) => item === type)).toHaveLength(1)
    }
    session.dispose()
  })

  it('会话释放后不再发刷新', async () => {
    const session = await startedSession('order-disposed')
    session.dispose()
    await vi.advanceTimersByTimeAsync(5_000)

    expect(writtenTypes().filter((type) => REFRESH_TYPES.includes(type))).toEqual([])
  })
})
