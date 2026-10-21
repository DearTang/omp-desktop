/**
 * 「等待回应」占位与真实发送路径的接线：
 * prompt / followUp / retryTurn 发出后置位；失败或「没有可重试回合」必须收起，
 * 不能留下永远转不完的占位。
 *
 * 直接驱动 OmpSession 的发送方法，用替身顶掉底层 RPC send（避免起真实进程）。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { OmpSession } from '@/services/omp/rpc-client'

/** 造一个已收到 ready、只装了 send 替身的会话（构造函数不起真实进程） */
function makeSession(sendImpl: (method: string) => unknown) {
  const session = new OmpSession({ tabId: 'tab-1', cwd: 'F:\\proj' } as never)
  const internals = session as unknown as { started: boolean; markReady: () => void }
  internals.started = true
  internals.markReady()
  const send = vi.fn(async (method: string) => sendImpl(method))
  // 私有方法替身：只关心状态位接线，不碰真实 IPC
  ;(session as unknown as { send: unknown }).send = send
  return { session, send }
}

describe('等待回应占位接线', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    localStorage.clear()
  })

  it('prompt() 发出后置位', async () => {
    const { session, send } = makeSession(() => ({}))
    expect(session.state.status.awaitingResponse).toBe(false)

    await session.prompt('你好')
    expect(send).toHaveBeenCalledWith('prompt', expect.objectContaining({ message: '你好' }))
    expect(session.state.status.awaitingResponse).toBe(true)
  })

  it('prompt() 发送失败时收起占位', async () => {
    const { session } = makeSession(() => {
      throw new Error('发送失败')
    })
    await expect(session.prompt('你好')).rejects.toThrow('发送失败')
    expect(session.state.status.awaitingResponse, '失败不能留下永久占位').toBe(false)
  })

  it('followUp() 发出后置位', async () => {
    const { session } = makeSession(() => ({}))
    await session.followUp('追问')
    expect(session.state.status.awaitingResponse).toBe(true)
  })

  it('retryTurn() 真的重试时置位', async () => {
    const { session } = makeSession(() => ({ agentInvoked: true }))
    expect(await session.retryTurn()).toBe(true)
    expect(session.state.status.awaitingResponse).toBe(true)
  })

  it('retryTurn() 没有可重试回合时立刻收起占位', async () => {
    const { session } = makeSession(() => ({ agentInvoked: false }))
    expect(await session.retryTurn()).toBe(false)
    expect(session.state.status.awaitingResponse, '没起新回合就不该转').toBe(false)
  })

  it('ready 前 prompt 等待握手，收到 ready 后才真正写入 RPC', async () => {
    const session = new OmpSession('tab-ready')
    const internals = session as unknown as {
      started: boolean
      onFrame: (frame: Record<string, unknown>) => void
    }
    internals.started = true
    const send = vi.fn(async () => ({}))
    ;(session as unknown as { send: unknown }).send = send

    const pending = session.prompt('等待启动')
    await Promise.resolve()
    expect(send).not.toHaveBeenCalled()

    internals.onFrame({ type: 'ready' })
    await pending
    expect(send).toHaveBeenCalledWith('prompt', expect.objectContaining({ message: '等待启动' }))
  })

  it('ready 后仍等待宿主初始状态与历史加载完成', async () => {
    const { session, send } = makeSession(() => ({}))
    let resolveLoad!: () => void
    session.setInitialLoadPromise(new Promise<void>((resolve) => {
      resolveLoad = resolve
    }))

    const pending = session.prompt('等历史')
    await Promise.resolve()
    expect(send).not.toHaveBeenCalled()

    resolveLoad()
    await pending
    expect(send).toHaveBeenCalledWith('prompt', expect.objectContaining({ message: '等历史' }))
  })
})
