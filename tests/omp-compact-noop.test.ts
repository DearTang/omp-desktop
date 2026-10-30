/**
 * 「无需压缩」不是失败：omp 的 no-op 结果不能报成错误。
 *
 * 契约来源：真实 omp 18.14.0（RPC `compact` 打真实引擎取证）——
 *   {"type":"manual_compaction_end","aborted":false,"skipped":true,
 *    "errorMessage":"Nothing to compact (session too small)"}
 *   {"type":"response","command":"compact","success":false,
 *    "error":"Nothing to compact (session too small)"}
 *
 * omp 把「没东西可压」当成专有错误类型（源码里 `ManualCompactionNoOpError`）抛出，
 * RPC 层就是 success:false。桌面端若把它当失败，用户点一次「压缩上下文」就吃一个
 * 红色报错 toast，而会话流里同一件事显示的是「无需压缩」——两处自相矛盾。
 */
import { describe, expect, it, vi, beforeEach } from 'vitest'

vi.mock('@/components/MyUI', () => ({ toast: vi.fn() }))

import { toast } from '@/components/MyUI'
import { compactSession, isCompactNoOpError } from '@/services/omp/context-guard'

function sessionThatFailsWith(message: string) {
  return {
    tabId: 'tab-noop',
    isDisposed: false,
    state: {
      lastFrameAt: Date.now(),
      status: {
        exited: false,
        streaming: false,
        exitCode: null,
        contextWindow: 100_000,
        contextTokens: 1_200,
        contextPercent: 1,
      },
      messages: [],
      subagents: [],
      uiRequests: [],
    },
    compact: vi.fn(async () => {
      throw new Error(message)
    }),
    refreshState: vi.fn(async () => {}),
    refreshSessionStats: vi.fn(async () => {}),
  }
}

describe('压缩的 no-op 判定（omp ManualCompactionNoOpError）', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('识别 omp 的三种「无需压缩」文案', () => {
    expect(isCompactNoOpError(new Error('Nothing to compact (session too small)'))).toBe(true)
    expect(isCompactNoOpError(new Error('Nothing to compact (no messages yet)'))).toBe(true)
    expect(isCompactNoOpError(new Error('Nothing to compact (session too small or already rolled over)'))).toBe(true)
  })

  it('真正的失败不被误判成 no-op', () => {
    expect(isCompactNoOpError(new Error('provider returned 500'))).toBe(false)
    expect(isCompactNoOpError(new Error('Compaction already in progress'))).toBe(false)
    expect(isCompactNoOpError(new Error(''))).toBe(false)
    expect(isCompactNoOpError(undefined)).toBe(false)
  })

  it('用户主动压缩遇到 no-op：给 info 提示，不报错误', async () => {
    const session = sessionThatFailsWith('Nothing to compact (session too small)')
    const ok = await compactSession(session as never, { reason: 'manual', announce: true })

    expect(ok).toBe(false)
    // announce 会先弹一条「正在压缩…」的 info，再弹 no-op 的 info——两条都是 info，
    // 没有一条是 error（此前这里会是红色报错 toast）
    const calls = vi.mocked(toast).mock.calls
    expect(calls.length).toBeGreaterThanOrEqual(1)
    for (const call of calls) expect(call[1]).toEqual({ type: 'info' })
    expect(calls.at(-1)?.[0]).toContain('无需压缩')
  })

  it('用户主动压缩遇到真失败：仍报 error', async () => {
    const session = sessionThatFailsWith('provider returned 500')
    await compactSession(session as never, { reason: 'manual', announce: true })

    expect(vi.mocked(toast).mock.calls.at(-1)?.[1]).toEqual({ type: 'error' })
  })

  it('后台兜底压缩遇到 no-op：静默，不刷屏', async () => {
    const session = sessionThatFailsWith('Nothing to compact (session too small)')
    await compactSession(session as never, { reason: 'overflow' })

    expect(toast).not.toHaveBeenCalled()
  })
})
