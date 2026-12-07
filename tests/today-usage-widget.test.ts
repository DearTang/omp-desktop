/**
 * 侧栏「今日用量」的刷新纪律。
 *
 * 模块只在挂载时与悬浮球节拍上请求用量统计；卸载（页脚开关 / 外观设置关闭）后
 * 不得再发出任何 `get_usage_stats`——关闭就是为了省掉这趟扫描，不能留一条后台轮询。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia, type Pinia } from 'pinia'
import ElementPlus from 'element-plus'
import { setupMyUII18n } from 'myui'
import { i18n } from '@/languages'
import TodayUsageWidget from '@/views/workbench/components/TodayUsageWidget.vue'
import * as commands from '@/api/omp/commands'
import type { UsageStats } from '@/api/omp/types'
import { usageRefreshTick } from '@/services/omp/usage-refresh'
import { useOmpSettingsStore } from '@/stores/modules/omp-settings'
import { providerDisplayName } from '@/utils/provider-name'
import { todayKey } from '@/utils/usage'

enableAutoUnmount(afterEach)
setupMyUII18n(i18n)

vi.mock('@/api/omp/commands', async (importOriginal) => {
  const actual = await importOriginal<typeof commands>()
  return { ...actual, getUsageStats: vi.fn() }
})

const getUsageStats = vi.mocked(commands.getUsageStats)

/** 只有一条今日桶：带供应商前缀的模型 id + 独立的 provider 字段 */
function statsOf(total: number, messages: number): UsageStats {
  return {
    buckets: [
      {
        date: todayKey(),
        model: 'auto/glm-5.4',
        provider: 'zhipu-coding-plan',
        project: '',
        input: total,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        reasoning: 0,
        total,
        cost: 0,
        messages,
      },
    ],
    sessions: [],
    firstDate: '',
    lastDate: '',
  }
}

const STATS = statsOf(120_000, 7)
let pinia: Pinia

beforeEach(() => {
  // 只接管定时器：flushPromises 靠 setImmediate，一并假掉会让它永远不返回
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  pinia = createPinia()
  setActivePinia(pinia)
  // 主题会被持久化插件写进 localStorage；每条用例从紧凑档起跑，避免上一条的经典档串味
  useOmpSettingsStore().setUsageWidgetTheme('compact')
  getUsageStats.mockReset()
  getUsageStats.mockResolvedValue(STATS)
})

afterEach(() => {
  vi.useRealTimers()
})

async function mountWidget() {
  const wrapper = mount(TodayUsageWidget, { global: { plugins: [pinia, i18n, ElementPlus] } })
  await flushPromises()
  return wrapper
}

describe('今日用量 · 刷新纪律', () => {
  it('挂载时查一次，之后只按悬浮球的节拍（30 秒）重查', async () => {
    const wrapper = await mountWidget()
    expect(getUsageStats).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(29_000)
    expect(getUsageStats).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(1_000)
    expect(getUsageStats).toHaveBeenCalledTimes(2)
    wrapper.unmount()
  })

  it('关闭即卸载：卸载后过了很多个节拍、入口刷新信号到来，都不再查询', async () => {
    const wrapper = await mountWidget()
    expect(getUsageStats).toHaveBeenCalledTimes(1)

    wrapper.unmount()
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    usageRefreshTick.value += 1
    await flushPromises()

    expect(getUsageStats).toHaveBeenCalledTimes(1)
  })

  it('卸载时在途的那次响应晚到，不会把定时器再排回去', async () => {
    let resolve!: (value: UsageStats) => void
    getUsageStats.mockReturnValue(new Promise<UsageStats>((done) => (resolve = done)))
    const wrapper = mount(TodayUsageWidget, { global: { plugins: [pinia, i18n, ElementPlus] } })
    expect(getUsageStats).toHaveBeenCalledTimes(1)

    wrapper.unmount()
    resolve(STATS)
    await flushPromises()
    await vi.advanceTimersByTimeAsync(10 * 60_000)

    expect(getUsageStats).toHaveBeenCalledTimes(1)
  })
})

describe('今日用量 · 展示', () => {
  it('顶部是今日总量与对话次数', async () => {
    const wrapper = await mountWidget()
    const total = wrapper.get('.wb-usage-hero').text()
    expect(total).toContain('120K')
    expect(total).toContain('tokens')
    expect(total).toContain('7')
    wrapper.unmount()
  })

  it('默认展示模型档：单行放短名 / 渠道 / 用量，占比进悬停提示', async () => {
    // 不点切换：默认就是模型档
    const wrapper = await mountWidget()

    const row = wrapper.get('.wb-usage-row')
    expect(row.text()).toContain('glm-5.4')
    expect(row.text()).not.toContain('auto/')
    expect(wrapper.get('.wb-usage-provider').text()).toBe(providerDisplayName('zhipu-coding-plan'))
    // 用量是明细行的重点读数，行内不再放百分比
    expect(wrapper.get('.wb-usage-value').text()).toBe('120K')
    expect(wrapper.find('.wb-usage-pct').exists()).toBe(false)
    expect(row.attributes('title')).toContain('100%')
    // 占比改由比例条分段悬停给出：分项 · 用量 · 占比
    expect(wrapper.get('.wb-usage-bar-seg').attributes('title')).toBe('glm-5.4 120K tokens · 100%')
    wrapper.unmount()
  })

  it('点「类型」切回四类构成', async () => {
    const wrapper = await mountWidget()
    await wrapper.get('.wb-usage-tabs button:first-child').trigger('click')
    expect(wrapper.findAll('.wb-usage-name').map((node) => node.text())).toEqual(['输入', '输出', '缓存读', '缓存写'])
    wrapper.unmount()
  })

  it('经典主题：环与分段控件回来，明细照旧，比例条不渲染', async () => {
    useOmpSettingsStore().setUsageWidgetTheme('classic')
    const wrapper = await mountWidget()

    expect(wrapper.get('.wb-usage').classes()).toContain('is-classic')
    expect(wrapper.find('.wb-usage-ring').exists()).toBe(true)
    expect(wrapper.find('.wb-usage-side').exists()).toBe(true)
    expect(wrapper.find('.wb-usage-bar').exists()).toBe(false)
    expect(wrapper.get('.wb-usage-row').text()).toContain('glm-5.4')
    wrapper.unmount()
  })

  it('切主题只换版面，不重新拉用量统计', async () => {
    const wrapper = await mountWidget()
    expect(getUsageStats).toHaveBeenCalledTimes(1)

    useOmpSettingsStore().setUsageWidgetTheme('classic')
    await flushPromises()

    expect(wrapper.get('.wb-usage').classes()).toContain('is-classic')
    expect(getUsageStats).toHaveBeenCalledTimes(1)
    wrapper.unmount()
  })

  it('今日没有用量时只留一行空态文案，比例条上没有分段', async () => {
    getUsageStats.mockResolvedValue({ buckets: [], sessions: [], firstDate: '', lastDate: '' })
    const wrapper = await mountWidget()
    expect(wrapper.get('.wb-usage-empty').text()).toBe('今日暂无用量')
    expect(wrapper.findAll('.wb-usage-bar-seg')).toHaveLength(0)
    wrapper.unmount()
  })
})
