/**
 * 计划任务恢复：omp 的 todo 是进程内存态，--resume 恢复会话时不还原
 * （实测 get_state.todoPhases 为空）。任何让 runtime 释放的操作
 * （空闲回收 / LRU 回收 / 自然退出 / 手动结束进程）之后切回该会话，
 * resume 重建都会把待办清掉——这正是「切换会话后待办消失」的根因。
 *
 * 修复：runtime 释放时按 omp sessionId 暂存 state.todos 的最后全量，
 * resume 初始加载完成（get_state 已把 state.todos 写空）后取回写回。
 * 本测试用 mock RPC 驱动真实 OmpSession 走完这条链路。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { flushPromises } from '@vue/test-utils'
import { i18n } from '@/languages'
import { setupMyUII18n } from 'myui'
import { OmpSession } from '@/services/omp/rpc-client'
import { disposeAllSessions, takeStashedTodos } from '@/services/omp/session-registry'
import type { TodoPhaseView } from '@/services/omp/transcript'

// 桌面运行时（非预览态）才会创建会话：这里让桥接层走 mock 的 RPC 行为
vi.mock('@/api/omp/bridge', async () => {
  const mock = await import('@/api/omp/mock')
  return {
    isTauriRuntime: () => true,
    canInvokeCommands: () => true,
    invokeCommand: <T,>(cmd: string, args?: Record<string, unknown>) => mock.invokeMock<T>(cmd, args),
    listenChannel: (channel: string, handler: (payload: Record<string, unknown>) => void) => mock.subscribeMock(channel, handler),
    parseFrame: (line: string) => {
      try {
        return JSON.parse(line) as Record<string, unknown>
      } catch {
        return null
      }
    },
  }
})

setupMyUII18n(i18n)
/**
 * 等 mock 帧到达：mock 的帧分发靠真实 setTimeout（later），fake timers 会让帧
 * 永远不到——集成测试需要真实时间让异步帧流动（ts-no-test-timers 的
 * integration 例外：被测对象本身就是真实定时器行为）。
 */
async function settle(ms = 300) {
  await flushPromises()
  await new Promise<void>((resolve) => setTimeout(resolve, ms))
  await flushPromises()
}

describe('计划任务随 runtime 释放暂存、resume 后恢复', () => {
  afterEach(() => {
    disposeAllSessions()
  })

  it('释放时暂存最后全量，resume 重建后取回写回', async () => {
    // 会话 A：启动并模拟 AI 建了一份待办（刻意区别于 mock get_state 的「预览计划」，
    // 以证明恢复的是暂存快照而非 get_state 的返回值）
    const a = new OmpSession('tab-a')
    await a.start({ cwd: '/demo' })
    await a.waitUntilReady()
    await a.refreshState()
    const customTodos: TodoPhaseView[] = [
      {
        name: '实施阶段',
        tasks: [{ content: '实现待办随会话恢复', status: 'in_progress' }],
      },
    ]
    a.state.todos = customTodos

    // 模拟 runtime 释放：空闲回收 / 自然退出 / 手动结束进程都走 dispose → releaseRuntime
    a.dispose()
    await settle()

    // resume 重建：omp 内存态不恢复，get_state 回来的不是这份待办
    // （mock 固定回「预览计划」，恰好证明恢复不依赖 get_state 的返回值）
    const b = new OmpSession('tab-b')
    await b.start({ cwd: '/demo', resume: 'mock-session' })
    await b.waitUntilReady()
    await b.refreshState()
    await settle()
    // 恢复前：get_state 写进来的是 mock 的预览计划，不是 A 的那份
    expect(b.state.todos[0]?.name).not.toBe('实施阶段')

    // 与工作台 createSession 初始加载完成后同一口径：取回暂存并写回
    const stashed = takeStashedTodos('mock-session')
    if (stashed && stashed.length > 0) {
      b.state.todos = stashed
    }

    expect(b.state.todos).toEqual(customTodos)
    expect(b.state.todos[0]?.name).toBe('实施阶段')
    expect(b.state.todos[0]?.tasks[0]?.status).toBe('in_progress')
  })

  it('take 是一次性的：取走后再次取为 undefined', () => {
    takeStashedTodos('mock-session')
    expect(takeStashedTodos('mock-session')).toBeUndefined()
  })
})
