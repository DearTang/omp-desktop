/**
 * 自动降级候选链（纯函数）：
 * - 不可用时间段：单条 / 多条 / 跨午夜 / 边界；
 * - 偏好模式：按选择次数排序并过滤当前与已试过模型；
 * - 自定义模式：按配置顺序，跳过不可用时段与已试过模型。
 */
import { describe, expect, it } from 'vitest'
import {
  expandWeekdayRange,
  fallbackCandidates,
  isModelUnavailableNow,
  isTimeInWindow,
  rankFallbackCandidates,
} from '@/services/omp/fallback-chain'

/** 本地时区的某个时刻（避免 UTC 偏移让时段断言随机器时区漂移） */
function at(hours: number, minutes = 0): Date {
  return new Date(2026, 0, 1, hours, minutes)
}

/** 指定星期的某时刻（2026-01-04 是周日，加 day 偏移即得对应星期） */
function atWeekday(day: number, hours: number, minutes = 0): Date {
  return new Date(2026, 0, 4 + day, hours, minutes)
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

  it('days 限定命中的星期，缺省按每天', () => {
    const weekdays = { start: '09:00', end: '18:00', days: [1, 2, 3, 4, 5] }
    expect(isTimeInWindow(atWeekday(1, 10), weekdays)).toBe(true)
    expect(isTimeInWindow(atWeekday(5, 17, 59), weekdays)).toBe(true)
    expect(isTimeInWindow(atWeekday(6, 10), weekdays)).toBe(false)
    expect(isTimeInWindow(atWeekday(0, 10), weekdays)).toBe(false)
    expect(isTimeInWindow(atWeekday(6, 10), { start: '09:00', end: '18:00' })).toBe(true)
  })

  it('跨周区间（周五到周一）按展开集合判定', () => {
    const days = expandWeekdayRange(5, 1)
    expect(days).toEqual([5, 6, 0, 1])
    const window = { start: '09:00', end: '18:00', days: days ?? [] }
    expect(isTimeInWindow(atWeekday(5, 10), window)).toBe(true)
    expect(isTimeInWindow(atWeekday(0, 10), window)).toBe(true)
    expect(isTimeInWindow(atWeekday(1, 10), window)).toBe(true)
    expect(isTimeInWindow(atWeekday(3, 10), window)).toBe(false)
  })

  it('跨午夜窗口的星期按起始日判定', () => {
    const sundayNight = { start: '22:00', end: '02:00', days: [0] }
    expect(isTimeInWindow(atWeekday(0, 23, 30), sundayNight)).toBe(true)
    // 周一 01:00 是周日那条窗口的延续
    expect(isTimeInWindow(atWeekday(1, 1), sundayNight)).toBe(true)
    expect(isTimeInWindow(atWeekday(1, 23, 30), sundayNight)).toBe(false)
    expect(isTimeInWindow(atWeekday(0, 12, 0), sundayNight)).toBe(false)
  })

  it('expandWeekdayRange：单日、整周与非法输入', () => {
    expect(expandWeekdayRange(3, 3)).toEqual([3])
    expect(expandWeekdayRange(0, 6)).toEqual([0, 1, 2, 3, 4, 5, 6])
    expect(expandWeekdayRange(6, 0)).toEqual([6, 0])
    expect(expandWeekdayRange(-1, 3)).toBeNull()
    expect(expandWeekdayRange(2, 7)).toBeNull()
    expect(expandWeekdayRange(1.5, 3)).toBeNull()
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
