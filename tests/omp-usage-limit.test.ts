/**
 * v1.32 批次单测：用量限制解析、快照新字段归并、get_tree 消息节点形状。
 *
 * 契约来源：真实 omp 18.8.6 探针取证（get_state 顶层字段、get_tree 含 user+assistant
 * 消息节点），与 tests/omp-transcript.test.ts 的树用例互补——这里只补新字段与解析。
 */
import { describe, expect, it } from 'vitest'
import { applySnapshot, createTranscriptState, parseUsageLimit } from '@/services/omp/transcript'
import type { RawFrame } from '@/api/omp/types'

describe('parseUsageLimit（omp UsageLimitState）', () => {
  it('wrap_up：带重置时间与宽限标记', () => {
    const parsed = parseUsageLimit({ stage: 'wrap_up', resetsAtSec: 1770000000, extraUsage: true })
    expect(parsed).toEqual({ stage: 'wrap_up', resetsAtSec: 1770000000, extraUsage: true })
  })

  it('wrap_up：resetsAtSec 缺席/非法时为 undefined（不伪造重置时间）', () => {
    expect(parseUsageLimit({ stage: 'wrap_up', extraUsage: false })?.resetsAtSec).toBeUndefined()
    expect(parseUsageLimit({ stage: 'wrap_up', resetsAtSec: -5 })?.resetsAtSec).toBeUndefined()
  })

  it('low_priority：无有效重置时间时返回 null（重置时间是该阶段的必要信息）', () => {
    expect(parseUsageLimit({ stage: 'low_priority', resetsAtSec: 1770000000 })).toEqual({
      stage: 'low_priority',
      resetsAtSec: 1770000000,
      allowanceLeftPercent: undefined,
    })
    expect(parseUsageLimit({ stage: 'low_priority' })).toBeNull()
    expect(parseUsageLimit({ stage: 'low_priority', resetsAtSec: 0 })).toBeNull()
  })

  it('allowanceLeftPercent 越界（>100 / 负数）归为 undefined', () => {
    const over = parseUsageLimit({ stage: 'low_priority', resetsAtSec: 10, allowanceLeftPercent: 150 })
    const negative = parseUsageLimit({ stage: 'low_priority', resetsAtSec: 10, allowanceLeftPercent: -3 })
    if (over?.stage !== 'low_priority' || negative?.stage !== 'low_priority') {
      throw new Error('low_priority 阶段应被解析为 low_priority')
    }
    expect(over.allowanceLeftPercent).toBeUndefined()
    expect(negative.allowanceLeftPercent).toBeUndefined()
  })

  it('未知 stage / 非对象输入返回 null（不误报限流）', () => {
    expect(parseUsageLimit({ stage: 'mystery' })).toBeNull()
    expect(parseUsageLimit(null)).toBeNull()
    expect(parseUsageLimit('low_priority')).toBeNull()
  })
})

describe('快照归并：usageLimit / slowMode（get_state 新字段）', () => {
  it('usageLimit 字段存在才更新；null 表示不在限流', () => {
    const state = createTranscriptState()
    applySnapshot(state, { usageLimit: { stage: 'wrap_up', resetsAtSec: 1770000000, extraUsage: false } })
    expect(state.status.usageLimit?.stage).toBe('wrap_up')
    // 显式 null = 退出限流
    applySnapshot(state, { usageLimit: null })
    expect(state.status.usageLimit).toBeNull()
  })

  it('快照不带 usageLimit 键 = 当前无限制（omp 用省略键表达已退出限流）', () => {
    const state = createTranscriptState()
    applySnapshot(state, { usageLimit: { stage: 'wrap_up', resetsAtSec: 1, extraUsage: false } })
    expect(state.status.usageLimit?.stage).toBe('wrap_up')
    // 实测：omp 的 getUsageLimitState() 在不在限流时返回 undefined，JSON.stringify 会丢掉
    // 该键（真实 get_state 响应里根本没有 usageLimit 键）。所以键缺失必须当作「无限制」，
    // 否则限额重置后芯片会一直挂着，持续误报「我还在限流」。
    applySnapshot(state, { sessionId: 's1', messageCount: 3 })
    expect(state.status.usageLimit).toBeNull()
  })

  it('slowModeSupported / slowModeEnabled 独立归并', () => {
    const state = createTranscriptState()
    applySnapshot(state, { slowModeSupported: true, slowModeEnabled: false })
    expect(state.status.slowModeSupported).toBe(true)
    expect(state.status.slowModeEnabled).toBe(false)
    applySnapshot(state, { slowModeSupported: true, slowModeEnabled: true })
    expect(state.status.slowModeSupported).toBe(true)
    expect(state.status.slowModeEnabled).toBe(true)
  })

  it('slowMode 字段缺失 = 当前模型不支持（键缺失即非 anthropic / 无 flex 层）', () => {
    const state = createTranscriptState()
    applySnapshot(state, { slowModeSupported: true, slowModeEnabled: true, slowModeScope: 'global' })
    // 切到不支持的模型后 omp 不再下发这三个键，必须清掉，否则开关会挂在不支持的模型上
    applySnapshot(state, { model: 'x/y' })
    expect(state.status.slowModeSupported).toBe(false)
    expect(state.status.slowModeEnabled).toBe(false)
    expect(state.status.slowModeScope).toBe('')
  })
})
