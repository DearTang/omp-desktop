import { beforeEach, describe, expect, it, vi } from 'vitest'
import { nextTick, watch } from 'vue'

const bridge = vi.hoisted(() => ({
  handlers: {} as Record<string, (payload: unknown) => void>,
  off: vi.fn(),
}))

const commands = vi.hoisted(() => ({
  startAgent: vi.fn(async () => undefined),
  stopAgent: vi.fn(async () => undefined),
  sendAgentInput: vi.fn(async (tabId: string, line: string) => {
    const message = JSON.parse(line) as { id?: string }
    if (!message.id) return
    queueMicrotask(() => {
      bridge.handlers['omp-frame']?.({
        tabId,
        frame: JSON.stringify({ type: 'response', id: message.id, success: true, result: {} }),
      })
    })
  }),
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

beforeEach(() => {
  for (const key of Object.keys(bridge.handlers)) delete bridge.handlers[key]
  bridge.off.mockClear()
  commands.startAgent.mockClear()
  commands.stopAgent.mockClear()
  commands.sendAgentInput.mockClear()
})

function emitFrame(tabId: string, frame: Record<string, unknown>): void {
  bridge.handlers['omp-frame']?.({ tabId, frame: JSON.stringify(frame) })
}

describe('OmpSession runtime 生命周期', () => {
  it('源项目配置路径与真实 cwd 分开传递', async () => {
    const session = new OmpSession('project-config')
    await session.start({ cwd: 'C:/Users/x/.omp/wt/repo-1', projectPath: 'F:/repo' })

    expect(commands.startAgent).toHaveBeenCalledWith(expect.objectContaining({
      tabId: 'project-config',
      cwd: 'C:/Users/x/.omp/wt/repo-1',
      projectPath: 'F:/repo',
    }))
    session.dispose()
  })

  it('maxCost 原样传给 Rust 并保存在本会话对象上', async () => {
    const session = new OmpSession('max-cost')
    await session.start({ cwd: 'C:/work', maxCost: 0.5 })

    expect(commands.startAgent).toHaveBeenCalledWith(expect.objectContaining({ tabId: 'max-cost', maxCost: 0.5 }))
    expect(session.maxCost).toBe(0.5)
    session.dispose()
  })

  it('自然退出立即解绑 runtime，但保留 transcript 供界面回看', async () => {
    const session = new OmpSession('natural-exit')
    const onExit = vi.fn()
    session.onExit = onExit
    session.state.messages.push({
      id: 'm1',
      role: 'assistant',
      text: '退出前内容',
      timestamp: Date.now(),
      streaming: false,
      thinking: '',
      tools: [],
    })

    await session.start({ cwd: 'C:/work' })
    expect(session.isDisposed).toBe(false)

    bridge.handlers['omp-exit']?.({ tabId: 'natural-exit', code: 0 })

    expect(onExit).toHaveBeenCalledWith(0)
    expect(session.isDisposed).toBe(true)
    expect(session.state.status.exitCode).toBe(0)
    expect(session.state.messages).toHaveLength(1)
    expect(bridge.off).toHaveBeenCalledTimes(3)
    expect(commands.stopAgent).not.toHaveBeenCalled()
  })

  it('真实退出原因放在 stderr 头部，启动提示不再冒充致命错误', async () => {
    const session = new OmpSession('spool-exit')
    const onExit = vi.fn()
    session.onExit = onExit
    await session.start({ cwd: 'C:/work' })
    bridge.handlers['omp-log']?.({
      tabId: 'spool-exit',
      line: 'Still starting after 12s — phase: module load / pre-phase work',
    })

    bridge.handlers['omp-exit']?.({
      tabId: 'spool-exit',
      code: 1,
      detail: 'RPC output delivery failed: Error: RPC output spool limit exceeded',
    })

    expect(onExit).toHaveBeenCalledWith(1)
    expect(session.stderrText).toContain('RPC output spool limit exceeded')
    expect(session.stderrText).toContain('Still starting after 12s')
  })

  it('refreshSubagents 覆盖服务端 running 快照并保留本地终态', async () => {
    const session = new OmpSession('subagent-refresh')
    session.state.subagents = [
      { id: 'live', index: 0, agent: 'old', status: 'completed', lastUpdate: 1 },
      { id: 'done', index: 1, agent: 'reviewer', status: 'aborted', lastUpdate: 2 },
      { id: 'stale-running', index: 2, agent: 'worker', status: 'running', lastUpdate: 3 },
    ]
    const send = vi.fn().mockResolvedValue({
      subagents: [{ id: 'live', index: 0, agent: 'reviewer', status: 'running', lastUpdate: 4 }],
    })
    ;(session as unknown as { send: typeof send }).send = send

    await session.refreshSubagents()

    expect(send).toHaveBeenCalledWith('get_subagents')
    expect(session.state.subagents.map((item) => item.id)).toEqual(['live', 'done'])
    expect(session.state.subagents[0]).toMatchObject({ status: 'running', agent: 'reviewer' })
    expect(session.state.subagents[1].status).toBe('aborted')
  })

  it('消费 session_settled，但不误清已进入 streaming 的新一轮', async () => {
    const session = new OmpSession('session-settled')
    await session.start({ cwd: 'C:/work' })
    emitFrame('session-settled', { type: 'ready' })

    session.state.status.awaitingResponse = true
    emitFrame('session-settled', { type: 'session_settled' })
    expect(session.state.status.awaitingResponse).toBe(false)

    emitFrame('session-settled', { type: 'agent_start' })
    session.state.status.awaitingResponse = true
    emitFrame('session-settled', { type: 'session_settled' })
    expect(session.state.status.streaming).toBe(true)
    expect(session.state.status.awaitingResponse).toBe(true)

    session.dispose()
  })

  it('自然退出立即拒绝在途请求并清空 pending，不留下超时悬挂', async () => {
    const session = new OmpSession('pending-natural-exit')
    await session.start({ cwd: 'C:/work' })
    const runtime = session as unknown as {
      markReady: () => void
      send: (type: string) => Promise<Record<string, unknown>>
      pending: Map<string, unknown>
    }
    runtime.markReady()
    await vi.waitFor(() => expect(commands.sendAgentInput).toHaveBeenCalled())
    commands.sendAgentInput.mockClear()
    commands.sendAgentInput.mockImplementationOnce(async () => undefined)

    const request = runtime.send('hold')
    await vi.waitFor(() => expect(runtime.pending.size).toBe(1))

    bridge.handlers['omp-exit']?.({ tabId: 'pending-natural-exit', code: 0 })

    await expect(request).rejects.toThrow('omp 进程已退出')
    expect(runtime.pending.size).toBe(0)
  })

  // 回归：重开远端会话时旧会话的远端租约还没释放，新会话取锁会撞上
  // 「另一台 ompDesktop 正在使用」——持有者就是刚关掉的自己。
  // dispose() 只发起停止、不等完成，重开路径必须等停止命令返回。
  it('stopAndWait 等停止命令返回后才算停完', async () => {
    const session = new OmpSession('stop-and-wait')
    await session.start({ cwd: 'C:/work' })

    let releaseStop = (): void => {}
    const stopped = new Promise<void>((resolve) => {
      releaseStop = resolve
    })
    commands.stopAgent.mockImplementationOnce(async () => {
      await stopped
    })

    let done = false
    const pending = session.stopAndWait().then(() => {
      done = true
    })
    await Promise.resolve()
    expect(done).toBe(false)
    expect(commands.stopAgent).toHaveBeenCalledWith('stop-and-wait')

    releaseStop()
    await pending
    expect(done).toBe(true)
    expect(session.isDisposed).toBe(true)
  })

  it('冷启动握手与待发 prompt 排队期间 isStarting 为 true，就绪或关闭后回落 false', async () => {
    const session = new OmpSession('starting-guard')
    expect(session.isStarting).toBe(false)

    await session.start({ cwd: 'C:/work' })
    expect(session.isStarting).toBe(true)

    let releaseInit!: () => void
    session.setInitialLoadPromise(new Promise<void>((resolve) => {
      releaseInit = resolve
    }))
    const promptTask = session.prompt('你好')
    // 收到 ready 帧后仍卡在 initialLoadPromise 上：pendingInputs > 0，isStarting 保持 true
    emitFrame('starting-guard', { type: 'ready' })
    expect(session.isReady).toBe(true)
    expect(session.isStarting).toBe(true)

    releaseInit()
    await promptTask
    expect(session.isStarting).toBe(false)
    expect(session.state.status.awaitingResponse).toBe(true)

    session.dispose()
    expect(session.isStarting).toBe(false)
  })
})

describe('chatMode 是响应式的', () => {
  // 回归：字段曾是普通类属性，赋值不产生 Vue 依赖，读它的 computed
  // （输入栏模式下拉、状态条档位 chip）不重算——切模式时值写进去了，
  // 界面却停在旧档（用户报「怎么点都是完全访问」）。
  it('赋值触发 computed 重算（普通类属性不会）', async () => {
    const session = new OmpSession('mode-reactive')
    session.chatMode = 'full'

    const seen: Array<string | null> = []
    const stop = watch(
      () => session.chatMode,
      (value) => seen.push(value),
    )
    expect(seen).toEqual([])

    session.chatMode = 'confirm'
    await nextTick()
    expect(seen).toEqual(['confirm'])
    stop()
    session.dispose()
  })

  it('未初始化时为 null，供调用方回落全局默认', () => {
    const session = new OmpSession('mode-null')
    expect(session.chatMode).toBeNull()
    session.dispose()
  })
})
