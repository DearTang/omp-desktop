/**
 * 每日趋势图的「日总量线」：
 * 模型分线只回答「这天各模型分别多少」，日总量线回答「这天总共多少」。
 * 它必须与各模型分量的和逐日相等（否则两条线互相矛盾），
 * 且不能在图例 / 悬浮提示里重复出现（提示标题已经是当日总计）。
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { createPinia } from 'pinia'
import { setupMyUII18n } from 'myui'
import { i18n } from '@/languages'
import UsagePanel from '@/views/settings/components/UsagePanel.vue'
import { toDayKey } from '@/utils/usage'
import * as commands from '@/api/omp/commands'
import type { UsageBucket } from '@/api/omp/types'

const ROOT = process.cwd()
const read = (file: string) => readFileSync(resolve(ROOT, file), 'utf8')

enableAutoUnmount(afterEach)

vi.mock('@/api/omp/commands', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/api/omp/commands')>()
  return { ...actual, getUsageStats: vi.fn() }
})

setupMyUII18n(i18n)

/** 近 n 天的本地日期（正午，避开夏令时边界） */
function daysAgo(n: number): string {
  const date = new Date()
  date.setHours(12, 0, 0, 0)
  date.setDate(date.getDate() - n)
  return toDayKey(date)
}

function bucket(date: string, model: string, total: number): UsageBucket {
  return {
    date,
    model,
    provider: 'zhipu',
    project: 'F:\\proj',
    input: total,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    reasoning: 0,
    total,
    cost: 0,
    messages: 1,
  }
}

/** 默认 7 天区间：由调用方给出 buckets */
async function mountWithBuckets(buckets: UsageBucket[]) {
  vi.mocked(commands.getUsageStats).mockResolvedValue({
    buckets,
    sessions: [],
    firstDate: daysAgo(6),
    lastDate: daysAgo(0),
  } as never)
  const wrapper = mount(UsagePanel, {
    global: {
      plugins: [createPinia(), i18n],
      stubs: { ECharts: { name: 'ECharts', props: ['option'], template: '<div class="chart-stub" />' } },
    },
  })
  await flushPromises()
  return wrapper
}

type Series = { name: string; data: number[] }

describe('每日 Token 趋势：日总量线', () => {
  it('图上有日总量 series，且数据 = 当日各模型分量之和', async () => {
    const d1 = daysAgo(6)
    const d2 = daysAgo(5)
    const wrapper = await mountWithBuckets([
      bucket(d1, 'glm-5', 100),
      bucket(d1, 'glm-5', 50),
      bucket(d1, 'mini', 30),
      bucket(d2, 'glm-5', 20),
    ])
    const series = wrapper.findComponent({ name: 'ECharts' }).props('option').series as Series[]
    const total = series.find((item) => item.name === i18n.global.t('omp.usageDailyTotal'))
    expect(total, '趋势图缺少日总量线').toBeTruthy()
    // 索引 0 = d1，索引 1 = d2，索引 2 起无用量补 0
    expect(total!.data.slice(0, 3)).toEqual([180, 20, 0])
    wrapper.unmount()
  })

  it('模型分线仍是各分量，总量线独立成线（不与模型线同名/同色冲突）', async () => {
    const d1 = daysAgo(6)
    const wrapper = await mountWithBuckets([bucket(d1, 'glm-5', 100), bucket(d1, 'mini', 30)])
    const series = wrapper.findComponent({ name: 'ECharts' }).props('option').series as Series[]
    const names = series.map((item) => item.name)
    expect(names).toContain('glm-5')
    expect(names).toContain('mini')
    expect(names).toContain(i18n.global.t('omp.usageDailyTotal'))
    expect(names.filter((name) => name === i18n.global.t('omp.usageDailyTotal'))).toHaveLength(1)
    wrapper.unmount()
  })

  it('总量线数据来自 dailyTotals（缺日补 0），与 model 分线求和一致', async () => {
    const d1 = daysAgo(6)
    const d3 = daysAgo(4)
    const wrapper = await mountWithBuckets([
      bucket(d1, 'a', 10),
      bucket(d3, 'b', 7),
      bucket(d3, 'a', 3),
    ])
    const series = wrapper.findComponent({ name: 'ECharts' }).props('option').series as Series[]
    const total = series.find((item) => item.name === i18n.global.t('omp.usageDailyTotal'))!
    const modelSum = series
      .filter((item) => item.name !== i18n.global.t('omp.usageDailyTotal'))
      .reduce<number[]>((acc, item) => {
        item.data.forEach((value, index) => {
          acc[index] = (acc[index] ?? 0) + value
        })
        return acc
      }, [])
    expect(total.data).toEqual(modelSum)
    expect(total.data.slice(0, 3)).toEqual([10, 0, 10])
    wrapper.unmount()
  })

  it('总量线用语义文字色而非色板（不属于任何数据系列）', () => {
    const panel = read('src/views/settings/components/UsagePanel.vue')
    expect(panel).toContain("resolveSemanticColor('--text-primary')")
    // 总量线不进 color 色板循环：色板只喂给模型分线
    const seriesBlock = panel.slice(panel.indexOf('series: ['), panel.indexOf('// 日总量线'))
    expect(seriesBlock).not.toContain('resolveSemanticColor')
  })

  it('悬浮提示剔除日总量线（标题已是当日总计）', () => {
    const panel = read('src/views/settings/components/UsagePanel.vue')
    expect(panel).toContain("row.label !== t('omp.usageDailyTotal')")
  })

  it('日总量线中英文案都有', () => {
    expect(i18n.global.te('omp.usageDailyTotal', 'zh-CN')).toBe(true)
    expect(i18n.global.te('omp.usageDailyTotal', 'en')).toBe(true)
  })
})
