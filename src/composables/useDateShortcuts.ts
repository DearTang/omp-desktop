import { useLocale } from './useLocale'

/**
 * 日期快捷选项组合式函数。
 *
 * 包含：今天、昨天、近1周、本周、本月、上月、近3月、近1年。
 * 全部本地时区计算，返回 [start, end]。
 */

function dayRange(offsetDays: number, spanDays = 1): [Date, Date] {
  const start = new Date()
  start.setDate(start.getDate() - offsetDays)
  start.setHours(0, 0, 0, 0)
  const end = new Date(start)
  end.setDate(end.getDate() + spanDays - 1)
  end.setHours(23, 59, 59, 999)
  return [start, end]
}

function monthRange(yearOffset: number, monthOffset: number): [Date, Date] {
  const start = new Date()
  start.setFullYear(start.getFullYear() + yearOffset, start.getMonth() + monthOffset, 1)
  start.setHours(0, 0, 0, 0)
  const end = new Date(start.getFullYear(), start.getMonth() + 1, 0, 23, 59, 59, 999)
  return [start, end]
}

export function useDateShortcuts() {
  const { t } = useLocale()
  return [
    { text: t('shortcut.today'), value: dayRange(0) },
    { text: t('shortcut.yesterday'), value: dayRange(1) },
    {
      text: t('shortcut.last7'),
      value: (() => {
        const end = new Date()
        const start = new Date()
        start.setDate(start.getDate() - 7)
        return [start, end]
      })(),
    },
    {
      text: t('shortcut.thisWeek'),
      value: (() => {
        const now = new Date()
        const start = new Date(now)
        start.setDate(now.getDate() - ((now.getDay() + 6) % 7)) // 周一为一周开始
        start.setHours(0, 0, 0, 0)
        return [start, now]
      })(),
    },
    { text: t('shortcut.thisMonth'), value: monthRange(0, 0) },
    { text: t('shortcut.lastMonth'), value: monthRange(0, -1) },
    {
      text: t('shortcut.last3Months'),
      value: (() => {
        const end = new Date()
        const start = new Date()
        start.setMonth(start.getMonth() - 3)
        return [start, end]
      })(),
    },
    {
      text: t('shortcut.lastYear'),
      value: (() => {
        const end = new Date()
        const start = new Date()
        start.setFullYear(start.getFullYear() - 1)
        return [start, end]
      })(),
    },
  ]
}
