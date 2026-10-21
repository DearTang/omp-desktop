import { afterEach, describe, expect, it, vi } from 'vitest'
import type { OmpSession } from '@/services/omp/rpc-client'
import {
  MODEL_REFRESH_CONCURRENCY,
  disposeAllSessions,
  refreshAllSessionModels,
  registerSession,
} from '@/services/omp/session-registry'

interface FakeSession {
  session: OmpSession
  /** 原始 fake 句柄：isDisposed 在 OmpSession 上是只读，测试要改值时从这里走 */
  raw: { isDisposed: boolean }
  refreshModels: ReturnType<typeof vi.fn>
  dispose: ReturnType<typeof vi.fn>
}

function fakeSession(tabId: string, refreshModels: () => Promise<void>): FakeSession {
  const session = {
    tabId,
    isDisposed: false,
    refreshModels: vi.fn(refreshModels),
    dispose: vi.fn(() => {
      session.isDisposed = true
    }),
  }
  return {
    session: session as unknown as OmpSession,
    raw: session,
    refreshModels: session.refreshModels,
    dispose: session.dispose,
  }
}

afterEach(() => {
  disposeAllSessions()
})

describe('全会话模型刷新', () => {
  it('重复触发共享同一轮刷新，跳过已释放会话', async () => {
    const first = fakeSession('a', async () => undefined)
    const disposed = fakeSession('b', async () => undefined)
    disposed.raw.isDisposed = true
    const second = fakeSession('c', async () => undefined)
    registerSession(first.session)
    registerSession(disposed.session)
    registerSession(second.session)

    const a = refreshAllSessionModels()
    const b = refreshAllSessionModels()

    expect(b).toBe(a)
    await a
    expect(first.refreshModels).toHaveBeenCalledTimes(1)
    expect(disposed.refreshModels).not.toHaveBeenCalled()
    expect(second.refreshModels).toHaveBeenCalledTimes(1)
  })

  it('刷新并发最多 4 路，完成后继续消费剩余会话', async () => {
    let active = 0
    let maxActive = 0
    let started = 0
    const pending: Array<() => void> = []
    const sessions = Array.from({ length: 7 }, (_, index) => {
      const item = fakeSession(`s${index}`, async () => {
        started += 1
        active += 1
        maxActive = Math.max(maxActive, active)
        await new Promise<void>((resolve) => {
          pending.push(() => {
            active -= 1
            resolve()
          })
        })
      })
      registerSession(item.session)
      return item
    })

    const refresh = refreshAllSessionModels()
    await vi.waitFor(() => expect(started).toBe(MODEL_REFRESH_CONCURRENCY))
    expect(maxActive).toBe(MODEL_REFRESH_CONCURRENCY)

    while (started < sessions.length) {
      pending.shift()?.()
      await new Promise((resolve) => setTimeout(resolve, 0))
    }
    while (pending.length > 0) pending.shift()?.()
    await refresh

    expect(maxActive).toBe(MODEL_REFRESH_CONCURRENCY)
    for (const session of sessions) expect(session.refreshModels).toHaveBeenCalledTimes(1)
  })
})
