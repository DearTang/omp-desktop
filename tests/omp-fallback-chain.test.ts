/**
 * 自动降级候选链（纯函数）：
 * - 不可用时间段：单条 / 多条 / 跨午夜 / 边界；
 * - 偏好模式：按选择次数排序并过滤当前与已试过模型；
 * - 自定义模式：按配置顺序，跳过不可用时段与已试过模型。
 */
import { describe, expect, it } from 'vitest'
import {
  fallbackCandidates,
  isModelUnavailableNow,
  isTimeInWindow,
  rankFallbackCandidates,
} from '@/services/omp/fallback-chain'

/** 本地时区的某个时刻（避免 UTC 偏移让时段断言随机器时区漂移） */
function at(hours: number, minutes = 0): Date {
  return new Date(2026, 0, 1, hours, minutes)
}

describe('不可用时间段', () => {
  it('普通区间左闭右开', () => {
    expect(isTimeInWindow(at(9, 0), { start: '09:00', end: '18:00' })).toBe(true)
    expect(isTimeInWindow(at(17, 59), { start: '09:00', end: '18:00' })).toBe(true)
    expect(isTimeInWindow(at(18, 0), { start: '09:00', end: '18:00' })).toBe(false)
    expect(isTimeInWindow(at(8, 59), { start: '09:00', end: '18:00' })).toBe(false)
  })

  it('起点晚于终点表示跨午夜', () => {
    expect(isTimeInWindow(at(23, 30), { start: '23:00', end: '02:00' })).toBe(true)
    expect(isTimeInWindow(at(0, 30), { start: '23:00', end: '02:00' })).toBe(true)
    expect(isTimeInWindow(at(2, 0), { start: '23:00', end: '02:00' })).toBe(false)
    expect(isTimeInWindow(at(12, 0), { start: '23:00', end: '02:00' })).toBe(false)
  })

  it('起止相同或格式非法一律不命中', () => {
    expect(isTimeInWindow(at(10, 0), { start: '10:00', end: '10:00' })).toBe(false)
    expect(isTimeInWindow(at(10, 0), { start: '25:00', end: '26:00' })).toBe(false)
    expect(isTimeInWindow(at(10, 0), { start: '', end: '12:00' })).toBe(false)
  })

  it('多条时间段任一条命中即不可用', () => {
    const entry = {
      selector: 'p/a',
      windows: [
        { start: '09:00', end: '10:00' },
        { start: '14:00', end: '15:00' },
      ],
    }
    expect(isModelUnavailableNow(entry, at(9, 30))).toBe(true)
    expect(isModelUnavailableNow(entry, at(14, 30))).toBe(true)
    expect(isModelUnavailableNow(entry, at(12, 0))).toBe(false)
  })
})

describe('偏好模式候选链', () => {
  const available = [
    { id: 'a', provider: 'p' },
    { id: 'b', provider: 'p' },
    { id: 'c', provider: 'q' },
  ]

  it('按选择次数降序，过滤当前与已试过模型', () => {
    const stats = {
      'p/a': { count: 9, lastAt: 1 },
      'p/b': { count: 5, lastAt: 1 },
      'q/c': { count: 1, lastAt: 1 },
    }
    expect(rankFallbackCandidates(stats, available, 'p/a')).toEqual(['p/b', 'q/c'])
    expect(rankFallbackCandidates(stats, available, 'p/a', ['p/b'])).toEqual(['q/c'])
  })

  it('偏好里不存在或已被过滤的模型自然跳过', () => {
    const stats = {
      'gone/x': { count: 99, lastAt: 1 },
      'p/b': { count: 2, lastAt: 1 },
    }
    expect(rankFallbackCandidates(stats, available, 'p/a')).toEqual(['p/b'])
  })
})

describe('自定义模式候选链', () => {
  const available = [
    { id: 'a', provider: 'p' },
    { id: 'b', provider: 'p' },
    { id: 'c', provider: 'p' },
  ]

  it('按配置顺序返回，不受常用偏好影响', () => {
    const candidates = fallbackCandidates({
      mode: 'custom',
      chain: [
        { selector: 'p/c', windows: [] },
        { selector: 'p/b', windows: [] },
      ],
      stats: { 'p/b': { count: 99, lastAt: 1 } },
      available,
      current: 'p/a',
      now: at(12),
    })
    expect(candidates).toEqual(['p/c', 'p/b'])
  })

  it('跳过当前模型、已试过模型与不可用时间段内的模型', () => {
    const candidates = fallbackCandidates({
      mode: 'custom',
      chain: [
        { selector: 'p/a', windows: [] },
        { selector: 'p/b', windows: [{ start: '09:00', end: '18:00' }] },
        { selector: 'p/c', windows: [] },
      ],
      available,
      current: 'p/a',
      tried: [],
      now: at(10),
    })
    expect(candidates).toEqual(['p/c'])
  })

  it('已试过的模型即使不在时段内也跳过', () => {
    const candidates = fallbackCandidates({
      mode: 'custom',
      chain: [
        { selector: 'p/b', windows: [] },
        { selector: 'p/c', windows: [] },
      ],
      available,
      current: 'p/a',
      tried: ['p/b'],
      now: at(10),
    })
    expect(candidates).toEqual(['p/c'])
  })

  it('空链或全部被跳过时返回空数组', () => {
    expect(
      fallbackCandidates({ mode: 'custom', chain: [], available, current: 'p/a', now: at(10) }),
    ).toEqual([])
    expect(
      fallbackCandidates({
        mode: 'custom',
        chain: [{ selector: 'p/b', windows: [{ start: '00:00', end: '23:59' }] }],
        available,
        current: 'p/a',
        now: at(10),
      }),
    ).toEqual([])
  })
})
