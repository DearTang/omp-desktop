/**
 * 会话运行记录：回合生命周期写入、异常关闭判定、失败红点保留期。
 * 记录是模块级单例 + localStorage，每个用例前复位。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import * as logger from '@/services/logger'
import type { OmpSession } from '@/services/omp/rpc-client'
import {
  FAILURE_TTL_MS,
  INTERRUPTED_REASON,
  attachRunLog,
  clearAbnormalMark,
  clearRunRecord,
  clearRunningRecord,
  getRunRecord,
  isExpired,
  isFailureHandled,
  markFailureHandled,
  markRunFailed,
  markRunStarted,
  pruneExpired,
  reconcileOnStart,
  rekeyRunLog,
  resetRunLogForTest,
  summarizeReason,
} from '@/services/omp/session-run-log'

beforeEach(() => {
  resetRunLogForTest()
})

describe('原因摘要', () => {
  it('折行压平并截断到 160 字', () => {
    expect(summarizeReason('  429\n  Rate limit  ')).toBe('429 Rate limit')
    const long = 'x'.repeat(300)
    expect(summarizeReason(long).length).toBe(161)
    expect(summarizeReason(long).endsWith('…')).toBe(true)
  })
})

describe('保留期', () => {
  it('失败超过 1 天算过期，未超过不算', () => {
    const record = { status: 'failed' as const, at: 1000, code: 0, reason: '' }
    expect(isExpired(record, 1000 + FAILURE_TTL_MS - 1)).toBe(false)
    expect(isExpired(record, 1000 + FAILURE_TTL_MS)).toBe(true)
  })

  it('进行中的记录不过期（它要留给下次启动判定异常关闭）', () => {
    const record = { status: 'running' as const, at: 1000, code: 0, reason: '' }
    expect(isExpired(record, 1000 + FAILURE_TTL_MS * 10)).toBe(false)
  })
})

describe('回合生命周期', () => {
  it('回合开始写进行中，失败改写为失败（带错误码与原因）', () => {
    const logged = vi.spyOn(logger, 'logError').mockImplementation(() => undefined)
    try {
      markRunStarted('t1', 1000)
      expect(getRunRecord('t1')).toMatchObject({ status: 'running', at: 1000 })

      markRunFailed('t1', 429, 'Rate limit\n  reached', 2000)
      expect(getRunRecord('t1')).toMatchObject({
        status: 'failed',
        at: 2000,
        code: 429,
        reason: 'Rate limit reached',
      })
      expect(logged).toHaveBeenCalledWith('session', '会话运行失败', {
        taskId: 't1', code: 429, reason: 'Rate limit reached', at: 2000, action: 'session_failed',
      })
    } finally {
      logged.mockRestore()
    }
  })

  it('成功回合清掉记录（侧栏不为成功留标记）', () => {
    markRunFailed('t1', 500, 'boom')
    clearRunRecord('t1')
    expect(getRunRecord('t1')).toBeUndefined()
  })

  it('主动停止只清「进行中」，已判定的失败保留', () => {
    markRunStarted('running-task')
    clearRunningRecord('running-task')
    expect(getRunRecord('running-task')).toBeUndefined()

    markRunFailed('failed-task', 500, 'boom')
    clearRunningRecord('failed-task')
    expect(getRunRecord('failed-task')).toMatchObject({ status: 'failed' })
  })

  it('新回合开始覆盖上一条失败（红点随之消失）', () => {
    markRunFailed('t1', 500, 'boom')
    markRunStarted('t1', 3000)
    expect(getRunRecord('t1')).toMatchObject({ status: 'running', code: 0, reason: '' })
  })
})

describe('启动清理', () => {
  it('残留的「进行中」改判为失败并标注异常关闭', () => {
    markRunStarted('t1', 1000)
    const interrupted = reconcileOnStart(5000)

    expect(interrupted).toEqual(['t1'])
    expect(getRunRecord('t1')).toMatchObject({
      status: 'failed',
      at: 5000,
      reason: INTERRUPTED_REASON,
    })
  })

  it('已判定的失败与超期失败：前者保留，后者清除', () => {
    markRunFailed('fresh', 429, 'Rate limit', 10_000)
    markRunFailed('stale', 500, 'boom', 10_000)

    reconcileOnStart(10_000 + FAILURE_TTL_MS)

    expect(getRunRecord('fresh')).toBeUndefined()
    expect(getRunRecord('stale')).toBeUndefined()

    // 未超期的失败在启动后仍然保留
    markRunFailed('fresh2', 429, 'Rate limit', 10_000)
    reconcileOnStart(10_000 + FAILURE_TTL_MS - 1)
    expect(getRunRecord('fresh2')).toMatchObject({ status: 'failed' })
  })

  it('没有可清理项时返回空数组', () => {
    expect(reconcileOnStart(1000)).toEqual([])
  })
})

describe('运行期过期清理', () => {
  it('删除超期失败，保留未超期的', () => {
    markRunFailed('stale', 500, 'boom', 1000)
    markRunFailed('fresh', 429, 'rate', 1000 + FAILURE_TTL_MS)

    const removed = pruneExpired(1000 + FAILURE_TTL_MS)

    expect(removed).toBe(1)
    expect(getRunRecord('stale')).toBeUndefined()
    expect(getRunRecord('fresh')).toMatchObject({ status: 'failed' })
  })

  it('无可清理项时返回 0', () => {
    markRunStarted('t1', 1000)
    expect(pruneExpired(1000)).toBe(0)
  })
})

describe('持久化', () => {
  it('记录写入 localStorage，重新载入后仍可读', async () => {
    markRunFailed('t1', 429, 'Rate limit', 1000)
    const raw = localStorage.getItem('ompdesktop-session-runs')
    expect(raw).toBeTruthy()
    expect(JSON.parse(raw ?? '{}')).toMatchObject({
      t1: { status: 'failed', code: 429, reason: 'Rate limit' },
    })
  })
})

describe('记账键迁移（会话文件 id 就位后）', () => {
  interface FakeSession {
    onTurnStart?: () => void
    onTurnEnd?: (failed: boolean) => void
    onExit?: (code: number | null) => void
    state: { status: { lastErrorStatus: number }; lastError: string }
    stderrText: string
  }

  function makeSession(): FakeSession {
    return { state: { status: { lastErrorStatus: 0 }, lastError: '' }, stderrText: '' }
  }

  it('已落盘的记录随键搬家，后续回调按新键记账', () => {
    const session = makeSession()
    attachRunLog(session as unknown as OmpSession, 'new-1700000000000')
    session.onTurnStart?.()
    expect(getRunRecord('new-1700000000000')?.status).toBe('running')

    rekeyRunLog(session, 'file-id-1')
    expect(getRunRecord('file-id-1')?.status).toBe('running')
    expect(getRunRecord('new-1700000000000')).toBeUndefined()

    // 迁移后回合结束按新键清理，旧键不再出现
    session.onTurnEnd?.(false)
    expect(getRunRecord('file-id-1')).toBeUndefined()

    session.onTurnStart?.()
    session.onTurnEnd?.(true)
    expect(getRunRecord('file-id-1')).toMatchObject({ status: 'failed' })
  })

  it('未挂过运行记录的对象与相同键的迁移都是幂等空操作', () => {
    expect(() => rekeyRunLog({}, 'x')).not.toThrow()
    const session = makeSession()
    attachRunLog(session as unknown as OmpSession, 'same-id')
    markRunStarted('same-id')
    rekeyRunLog(session, 'same-id')
    expect(getRunRecord('same-id')?.status).toBe('running')
  })
})

describe('进程正常退出（code 0）不留「进行中」残留', () => {
  interface FakeSession {
    onTurnEnd?: (failed: boolean) => void
    onExit?: (code: number | null) => void
    state: { status: { lastErrorStatus: number }; lastError: string }
    stderrText: string
  }

  function makeSession(): FakeSession {
    return { state: { status: { lastErrorStatus: 0 }, lastError: '' }, stderrText: '' }
  }

  /**
   * 回归：回合跑完后引擎以 0 退出。此前 onExit 只处理非 0 码，markRunStarted
   * 写下的 running 就永久悬空，下次启动 reconcileOnStart 把它改判失败——
   * 于是好好跑完的会话在重启后被标红（实测 3 个会话里 2 个 stop=stop 正常完成
   * 却带上了运行失败标记）。这条断言锁住「正常退出不留残留」这个终态。
   */
  it('正常退出清掉悬空的进行中记录，启动清理不再误判', () => {
    const session = makeSession()
    attachRunLog(session as unknown as OmpSession, 'done-task')
    markRunStarted('done-task', 1000)
    expect(getRunRecord('done-task')?.status).toBe('running')

    session.onExit?.(0)

    expect(getRunRecord('done-task')).toBeUndefined()
    // 真正的回归断言：启动清理不该把它当成「上次没跑完」
    expect(reconcileOnStart(5000)).toEqual([])
  })

  it('异常退出（非 0）仍然记失败，并过滤 hook 扩展日志行不污染失败原因', () => {
    const session = makeSession()
    session.stderrText = '[mem0-bridge] recall 注入 4 条\n[mem0-bridge] retain 已写入\n'
    attachRunLog(session as unknown as OmpSession, 'crashed-task')
    markRunStarted('crashed-task', 1000)

    session.onExit?.(1)

    expect(getRunRecord('crashed-task')).toMatchObject({ status: 'failed', reason: '' })
  })

  it('正常退出不清掉上一回合的真实失败记录（那是要回看的信息）', () => {
    const session = makeSession()
    attachRunLog(session as unknown as OmpSession, 'failed-task')
    markRunFailed('failed-task', 429, 'Rate limit', 1000)

    session.onExit?.(0)

    expect(getRunRecord('failed-task')).toMatchObject({ status: 'failed', code: 429 })
  })
})

describe('失败「已查看」水位线', () => {
  it('看过之后该次失败不再算未处理', () => {
    markRunFailed('t1', 500, 'boom', 2000)
    expect(isFailureHandled('t1', 2000)).toBe(false)

    markFailureHandled('t1', 3000)

    expect(isFailureHandled('t1', 2000)).toBe(true)
  })

  it('失败时刻未知（0）不判为已处理：宁可多挂一次红点', () => {
    markFailureHandled('t1', 3000)
    expect(isFailureHandled('t1', 0)).toBe(false)
  })
  it('水位线之后的新失败仍算未处理（不能被旧的水位线吞掉）', () => {
    markRunFailed('t1', 500, 'boom', 2000)
    markFailureHandled('t1', 3000)

    // 同一会话后来又失败一次（时刻更晚）
    markRunFailed('t1', 500, 'boom again', 4000)

    expect(isFailureHandled('t1', 4000)).toBe(false)
  })

  it('水位线只前进不后退', () => {
    markFailureHandled('t1', 5000)
    markFailureHandled('t1', 1000)
    expect(isFailureHandled('t1', 1000)).toBe(true)
  })

  it('看过不删失败记录（右键「继续上次中断的工作」仍要拿到它）', () => {
    markRunFailed('t1', 429, 'Rate limit', 2000)
    markFailureHandled('t1', 3000)

    expect(getRunRecord('t1')).toMatchObject({ status: 'failed', code: 429, reason: 'Rate limit' })
  })

  it('水位线随会话 id 迁移一起搬家（新建会话的查看记录不能丢）', () => {
    const session = {
      onTurnStart: undefined,
      onTurnEnd: undefined,
      onExit: undefined,
      state: { status: { lastErrorStatus: 0 }, lastError: '' },
      stderrText: '',
    }
    attachRunLog(session as unknown as OmpSession, 'new-1700000000000')
    markFailureHandled('new-1700000000000', 3000)

    rekeyRunLog(session, 'file-id-1')

    expect(isFailureHandled('file-id-1', 2000)).toBe(true)
    // 旧键不再残留（否则同一个失败会被两处记账）

    expect(isFailureHandled('new-1700000000000', 2000)).toBe(false)
  })

  it('迁移目标已有水位线时：保留目标的水位线，删掉旧键（水位线不倒退）', () => {
    const session = {
      onTurnStart: undefined,
      onTurnEnd: undefined,
      onExit: undefined,
      state: { status: { lastErrorStatus: 0 }, lastError: '' },
      stderrText: '',
    }
    attachRunLog(session as unknown as OmpSession, 'new-1700000000000')
    markFailureHandled('new-1700000000000', 3000)
    // 目标键已有更新的水位线（用户后来又看过一次）
    markFailureHandled('file-id-1', 9000)

    rekeyRunLog(session, 'file-id-1')

    // 目标水位线保持 9000，不能被旧键的 3000 覆盖
    expect(isFailureHandled('file-id-1', 5000)).toBe(true)
    // 旧键必须删掉：留着就是永久孤儿
    expect(isFailureHandled('new-1700000000000', 2000)).toBe(false)
  })

  it('失败记录过期后水位线一并清掉（否则永久累积）', () => {
    markRunFailed('t1', 429, 'Rate limit', 2000)
    markFailureHandled('t1', 3000)
    expect(isFailureHandled('t1', 2000)).toBe(true)

    // 失败记录过了保留期：水位线也要跟着走，
    // 否则每次失败都留一条，localStorage 里的条目只增不减。
    pruneExpired(2000 + FAILURE_TTL_MS)

    expect(isFailureHandled('t1', 2000)).toBe(false)
  })

  it('启动清理同样清掉过期失败的水位线', () => {
    markRunFailed('t1', 429, 'Rate limit', 2000)
    markFailureHandled('t1', 3000)

    reconcileOnStart(2000 + FAILURE_TTL_MS)

    expect(isFailureHandled('t1', 2000)).toBe(false)
  })

  it('记录时刻取真实失败时刻（回合收尾晚于报错时，水位线才不会被甩在后面）', () => {
    interface FakeTurnSession {
      onTurnStart?: () => void
      onTurnEnd?: (failed: boolean) => void
      onExit?: (code: number | null) => void
      state: { status: { lastErrorStatus: number; lastFailureAt: number }; lastError: string }
      stderrText: string
    }
    const session: FakeTurnSession = {
      state: { status: { lastErrorStatus: 500, lastFailureAt: 2000 }, lastError: 'boom' },
      stderrText: '',
    }
    attachRunLog(session as unknown as OmpSession, 't1')

    // 回合收尾发生在报错之后（收尾时刻远晚于失败时刻）
    session.onTurnEnd?.(true)

    // 记录的时刻必须落在真实失败时刻上：水位线按这个时刻比较才对得上
    expect(getRunRecord('t1')?.at).toBe(2000)
  })

  it('clearAbnormalMark 清掉失败记录与已查看水位线，并写 userStops', () => {
    markRunFailed('t1', 500, 'Server error', 2000)
    markFailureHandled('t1', 3000)

    clearAbnormalMark('t1')

    expect(getRunRecord('t1')).toBeUndefined()
    expect(isFailureHandled('t1', 2000)).toBe(false)
    const stops = JSON.parse(localStorage.getItem('ompdesktop-session-stops') || '{}')
    expect(stops.t1).toBeGreaterThanOrEqual(2000)
  })
})

describe('引擎内部重试的暂停帧（isTerminal:false）', () => {
  interface PauseSession {
    onTurnStart?: () => void
    onTurnEnd?: (failed: boolean, terminal?: boolean) => void
    state: { status: { lastErrorStatus: number }; lastError: string }
    stderrText: string
  }

  function makeSession(): PauseSession {
    return { state: { status: { lastErrorStatus: 0 }, lastError: '' }, stderrText: '' }
  }

  it('暂停帧既不标红也不清记录：回合还在跑，终态才落账', () => {
    const session = makeSession()
    attachRunLog(session as unknown as OmpSession, 'pause-1')
    session.onTurnStart?.()
    expect(getRunRecord('pause-1')?.status).toBe('running')

    // 引擎内部重试的失败暂停：此刻标红，引擎随后重试成功时记录是错的
    session.onTurnEnd?.(true, false)
    expect(getRunRecord('pause-1')?.status).toBe('running')

    // 非失败暂停（自动压缩后续跑等）也不是「跑完了」
    session.onTurnEnd?.(false, false)
    expect(getRunRecord('pause-1')?.status).toBe('running')

    session.onTurnEnd?.(false, true)
    expect(getRunRecord('pause-1')).toBeUndefined()
  })
})
