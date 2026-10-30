import { afterEach, describe, expect, it, vi } from 'vitest'
import { reactive } from 'vue'
import { createTranscriptState } from '@/services/omp/transcript'
import type { OmpSession } from '@/services/omp/rpc-client'
import {
  MAX_LIVE_SESSIONS,
  MODEL_REFRESH_CONCURRENCY,
  disposeAllSessions,
  refreshAllSessionModels,
  registerSession,
  runningSessionCount,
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
    // 注册表的 live 回收要判「忙不忙」，读的是 state——替身也得有这份状态。
    state: reactive(createTranscriptState()),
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

  it('刷新只覆盖还活着的会话，并行发起且不超过并发上限', async () => {
    let active = 0
    let maxActive = 0
    let started = 0
    const pending: Array<() => void> = []
    // 注册比 live 上限多一个：最老的那个会被 LRU 降级（runtime 已释放 = 进程没了），
    // 刷新的对象是「还活着的会话」，它不该再被刷新——刷新的是引擎里的模型目录，
    // 进程都没了，问不到。
    const sessions = Array.from({ length: MAX_LIVE_SESSIONS + 1 }, (_, index) => {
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

    const evicted = sessions[0]
    const alive = sessions.slice(1)

    const refresh = refreshAllSessionModels()
    await vi.waitFor(() => expect(started).toBe(alive.length))
    // 并行发起：活着的会话同时在刷，不是排成一条队一个个来。
    expect(maxActive).toBe(alive.length)
    expect(maxActive).toBeLessThanOrEqual(MODEL_REFRESH_CONCURRENCY)

    while (started < alive.length) {
      pending.shift()?.()
      await new Promise((resolve) => setTimeout(resolve, 0))
    }
    while (pending.length > 0) pending.shift()?.()
    await refresh

    expect(maxActive).toBe(alive.length)
    expect(evicted.refreshModels).not.toHaveBeenCalled()
    for (const session of alive) expect(session.refreshModels).toHaveBeenCalledTimes(1)
  })
})

describe('运行中会话计数（模型配置更新提醒的判定口径）', () => {
  it('只统计 live 且未退出的会话：exited / 已 dispose / 仅进程退出的不计入', () => {
    const live = fakeSession('live', async () => undefined)
    const exited = fakeSession('exited', async () => undefined)
    exited.session.state.status.exited = true
    const dead = fakeSession('dead', async () => undefined)
    dead.session.state.status.exitCode = 1
    const disposed = fakeSession('disposed', async () => undefined)
    disposed.raw.isDisposed = true
    registerSession(live.session)
    registerSession(exited.session)
    registerSession(dead.session)
    registerSession(disposed.session)

    expect(runningSessionCount()).toBe(1)
  })

  it('空注册表返回 0（没有运行中会话就不弹「需重启」提醒）', () => {
    expect(runningSessionCount()).toBe(0)
  })
})
