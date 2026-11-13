/**
 * 通用配额协议的纯函数契约测试。
 *
 * 这层是托盘 / 悬浮球 / 悬浮面板 / 自动切换四处的共同口径来源，
 * 一旦这里漂移，界面之间就会各说各话（面板说 70% 黄、球说 70% 绿）。
 */
import { describe, expect, it } from 'vitest'
import {
  canResetWindow,
  metricDrained,
  metricIsAbsolute,
  metricLabel,
  metricPercent,
  metricValueText,
  primaryMetric,
  ringMetrics,
  snapshotDrained,
  snapshotTitle,
  sortMetrics,
  suggestQuotaPreset,
  tightestMetric,
  usageTone,
  windowLabel,
} from '@/utils/quota'
import type { QuotaMetric, QuotaSnapshot } from '@/api/omp/types'

function metric(partial: Partial<QuotaMetric> & { key: string }): QuotaMetric {
  return {
    kind: 'percent',
    window: 'none',
    label: '',
    unit: '',
    usedPercent: null,
    used: null,
    total: null,
    remaining: null,
    resetsAt: '',
    ...partial,
  }
}

function snapshot(metrics: QuotaMetric[]): QuotaSnapshot {
  return {
    providerId: 'zhipu',
    providerName: '智谱 GLM',
    planName: 'Coding Plan',
    accountLabel: '',
    metrics,
    fetchedAt: '2026-01-02T03:04:05.000Z',
  }
}

describe('metricPercent', () => {
  it('直给的 usedPercent 是唯一真源，不再从 used/total 二次推算', () => {
    // 故意让 used/total 推出来是 50，直给 37：必须以直给的为准
    const m = metric({ key: 'a', usedPercent: 37, used: 50, total: 100 })
    expect(metricPercent(m)).toBe(37)
  })

  it('缺 usedPercent 时才回落到 used/total', () => {
    expect(metricPercent(metric({ key: 'a', used: 88, total: 100 }))).toBe(88)
  })

  it('total<=0 与 NaN 都当作「没有比值」', () => {
    expect(metricPercent(metric({ key: 'a', used: 5, total: 0 }))).toBeNull()
    expect(metricPercent(metric({ key: 'a', usedPercent: Number.NaN }))).toBeNull()
    expect(metricPercent(metric({ key: 'a', usedPercent: Number.POSITIVE_INFINITY }))).toBeNull()
    expect(metricPercent(null)).toBeNull()
  })

  it('百分比夹在 0–100', () => {
    expect(metricPercent(metric({ key: 'a', usedPercent: 140 }))).toBe(100)
    expect(metricPercent(metric({ key: 'a', usedPercent: -5 }))).toBe(0)
  })
})

describe('档位排序与选取', () => {
  // 真实供应商的档位组合：5h / 周 / 月三个占比档 + 一条余额（amount）。
  // 智谱的月度工具调用是 count 档，真实数据里已进 supplements（补充指标），
  // 不进这个主配额数组——见 `quota::adapters` 的路由。
  const mixed = [
    metric({ key: 'balance', kind: 'amount', window: 'none', remaining: 12.5, unit: 'USD' }),
    metric({ key: 'month', window: 'month', usedPercent: 60 }),
    metric({ key: 'week', window: 'week', usedPercent: 88 }),
    metric({ key: 'fiveHour', window: 'fiveHour', usedPercent: 25 }),
  ]

  it('按 5小时 → 每周 → 每月 → 无周期 排序，占比档优先于余额档', () => {
    expect(sortMetrics(mixed).map((m) => m.key)).toEqual(['fiveHour', 'week', 'month', 'balance'])
  })

  it('不改动入参数组', () => {
    const input = [...mixed]
    sortMetrics(input)
    expect(input.map((m) => m.key)).toEqual(['balance', 'month', 'week', 'fiveHour'])
  })

  it('悬浮球双环只取占比档，余额与积分不参与', () => {
    const onlyBalance = [mixed[0]]
    expect(ringMetrics(snapshot(onlyBalance))).toEqual([])
    expect(ringMetrics(snapshot(mixed)).map((m) => m.key)).toEqual(['fiveHour', 'week'])
  })

  it('只有一档时只出一个环，不补位', () => {
    const one = snapshot([mixed[2]])
    expect(ringMetrics(one).map((m) => m.key)).toEqual(['week'])
    expect(primaryMetric(one)?.key).toBe('week')
  })

  it('主档位取时间窗最靠前且有比值的那档', () => {
    expect(primaryMetric(snapshot(mixed))?.key).toBe('fiveHour')
    // 纯余额快照没有「主档位」：绝对量画不成环，明确不参与
    expect(primaryMetric(snapshot([mixed[0]]))).toBeNull()
  })

  it('同为无周期时元排积分前（金额是主账户状态，积分是附加额度池）', () => {
    const both = [
      metric({ key: 'credits', kind: 'credits', window: 'none', remaining: 750, unit: '积分' }),
      metric({ key: 'balance', kind: 'amount', window: 'none', remaining: 16, unit: 'CNY' }),
    ]
    expect(sortMetrics(both).map((m) => m.key)).toEqual(['balance', 'credits'])
  })

  it('积分档画环：有 total 就有参照系；余额档仍不参与', () => {
    // Token Plan 主档现在直接是 month 窗的 percent 档；credits 档留给
    // 旧自定义脚本（它们仍可能产出 kind=credits + usedPercent），不因升级丢环。
    // 余额没有总量，画出来是看不懂的半环，仍排除。
    const creditPlan = snapshot([
      metric({ key: 'credits', kind: 'credits', window: 'month', usedPercent: 55, remaining: 385_640_000, total: 400_000_000 }),
      metric({ key: 'fiveHour', window: 'fiveHour', usedPercent: 25 }),
      metric({ key: 'balance', kind: 'amount', window: 'none', remaining: 16 }),
    ])
    expect(ringMetrics(creditPlan).map((m) => m.key)).toEqual(['fiveHour', 'credits'])
    // primaryMetric 仍只认窗口占比档：面板高亮 / 主档语义不跟着变
    expect(primaryMetric(creditPlan)?.key).toBe('fiveHour')

    // 只有积分档时球上也要出环（StepFun Pro 的真实形状：无五小时/周窗口）
    const creditOnly = snapshot([
      metric({ key: 'credits', kind: 'credits', window: 'month', usedPercent: 14.45, total: 100, remaining: 85.55 }),
      metric({ key: 'balance', kind: 'amount', window: 'none', remaining: 16 }),
    ])
    expect(ringMetrics(creditOnly).map((m) => m.key)).toEqual(['credits'])
  })

  it('最紧张的一档按占比取最大；全无占比时退化为第一个有余额的', () => {
    expect(tightestMetric(snapshot(mixed))?.key).toBe('week')
    expect(tightestMetric(snapshot([mixed[0]]))?.key).toBe('balance')
    expect(tightestMetric(snapshot([]))).toBeNull()
    expect(tightestMetric(null)).toBeNull()
  })
})

describe('耗尽判定', () => {
  it('占比打满即耗尽', () => {
    expect(metricDrained(metric({ key: 'a', usedPercent: 100 }))).toBe(true)
    expect(metricDrained(metric({ key: 'a', usedPercent: 99.9 }))).toBe(false)
  })

  it('余额类剩余为 0 即耗尽，剩余为 null 不会误判', () => {
    expect(metricDrained(metric({ key: 'a', kind: 'amount', remaining: 0 }))).toBe(true)
    expect(metricDrained(metric({ key: 'a', kind: 'amount', remaining: 0.01 }))).toBe(false)
    expect(metricDrained(metric({ key: 'a', kind: 'amount' }))).toBe(false)
  })

  it('快照任一档耗尽即整档耗尽；空快照不算', () => {
    expect(snapshotDrained(snapshot([metric({ key: 'a', usedPercent: 10 }), metric({ key: 'b', usedPercent: 100 })]))).toBe(true)
    expect(snapshotDrained(snapshot([metric({ key: 'a', usedPercent: 10 })]))).toBe(false)
    expect(snapshotDrained(snapshot([]))).toBe(false)
    expect(snapshotDrained(null)).toBe(false)
  })

  it('used>=total 的次数档在归一化后同样判为耗尽', () => {
    expect(snapshotDrained(snapshot([metric({ key: 'a', kind: 'count', used: 100, total: 100 })]))).toBe(true)
  })
})

describe('值文案与配色', () => {
  it('有比值走百分比；次数类额外给出分子分母', () => {
    expect(metricValueText(metric({ key: 'a', window: 'week', usedPercent: 88.4 }))).toBe('已用 88%')
    expect(
      metricValueText(metric({ key: 'a', window: 'fiveHour', kind: 'count', unit: '次', used: 37, total: 100 })),
    ).toBe('已用 37%（37/100 次）')
  })

  it('无比值走剩余量 + 单位', () => {
    expect(metricValueText(metric({ key: 'a', kind: 'amount', remaining: 12.5, unit: 'USD' }))).toBe('剩余 12.50 USD')
    expect(metricValueText(metric({ key: 'a', kind: 'credits', remaining: 3000, unit: '积分' }))).toBe('剩余 3,000 积分')
    expect(metricValueText(metric({ key: 'a', kind: 'amount', remaining: 3 }))).toBe('剩余 3')
  })

  it('脚本显式 label 的绝对量档：标签说明口径，值只给数字', () => {
    const used = metric({
      key: 'creditsUsed',
      kind: 'amount',
      window: 'month',
      label: '已用积分',
      unit: 'Credit',
      remaining: 1_155_781_433,
    })
    const avail = metric({
      key: 'creditsAvail',
      kind: 'amount',
      window: 'month',
      label: '可用积分',
      unit: 'Credit',
      remaining: 6_844_218_567,
    })
    expect(metricValueText(used)).toBe('1,155,781,433 Credit')
    expect(metricValueText(avail, 'remaining')).toBe('6,844,218,567 Credit')
  })

  it('只给 used 时退回已用文案；全空给占位符', () => {
    expect(metricValueText(metric({ key: 'a', used: 42, unit: '次' }))).toBe('已用 42 次')
    expect(metricValueText(metric({ key: 'a' }))).toBe('—')
    expect(metricValueText(null)).toBe('—')
  })

  /**
   * 剩余量口径（设置项 quotaDisplayMode = 'remaining'）：
   * 占比档换算成剩余百分比，次数类补绝对剩余量；缺省口径必须仍是「已用」——
   * 面板/球/托盘三处共用同一函数，默认值一改三处全变。
   */
  it('剩余量口径：占比档换算成剩余百分比，两端不越界', () => {
    expect(metricValueText(metric({ key: 'a', window: 'week', usedPercent: 36.4 }), 'remaining')).toBe('剩余 64%')
    expect(metricValueText(metric({ key: 'a', window: 'week', usedPercent: 0 }), 'remaining')).toBe('剩余 100%')
    expect(metricValueText(metric({ key: 'a', window: 'week', usedPercent: 100 }), 'remaining')).toBe('剩余 0%')
    // 缺省仍是已用口径
    expect(metricValueText(metric({ key: 'a', window: 'week', usedPercent: 36.4 }))).toBe('已用 36%')
  })

  it('剩余量口径：次数类补绝对剩余量，余额类两种口径文案一致', () => {
    expect(
      metricValueText(metric({ key: 'a', window: 'fiveHour', kind: 'count', unit: '次', used: 370, total: 1000 }), 'remaining'),
    ).toBe('剩余 63%（630/1,000 次）')
    // 余额 / 积分类没有「已用」可言，两种口径下都讲剩余
    const money = metric({ key: 'a', kind: 'amount', remaining: 12.5, unit: 'USD' })
    expect(metricValueText(money, 'remaining')).toBe('剩余 12.50 USD')
    expect(metricValueText(money, 'used')).toBe('剩余 12.50 USD')
  })

  it('剩余量口径：有绝对剩余量时优先给绝对量（余额类最直观）', () => {
    expect(metricValueText(metric({ key: 'a', kind: 'credits', remaining: 3000, unit: '积分' }), 'remaining')).toBe(
      '剩余 3,000 积分',
    )
    // 全空仍是占位符
    expect(metricValueText(metric({ key: 'a' }), 'remaining')).toBe('—')
  })

  it('颜色阈值与托盘一致：<70 绿 / 70–89 橙 / ≥90 红 / 无数据灰', () => {
    expect(usageTone(0)).toBe('accent')
    expect(usageTone(69.9)).toBe('accent')
    expect(usageTone(70)).toBe('warning')
    expect(usageTone(89.9)).toBe('warning')
    expect(usageTone(90)).toBe('danger')
    expect(usageTone(100)).toBe('danger')
    expect(usageTone(null)).toBe('idle')
  })

  it('档位名：供应商给了 label 就用它，否则按时间窗回落', () => {
    expect(windowLabel('fiveHour')).toBe('每5小时')
    expect(windowLabel('none')).toBe('额度')
    expect(metricLabel(metric({ key: 'a', label: '', window: 'week' }))).toBe('每周')
    expect(metricLabel(metric({ key: 'a', label: '   ', window: 'month' }))).toBe('每月')
    expect(metricLabel(metric({ key: 'a', label: ' 余额 ', window: 'none' }))).toBe('余额')
  })

  it('积分档无 label 时叫「积分」而不是「额度」', () => {
    // 「额度 剩余 750 积分」读起来像两个东西，积分有自己的专名
    expect(metricLabel(metric({ key: 'a', kind: 'credits', window: 'none' }))).toBe('积分')
    // 给了 label 仍以它为准
    expect(metricLabel(metric({ key: 'a', kind: 'credits', label: 'Credit 池', window: 'none' }))).toBe('Credit 池')
  })

  it('绝对量档缺 remaining 时退化到剩余百分比', () => {
    const money = metric({ key: 'a', kind: 'amount', used: 25, total: 100, usedPercent: 25, unit: 'USD' })
    expect(metricValueText(money, 'used')).toBe('剩余 75%')
    expect(metricValueText(money, 'remaining')).toBe('剩余 75%')
  })

  /**
   * 重置额度的解锁门槛：只有「还有次数 + 能取到占比 + 占比达标」三条同时满足才放行。
   * 取不到占比时宁可不放行——重置次数稀缺，不能因为数据缺失被当成用满而白扣。
   */
  it('重置按钮：仅用量达门槛且还有次数时放行', () => {
    expect(canResetWindow(3, 90)).toBe(true)
    expect(canResetWindow(3, 99.9)).toBe(true)
    expect(canResetWindow(1, 100)).toBe(true)
    // 用量未达门槛：还够用，重置是浪费次数
    expect(canResetWindow(3, 89.9)).toBe(false)
    expect(canResetWindow(3, 36)).toBe(false)
    expect(canResetWindow(3, 0)).toBe(false)
  })

  it('重置按钮：没有次数或取不到占比时一律不放行', () => {
    expect(canResetWindow(0, 100)).toBe(false)
    expect(canResetWindow(0, null)).toBe(false)
    // 数据缺失（该档占比取不到）：不判为「用满」，按钮保持灰调
    expect(canResetWindow(3, null)).toBe(false)
    expect(canResetWindow(3, undefined)).toBe(false)
    expect(canResetWindow(3, Number.NaN)).toBe(false)
  })

  it('快照标题拼接', () => {
    expect(snapshotTitle(snapshot([]))).toBe('智谱 GLM · Coding Plan')
    expect(snapshotTitle({ ...snapshot([]), planName: '' })).toBe('智谱 GLM')
    expect(snapshotTitle({ ...snapshot([]), providerName: '', planName: '' })).toBe('zhipu')
  })
})

describe('suggestQuotaPreset 按域名预选查询模板', () => {
  it('MiniMax 双区域名（含旧域名）识别为 minimax-coding-plan', () => {
    expect(suggestQuotaPreset('https://api.minimaxi.com/v1')).toBe('minimax-coding-plan')
    expect(suggestQuotaPreset('https://api.minimax.cn/anthropic')).toBe('minimax-coding-plan')
    expect(suggestQuotaPreset('https://api.minimax.io/v1')).toBe('minimax-coding-plan')
  })

  it('智谱国内（含子域）与国际站识别为 zhipu-coding-plan', () => {
    expect(suggestQuotaPreset('https://open.bigmodel.cn/api/coding/paas/v4')).toBe('zhipu-coding-plan')
    expect(suggestQuotaPreset('https://bigmodel.cn')).toBe('zhipu-coding-plan')
    expect(suggestQuotaPreset('https://api.z.ai/api/paas/v4')).toBe('zhipu-coding-plan')
  })

  it('StepFun 国内 / 国际站识别为各自的模板', () => {
    expect(suggestQuotaPreset('https://api.stepfun.com/v1')).toBe('step-plan')
    // 国际站是**另一个模板**（站点由模板决定，不再有「国际站」复选框）
    expect(suggestQuotaPreset('https://api.stepfun.ai/v1')).toBe('step-plan-intl')
    // Step Plan 通道（/step_plan 前缀）同属 StepFun
    expect(suggestQuotaPreset('https://api.stepfun.com/step_plan')).toBe('step-plan')
    expect(suggestQuotaPreset('https://api.stepfun.ai/step_plan')).toBe('step-plan-intl')
    // 主机名后挂了别的域不算
    expect(suggestQuotaPreset('https://api.stepfun.com.example.com/v1')).toBe('generic-http')
  })

  it('中转 / 陌生 / 空地址回落 generic-http，伪造后缀不误判', () => {
    expect(suggestQuotaPreset('https://openrouter.ai/api/v1')).toBe('generic-http')
    expect(suggestQuotaPreset('')).toBe('generic-http')
    expect(suggestQuotaPreset('   ')).toBe('generic-http')
    // 主机名后还挂了别的域：不是 MiniMax 站点
    expect(suggestQuotaPreset('https://api.minimax.cn.example.com/v1')).toBe('generic-http')
  })
})
