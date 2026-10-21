/**
 * cron 工具的行为锁定（5 字段子集 + Vixie 语义 + 下次触发计算）。
 *
 * 用本地时间固定时刻断言，避免跨时区漂移：全部构造显式年月日时分。
 */
import { describe, expect, it } from 'vitest'
import { cronDescribeKey, cronMatches, nextCronRun, parseCron } from '@/services/omp/cron'

function at(y: number, mo: number, d: number, h: number, mi: number): Date {
  return new Date(y, mo - 1, d, h, mi, 0, 0)
}

describe('parseCron', () => {
  it('标准 5 字段解析出各域值集', () => {
    const fields = parseCron('30 9 * * 1-5')
    expect(fields).not.toBeNull()
    expect(fields!.minute).toEqual([30])
    expect(fields!.hour).toEqual([9])
    expect(fields!.dayOfMonth).toEqual(Array.from({ length: 31 }, (_, i) => i + 1))
    expect(fields!.month).toEqual(Array.from({ length: 12 }, (_, i) => i + 1))
    expect(fields!.dayOfWeek).toEqual([1, 2, 3, 4, 5])
  })

  it('支持 */n、a-b/n、逗号并集', () => {
    expect(parseCron('*/15 * * * *')!.minute).toEqual([0, 15, 30, 45])
    expect(parseCron('10-30/10 * * * *')!.minute).toEqual([10, 20, 30])
    expect(parseCron('0,30 8,18 * * *')!.hour).toEqual([8, 18])
  })

  it('周字段 7 归一成 0（周日）', () => {
    expect(parseCron('0 0 * * 7')!.dayOfWeek).toEqual([0])
  })

  it('非法输入返回 null：字段数、越界、空段、step≤0', () => {
    expect(parseCron('* * * *')).toBeNull()
    expect(parseCron('60 * * * *')).toBeNull()
    expect(parseCron('* 24 * * *')).toBeNull()
    expect(parseCron('0 0 0 * *')).toBeNull()
    expect(parseCron('0 0 32 * *')).toBeNull()
    expect(parseCron('0 0 1 13 *')).toBeNull()
    expect(parseCron('*/0 * * * *')).toBeNull()
    expect(parseCron(',, * * * *')).toBeNull()
    expect(parseCron('5-1 * * * *')).toBeNull()
    expect(parseCron('')).toBeNull()
  })
})

describe('cronMatches（Vixie 日/周语义）', () => {
  it('日与周任一为 * 取与：每天 9:30', () => {
    const fields = parseCron('30 9 * * *')!
    expect(cronMatches(fields, at(2026, 10, 18, 9, 30))).toBe(true)
    expect(cronMatches(fields, at(2026, 10, 18, 9, 31))).toBe(false)
    expect(cronMatches(fields, at(2026, 10, 18, 10, 30))).toBe(false)
  })

  it('日与周都受限取或：13 号或周五（经典坑）', () => {
    const fields = parseCron('0 0 13 * 5')!
    // 2026-11-13 是周五：两者都中
    expect(cronMatches(fields, at(2026, 11, 13, 0, 0))).toBe(true)
    // 2026-10-13 是周二：仅日中
    expect(cronMatches(fields, at(2026, 10, 13, 0, 0))).toBe(true)
    // 2026-10-16 是周五：仅周中
    expect(cronMatches(fields, at(2026, 10, 16, 0, 0))).toBe(true)
    // 2026-10-14 周三：都不中
    expect(cronMatches(fields, at(2026, 10, 14, 0, 0))).toBe(false)
  })

  it('月受限：只在该月命中', () => {
    const fields = parseCron('0 12 * 2 *')!
    expect(cronMatches(fields, at(2027, 2, 10, 12, 0))).toBe(true)
    expect(cronMatches(fields, at(2027, 3, 10, 12, 0))).toBe(false)
  })
})

describe('nextCronRun', () => {
  it('跨日跨月推进：10-31 每天 9:00 的下一次是 11-01 9:00', () => {
    const fields = parseCron('0 9 * * *')!
    const next = nextCronRun(fields, at(2026, 10, 31, 23, 0))
    expect(next?.getFullYear()).toBe(2026)
    expect(next?.getMonth()).toBe(10) // 11 月（0 起）
    expect(next?.getDate()).toBe(1)
    expect(next?.getHours()).toBe(9)
  })

  it('from 恰在触发点上不算（严格大于，分钟粒度）', () => {
    const fields = parseCron('30 9 * * *')!
    const next = nextCronRun(fields, at(2026, 10, 18, 9, 30))
    expect(next?.getDate()).toBe(19)
  })

  it('每 15 分钟连续推进不丢点', () => {
    const fields = parseCron('*/15 * * * *')!
    const first = nextCronRun(fields, at(2026, 10, 18, 9, 1))
    expect(first?.getMinutes()).toBe(15)
    const second = nextCronRun(fields, first!)
    expect(second?.getHours()).toBe(9)
    expect(second?.getMinutes()).toBe(30)
  })

  it('2/29 组合在闰年找到、平年跳到下个闰年', () => {
    const fields = parseCron('0 0 29 2 *')!
    const next = nextCronRun(fields, at(2026, 10, 18, 0, 0))
    expect(next?.getFullYear()).toBe(2028)
    expect(next?.getMonth()).toBe(1)
    expect(next?.getDate()).toBe(29)
  })

  it('月末 31 号在 30 天的月份正确跳过', () => {
    const fields = parseCron('0 0 31 * *')!
    const next = nextCronRun(fields, at(2026, 4, 1, 0, 0))
    expect(next?.getMonth()).toBe(4) // 5 月 31 日
    expect(next?.getDate()).toBe(31)
  })
})

describe('cronDescribeKey', () => {
  it('常用形态映射到对应文案键', () => {
    expect(cronDescribeKey(parseCron('30 9 * * *')!, '30 9 * * *').key).toBe('omp.cronDescDaily')
    expect(cronDescribeKey(parseCron('0 9 * * 1-5')!, '0 9 * * 1-5').key).toBe('omp.cronDescWeekdays')
    expect(cronDescribeKey(parseCron('0 9 * * 3')!, '0 9 * * 3').key).toBe('omp.cronDescWeekly')
    expect(cronDescribeKey(parseCron('0 9 15 * *')!, '0 9 15 * *').key).toBe('omp.cronDescMonthly')
    expect(cronDescribeKey(parseCron('5 * * * *')!, '5 * * * *').key).toBe('omp.cronDescHourly')
    expect(cronDescribeKey(parseCron('*/20 * * * *')!, '*/20 * * * *').key).toBe('omp.cronDescEveryN')
  })

  it('识别不了的形态回落自定义并带原表达式', () => {
    const described = cronDescribeKey(parseCron('0 9 13 * 5')!, '0 9 13 * 5')
    expect(described.key).toBe('omp.cronDescCustom')
    expect(described.params?.expr).toBe('0 9 13 * 5')
  })
})
