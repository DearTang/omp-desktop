/**
 * 「等后台任务」信号的接收与它对侧栏运行态的修正。
 *
 * 起因：派了子代理之后 agent 让出回合干等 17 分 31 秒，界面全程无任何提示。
 * 根因不是「少了一个提示」而是**显示了错的**：`taskRunState` 只认 `streaming`，
 * 而 agent 让出回合时 streaming 已是 false，于是那 17 分钟被判成「已完成」（黄点）。
 * 假信号比缺信号更糟——它让用户以为活干完了。
 *
 * 设计取舍（2026-09-28 定）：**不**为「等后台」单开一个侧栏状态。它不要求用户
 * 做任何动作，和「在干活」对用户是同一件事；单开一态只会把正常等待渲染成需要
 * 留意的东西。正确用法是折进 running 判定。
 *
 * 这里锁住整条链：三个信号源 → status → runState。
 */
import { describe, expect, it } from 'vitest'
import { createTranscriptState, applyFrame, applySnapshot } from '@/services/omp/transcript'
import { taskRunState, isTaskBusy, STALE_BUSY_MS, bindTaskSession, registerSession, disposeAllSessions, removeSession } from '@/services/omp/session-registry'
import type { OmpSession } from '@/services/omp/rpc-client'

const TAB = 'tab-async'

function freshState() {
  return createTranscriptState()
}

describe('applyFrame 接住后台任务信号', () => {
  it('默认无后台任务', () => {
    expect(freshState().status.hasPendingAsyncWork).toBe(false)
  })

  it('session_settled 带 hasPendingAsyncWork=true → 后台在途', () => {
    const state = freshState()
    applyFrame(state, { type: 'session_settled', hasPendingAsyncWork: true } as never)
    expect(state.status.hasPendingAsyncWork).toBe(true)
  })

  it('session_settled 带 false → 后台已清空', () => {
    const state = freshState()
    applyFrame(state, { type: 'session_settled', hasPendingAsyncWork: true } as never)
    applyFrame(state, { type: 'session_settled', hasPendingAsyncWork: false } as never)
    expect(state.status.hasPendingAsyncWork).toBe(false)
  })

  it('prompt_result.sessionSettled=false 才是「还有活干」，语义与前者相反', () => {
    const state = freshState()
    applyFrame(state, { type: 'prompt_result', sessionSettled: false } as never)
    expect(state.status.hasPendingAsyncWork).toBe(true)

    applyFrame(state, { type: 'prompt_result', sessionSettled: true } as never)
    expect(state.status.hasPendingAsyncWork).toBe(false)
  })

  it('prompt_result 仍保留原有的 awaitingResponse 兜底语义', () => {
    const state = freshState()
    state.status.awaitingResponse = true
    applyFrame(state, { type: 'prompt_result', sessionSettled: true } as never)
    expect(state.status.awaitingResponse).toBe(false)
  })

  it('字段缺失时保持原值，不让提示闪烁', () => {
    const state = freshState()
    applyFrame(state, { type: 'session_settled', hasPendingAsyncWork: true } as never)
    applyFrame(state, { type: 'session_settled' } as never)
    expect(state.status.hasPendingAsyncWork).toBe(true)
  })

  it('agent_start 清掉标记：agent 自己动起来了就不再是在途等待', () => {
    const state = freshState()
    applyFrame(state, { type: 'session_settled', hasPendingAsyncWork: true } as never)
    applyFrame(state, { type: 'agent_start' } as never)
    expect(state.status.hasPendingAsyncWork).toBe(false)
  })

  it('session_settled 仍保留原有的 awaitingResponse 兜底语义', () => {
    const state = freshState()
    state.status.awaitingResponse = true
    applyFrame(state, { type: 'session_settled' } as never)
    expect(state.status.awaitingResponse).toBe(false)
  })
})

describe('get_state 快照', () => {
  it('重开会话时按 hasPendingAsyncWork 复原', () => {
    const state = freshState()
    applySnapshot(state, { hasPendingAsyncWork: true })
    expect(state.status.hasPendingAsyncWork).toBe(true)
  })

  it('快照缺该字段时不动初值', () => {
    const state = freshState()
    applySnapshot(state, { messageCount: 3 })
    expect(state.status.hasPendingAsyncWork).toBe(false)
  })
})

describe('taskRunState 不把「等后台」误报成已完成', () => {
  function register(status: Record<string, unknown>, lastFrameAt = Date.now()) {
    const session = {
      tabId: TAB,
      isDisposed: false,
      dispose: () => {},
      onRuntimeRelease: undefined,
      state: {
        status: { streaming: false, awaitingResponse: false, exitCode: null, queuedMessageCount: 0, hasPendingAsyncWork: false, ...status },
        // 有一轮跑过的历史，否则 hasRunHistory 为 false 会走 stopped 分支
        messages: [{ id: 'm1', role: 'assistant', text: 'x', thinking: '', streaming: false, tools: [] }],
        subagents: [],
        uiRequests: [],
        lastFrameAt,
      },
    } as unknown as OmpSession
    bindTaskSession('task-1', TAB)
    registerSession(session)
  }

  it('streaming 仍照旧判运行中', () => {
    register({ streaming: true })
    expect(taskRunState('task-1')).toBe('running')
  })

  it('等首个回应（awaitingResponse）同样算运行中：问题已发出，回合还没起来', () => {
    register({ awaitingResponse: true })
    expect(taskRunState('task-1')).toBe('running')
  })

  it('核心回归：agent 让出回合但后台仍有活干 → 运行中，不是「已完成」', () => {
    // 这正是那 17 分钟：streaming 已 false，hasPendingAsyncWork 为真
    register({ streaming: false, hasPendingAsyncWork: true })
    expect(taskRunState('task-1')).toBe('running')
  })

  it('后台清空后才回落「已完成」', () => {
    register({ hasPendingAsyncWork: false })
    expect(taskRunState('task-1')).toBe('done')
  })

  it('失败优先于后台在途：这一轮真的报错了就显示失败', () => {
    register({ hasPendingAsyncWork: true, lastRunFailed: true })
    expect(taskRunState('task-1')).toBe('failed')
  })

  it('进程已退出时按退出码判，不受后台标记影响', () => {
    register({ hasPendingAsyncWork: true, exitCode: 1 })
    expect(taskRunState('task-1')).toBe('failed')
  })

  it('进程不在册 → stopped，不报错', () => {
    disposeAllSessions()
    expect(taskRunState('missing')).toBe('stopped')
  })

  it('回收后不再显示运行中', () => {
    register({ hasPendingAsyncWork: true })
    expect(taskRunState('task-1')).toBe('running')
    removeSession(TAB)
    expect(taskRunState('task-1')).toBe('stopped')
  })

  it('回归：帧流静默超时后不再算「运行中」', () => {
    // 这个位只有三处写入源，清它靠 agent_start。后台任务自然跑完而 omp 不再发帧时
    // 它会恒为 true，经 isTaskBusy 把归档与项目清理一起永久堵死。
    register({ hasPendingAsyncWork: true }, Date.now() - STALE_BUSY_MS - 1000)
    expect(taskRunState('task-1')).toBe('done')
  })

  it('帧流仍在动时照旧算运行中（静默上界不能误伤真实等待）', () => {
    register({ hasPendingAsyncWork: true }, Date.now() - 60_000)
    expect(taskRunState('task-1')).toBe('running')
  })
})

describe('子智能体 running 的静默上界', () => {
  function register(subagents: unknown[], lastFrameAt: number) {
    const session = {
      tabId: TAB,
      isDisposed: false,
      dispose: () => {},
      onRuntimeRelease: undefined,
      state: {
        status: { streaming: false, awaitingResponse: false, exitCode: null, queuedMessageCount: 0, hasPendingAsyncWork: false },
        messages: [],
        subagents,
        uiRequests: [],
        lastFrameAt,
      },
    } as unknown as OmpSession
    bindTaskSession('task-1', TAB)
    registerSession(session)
  }

  it('子代理在跑且帧流活跃 → 忙（detached 长任务不被腰斩）', () => {
    register([{ id: 'a', index: 0, agent: 'x', status: 'running', detached: true }], Date.now())
    expect(isTaskBusy('task-1')).toBe(true)
    // 侧栏状态点同口径：父回合虽已结束，活没干完就不显示「已完成」
    expect(taskRunState('task-1')).toBe('running')
  })

  it('回归：帧流静默超时后不再算忙', () => {
    // 原先这里刻意不设界，理由是「靠 get_subagents 归并自愈」——该假设经核实不成立：
    // refreshSubagents 全仓只有会话启动与 SubagentPanel 挂载两个调用点，没有定时刷新。
    // 子代理进程消失而 status 停在 running 时，会话会被永久钉成「忙」，
    // 空闲自动压缩与超时退出一起失效。
    register([{ id: 'a', index: 0, agent: 'x', status: 'running', detached: true }], Date.now() - STALE_BUSY_MS - 1000)
    expect(isTaskBusy('task-1')).toBe(false)
  })
})
