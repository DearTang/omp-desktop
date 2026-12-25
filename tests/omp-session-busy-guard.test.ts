/**
 * isSessionBusy：破坏性操作（空闲自动退出、归档、关标签）的统一「忙」口径。
 *
 * 回归现场（app.log，会话 01a0de30-…）：空闲超时只判 `status.streaming`，
 * 而 omp 起来后先发 extension_ui_request、应答未确认，随后整轮执行期间
 * streaming 一直是 false —— 于是 5 分钟后被当成闲置杀掉，回合执行到一半被腰斩。
 * 判定必须覆盖「进程活着但暂时没有帧流入」的三种状态。
 */
import { describe, expect, it } from 'vitest'
import { createTranscriptState } from '@/services/omp/transcript'
import type { OmpSession } from '@/services/omp/rpc-client'
import { STALE_TOOL_MS, hasLiveWork, isSessionBusy } from '@/services/omp/session-registry'

function fakeSession(mutate: (state: ReturnType<typeof createTranscriptState>) => void = () => {}): OmpSession {
  const state = createTranscriptState()
  mutate(state)
  return {
    tabId: 'tab-busy',
    state,
    isDisposed: false,
  } as unknown as OmpSession
}

function workflowSession(updatedAt: number, status = 'running'): OmpSession {
  const session = fakeSession((state) => {
    state.workflowRuns.push({
      runId: 'wf-1',
      name: 'dev-squad',
      status,
      agentCount: 1,
      runningCount: status === 'running' ? 1 : 0,
      doneCount: 0,
      errorCount: 0,
      agents: [],
      updatedAt,
    })
  })
  return Object.assign(session, { processStartedAt: Date.now() - 5000 })
}

describe('isSessionBusy', () => {
  it('空会话不算忙（空闲自动退出得以正常工作）', () => {
    expect(isSessionBusy(fakeSession())).toBe(false)
    expect(isSessionBusy(null)).toBe(false)
    expect(isSessionBusy(undefined)).toBe(false)
  })

  it('流式输出中算忙', () => {
    const session = fakeSession((state) => {
      state.status.streaming = true
    })
    expect(isSessionBusy(session)).toBe(true)
  })

  it('prompt 已发出、首个回应帧未到时算忙', () => {
    const session = fakeSession((state) => {
      state.status.awaitingResponse = true
    })
    expect(isSessionBusy(session)).toBe(true)
  })

  it('冷启动握手或待发输入排队等待就绪时算忙（防 enforceLiveLimit 误杀刚建新会话）', () => {
    const starting = Object.assign(fakeSession(), { isStarting: true })
    expect(isSessionBusy(starting)).toBe(true)

    const exitedStarting = Object.assign(fakeSession((state) => { state.status.exitCode = 1 }), { isStarting: true })
    expect(isSessionBusy(exitedStarting)).toBe(false)
  })

  it('卡在待应答 extension_ui_request 上算忙', () => {
    const session = fakeSession((state) => {
      state.uiRequests.push({ id: 'r1', type: 'confirm' } as never)
    })
    expect(isSessionBusy(session)).toBe(true)
  })

  it('仍有工具在执行时算忙（长耗时工具期间不再有帧流入）', () => {
    const session = fakeSession((state) => {
      state.messages.push({
        id: 'm1',
        role: 'assistant',
        text: '',
        thinking: '',
        streaming: false,
        // 父回合已收尾（streaming false），但工具还在跑 —— 只看帧间隔会误判成闲置
        tools: [{ id: 't1', name: 'Bash', argsText: '', output: '', status: 'running' }],
      })
    })
    expect(isSessionBusy(session)).toBe(true)
  })

  it('工具全部结束（success/error）后不算忙', () => {
    const session = fakeSession((state) => {
      state.messages.push({
        id: 'm1',
        role: 'assistant',
        text: '',
        thinking: '',
        streaming: false,
        tools: [
          { id: 't1', name: 'Bash', argsText: '', output: '', status: 'success' },
          { id: 't2', name: 'Read', argsText: '', output: '', status: 'error' },
        ],
      })
    })
    expect(isSessionBusy(session)).toBe(false)
  })

  it('有子智能体在跑时算忙 —— detached 子智能体不产生父回合帧', () => {
    const session = fakeSession((state) => {
      // 父回合的 agent_end 早已发出：streaming/awaitingResponse 全为 false，
      // 看上去完全空闲，但 detached 子智能体还在后台执行
      state.subagents.push({
        id: 'sub-1',
        index: 0,
        agent: 'scout',
        status: 'running',
        detached: true,
        lastUpdate: 0,
      })
    })
    expect(isSessionBusy(session)).toBe(true)
  })

  it('子智能体全部进入终态后不算忙', () => {
    const session = fakeSession((state) => {
      for (const status of ['completed', 'failed', 'aborted'] as const) {
        state.subagents.push({ id: `sub-${status}`, index: 0, agent: 'scout', status, lastUpdate: 0 })
      }
    })
    expect(isSessionBusy(session)).toBe(false)
  })

  it('会话内后台工作流仍在推进时算忙；进程启动前的历史残留不算', () => {
    const now = Date.now()
    expect(isSessionBusy(workflowSession(now - 1000))).toBe(true)
    expect(isSessionBusy(workflowSession(now - 60_000))).toBe(false)
    expect(isSessionBusy(workflowSession(now - 1000, 'completed'))).toBe(false)
  })

  it('omp 侧有排队消息时算忙（steer/followUp 未消化完）', () => {
    const session = fakeSession((state) => {
      state.status.queuedMessageCount = 2
    })
    expect(isSessionBusy(session)).toBe(true)
  })

  it('进程已退出 / 已释放的不算忙（不再重复拦截回收）', () => {
    const exited = fakeSession((state) => {
      state.status.exitCode = 0
      state.status.streaming = true
    })
    expect(isSessionBusy(exited)).toBe(false)

    const disposed = fakeSession((state) => {
      state.status.streaming = true
    })
    ;(disposed as { isDisposed: boolean }).isDisposed = true
    expect(isSessionBusy(disposed)).toBe(false)
  })
})

/**
 * hasLiveWork：界面各处「运行中」的判据（输入栏计时、状态条用时、任务面板状态）。
 *
 * 与 isSessionBusy 的分工：那边回答「要不要回收/杀进程」，带一小时静默上界；
 * 这边回答「此刻屏幕上要不要显示在跑」，要的是当下。子智能体在册即算数。
 *
 * 回归现场：只有 detached 子智能体在跑时，底部计时与子智能体数全部消失。
 * 当时的判据把 hasPendingAsyncWork 当主信号、子智能体当旁证——方向反了：
 * agent_start 会清掉那个标志位（后台子代理推进度本身就会触发），
 * 于是「子代理在跑、标志已被清」，两处一起失效。
 */
describe('hasLiveWork（界面运行中判据）', () => {
  it('只有 detached 子智能体在跑、且 hasPendingAsyncWork 已被 agent_start 清零时，仍然算在跑', () => {
    const session = fakeSession((state) => {
      state.status.hasPendingAsyncWork = false // agent_start 之后的常态
      state.subagents.push({
        id: 'sub-1',
        index: 0,
        agent: 'scout',
        status: 'running',
        detached: true,
        lastUpdate: Date.now(),
      })
    })
    expect(hasLiveWork(session)).toBe(true)
  })

  it('子智能体全部终态后不算在跑（界面该灭）', () => {
    const session = fakeSession((state) => {
      for (const status of ['completed', 'failed', 'aborted'] as const) {
        state.subagents.push({ id: `sub-${status}`, index: 0, agent: 'scout', status, lastUpdate: Date.now() })
      }
    })
    expect(hasLiveWork(session)).toBe(false)
  })

  it('长耗时工具执行期间算在跑（期间不再有帧）', () => {
    const session = fakeSession((state) => {
      state.messages.push({
        id: 'm1',
        role: 'assistant',
        text: '',
        thinking: '',
        streaming: false,
        tools: [{ id: 't1', name: 'bash', argsText: '{}', output: '', status: 'running', startedAt: Date.now() }],
      })
    })
    expect(hasLiveWork(session)).toBe(true)
  })

  it('已完成回合不算在跑（计时不该永远走）', () => {
    expect(hasLiveWork(fakeSession())).toBe(false)
    expect(hasLiveWork(null)).toBe(false)
    expect(hasLiveWork(undefined)).toBe(false)
  })

  it('进程已退出不算在跑，残留状态位不生效', () => {
    const exited = fakeSession((state) => {
      state.status.exitCode = 0
      state.subagents.push({ id: 's1', index: 0, agent: 'scout', status: 'running', lastUpdate: Date.now() })
    })
    expect(hasLiveWork(exited)).toBe(false)
  })

  // exitCode 三态必须分清：undefined（字段缺失）/ null（活着）/ 0 与非 0（已退出）。
  // 写成 !== null 会把 undefined 误判成已退出，界面表现是运行指示整枚消失；
  // 写成真值判断会漏掉 exitCode===0（正常退出），界面表现是进程早没了还在转表。
  it('exitCode 三态：字段缺失按活着算，null 活着，0 与非 0 都算已退出', () => {
    const missing = fakeSession((state) => {
      delete (state.status as { exitCode?: unknown }).exitCode
      state.status.streaming = true
    })
    expect(hasLiveWork(missing)).toBe(true)

    const alive = fakeSession((state) => {
      state.status.exitCode = null
      state.status.streaming = true
    })
    expect(hasLiveWork(alive)).toBe(true)

    const exitedOk = fakeSession((state) => {
      state.status.exitCode = 0
      state.status.streaming = true
    })
    expect(hasLiveWork(exitedOk)).toBe(false)

    const exitedErr = fakeSession((state) => {
      state.status.exitCode = 1
      state.status.streaming = true
    })
    expect(hasLiveWork(exitedErr)).toBe(false)
  })

  it('状态里缺 subagents / messages 字段时不崩（老会话与测试替身）', () => {
    // 判据被界面多处与测试直接调用，不能假设拿到的是完整 createTranscriptState：
    // 缺字段时判成「不在跑」可以接受，抛错崩掉整条 computed 链不行。
    const sparse = {
      tabId: 'tab-sparse',
      isDisposed: false,
      state: { status: { streaming: false, awaitingResponse: false, exitCode: null } },
    } as unknown as OmpSession
    expect(hasLiveWork(sparse)).toBe(false)
  })

  // 回归现场（会话 01a143d8，2026-10-16）：终态帧丢失的 bash 条目永久 running，
  // 而本判据又以「有工具 running」为活跃证据 → hudIdle 恒假 → 任务面板转圈
  // 永不熄灭、输入栏计时永远走。上界 STALE_TOOL_MS（15 分钟，bash 引擎上限
  // 300s 的 3 倍）过后按「只剩幽灵条目」放行，让 idle→interrupted 降级接手。
  it('running 工具超过 STALE_TOOL_MS 后不再钉住界面（幽灵条目放行降级）', () => {
    const ghost = fakeSession((state) => {
      state.messages.push({
        id: 'm-ghost',
        role: 'assistant',
        text: '',
        thinking: '',
        streaming: false,
        tools: [{ id: 't-ghost', name: 'bash', argsText: '{}', output: '', status: 'running', startedAt: Date.now() - STALE_TOOL_MS - 1000 }],
      })
    })
    expect(hasLiveWork(ghost), '丢终态帧的条目不能把会话永远钉成运行中').toBe(false)

    // 同一条目刚起步时仍算活（正常长任务不受影响）
    const fresh = fakeSession((state) => {
      state.messages.push({
        id: 'm-fresh',
        role: 'assistant',
        text: '',
        thinking: '',
        streaming: false,
        tools: [{ id: 't-fresh', name: 'bash', argsText: '{}', output: '', status: 'running', startedAt: Date.now() - 60_000 }],
      })
    })
    expect(hasLiveWork(fresh)).toBe(true)
  })

  it('running 工具缺 startedAt 时回落帧流锚点，帧流也静默满上界则放行', () => {
    const anchored = fakeSession((state) => {
      state.lastFrameAt = Date.now() - STALE_TOOL_MS - 1000
      state.messages.push({
        id: 'm-noanchor',
        role: 'assistant',
        text: '',
        thinking: '',
        streaming: false,
        tools: [{ id: 't-noanchor', name: 'bash', argsText: '{}', output: '', status: 'running' }],
      })
    })
    expect(hasLiveWork(anchored)).toBe(false)

    // 两个锚点都拿不到：fail-safe 偏保护，按仍忙处理
    const blind = fakeSession((state) => {
      state.lastFrameAt = 0
      state.messages.push({
        id: 'm-blind',
        role: 'assistant',
        text: '',
        thinking: '',
        streaming: false,
        tools: [{ id: 't-blind', name: 'bash', argsText: '{}', output: '', status: 'running' }],
      })
    })
    expect(hasLiveWork(blind)).toBe(true)
  })

  it('会话内后台工作流仍在推进时算在跑；历史残留不算', () => {
    const now = Date.now()
    expect(hasLiveWork(workflowSession(now - 1000))).toBe(true)
    expect(hasLiveWork(workflowSession(now - 60_000))).toBe(false)
    expect(hasLiveWork(workflowSession(now - 1000, 'paused'))).toBe(false)
  })

  it('卡住不动的后台标志位仍受静默上界约束（不会让表盘永久空转）', () => {
    const stale = fakeSession((state) => {
      state.status.hasPendingAsyncWork = true
      // 帧流静默满 STALE_BUSY_MS：后台早已消失，标志位是残留
      state.lastFrameAt = Date.now() - 61 * 60_000
    })
    expect(hasLiveWork(stale)).toBe(false)
  })
})
