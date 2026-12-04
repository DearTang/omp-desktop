import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { askOnce } from '@/services/omp/oneshot'

const fake = vi.hoisted(() => ({
  sessions: [] as Array<Record<string, unknown>>,
}))

vi.mock('@/services/omp/rpc-client', () => ({
  OmpSession: class {
    tabId: string
    state = {
      status: { streaming: false, awaitingResponse: false, exited: false, lastRunFailed: false },
      messages: [] as Array<{ role: string; text: string; streaming: boolean }>,
    }
    onTurnEnd?: (failed: boolean, terminal: boolean) => void
    disposed = false
    startedOptions: Record<string, unknown> | null = null

    constructor(tabId: string) {
      this.tabId = tabId
      fake.sessions.push(this as unknown as Record<string, unknown>)
    }

    async start(options: Record<string, unknown>) {
      this.startedOptions = options
    }

    async prompt() {}

    dispose() {
      this.disposed = true
      this.state.status.exited = true
    }
  },
}))

type FakeSession = {
  state: {
    status: { streaming: boolean; awaitingResponse: boolean; exited: boolean; lastRunFailed: boolean }
    messages: Array<{ role: string; text: string; streaming: boolean }>
  }
  disposed: boolean
  startedOptions: Record<string, unknown> | null
  onTurnEnd?: (failed: boolean, terminal: boolean) => void
}

beforeEach(() => {
  fake.sessions.length = 0
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
})

async function tick(): Promise<void> {
  await vi.advanceTimersByTimeAsync(250)
}

describe('askOnce 临时会话', () => {
  it('只读工具通过 --no-tools 隔离 MCP、扩展、LSP 与记忆', async () => {
    const pending = askOnce('hello', { allowedTools: ['read', 'grep'] })
    const session = fake.sessions[0] as unknown as FakeSession
    await vi.advanceTimersByTimeAsync(0)
    expect(session.startedOptions).toMatchObject({
      cliFlags: ['--no-session', '--no-title', '--no-tools'],
      allowedTools: ['read', 'grep'],
      mcpAllowed: [],
      approvalMode: 'always-ask',
    })
    session.state.messages.push({ role: 'assistant', text: 'done', streaming: false })
    await tick()
    await expect(pending).resolves.toBe('done')
    expect(session.disposed).toBe(true)
  })

  it('awaitTurnEnd 不采用首次停止的残片，终态后才返回', async () => {
    const pending = askOnce('hello', { awaitTurnEnd: true })
    let settled = false
    void pending.then(() => { settled = true })
    const session = fake.sessions[0] as unknown as FakeSession
    await vi.advanceTimersByTimeAsync(0)
    session.state.messages.push({ role: 'assistant', text: 'partial', streaming: false })
    await tick()
    expect(settled).toBe(false)
    session.state.status.lastRunFailed = false
    session.onTurnEnd?.(false, false)
    await tick()
    expect(settled).toBe(false)
    session.onTurnEnd?.(false, true)
    await tick()
    await expect(pending).resolves.toBe('partial')
  })

  it('中止会立即释放进程并抛 cancelled', async () => {
    const controller = new AbortController()
    const pending = askOnce('hello', { signal: controller.signal, timeoutMs: 30_000 })
    const session = fake.sessions[0] as unknown as FakeSession
    await vi.advanceTimersByTimeAsync(0)
    const rejected = expect(pending).rejects.toMatchObject({ reason: 'cancelled' })
    controller.abort()
    await vi.advanceTimersByTimeAsync(250)
    await rejected
    expect(session.disposed).toBe(true)
  })
})
