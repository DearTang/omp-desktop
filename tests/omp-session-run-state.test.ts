/**
 * 侧栏会话状态：行首状态点（最近一次运行结果 / 对话进行中；stopped 不展示），
 * 以及右键「停止会话」背后的 killTaskSession。
 * 注册表是模块级单例，每个用例前清空。
 */
import { beforeEach, describe, expect, it } from 'vitest'
import { reactive } from 'vue'
import { applyFrame, createTranscriptState, type TranscriptState } from '@/services/omp/transcript'
import {
  acknowledgeTaskFailure,
  bindTaskSession,
  displayRunState,
  disposeAllSessions,
  getTaskSession,
  isTaskAlive,
  killTaskSession,
  MAX_LIVE_SESSIONS,
  registerSession,
  taskRunState,
  visibleRunState,
} from '@/services/omp/session-registry'
import {
  getRunRecord,
  markRunFailed,
  markRunStarted,
  reconcileOnStart,
  resetRunLogForTest,
} from '@/services/omp/session-run-log'
import type { OmpSession } from '@/services/omp/rpc-client'
import type { RawFrame } from '@/api/omp/types'

interface FakeSession {
  state: TranscriptState
}

/** 注册假会话：注册表判定只用到 state / isDisposed / dispose */
function registerFake(tabId: string, taskId: string): FakeSession {
  const state = reactive(createTranscriptState())
  let disposed = false
  registerSession({
    tabId,
    state,
    get isDisposed() {
      return disposed
    },
    dispose() {
      disposed = true
    },
  } as unknown as OmpSession)
  bindTaskSession(taskId, tabId)
  return { state }
}

function frame(type: string, payload: Record<string, unknown> = {}): RawFrame {
  return { type, ...payload }
}

function assistantEnd(id: string, stopReason: string): RawFrame {
  return frame('message_end', {
    message: { id, role: 'assistant', content: [{ type: 'text', text: 'x' }], stopReason },
  })
}

beforeEach(() => {
  disposeAllSessions()
  resetRunLogForTest()
})

describe('会话运行态（侧栏小点）', () => {
  it('未注册的会话：未运行，不展示状态点', () => {
    expect(isTaskAlive('task-x')).toBe(false)
    expect(taskRunState('task-x')).toBe('stopped')
  })

  it('进程存活但还没跑过回合 → 不展示状态点；跑过一轮且空闲 → 运行完成（蓝点）', () => {
    const { state } = registerFake('tab-1', 'task-1')
    expect(isTaskAlive('task-1')).toBe(true)
    expect(taskRunState('task-1')).toBe('stopped')

    // 一轮正常结束（agent_start → message_end/agent_end）后进入「运行完成」
    applyFrame(state, frame('agent_start'))
    applyFrame(state, {
      type: 'message_start',
      message: { id: 'u1', role: 'user', content: [{ type: 'text', text: '你好' }] },
    })
    applyFrame(state, assistantEnd('a1', 'stop'))
    applyFrame(state, frame('agent_end', { isTerminal: true }))
    expect(taskRunState('task-1')).toBe('done')
  })

  it('流式中 → 对话进行中（橙点），且 agent_start 清掉上一回合失败标记', () => {
    const { state } = registerFake('tab-1', 'task-1')
    applyFrame(state, frame('agent_start'))
    expect(taskRunState('task-1')).toBe('running')

    applyFrame(state, assistantEnd('a1', 'error'))
    expect(state.status.lastRunFailed).toBe(true)

    applyFrame(state, frame('agent_start'))
    expect(state.status.lastRunFailed).toBe(false)
  })

  it('回合失败（stopReason=error）→ 运行失败（红点）；aborted 不算失败', () => {
    const { state } = registerFake('tab-1', 'task-1')
    applyFrame(state, assistantEnd('a1', 'error'))
    expect(taskRunState('task-1')).toBe('failed')

    const other = registerFake('tab-2', 'task-2')
    applyFrame(other.state, assistantEnd('a2', 'aborted'))
    expect(taskRunState('task-2')).toBe('done')
  })

  it('扩展报错 → 运行失败', () => {
    const { state } = registerFake('tab-1', 'task-1')
    applyFrame(state, frame('extension_error', { error: '扩展崩了' }))
    expect(state.status.lastRunFailed).toBe(true)
    expect(taskRunState('task-1')).toBe('failed')
  })

  it('进程非 0 退出 → 运行失败；正常退出 → 回到未运行', () => {
    const first = registerFake('tab-1', 'task-1')
    first.state.status.exitCode = 1
    expect(taskRunState('task-1')).toBe('failed')
    expect(isTaskAlive('task-1')).toBe(false)

    const second = registerFake('tab-2', 'task-2')
    second.state.status.exitCode = 0
    expect(taskRunState('task-2')).toBe('stopped')
    expect(isTaskAlive('task-2')).toBe(false)
  })

  it('停止会话：结束进程并解除绑定（会话记录保留，可再次恢复）', () => {
    registerFake('tab-1', 'task-1')
    killTaskSession('task-1')
    expect(isTaskAlive('task-1')).toBe(false)
    expect(taskRunState('task-1')).toBe('stopped')
  })

  /**
   * omp 在 fork / branch / 续作时静默换会话文件（新 sessionId、同一进程），
   * 侧栏行按新文件 id 展示，而 taskSessions 的键可能还停在旧 id。
   * 只认绑定会让那行判定成 stopped —— 现场表现就是「会话在跑，左侧没有活动点」。
   */
  it('绑定还停在旧 id：按会话文件 id 反查仍认得在跑的进程', () => {
    const { state } = registerFake('tab-1', 'new-1795858242337')
    state.status.sessionId = '01a2217a-edb9-736e-8a1e-f85ec18ef271'
    applyFrame(state, frame('agent_start'))

    expect(isTaskAlive('01a2217a-edb9-736e-8a1e-f85ec18ef271')).toBe(true)
    expect(taskRunState('01a2217a-edb9-736e-8a1e-f85ec18ef271')).toBe('running')
    expect(visibleRunState('01a2217a-edb9-736e-8a1e-f85ec18ef271')).toBe('running')
    expect(getTaskSession('01a2217a-edb9-736e-8a1e-f85ec18ef271')).toBeDefined()
  })

  it('绑定失配时结束进程：进程被回收，反查键也不再判活', () => {
    const { state } = registerFake('tab-1', 'new-1')
    state.status.sessionId = 'sess-new'

    killTaskSession('sess-new')

    expect(isTaskAlive('sess-new')).toBe(false)
    expect(getTaskSession('sess-new')).toBeUndefined()
  })
})

describe('侧栏展示态（进程不在册时回落到持久化记录）', () => {
  it('进程在册时以实时状态为准', () => {
    const { state } = registerFake('tab-1', 'task-1')
    applyFrame(state, assistantEnd('a1', 'error'))
    expect(displayRunState('task-1')).toBe('failed')
  })

  it('进程活着但这一轮还没跑过：仍展示上次的失败（失败还没被新结果覆盖）', () => {
    registerFake('tab-1', 'task-1')
    markRunFailed('task-1', 500, '上次失败')

    // 实时状态是「无结果可报」，此时持久化记录是更有信息量的那个
    expect(taskRunState('task-1')).toBe('stopped')
    expect(displayRunState('task-1')).toBe('failed')
  })

  it('没有在册进程时，上次失败仍然显示红点', () => {
    markRunFailed('task-orphan', 429, 'Rate limit')
    expect(taskRunState('task-orphan')).toBe('stopped')
    expect(displayRunState('task-orphan')).toBe('failed')
  })

  it('上次停在「进行中」也显示为进行中（启动清理前）', () => {
    markRunStarted('task-orphan')
    expect(displayRunState('task-orphan')).toBe('running')
  })

  it('没有任何记录的会话不展示结果点', () => {
    expect(displayRunState('task-none')).toBe('stopped')
  })

  it('超过保留期的失败不再展示', () => {
    markRunFailed('task-old', 500, 'boom', Date.now() - 86_400_000 * 2)
    expect(displayRunState('task-old')).toBe('stopped')
  })
})

describe('侧栏展示态（看过的失败不再挂红点）', () => {
  it('进程不在册时：看过之后红点消失，原始失败记录仍在', () => {
    const now = Date.now()
    markRunFailed('task-1', 429, 'Rate limit', now)
    expect(visibleRunState('task-1')).toBe('failed')

    acknowledgeTaskFailure('task-1')

    expect(visibleRunState('task-1')).toBe('stopped')
    // 记录仍在：右键「继续上次中断的工作」靠它，不能被红点消失顺带砍掉
    expect(getRunRecord('task-1')).toMatchObject({ status: 'failed', code: 429 })
  })

  it('进程在册时：实时失败被看过之后红点也消失', () => {
    const { state } = registerFake('tab-1', 'task-1')
    applyFrame(state, assistantEnd('a1', 'error'))
    expect(visibleRunState('task-1')).toBe('failed')

    acknowledgeTaskFailure('task-1')

    expect(visibleRunState('task-1')).toBe('stopped')
  })

  it('看过之后又失败一次：红点重新亮起（不能被旧水位线吞掉）', () => {
    const now = Date.now()
    markRunFailed('task-1', 500, 'boom', now)
    acknowledgeTaskFailure('task-1')
    expect(visibleRunState('task-1')).toBe('stopped')

    // 同一会话后来又失败一次（时刻更晚）
    markRunFailed('task-1', 500, 'boom again', now + 1000)

    expect(visibleRunState('task-1')).toBe('failed')
  })

  it('没有失败的会话打点是无害的空操作', () => {
    expect(() => acknowledgeTaskFailure('task-none')).not.toThrow()
    expect(visibleRunState('task-none')).toBe('stopped')
  })
})

describe('LRU 回收不留「进行中」残留', () => {
  /**
   * 回归：live 超上限时 enforceLiveLimit 把最旧 runtime 降级为 snapshot，
   * 它不走 killTaskSession，于是 markRunStarted 写下的 running 一直悬空——
   * 下次启动被 reconcileOnStart 改判失败，把「只是被挤掉的正常会话」标红。
   */
  it('被 LRU 降级的会话不再显示运行中，启动清理也不再误判', () => {
    registerFake('tab-0', 'task-0')
    markRunStarted('task-0', 1000)
    expect(displayRunState('task-0')).toBe('running')

    // 多开几个会话触发上限：第一个（tab-0）被降级为 snapshot
    for (let i = 1; i <= MAX_LIVE_SESSIONS; i += 1) registerFake(`tab-${i}`, `task-${i}`)

    // 降级已清掉悬空记录：既不显示运行中，启动清理也不该判它失败
    expect(getRunRecord('task-0')).toBeUndefined()
    expect(displayRunState('task-0')).not.toBe('running')
    expect(reconcileOnStart(5000)).toEqual([])
  })
})
