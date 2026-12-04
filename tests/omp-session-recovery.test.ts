import { afterEach, describe, expect, it, vi } from 'vitest'
import { createTranscriptState, type TranscriptState } from '@/services/omp/transcript'
import type { OmpSession } from '@/services/omp/rpc-client'
import {
  SessionRecovery,
  FIRST_RESPONSE_TIMEOUT_MS,
  TURN_STALL_TIMEOUT_MS,
  diagnoseTurnStall,
  noteTurnProgress,
  noteTurnStart,
  type RecoveryRequest,
  type TurnActivity,
} from '@/services/omp/session-recovery'

const NOW = 1_800_000_000_000

afterEach(() => vi.useRealTimers())

function session(mutate: (state: TranscriptState) => void = () => {}): OmpSession {
  const state = createTranscriptState()
  mutate(state)
  return { state, isDisposed: false, mirrored: false } as unknown as OmpSession
}

function activity(overrides: Partial<TurnActivity> = {}): TurnActivity {
  return {
    generation: 1,
    startedAt: NOW - 1000,
    lastProgressAt: NOW - 1000,
    responded: false,
    active: true,
    ...overrides,
  }
}

describe('回合无进展判据', () => {
  it('首回应超时后判定悬挂', () => {
    expect(diagnoseTurnStall(session((state) => {
      state.status.streaming = true
      state.status.awaitingResponse = true
    }), activity({ startedAt: NOW - FIRST_RESPONSE_TIMEOUT_MS - 1 }), NOW)?.kind).toBe('first_response')
  })

  it('已有回应后长期无进展判定中途悬挂', () => {
    expect(diagnoseTurnStall(session((state) => {
      state.status.streaming = true
    }), activity({ responded: true, lastProgressAt: NOW - TURN_STALL_TIMEOUT_MS - 1 }), NOW)?.kind).toBe('streaming')
  })

  it('新消息和工具帧更新有效进展时间', () => {
    expect(noteTurnProgress('message_update', activity())?.responded).toBe(true)
    expect(noteTurnProgress('tool_execution_start', activity())?.responded).toBe(true)
    expect(noteTurnProgress('agent_start', activity())?.responded).toBe(false)
    expect(noteTurnProgress('config_update')).toBeUndefined()
  })

  it('无关状态帧不刷新回合进展', () => {
    const before = activity({ responded: true, lastProgressAt: NOW - 60_000 })
    expect(noteTurnProgress('config_update', before, NOW)).toBe(before)
  })

  it('待应答 UI 不误判为卡住', () => {
    expect(diagnoseTurnStall(session((state) => {
      state.status.streaming = true
      state.uiRequests.push({ id: 'ui-1', type: 'confirm' } as never)
    }), activity({ startedAt: NOW - FIRST_RESPONSE_TIMEOUT_MS - 1 }), NOW)).toBeNull()
  })

  it('执行中的工具、子智能体、压缩和重试均豁免', () => {
    const cases: Array<(state: TranscriptState) => void> = [
      (state) => { state.messages.push({ id: 'm1', role: 'assistant', text: '', thinking: '', streaming: false, tools: [{ id: 't1', name: 'bash', argsText: '', output: '', status: 'running', startedAt: NOW - 60_000 }] }) },
      (state) => { state.subagents.push({ id: 's1', index: 1, agent: 'scout', status: 'running', detached: true, lastUpdate: NOW - 60_000 }) },
      (state) => { state.status.retrying = true },
      (state) => { state.status.compacting = true },
    ]
    for (const mutate of cases) {
      expect(diagnoseTurnStall(session(mutate), activity({ startedAt: NOW - FIRST_RESPONSE_TIMEOUT_MS - 1 }), NOW)).toBeNull()
    }
  })

  it('显式后台等待豁免，镜像会话不自动恢复', () => {
    expect(diagnoseTurnStall(session((state) => {
      state.status.streaming = true
      state.status.hasPendingAsyncWork = true
      state.lastFrameAt = NOW
    }), activity({ responded: true, lastProgressAt: NOW - 60_000 }), NOW)).toBeNull()
    const mirrored = session((state) => { state.status.streaming = true })
    Object.defineProperty(mirrored, 'mirrored', { value: true })
    expect(diagnoseTurnStall(mirrored, activity({ startedAt: NOW - FIRST_RESPONSE_TIMEOUT_MS - 1 }), NOW)).toBeNull()
  })

  it('后台等待长期没有进展后不再豁免', () => {
    expect(diagnoseTurnStall(session((state) => {
      state.status.streaming = true
      state.status.hasPendingAsyncWork = true
    }), activity({ responded: true, lastProgressAt: NOW - TURN_STALL_TIMEOUT_MS - 1 }), NOW)?.kind).toBe('streaming')
  })

  it('空闲、退出和已释放会话不检测', () => {
    expect(diagnoseTurnStall(session(), activity(), NOW)).toBeNull()
    expect(diagnoseTurnStall(session((state) => { state.status.streaming = true; state.status.exited = true }), activity(), NOW)).toBeNull()
    expect(diagnoseTurnStall({ isDisposed: true, state: createTranscriptState() } as unknown as OmpSession, activity(), NOW)).toBeNull()
  })

  it('回合开始重置进展与回应标记', () => {
    const next = noteTurnStart(activity({ generation: 1, responded: true }), NOW)
    expect(next).toEqual({ generation: 2, startedAt: NOW, lastProgressAt: NOW, responded: false, active: true })
  })

  it('恢复达到上限后停止自动尝试', () => {
    const stalled = session((state) => { state.status.streaming = true })
    const old = activity({ startedAt: NOW - FIRST_RESPONSE_TIMEOUT_MS - 1 })
    expect(diagnoseTurnStall(stalled, old, NOW, 1)?.kind).toBe('first_response')
    expect(diagnoseTurnStall(stalled, old, NOW, 2)).toBeNull()
  })
})

describe('自动恢复动作', () => {
  function recoveringSession() {
    const target = session((state) => {
      state.status.streaming = true
      state.status.awaitingResponse = true
    })
    const abortAndRestoreQueue = vi.fn(async () => {
      target.state.status.streaming = false
      target.state.status.awaitingResponse = false
      return { steering: [], followUp: [] }
    })
    Object.defineProperty(target, 'abortAndRestoreQueue', { value: abortAndRestoreQueue })
    return { target, abortAndRestoreQueue }
  }

  it('软中断成功后请求续跑，并显示恢复完成', async () => {
    vi.useFakeTimers()
    const { target, abortAndRestoreQueue } = recoveringSession()
    const recover = vi.fn(async (_request: RecoveryRequest) => {
      target.state.status.streaming = true
      return true
    })
    const recovery = new SessionRecovery(target, { recover })
    recovery.beginTurn()
    recovery.frame('agent_start')
    recovery.start(15_000)
    await vi.advanceTimersByTimeAsync(FIRST_RESPONSE_TIMEOUT_MS + 15_000)
    expect(abortAndRestoreQueue).toHaveBeenCalledTimes(1)
    expect(recover).toHaveBeenCalledWith(expect.objectContaining({ action: 'continue', hadResponse: false, attempt: 1 }))
    expect(target.state.messages.at(-1)?.text).toContain('自动恢复')
    expect(target.state.status.recoveryPhase).toBe('idle')
    recovery.dispose()
  })

  it('中断请求失败时请求重建会话', async () => {
    vi.useFakeTimers()
    const { target, abortAndRestoreQueue } = recoveringSession()
    abortAndRestoreQueue.mockRejectedValueOnce(new Error('abort timeout'))
    const recover = vi.fn(async () => false)
    const recovery = new SessionRecovery(target, { recover })
    recovery.beginTurn()
    recovery.start(15_000)
    await vi.advanceTimersByTimeAsync(FIRST_RESPONSE_TIMEOUT_MS + 15_000)
    expect(recover).toHaveBeenCalledWith(expect.objectContaining({ action: 'restart', attempt: 1 }))
    expect(target.state.status.recoveryPhase).toBe('failed')
    recovery.dispose()
  })

  it('用户主动打断后不再自动恢复', async () => {
    vi.useFakeTimers()
    const { target, abortAndRestoreQueue } = recoveringSession()
    const recover = vi.fn(async () => true)
    const recovery = new SessionRecovery(target, { recover })
    recovery.beginTurn()
    recovery.cancel()
    target.state.status.streaming = true
    recovery.start(15_000)
    await vi.advanceTimersByTimeAsync(FIRST_RESPONSE_TIMEOUT_MS + 30_000)
    expect(abortAndRestoreQueue).not.toHaveBeenCalled()
    expect(recover).not.toHaveBeenCalled()
    recovery.dispose()
  })

  it('恢复期间开始的新回合不会被收尾逻辑关闭', async () => {
    vi.useFakeTimers()
    const { target, abortAndRestoreQueue } = recoveringSession()
    // 卡住中断请求，制造「recover 进行中用户又发了一条」的窗口。
    const gate: { release: (() => void) | null } = { release: null }
    abortAndRestoreQueue.mockImplementationOnce(
      () => new Promise((resolve) => {
        gate.release = () => resolve({ steering: [], followUp: [] })
      }),
    )
    const recover = vi.fn(async () => true)
    const recovery = new SessionRecovery(target, { recover })
    recovery.beginTurn()
    recovery.start(15_000)
    await vi.advanceTimersByTimeAsync(FIRST_RESPONSE_TIMEOUT_MS + 15_000)

    recovery.beginTurn()
    const inner = recovery as unknown as { activity: TurnActivity }
    const generation = inner.activity.generation
    gate.release?.()
    await vi.advanceTimersByTimeAsync(200)

    expect(inner.activity.generation).toBe(generation)
    expect(inner.activity.active, '新回合仍应处于被监控状态').toBe(true)
    recovery.dispose()
  })
})
