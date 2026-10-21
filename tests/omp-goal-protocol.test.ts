/**
 * 批 3 单测：goal（目标模式）的解析、帧归并、快照归并与 RPC 载荷。
 *
 * 契约来自 omp 源码 + 真实探针取证，本测试把结论固化：
 *   1. `token_budget` 是**下划线**参数名（写错不会报错，只会静默不设预算）
 *   2. 暂停时 `enabled=false` 但 `mode` 仍是 `'active'` —— 判暂停只能看 enabled
 *   3. 无目标时 `goal`/`state` 双 null
 *   4. get_state 缺 goal 键时不能把已有目标擦掉，但显式 null 必须清空
 */
import { describe, expect, it, vi } from 'vitest'
import { applyFrame, applySnapshot, createTranscriptState, parseGoal, parseGoalState } from '@/services/omp/transcript'
import { OmpSession } from '@/services/omp/rpc-client'
import type { RawFrame } from '@/api/omp/types'

function frame(type: string, payload: Record<string, unknown> = {}): RawFrame {
  return { type, ...payload }
}

/** 一个完整的 goal 原始对象（字段名照抄 omp 实测返回） */
function rawGoal(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'g1',
    objective: '把登录迁移到 JWT',
    status: 'active',
    tokenBudget: 5000,
    tokensUsed: 1240,
    timeUsedSeconds: 185,
    createdAt: 1000,
    updatedAt: 2000,
    ...overrides,
  }
}

function rawState(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { enabled: true, mode: 'active', goal: rawGoal(), ...overrides }
}

describe('goal 解析', () => {
  it('完整对象按契约字段解析', () => {
    const goal = parseGoal(rawGoal())
    expect(goal).not.toBeNull()
    expect(goal?.id).toBe('g1')
    expect(goal?.objective).toBe('把登录迁移到 JWT')
    expect(goal?.status).toBe('active')
    expect(goal?.tokenBudget).toBe(5000)
    expect(goal?.tokensUsed).toBe(1240)
    expect(goal?.timeUsedSeconds).toBe(185)
  })

  it('缺 id 返回 null（无法与事件帧对齐）', () => {
    expect(parseGoal({ objective: '无 id' })).toBeNull()
    expect(parseGoal(null)).toBeNull()
    expect(parseGoal('字符串')).toBeNull()
  })

  it('未设预算时 tokenBudget 归一成 undefined（不渲染进度条）', () => {
    expect(parseGoal(rawGoal({ tokenBudget: undefined }))?.tokenBudget).toBeUndefined()
    // 0 与负数同样视为未设（omp 只接受正整数）
    expect(parseGoal(rawGoal({ tokenBudget: 0 }))?.tokenBudget).toBeUndefined()
    expect(parseGoal(rawGoal({ tokenBudget: -5 }))?.tokenBudget).toBeUndefined()
  })

  it('未知状态收敛为 unknown（omp 新增状态时不崩）', () => {
    expect(parseGoal(rawGoal({ status: 'quantum' }))?.status).toBe('unknown')
  })

  it('state 暂停时 enabled=false 而 mode 仍为 active（只能看 enabled 判暂停）', () => {
    const parsed = parseGoalState(rawState({ enabled: false, goal: rawGoal({ status: 'paused' }) }))
    expect(parsed?.enabled).toBe(false)
    expect(parsed?.mode).toBe('active')
    expect(parsed?.goal?.status).toBe('paused')
  })

  it('mode=exiting 被保留（目标完成后的收尾中）', () => {
    expect(parseGoalState(rawState({ mode: 'exiting' }))?.mode).toBe('exiting')
  })

  it('state.goal 为 null 时整体归 null（drop 后的正常形态）', () => {
    expect(parseGoalState({ enabled: false, mode: 'active', goal: null })).toBeNull()
    expect(parseGoalState(null)).toBeNull()
  })
})

describe('goal 帧归并', () => {
  it('goal_updated 以 state 为准写入 state.goal', () => {
    const state = createTranscriptState()
    applyFrame(state, frame('goal_updated', { goal: rawGoal(), state: rawState() }))
    expect(state.goal?.goal?.objective).toBe('把登录迁移到 JWT')
    expect(state.goal?.enabled).toBe(true)
  })

  it('goal_updated 的 state 为 null 时清空目标', () => {
    const state = createTranscriptState()
    applyFrame(state, frame('goal_updated', { goal: rawGoal(), state: rawState() }))
    expect(state.goal).not.toBeNull()
    applyFrame(state, frame('goal_updated', { goal: null, state: null }))
    expect(state.goal).toBeNull()
  })

  it('生命周期帧序列：active → paused → active → dropped', () => {
    const state = createTranscriptState()
    const emitWith = (status: string, enabled: boolean) =>
      applyFrame(state, frame('goal_updated', { state: rawState({ enabled, goal: rawGoal({ status }) }) }))

    emitWith('active', true)
    expect(state.goal?.enabled).toBe(true)
    emitWith('paused', false)
    expect(state.goal?.enabled).toBe(false)
    expect(state.goal?.goal?.status).toBe('paused')
    emitWith('active', true)
    expect(state.goal?.enabled).toBe(true)
    applyFrame(state, frame('goal_updated', { state: null }))
    expect(state.goal).toBeNull()
  })
})

describe('goal 快照归并', () => {
  it('快照带 goal 键时更新（含 null 清空）', () => {
    const state = createTranscriptState()
    applySnapshot(state, { goal: rawState() })
    expect(state.goal?.goal?.id).toBe('g1')
    applySnapshot(state, { goal: null })
    expect(state.goal).toBeNull()
  })

  it('快照**不带** goal 键时不动已有目标（旧版 omp 兼容）', () => {
    const state = createTranscriptState()
    applyFrame(state, frame('goal_updated', { state: rawState() }))
    expect(state.goal).not.toBeNull()
    // 旧版 omp 的 get_state 没有 goal 字段：不能因此把事件帧建立的目标擦掉
    applySnapshot(state, { sessionId: 's1', messageCount: 3 })
    expect(state.goal).not.toBeNull()
    expect(state.goal?.goal?.id).toBe('g1')
  })

  it('快照即使 goal 为 null（键存在）也必须清空', () => {
    const state = createTranscriptState()
    applyFrame(state, frame('goal_updated', { state: rawState() }))
    applySnapshot(state, { goal: null })
    expect(state.goal).toBeNull()
  })
})

describe('goal RPC 载荷', () => {
  function sessionWith(send: ReturnType<typeof vi.fn>): OmpSession {
    const session = new OmpSession('tab-goal')
    ;(session as unknown as { send: unknown }).send = send
    return session
  }

  it('create 用下划线 token_budget（写错会静默不设预算）', async () => {
    const send = vi.fn().mockResolvedValue({ goal: rawGoal(), state: rawState() })
    const session = sessionWith(send)
    await session.goal('create', { objective: '目标', tokenBudget: 5000 })
    expect(send).toHaveBeenCalledWith('goal', { op: 'create', objective: '目标', token_budget: 5000 })
  })

  it('未设预算时不带 token_budget 字段', async () => {
    const send = vi.fn().mockResolvedValue({ goal: rawGoal(), state: rawState() })
    const session = sessionWith(send)
    await session.goal('create', { objective: '目标' })
    expect(send).toHaveBeenCalledWith('goal', { op: 'create', objective: '目标' })
  })

  it('预算为 0/负数时不发该字段（omp 只接受正整数）', async () => {
    const send = vi.fn().mockResolvedValue({ goal: null, state: null })
    const session = sessionWith(send)
    await session.goal('create', { objective: '目标', tokenBudget: 0 })
    expect(send).toHaveBeenCalledWith('goal', { op: 'create', objective: '目标' })
  })

  it('pause/resume/drop 只带 op', async () => {
    const send = vi.fn().mockResolvedValue({ goal: rawGoal(), state: rawState() })
    const session = sessionWith(send)
    await session.goal('pause')
    await session.goal('resume')
    await session.goal('drop')
    expect(send).toHaveBeenNthCalledWith(1, 'goal', { op: 'pause' })
    expect(send).toHaveBeenNthCalledWith(2, 'goal', { op: 'resume' })
    expect(send).toHaveBeenNthCalledWith(3, 'goal', { op: 'drop' })
  })

  it('结果写进 state.goal，调用方不依赖事件帧也能看到变化', async () => {
    const send = vi.fn().mockResolvedValue({ goal: rawGoal(), state: rawState() })
    const session = sessionWith(send)
    const next = await session.goal('get')
    expect(next?.goal?.id).toBe('g1')
    expect(session.state.goal?.goal?.id).toBe('g1')
  })

  it('drop 后应答为 null 时清空 state.goal', async () => {
    const send = vi
      .fn()
      .mockResolvedValueOnce({ goal: rawGoal(), state: rawState() })
      .mockResolvedValueOnce({ goal: null, state: null })
    const session = sessionWith(send)
    await session.goal('get')
    expect(session.state.goal).not.toBeNull()
    const after = await session.goal('drop')
    expect(after).toBeNull()
    expect(session.state.goal).toBeNull()
  })

  it('旧版 omp 只回 goal（无 state）时也能解析', async () => {
    const send = vi.fn().mockResolvedValue({ goal: rawGoal() })
    const session = sessionWith(send)
    const next = await session.goal('get')
    expect(next?.goal?.id).toBe('g1')
    // state 缺席时 enabled 缺省 false：宁可显示为暂停，也不谎称在推进
    expect(next?.enabled).toBe(false)
  })
})
