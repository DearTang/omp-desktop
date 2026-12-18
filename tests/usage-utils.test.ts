import { describe, expect, it } from 'vitest'
import type { UsageBucket } from '@/api/omp/types'
import {
  OTHER_KEY,
  cacheHitRate,
  dailyModelSeries,
  dailyTotals,
  dayKeysBetween,
  durationParts,
  emptyUsageTokens,
  filterByRange,
  foldPivotRows,
  modelShortName,
  parseDayKey,
  peakDayTotal,
  pivot,
  projectLabel,
  quickRange,
  streaksOf,
  sumBuckets,
  toDayKey,
  usageYears,
  weekColumns,
  yearDayKeys,
} from '@/utils/usage'

/** 构造聚合桶：只写关心的字段，其余留 0 */
function bucket(overrides: Partial<UsageBucket> = {}): UsageBucket {
  return {
    date: '2026-09-01',
    model: 'glm-5.1',
    provider: 'zhipu-coding-plan',
    project: 'F:\\proj\\alpha',
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    reasoning: 0,
    total: 0,
    cost: 0,
    messages: 0,
    ...overrides,
  }
}

/** 距今 n 天的本地日期（取正午避免夏令时边界） */
function daysAgo(n: number): string {
  const date = new Date()
  date.setHours(12, 0, 0, 0)
  date.setDate(date.getDate() - n)
  return toDayKey(date)
}

describe('用量统计：日期区间', () => {
  it('yearDayKeys 覆盖整年（含闰年 2 月 29 日）', () => {
    expect(yearDayKeys(2024)).toHaveLength(366)
    expect(yearDayKeys(2024)[0]).toBe('2024-01-01')
    expect(yearDayKeys(2024).at(-1)).toBe('2024-12-31')
    expect(yearDayKeys(2025)).toHaveLength(365)
  })

  it('weekColumns 按周一起算补齐两侧整周', () => {
    // 2026-01-01 是周四：前面补 3 天，年末 12-31 是周四：后面补 3 天
    expect(weekColumns('2026-01-01', '2026-12-31')).toBe(53)
    // 2024 闰年 366 天，1-1 周一、12-31 周二 → 53 周
    expect(weekColumns('2024-01-01', '2024-12-31')).toBe(53)
    // 一整周
    expect(weekColumns('2026-01-05', '2026-01-11')).toBe(1)
    expect(weekColumns('2026-01-11', '2026-01-05')).toBe(0)
    expect(weekColumns('bad', '2026-01-05')).toBe(0)
  })

  it('dayKeysBetween 生成闭区间日期序列', () => {
    expect(dayKeysBetween('2026-09-01', '2026-09-04')).toEqual([
      '2026-09-01',
      '2026-09-02',
      '2026-09-03',
      '2026-09-04',
    ])
    expect(dayKeysBetween('2026-09-04', '2026-09-01')).toEqual([])
    expect(dayKeysBetween('bad', '2026-09-04')).toEqual([])
  })

  it('跨月边界连续推进', () => {
    expect(dayKeysBetween('2026-02-27', '2026-03-02')).toEqual([
      '2026-02-27',
      '2026-02-28',
      '2026-03-01',
      '2026-03-02',
    ])
  })

  it('quickRange 覆盖近 N 天 / 本月 / 全部', () => {
    const [start1, end1] = quickRange('1')
    expect(start1).toBe(end1)

    const [start7, end7] = quickRange('7')
    expect(dayKeysBetween(start7, end7)).toHaveLength(7)

    const [start30, end30] = quickRange('30')
    expect(dayKeysBetween(start30, end30)).toHaveLength(30)

    const [monthStart, monthEnd] = quickRange('month')
    expect(monthStart.endsWith('-01')).toBe(true)
    expect(monthEnd).toBe(quickRange('1')[1])

    expect(quickRange('all')[0]).toBe('')
  })

  it('filterByRange 按日期过滤，from 为空表示不设下界', () => {
    const buckets = [bucket({ date: '2026-09-01' }), bucket({ date: '2026-09-10' }), bucket({ date: '2026-09-20' })]
    expect(filterByRange(buckets, '2026-09-05', '2026-09-15').map((item) => item.date)).toEqual(['2026-09-10'])
    expect(filterByRange(buckets, '', '2026-09-10')).toHaveLength(2)
  })
})

describe('用量统计：多维度透视', () => {
  const buckets = [
    bucket({ model: 'glm-5.1', provider: 'zhipu-coding-plan', project: 'F:\\proj\\a', total: 600, input: 100, output: 500 }),
    bucket({ model: 'glm-5.1', provider: 'zhipu-coding-plan', project: 'F:\\proj\\b', total: 100 }),
    bucket({ model: 'claude-sonnet-4-6', provider: 'anthropic', project: 'F:\\proj\\a', total: 300 }),
  ]

  it('按模型分组并按总量降序，百分比相对区间总量', () => {
    const rows = pivot(buckets, 'model')
    expect(rows.map((row) => row.key)).toEqual(['glm-5.1', 'claude-sonnet-4-6'])
    expect(rows[0].tokens.total).toBe(700)
    expect(rows[0].percent).toBeCloseTo(70, 5)
    expect(rows[1].percent).toBeCloseTo(30, 5)
  })

  /// 同一个模型 id 走两个渠道（智谱 49.9M + zhipu-wu 2M）时，只按模型聚合会把两个渠道的用量
  /// 并成一行，再只能挂到其中一个渠道名下——另一个渠道的用量看起来凭空消失
  it('modelProvider 维度：同一模型走两个渠道时各成一行并带上渠道', () => {
    const rows = pivot(
      [
        bucket({ model: 'glm-5.4', provider: 'zhipu-coding-plan', total: 499 }),
        bucket({ model: 'glm-5.4', provider: 'zhipu-wu', total: 1 }),
      ],
      'modelProvider',
    )
    expect(rows.map((row) => [row.key, row.provider, row.tokens.total])).toEqual([
      ['glm-5.4', 'zhipu-coding-plan', 499],
      ['glm-5.4', 'zhipu-wu', 1],
    ])
    expect(rows[0].percent).toBeCloseTo(99.8, 5)
    // 其余维度不带渠道
    expect(pivot(buckets, 'model').every((row) => row.provider === '')).toBe(true)
  })

  it('按供应商分组走展示名映射', () => {
    const rows = pivot(buckets, 'provider')
    expect(rows[0].key).toBe('zhipu-coding-plan')
    expect(rows[0].label).toBe('智谱 GLM Coding Plan')
    expect(rows[1].label).toBe('Anthropic Claude')
  })

  /// 自建供应商没有内置预设名（如 `minimax-wu`），原样显示 id 时用户认不出
  /// 那是哪一家。外部别名表（models.yml 的 alias）要能覆盖展示名，
  /// 且只覆盖它知道的——没命中的照常走内置映射。
  it('外部别名表覆盖供应商展示名，未命中的照常走内置映射', () => {
    const rows = pivot(
      [bucket({ provider: 'minimax-wu', total: 100 }), bucket({ provider: 'anthropic', total: 50 })],
      'provider',
      '未知供应商',
      { 'minimax-wu': 'minimax-code-wu' },
    )
    expect(rows[0].key).toBe('minimax-wu')
    expect(rows[0].label).toBe('minimax-code-wu')
    expect(rows[1].label).toBe('Anthropic Claude')
  })

  it('按项目分组：label 取目录名，hint 保留完整路径', () => {
    const rows = pivot(buckets, 'project')
    expect(rows[0].key).toBe('F:\\proj\\a')
    expect(rows[0].label).toBe('a')
    expect(rows[0].hint).toBe('F:\\proj\\a')
  })

  it('未知维度值落到 unknownLabel 并单独成组', () => {
    const rows = pivot([...buckets, bucket({ model: 'unknown', total: 50 })], 'model', '未知模型')
    const unknown = rows.find((row) => row.key === '')
    expect(unknown?.label).toBe('未知模型')
    expect(unknown?.tokens.total).toBe(50)
  })

  it('foldPivotRows 把尾部小项折叠为「其他」且总量守恒', () => {
    const rows = pivot(
      [
        bucket({ model: 'm1', total: 100 }),
        bucket({ model: 'm2', total: 80 }),
        bucket({ model: 'm3', total: 60 }),
        bucket({ model: 'm4', total: 40 }),
        bucket({ model: 'm5', total: 20 }),
      ],
      'model',
    )
    const folded = foldPivotRows(rows, 3, '其他')
    expect(folded).toHaveLength(4)
    expect(folded[3].key).toBe(OTHER_KEY)
    expect(folded[3].label).toBe('其他')
    expect(folded[3].tokens.total).toBe(60)
    expect(folded.reduce((sum, row) => sum + row.tokens.total, 0)).toBe(300)
    // 明细行数不超过 limit 时不折叠
    expect(foldPivotRows(rows.slice(0, 3), 3, '其他')).toHaveLength(3)
  })

  it('sumBuckets 累加各分量', () => {
    const totals = sumBuckets([
      bucket({ input: 10, output: 20, cacheRead: 30, cacheWrite: 40, reasoning: 5, total: 100, cost: 0.5, messages: 2 }),
      bucket({ input: 1, output: 2, cacheRead: 3, cacheWrite: 4, reasoning: 1, total: 10, cost: 0.25, messages: 1 }),
    ])
    expect(totals).toMatchObject({ input: 11, output: 22, cacheRead: 33, cacheWrite: 44, reasoning: 6, total: 110, messages: 3 })
    expect(totals.cost).toBeCloseTo(0.75, 6)
  })
})

describe('用量统计：每日矩阵与热力图序列', () => {
  const dates = ['2026-09-01', '2026-09-02', '2026-09-03']

  it('dailyTotals 缺失日期补 0', () => {
    const buckets = [bucket({ date: '2026-09-02', total: 42 }), bucket({ date: '2026-09-02', total: 8 })]
    expect(dailyTotals(buckets, dates)).toEqual([0, 50, 0])
  })

  it('dailyModelSeries 按总量降序，超出 limit 合并为其他', () => {
    const buckets = [
      bucket({ date: '2026-09-01', model: 'a', total: 10 }),
      bucket({ date: '2026-09-02', model: 'a', total: 10 }),
      bucket({ date: '2026-09-01', model: 'b', total: 5 }),
      bucket({ date: '2026-09-03', model: 'c', total: 1 }),
    ]
    const { models, series } = dailyModelSeries(buckets, dates, 2)
    expect(models).toEqual(['a', 'b', OTHER_KEY])
    expect(series[0].data).toEqual([10, 10, 0])
    expect(series[2].data).toEqual([0, 0, 1])
  })

  it('peakDayTotal 取单日最高', () => {
    const buckets = [
      bucket({ date: '2026-09-01', total: 100 }),
      bucket({ date: '2026-09-01', total: 50 }),
      bucket({ date: '2026-09-02', total: 120 }),
    ]
    expect(peakDayTotal(buckets)).toBe(150)
    expect(peakDayTotal([])).toBe(0)
  })
})

describe('用量统计：热力图年份窗口', () => {
  const thisYear = new Date().getFullYear()

  it('upstream 覆盖首年 → 今年，末端总是当年（历史数据看不到当年网格）', () => {
    const years = usageYears([], `${thisYear - 2}-03-05`, `${thisYear - 2}-09-01`)
    expect(years).toEqual([thisYear - 2, thisYear - 1, thisYear])
  })

  it('无数据时只含今年', () => {
    expect(usageYears([])).toEqual([thisYear])
  })

  it('缺日期边界时按 buckets 推断首年', () => {
    const buckets = [bucket({ date: `${thisYear - 3}-06-01`, total: 10 })]
    expect(usageYears(buckets)).toEqual([thisYear - 3, thisYear - 2, thisYear - 1, thisYear])
  })

  it('yearDayKeys 给出整年日期且跨闰年正确', () => {
    expect(yearDayKeys(2026)).toHaveLength(365)
    expect(yearDayKeys(2026)[0]).toBe('2026-01-01')
    expect(yearDayKeys(2026).at(-1)).toBe('2026-12-31')
    // 2024 是闰年：多出的 2 月 29 日必须在内
    expect(yearDayKeys(2024)).toHaveLength(366)
    expect(yearDayKeys(2024)).toContain('2024-02-29')
  })

  it('有数据的日都落在整年序列内（网格按 1—12 月铺满）', () => {
    const dates = yearDayKeys(2026)
    expect(dates).toContain('2026-10-08')
    expect(dates.indexOf('2026-10-08')).toBeGreaterThan(dates.indexOf('2026-09-30'))
  })
})

describe('用量统计：连续天数与派生指标', () => {
  it('连续三天（含今天）当前连续为 3', () => {
    const result = streaksOf([daysAgo(2), daysAgo(1), daysAgo(0)])
    expect(result).toEqual({ current: 3, longest: 3 })
  })

  it('只有昨天有记录时当前连续为 1', () => {
    expect(streaksOf([daysAgo(1)]).current).toBe(1)
  })

  it('断档两天前视为当前连续中断，但保留历史最长', () => {
    const result = streaksOf([daysAgo(10), daysAgo(9), daysAgo(8), daysAgo(7), daysAgo(2)])
    expect(result.current).toBe(0)
    expect(result.longest).toBe(4)
  })

  it('重复日期只算一天，空输入返回 0', () => {
    expect(streaksOf([daysAgo(0), daysAgo(0)])).toEqual({ current: 1, longest: 1 })
    expect(streaksOf([])).toEqual({ current: 0, longest: 0 })
  })

  it('cacheHitRate 按「缓存读 / (缓存读 + 未命中输入)」计算', () => {
    expect(cacheHitRate({ ...emptyUsageTokens(), cacheRead: 90, input: 10 })).toBeCloseTo(90, 5)
    expect(cacheHitRate(emptyUsageTokens())).toBe(0)
  })

  it('durationParts 拆出天/时/分', () => {
    expect(durationParts((15 * 60 + 14) * 60_000)).toEqual({ days: 0, hours: 15, minutes: 14 })
    expect(durationParts(-1)).toEqual({ days: 0, hours: 0, minutes: 0 })
  })
})

describe('用量统计：命名映射', () => {
  it('projectLabel 取目录名，兼容两种分隔符与根路径', () => {
    expect(projectLabel('F:\\projects\\ompDesktop')).toBe('ompDesktop')
    expect(projectLabel('/home/dev/app/')).toBe('app')
    expect(projectLabel('F:\\')).toBe('F:')
    expect(projectLabel('unknown')).toBe('')
    expect(projectLabel('')).toBe('')
  })
})

describe('用量统计：模型短名', () => {
  it('modelShortName 去掉供应商前缀，没斜杠的原样返回', () => {
    expect(modelShortName('anthropic/claude-sonnet-4-5')).toBe('claude-sonnet-4-5')
    expect(modelShortName('zhipu-coding-plan/glm-4.6')).toBe('glm-4.6')
    expect(modelShortName('glm-5.3-flash')).toBe('glm-5.3-flash')
    // 尾部多余斜杠切出空串：回原值，不显示成空白
    expect(modelShortName('foo/')).toBe('foo/')
  })
})
