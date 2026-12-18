/**
 * 问题级统计（turn-stats）：一轮 = 一次用户提问到该轮结束，
 * 小结含耗时与 token 消耗；状态条的「本会话用时」= 各轮耗时之和。
 * 轮结束 = 轮内最晚的计时证据（assistant completedAt ＞ 消息 timestamp ＞ 工具 endedAt），
 * 证据来自 omp 持久化字段——实时与重开（历史分页恢复）算出同一结果。
 */
import { describe, expect, it } from 'vitest'
import { i18n } from '@/languages'
import type { ChatMessage } from '@/services/omp/transcript'
import { averageTokensPerSecond, computePlanCards, computeTurnSummaries, findPendingPlanId, formatDurationLong, sumTurnDuration } from '@/services/omp/turn-stats'

const t = ((key: string, params?: Record<string, unknown>) => i18n.global.t(key, params ?? {})) as (
  key: string,
  params?: Record<string, unknown>,
) => string

function user(id: string, timestamp: number): ChatMessage {
  return { id, role: 'user', text: '问题', thinking: '', tools: [], streaming: false, timestamp }
}

function assistant(
  id: string,
  timestamp: number,
  opts: { streaming?: boolean; usage?: number; runningTool?: boolean; completedAt?: number; toolEndedAt?: number } = {},
): ChatMessage {
  const tools: ChatMessage['tools'] = opts.runningTool
    ? [{ id: 't1', name: 'bash', argsText: '', output: '', status: 'running' }]
    : []
  if (opts.toolEndedAt !== undefined) {
    tools.push({ id: 't2', name: 'bash', argsText: '', output: '', status: 'success', endedAt: opts.toolEndedAt })
  }
  return {
    id,
    role: 'assistant',
    text: '回答',
    thinking: '',
    streaming: opts.streaming ?? false,
    timestamp,
    completedAt: opts.completedAt,
    usage: opts.usage,
    tools,
  }
}

describe('问题级统计：切分与小结', () => {
  it('两轮各自成小结：锚点是每轮最后一条消息，耗时 = 首末消息时间差', () => {
    const turns = computeTurnSummaries(
      [
        user('q1', 0),
        assistant('a1', 60_000, { usage: 1200 }),
        user('q2', 120_000),
        assistant('a2', 150_000, { usage: 800 }),
      ],
      999_999,
    )
    expect(turns.map((turn) => turn.anchorId)).toEqual(['a1', 'a2'])
    expect(turns[0]).toMatchObject({ durationMs: 60_000, tokens: 1200, running: false })
    expect(turns[1]).toMatchObject({ durationMs: 30_000, tokens: 800, running: false })
    expect(sumTurnDuration(turns)).toBe(90_000)
  })

  it('进行中的轮：running = true，耗时按当前时刻实时累计', () => {
    const turns = computeTurnSummaries(
      [user('q1', 0), assistant('a1', 10_000, { streaming: true, usage: 300 })],
      40_000,
    )
    expect(turns).toHaveLength(1)
    expect(turns[0].running).toBe(true)
    expect(turns[0].durationMs).toBe(40_000)
  })

  it('工具还在跑也算进行中（streaming 已结束的消息）', () => {
    const turns = computeTurnSummaries([user('q1', 0), assistant('a1', 10_000, { runningTool: true })], 25_000)
    expect(turns[0].running).toBe(true)
    expect(turns[0].durationMs).toBe(25_000)
  })

  it('帧里没有 usage 时 tokens 为 null（界面只显示耗时），多消息求和', () => {
    const turns = computeTurnSummaries(
      [user('q1', 0), assistant('a1', 10_000), assistant('a2', 20_000, { usage: 500 })],
      30_000,
    )
    expect(turns[0].tokens).toBe(500)
  })

  it('只有提问、还没有回应的轮不出小结', () => {
    const turns = computeTurnSummaries([user('q1', 0), user('q2', 10_000)], 20_000)
    expect(turns).toEqual([])
  })

  it('轮结束用 completedAt（消息完成时刻）而非消息开始时刻——中断后耗时不缩水', () => {
    // 长生成：消息 60s 开始流式、150s 完成。旧算法结束取消息 timestamp，只算到 60s
    const turns = computeTurnSummaries([user('q1', 0), assistant('a1', 60_000, { completedAt: 150_000 })], 999_999)
    expect(turns[0].durationMs).toBe(150_000)
  })

  it('被打断的轮用工具完成时刻作结束证据（晚于最后一条消息的完成时刻）', () => {
    const turns = computeTurnSummaries(
      [user('q1', 0), assistant('a1', 10_000, { completedAt: 20_000, toolEndedAt: 3_600_000 })],
      999_999,
    )
    expect(turns[0].durationMs).toBe(3_600_000)
  })

  it('进程已退出（live=false）后残留的 streaming 标记不再驱动计时', () => {
    const turns = computeTurnSummaries(
      [user('q1', 0), assistant('a1', 10_000, { streaming: true, completedAt: 30_000 })],
      100_000,
      { live: false },
    )
    expect(turns[0].running).toBe(false)
    // 不叠加 now：停在证据时刻，而不是无限增长
    expect(turns[0].durationMs).toBe(30_000)
  })

  it('后台任务仍在跑：总数只汇总在最后一轮小结上，历史轮为 0', () => {
    const withBg = {
      ...assistant('a1', 10_000),
      tools: [
        { id: 't1', name: 'bash', argsText: '', output: '', status: 'success' as const, backgroundJob: { jobId: 'pnpm-exec-1' } },
        { id: 't2', name: 'read', argsText: '', output: '', status: 'success' as const },
      ],
    }
    const turns = computeTurnSummaries(
      [user('q1', 0), withBg, user('q2', 20_000), assistant('a2', 30_000)],
      60_000,
    )
    expect(turns[0].backgroundJobs).toBe(0)
    expect(turns[1].backgroundJobs).toBe(1)

    // 无后台任务 = 0（小结行不渲染该胶囊）
    const plain = computeTurnSummaries([user('q3', 0), assistant('a3', 5_000)], 60_000)
    expect(plain[0].backgroundJobs).toBe(0)
  })

  it('实时与历史恢复算出同一耗时（completedAt 是两边共享的持久化证据）', () => {
    const live = computeTurnSummaries(
      [
        user('q1', 0),
        assistant('a1', 5_000, { streaming: true, completedAt: undefined, runningTool: true }),
      ],
      120_000,
    )
    // 中断：omp 为中止消息打 completedAt=120_000，之后重开按历史恢复
    const reloaded = computeTurnSummaries(
      [user('q1', 0), assistant('a1', 5_000, { completedAt: 120_000 })],
      999_999,
    )
    expect(live[0].durationMs).toBe(120_000)
    expect(reloaded[0].durationMs).toBe(120_000)
  })
})

describe('长耗时格式化（天时分秒）', () => {
  it('按最大非零单位截断：秒 / 分秒 / 时分秒', () => {
    expect(formatDurationLong(500, t)).toBe('<1秒')
    expect(formatDurationLong(42_000, t)).toBe('42秒')
    expect(formatDurationLong(125_000, t)).toBe('2分5秒')
    expect(formatDurationLong(3_723_000, t)).toBe('1时2分3秒')
  })

  it('跨天显示天与时（分秒保留）', () => {
    // 1 天 1 时 1 分 1 秒
    expect(formatDurationLong(86_400_000 + 3_661_000, t)).toBe('1天1时1分1秒')
    // 整天：不显示 0 时
    expect(formatDurationLong(2 * 86_400_000, t)).toBe('2天')
  })

  it('会话累计 = 各轮之和（含进行中的实时部分）', () => {
    const turns = computeTurnSummaries(
      [user('q1', 0), assistant('a1', 60_000), user('q2', 600_000), assistant('a2', 660_000, { streaming: true })],
      700_000,
    )
    expect(sumTurnDuration(turns)).toBe(160_000)
    expect(formatDurationLong(sumTurnDuration(turns), t)).toBe('2分40秒')
  })
})

describe('待确认计划判定（消息流卡片与侧栏标记共用）', () => {
  function plan(
    id: string,
    opts: {
      streaming?: boolean
      stopReason?: string
      interrupted?: boolean
      tools?: ChatMessage['tools']
      text?: string
    } = {},
  ): ChatMessage {
    return {
      id,
      role: 'assistant',
      text: opts.text ?? '分析完毕。\n\n## 实施计划\n\n1. 改 A\n2. 改 B',
      thinking: '',
      tools: opts.tools ?? [],
      streaming: opts.streaming ?? false,
      stopReason: opts.stopReason,
      interrupted: opts.interrupted,
    }
  }

  it('末尾挂着计划消息 → 待确认', () => {
    expect(findPendingPlanId([user('q1', 0), plan('p1')])).toBe('p1')
  })

  it('计划之后又来了用户消息（已确认 / 已调整）→ 不再是待确认', () => {
    expect(findPendingPlanId([user('q1', 0), plan('p1'), user('q2', 10)])).toBeNull()
  })

  it('普通回答不算计划，即使正文提到「计划」二字', () => {
    const plain: ChatMessage = { ...plan('a1'), text: '我建议按下面的计划推进，但先不动手。' }
    expect(findPendingPlanId([user('q1', 0), plain])).toBeNull()
  })

  it('空消息流返回 null', () => {
    expect(findPendingPlanId([])).toBeNull()
  })

  it('取最后一条计划消息：连续两次计划时以最新的为准', () => {
    expect(findPendingPlanId([plan('p1'), plan('p2')])).toBe('p2')
  })

  it('英文标题同样识别（双语标题清单）', () => {
    const english: ChatMessage = { ...plan('p1'), text: 'Here it is.\n\n## Implementation Plan\n\n1. step' }
    expect(findPendingPlanId([english])).toBe('p1')
  })

  it('流式中标题刚出现 → 不算待确认（等输出完整）', () => {
    expect(findPendingPlanId([user('q1', 0), plan('p1', { streaming: true })])).toBeNull()
  })

  it('会话仍在生成（live）→ 最后一轮不给待确认，历史已确认轮仍保留挂点', () => {
    const messages = [user('q1', 0), plan('p1'), user('q2', 10), plan('p2')]
    expect(findPendingPlanId(messages, { live: true })).toBeNull()
    expect(computePlanCards(messages, { live: true })).toEqual([{ id: 'p1', pending: false }])
  })

  it('失败收尾的半截计划 → 不算待确认', () => {
    expect(findPendingPlanId([user('q1', 0), plan('p1', { stopReason: 'error' })])).toBeNull()
  })

  it('中断 / 截断 / 工具未收尾 → 不算待确认', () => {
    expect(findPendingPlanId([user('q1', 0), plan('p1', { interrupted: true })])).toBeNull()
    expect(findPendingPlanId([user('q1', 0), plan('p1', { stopReason: 'aborted' })])).toBeNull()
    expect(findPendingPlanId([user('q1', 0), plan('p1', { stopReason: 'length' })])).toBeNull()
    expect(findPendingPlanId([user('q1', 0), plan('p1', { stopReason: 'toolUse' })])).toBeNull()
    const runningTool = [{ id: 't1', name: 'read', argsText: '', output: '', status: 'running' as const }]
    expect(findPendingPlanId([user('q1', 0), plan('p1', { tools: runningTool })])).toBeNull()
  })

  it('失败后重试续写：标题在失败半截消息、正文在新消息 → 卡片挂到新消息', () => {
    const failed = plan('m-fail', { stopReason: 'error', text: '分析。\n\n## 实施计划\n\n1. 第一步' })
    const resumed = plan('m-ok', { text: '2. 第二步\n3. 第三步' })
    const messages = [user('q1', 0), failed, resumed]
    expect(findPendingPlanId(messages)).toBe('m-ok')
    expect(computePlanCards(messages)).toEqual([{ id: 'm-ok', pending: true }])
  })

  it('重试后仍然失败 → 整轮不出计划卡片', () => {
    const failed = plan('m-fail', { stopReason: 'error', text: '## 实施计划\n\n1. 第一步' })
    const retryFailed = plan('m-fail-2', { stopReason: 'error', text: '2. 第二步' })
    expect(findPendingPlanId([user('q1', 0), failed, retryFailed])).toBeNull()
    expect(computePlanCards([user('q1', 0), failed, retryFailed])).toEqual([])
  })

  it('历史已确认轮保留徽标挂点（轮末消息），只有最后一轮为待确认', () => {
    const messages = [user('q1', 0), plan('p1'), plan('p1-tail', { text: '补充说明' }), user('q2', 10), plan('p2')]
    expect(computePlanCards(messages)).toEqual([
      { id: 'p1-tail', pending: false },
      { id: 'p2', pending: true },
    ])
    expect(findPendingPlanId(messages)).toBe('p2')
  })
})

describe('平均输出速度', () => {
  it('累计 token ÷ 累计秒数', () => {
    expect(averageTokensPerSecond(2000, 10_000)).toBe(200)
    expect(averageTokensPerSecond(600, 2_000)).toBe(300)
  })

  it('任一输入缺失或非法一律 0（调用方直接拿它做 v-if，不该看到 NaN/Infinity）', () => {
    expect(averageTokensPerSecond(0, 10_000)).toBe(0)
    expect(averageTokensPerSecond(1000, 0)).toBe(0)
    expect(averageTokensPerSecond(-5, 10_000)).toBe(0)
    expect(averageTokensPerSecond(1000, -1)).toBe(0)
    expect(averageTokensPerSecond(Number.NaN, 10_000)).toBe(0)
    expect(averageTokensPerSecond(1000, Number.POSITIVE_INFINITY)).toBe(0)
  })
})
