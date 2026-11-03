/**
 * 远程镜像会话的契约测试（remote-mirror 一半）。
 *
 * 钉住四件静默失效的事：
 * 1. 镜像会话必须落在注册表里、带 `mirrored` 标记、打保活（否则桌面侧栏看不到，
 *    或被空闲回收/存活上限砍掉手机正在用的会话）；
 * 2. 镜像会话**不下发**任何自动 RPC（回合结束补拉 get_state / get_session_stats、
 *    ask 自动应答、静默 UI 应答）——手机端挂着同一套引擎，双发就是双份动作；
 * 3. 但初始加载的 get_state / 历史分页**要**下发：桌面视图得有内容可看；
 * 4. 事件 `remote://session-started` 必须 emit（桌面壳层靠它摆 openTasks，
 *    漏了侧栏仍看不到条目）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
/** 经 stdin 下发的 RPC 帧（{id, type, ...}）——自动行为的判据来源 */
const sent: Array<Record<string, unknown>> = []

const state = vi.hoisted(() => ({
  handlers: new Map<string, (payload: Record<string, unknown>) => void>(),
  /** emitChannelRequest 收到的通道与载荷 */
  emitted: [] as Array<{ channel: string; payload: Record<string, unknown> }>,
}))

vi.mock('@/api/omp/bridge', () => ({
  canInvokeCommands: () => true,
  isTauriRuntime: () => true,
  listenChannel: async (channel: string, handler: (payload: Record<string, unknown>) => void) => {
    state.handlers.set(channel, handler)
    return () => {
      state.handlers.delete(channel)
    }
  },
  emitChannelRequest: async (channel: string, payload: Record<string, unknown>) => {
    state.emitted.push({ channel, payload })
  },
  // 真实实现：帧解析是纯函数，mock 掉等于把被测逻辑一起 mock 没
  parseFrame: (line: string) => {
    try {
      const parsed: unknown = JSON.parse(line)
      return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null
    } catch {
      return null
    }
  },
}))

// sendAgentInput 是所有 RPC 的真实出口：记录下发内容即「本会话主动做了什么」
vi.mock('@/api/omp/commands', () => ({
  startAgent: vi.fn(async () => undefined),
  stopAgent: vi.fn(async () => undefined),
  sendAgentInput: vi.fn(async (_tabId: string, line: string) => {
    sent.push(JSON.parse(line) as Record<string, unknown>)
  }),
  listSessions: vi.fn(async () => []),
  playDoneSound: vi.fn(async () => undefined),
}))

const { mirrorRemoteSession, REMOTE_SESSION_STARTED_EVENT } = await import('@/services/omp/remote-mirror')
const { allSessions, getSession, isTabKeepAlive, liveSessionLimit } = await import('@/services/omp/session-registry')
const { resetRunLogForTest } = await import('@/services/omp/session-run-log')

/** 模拟一帧 omp 事件（Rust 侧已 emit 给主窗口，这里直接喂给注册表里的会话） */
function feedFrame(tabId: string, frame: Record<string, unknown>): void {
  const handler = state.handlers.get('omp-frame')
  handler?.({ tabId, frame: JSON.stringify(frame) })
}

function sentTypes(): string[] {
  return sent.map((frame) => String(frame.type))
}

/**
 * 冲刷微任务 + 推进假计时器。
 *
 * 被测路径里有两种等待：mocked IPC 的 promise（微任务）与
 * `scheduleStatsRefresh` 的防抖 setTimeout。用假计时器精确推进，
 * 不猜真实时长（真实 sleep 会让每条用例都付固定延迟，且掩盖竞态）。
 */
async function drain(advanceMs = 60_000): Promise<void> {
  for (let i = 0; i < 8; i += 1) await Promise.resolve()
  await vi.advanceTimersByTimeAsync(advanceMs)
  for (let i = 0; i < 8; i += 1) await Promise.resolve()
}

beforeEach(() => {
  setActivePinia(createPinia())
  vi.useFakeTimers()
  sent.length = 0
  state.emitted.length = 0
  resetRunLogForTest()
})

afterEach(() => {
  vi.useRealTimers()
  for (const session of allSessions()) session.dispose()
})

describe('远程镜像会话', () => {
  it('登记进注册表、带 mirrored 标记、可被 getSession 取回', async () => {
    const session = await mirrorRemoteSession({ tabId: 'm-tab-1', cwd: 'F:/work/demo' })

    expect(session).not.toBeNull()
    expect(session?.mirrored).toBe(true)
    expect(session?.cwd).toBe('F:/work/demo')
    // 没调 start()：进程由手机侧起，桌面绝不自己 spawn
    expect(getSession('m-tab-1')).toBe(session)
  })

  it('attach 后即 ready（ready 帧在绑定前已 emit，等不到必须手动置位）', async () => {
    const session = await mirrorRemoteSession({ tabId: 'm-tab-2', cwd: 'F:/work/demo' })
    expect(session?.isReady).toBe(true)
  })

  it('打了保活：豁免空闲退出与存活上限（与用户手动标记同一路径）', async () => {
    await mirrorRemoteSession({ tabId: 'm-tab-3', cwd: 'F:/work/demo' })
    expect(isTabKeepAlive('m-tab-3')).toBe(true)
  })

  it('初始加载下发 get_state 与历史分页（桌面视图要有内容）', async () => {
    await mirrorRemoteSession({ tabId: 'm-tab-4', cwd: 'F:/work/demo' })
    await drain()

    expect(sentTypes()).toContain('get_state')
    expect(sentTypes()).toContain('get_messages_page')
  })

  it('回合结束不下发 get_state / get_session_stats（自动行为归发起端）', async () => {
    await mirrorRemoteSession({ tabId: 'm-tab-5', cwd: 'F:/work/demo' })
    // 等初始加载那两个命令落账，再清空：只判「之后新增的」
    await drain()
    sent.length = 0

    feedFrame('m-tab-5', { type: 'agent_end' })
    feedFrame('m-tab-5', { type: 'message_end' })
    await drain()

    expect(sentTypes()).not.toContain('get_state')
    expect(sentTypes()).not.toContain('get_session_stats')
  })

  it('ask / setWidget 等静默 UI 请求不由桌面应答（发起端会答）', async () => {
    await mirrorRemoteSession({ tabId: 'm-tab-6', cwd: 'F:/work/demo' })
    await drain()
    sent.length = 0

    feedFrame('m-tab-6', { type: 'extension_ui_request', id: 'ui-1', method: 'ask' })
    await drain()

    expect(sentTypes()).not.toContain('extension_ui_response')
  })

  it('帧照常归并进 transcript（桌面实时看到消息）', async () => {
    await mirrorRemoteSession({ tabId: 'm-tab-7', cwd: 'F:/work/demo' })
    feedFrame('m-tab-7', {
      type: 'message_start',
      promptId: 'p1',
      message: { role: 'user', content: [{ type: 'text', text: '你好' }] },
    })
    await drain()

    const session = getSession('m-tab-7')
    expect(session?.state.messages.some((message) => message.text.includes('你好'))).toBe(true)
  })

  it('emit remote://session-started 带 tabId / taskId / workspace', async () => {
    await mirrorRemoteSession({ tabId: 'm-tab-8', cwd: 'F:/work/demo', resume: 'sess-file-1' })

    expect(state.emitted).toHaveLength(1)
    expect(state.emitted[0].channel).toBe(REMOTE_SESSION_STARTED_EVENT)
    expect(state.emitted[0].payload).toMatchObject({
      tabId: 'm-tab-8',
      taskId: 'sess-file-1',
      workspace: 'F:/work/demo',
    })
  })

  it('幂等：同 tabId 二次调用复用同一个会话，不重复挂监听', async () => {
    const first = await mirrorRemoteSession({ tabId: 'm-tab-9', cwd: 'F:/work/demo' })
    const second = await mirrorRemoteSession({ tabId: 'm-tab-9', cwd: 'F:/work/demo' })

    expect(second).toBe(first)
    // 事件只发一次：壳层据此 push openTasks，发两次会插两条同 tabId 的条目
    expect(state.emitted).toHaveLength(1)
  })

  it('达到镜像上限后不再建（防长期挂着的远程端吃光桌面内存）', async () => {
    const limit = liveSessionLimit()
    for (let i = 0; i < limit; i += 1) {
      await mirrorRemoteSession({ tabId: `m-cap-${i}`, cwd: 'F:/work/demo' })
    }
    const extra = await mirrorRemoteSession({ tabId: 'm-cap-over', cwd: 'F:/work/demo' })

    expect(extra).toBeNull()
    expect(getSession('m-cap-over')).toBeUndefined()
  })
})
