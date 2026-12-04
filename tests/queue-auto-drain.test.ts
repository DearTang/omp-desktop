import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import type { Mock } from 'vitest'
import { useOmpQueueStore } from '@/stores/modules/omp-queue'
import { evaluateQueueAutoDrainOnce, resetQueueAutoDrainForTest } from '@/services/omp/queue-auto-drain'

type PromptFn = (message: string, behavior: string, images?: unknown) => Promise<void>

interface FakeSession {
  isDisposed: boolean
  mirrored: boolean
  state: {
    status: { streaming: boolean; awaitingResponse: boolean; exited: boolean; exitCode: number | null }
  }
  prompt: Mock<PromptFn>
}

const mocks = vi.hoisted(() => ({ sessions: new Map<string, FakeSession>() }))

vi.mock('@/services/omp/session-registry', () => ({
  getTaskSession: (taskId: string) => mocks.sessions.get(taskId),
}))

vi.mock('@/services/logger', () => ({
  logDebug: vi.fn(),
  logInfo: vi.fn(),
  logWarn: vi.fn(),
  logError: vi.fn(),
}))

function fakeSession(): FakeSession {
  return {
    isDisposed: false,
    mirrored: false,
    state: { status: { streaming: false, awaitingResponse: false, exited: false, exitCode: null } },
    prompt: vi.fn<PromptFn>().mockResolvedValue(undefined),
  }
}

function queued(preview: string) {
  return {
    text: preview,
    preview,
    behavior: 'followUp' as const,
    images: [],
    attachments: [],
    summary: '',
  }
}

/** 在 task-b 攒两条队列，然后把 UI 切到别的会话（task-a） */
function queueInBackgroundSession(modeCommit?: () => void) {
  const queue = useOmpQueueStore()
  queue.ensureScope('task-b')
  queue.enqueue({ ...queued('B1'), modeCommit })
  queue.enqueue(queued('B2'))
  queue.ensureScope('task-a')
  const session = fakeSession()
  mocks.sessions.set('task-b', session)
  return { queue, session }
}

beforeEach(() => {
  setActivePinia(createPinia())
  mocks.sessions.clear()
  resetQueueAutoDrainForTest()
})

afterEach(() => {
  resetQueueAutoDrainForTest()
})

describe('非当前会话的队列补出队', () => {
  // 用户实测：会话 A 排队 → 切到 B → A 的回合结束，但排队的消息一直不动，
  // 必须切回 A（items 长度变化唤醒 ComposerBar 的 watcher）才会继续。
  it('切走的会话在回合结束后按序继续执行，当前会话的队列不受影响', async () => {
    const modeCommit = vi.fn()
    const { queue, session } = queueInBackgroundSession(modeCommit)
    queue.enqueue(queued('A1'))

    await evaluateQueueAutoDrainOnce()
    expect(session.prompt).toHaveBeenCalledTimes(1)
    expect(session.prompt).toHaveBeenNthCalledWith(1, 'B1', 'followUp', [])
    expect(modeCommit).toHaveBeenCalledTimes(1)
    expect(queue.buckets['task-b']?.map((item) => item.preview)).toEqual(['B2'])
    // 当前 scope 的投影不被后台出队改动
    expect(queue.items.map((item) => item.preview)).toEqual(['A1'])

    await evaluateQueueAutoDrainOnce()
    expect(session.prompt).toHaveBeenNthCalledWith(2, 'B2', 'followUp', [])
    expect(queue.buckets['task-b']).toHaveLength(0)
  })

  it('当前 scope 由输入卡负责：全局服务不抢它的队首', async () => {
    const queue = useOmpQueueStore()
    queue.ensureScope('task-a')
    queue.enqueue(queued('A1'))
    const session = fakeSession()
    mocks.sessions.set('task-a', session)

    await evaluateQueueAutoDrainOnce()

    expect(session.prompt).not.toHaveBeenCalled()
    expect(queue.items.map((item) => item.preview)).toEqual(['A1'])
  })

  it('会话仍在上一个回合时不发，回合结束后下一拍补上', async () => {
    const { session } = queueInBackgroundSession()
    session.state.status.streaming = true

    await evaluateQueueAutoDrainOnce()
    expect(session.prompt).not.toHaveBeenCalled()

    session.state.status.streaming = false
    await evaluateQueueAutoDrainOnce()
    expect(session.prompt).toHaveBeenCalledTimes(1)
  })

  it('发送失败把消息插回队首并退避，模式记账不提交', async () => {
    const queue = useOmpQueueStore()
    queue.ensureScope('task-b')
    const modeCommit = vi.fn()
    queue.enqueue({ ...queued('B1'), modeCommit })
    queue.ensureScope('task-a')
    const session = fakeSession()
    session.prompt.mockRejectedValue(new Error('boom'))
    mocks.sessions.set('task-b', session)

    await evaluateQueueAutoDrainOnce()
    expect(queue.buckets['task-b']?.map((item) => item.preview)).toEqual(['B1'])
    expect(modeCommit).not.toHaveBeenCalled()

    // 退避期内不重复下发（否则永久失败每秒重刷一次）
    await evaluateQueueAutoDrainOnce()
    expect(session.prompt).toHaveBeenCalledTimes(1)
  })

  it('镜像会话与已结束会话不接管', async () => {
    const { session } = queueInBackgroundSession()
    session.mirrored = true
    await evaluateQueueAutoDrainOnce()
    expect(session.prompt).not.toHaveBeenCalled()

    session.mirrored = false
    session.state.status.exitCode = 0
    await evaluateQueueAutoDrainOnce()
    expect(session.prompt).not.toHaveBeenCalled()
  })
})
