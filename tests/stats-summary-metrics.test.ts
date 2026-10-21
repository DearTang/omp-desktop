/**
 * 会话用量汇总口径（stats-summary）——项目会话统计弹窗与上下文面板共用。
 *
 * 两处展示同一批指标，若各自算一遍必然漂移：同一个概念在弹窗与面板显示不同数字，
 * 用户没法互相印证。这里守住三条：
 *   1. 缓存命中率的分母口径（读缓存 + 未命中输入），且分母为 0 时必须返回 null
 *      而不是 0 —— 「没统计到」与「真的是 0%」在界面上必须能区分开；
 *   2. 总量优先用上游上报值，缺失才按四分类求和；
 *   3. 空集形状固定，避免两处渲染出不同结构。
 */
import { describe, expect, it } from 'vitest'
import { cacheHitRateOf, emptySummary, totalOf } from '@/views/workbench/components/stats-summary'

const tokens = (input: number, output: number, cacheRead: number, cacheWrite: number) => ({
  input,
  output,
  cacheRead,
  cacheWrite,
})

describe('缓存命中率口径', () => {
  it('读缓存占「读缓存 + 未命中输入」之比', () => {
    // 90 缓存读 / (90 缓存读 + 10 未命中输入) = 90%
    expect(cacheHitRateOf(tokens(10, 5, 90, 0))).toBeCloseTo(90, 5)
    expect(cacheHitRateOf(tokens(0, 0, 100, 0))).toBeCloseTo(100, 5)
    // 一个缓存读都没有 → 0%（此时分母 > 0，0% 是真值）
    expect(cacheHitRateOf(tokens(100, 5, 0, 0))).toBeCloseTo(0, 5)
  })

  it('分母为 0 时返回 null，不谎报成 0%', () => {
    // 全零 = 还没有任何用量，与「有 1000 input、0 缓存读」是两回事，
    // 界面要能区分「没数据」和「真的是 0%」
    expect(cacheHitRateOf(tokens(0, 0, 0, 0))).toBeNull()
    // output 不进分母：只有 output 时同样无命中率可言
    expect(cacheHitRateOf(tokens(0, 500, 0, 0))).toBeNull()
  })
})

describe('总量口径', () => {
  it('优先用上游上报的 total', () => {
    expect(totalOf(tokens(10, 20, 30, 40), 999)).toBe(999)
  })

  it('上报值缺失或非正时按四分类求和', () => {
    expect(totalOf(tokens(10, 20, 30, 40))).toBe(100)
    expect(totalOf(tokens(10, 20, 30, 40), 0)).toBe(100)
    expect(totalOf(tokens(0, 0, 0, 0))).toBe(0)
  })
})

describe('空指标集', () => {
  it('形状固定，且「无数据」用 null 而非 0 表示', () => {
    const empty = emptySummary()
    expect(Object.keys(empty).sort()).toEqual(
      ['cacheHitRate', 'cost', 'durationMs', 'sessions', 'total', 'turns'].sort(),
    )
    expect(empty.cacheHitRate).toBeNull()
    expect(empty.cost).toBeNull()
    expect(empty.total).toBe(0)
  })
})