import { describe, it, expect } from 'vitest'
import {
  formatDate,
  formatDateTime,
  formatPercent,
  formatNumber,
  formatMoney,
  formatTokenCount,
  formatFileSize,
  formatRelativeTime,
  formatCost,
  lastNDaysRange,
} from '@/utils/format'

describe('formatDate / formatDateTime', () => {
  it('本地时区格式化', () => {
    const d = new Date(2026, 8, 10, 14, 5, 9) // 2026-09-10 14:05:09 本地
    expect(formatDate(d)).toBe('2026-09-10')
    expect(formatDateTime(d)).toBe('2026-09-10 14:05:09')
  })

  it('空值返回空串', () => {
    expect(formatDate(null)).toBe('')
    expect(formatDate(undefined)).toBe('')
    expect(formatDateTime('')).toBe('')
  })

  it('非法日期返回空串', () => {
    expect(formatDate('not-a-date')).toBe('')
  })
})

describe('lastNDaysRange', () => {
  it('返回 [N天前, 今天]', () => {
    const [start, end] = lastNDaysRange(6)
    const today = formatDate(new Date())
    expect(end).toBe(today)
    const startD = new Date()
    startD.setDate(startD.getDate() - 6)
    expect(start).toBe(formatDate(startD))
  })
})

describe('formatCost / formatPercent', () => {
  it('耗时格式化', () => {
    expect(formatCost(12.34)).toBe('12.3s')
    expect(formatCost(90)).toBe('1.5min')
    expect(formatCost(null)).toBe('-')
  })

  it('百分比格式化', () => {
    expect(formatPercent(0.1234)).toBe('12.34%')
    expect(formatPercent(null)).toBe('-')
  })
})

describe('formatNumber / formatMoney', () => {
  it('千分位', () => {
    expect(formatNumber(1234567.8)).toBe('1,234,567.8')
    expect(formatNumber('1234567.89', 1)).toBe('1,234,567.9')
    expect(formatNumber(null)).toBe('-')
    expect(formatNumber('abc')).toBe('-')
  })

  it('金额', () => {
    expect(formatMoney(1234567.8, { prefix: '¥' })).toBe('¥1,234,567.80')
    expect(formatMoney(null)).toBe('-')
  })
})

describe('formatTokenCount', () => {
  it('不足千不收缩', () => {
    expect(formatTokenCount(0)).toBe('0')
    expect(formatTokenCount(679)).toBe('679')
    expect(formatTokenCount(999)).toBe('999')
  })

  it('K/M/B 上收，≥100 不带小数', () => {
    expect(formatTokenCount(1234)).toBe('1.2K')
    expect(formatTokenCount(12345)).toBe('12.3K')
    expect(formatTokenCount(131072)).toBe('131K')
    expect(formatTokenCount(1_000_000)).toBe('1M')
    expect(formatTokenCount(2_473_240)).toBe('2.5M')
    expect(formatTokenCount(2_500_000_000)).toBe('2.5B')
  })

  it('整值不带 .0，负数与空值', () => {
    expect(formatTokenCount(3_000)).toBe('3K')
    expect(formatTokenCount(-12_345)).toBe('-12.3K')
    expect(formatTokenCount(null)).toBe('-')
    expect(formatTokenCount(undefined)).toBe('-')
  })

  it('进位时不出现比原值更大的 "1000K"', () => {
    // toFixed(0) 会把 999.6 进位成 "1000"，显示值反而比真实 token 数大
    expect(formatTokenCount(999_600)).toBe('1M')
    expect(formatTokenCount(999_400)).toBe('999K')
    expect(formatTokenCount(999_950_000)).toBe('1B')
    expect(formatTokenCount(999_050_000)).toBe('999M')
    expect(formatTokenCount(-999_600)).toBe('-1M')
  })
})

describe('formatFileSize', () => {
  it('单位换算', () => {
    expect(formatFileSize(500)).toBe('500 B')
    expect(formatFileSize(1536)).toBe('1.5 KB')
    expect(formatFileSize(1024 * 1024 * 1.5)).toBe('1.5 MB')
    expect(formatFileSize(null)).toBe('-')
  })
})

describe('formatRelativeTime', () => {
  it('过去时间', () => {
    const now = Date.now()
    expect(formatRelativeTime(new Date(now - 30 * 1000))).toBe('刚刚')
    expect(formatRelativeTime(new Date(now - 3 * 60 * 1000))).toBe('3 分钟前')
    expect(formatRelativeTime(new Date(now - 2 * 3600 * 1000))).toBe('2 小时前')
  })

  it('未来时间', () => {
    const now = Date.now()
    expect(formatRelativeTime(new Date(now + 5 * 60 * 1000))).toBe('5 分钟后')
  })

  it('空值', () => {
    expect(formatRelativeTime(null)).toBe('-')
  })
})
