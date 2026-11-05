/**
 * 使用统计的「分供应商」环形图（2026-10-26）。
 *
 * 两个症状同源：
 * 1. 供应商名原样显示 provider **id**（`minimax-wu`），用户认不出那是哪一家——
 *    用量统计里的 provider 是 omp 写的 key，别名在 models.yml 里；
 * 2. 超过 5 家就折进「其他」，本机 11 个供应商时第二家 MiniMax（0.34%）
 *    被折没，看起来像「它没用量」。
 *
 * 打的是消费者看得见的行为：图例上的文字 + 行数。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { enableAutoUnmount, flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { setupMyUII18n } from 'myui'
import { i18n } from '@/languages'
import UsagePanel from '@/views/settings/components/UsagePanel.vue'
import { useOmpSettingsStore } from '@/stores/modules/omp-settings'
import * as commands from '@/api/omp/commands'
import { toDayKey } from '@/utils/usage'
import type { UsageBucket } from '@/api/omp/types'

enableAutoUnmount(afterEach)

/**
 * 数据必须落在默认区间（近 7 天）内：此前写死 `2026-10-20`，跨过那天之后
 * 桶全被区间过滤掉，图例恒为空、用例就永久红了（与实现无关）。
 */
const TODAY = toDayKey(new Date())

vi.mock('@/api/omp/commands', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/api/omp/commands')>()
  return { ...actual, getUsageStats: vi.fn() }
})

setupMyUII18n(i18n)

function bucket(provider: string, total: number): UsageBucket {
  return {
    date: TODAY,
    model: 'm',
    provider,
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

/** 8 个供应商：前 5 个大，后面 3 个小——折叠会把 3 个小的全部吃掉 */
const PROVIDERS = ['alpha', 'bravo', 'charlie', 'delta', 'echo', 'foxtrot', 'golf', 'hotel']

async function mountPanel() {
  // 组件里的 store 必须和这里设置的是**同一个** pinia 实例：
  // mount 时传入的 pinia 会被组件使用，另建一个 setActivePinia 的实例不生效
  const pinia = createPinia()
  setActivePinia(pinia)
  const settings = useOmpSettingsStore()
  settings.providers = [
    { id: 'minimax-wu', alias: 'minimax-code-wu', baseUrl: '', apiKey: '', api: 'openai-completions', models: [] },
  ] as never
  vi.mocked(commands.getUsageStats).mockResolvedValue({
    buckets: [
      bucket('minimax-wu', 40),
      ...PROVIDERS.map((provider, index) => bucket(provider, 1000 - index * 100)),
    ],
    sessions: [],
    firstDate: TODAY,
    lastDate: TODAY,
  } as never)
  const wrapper = mount(UsagePanel, {
    global: {
      plugins: [pinia, i18n],
      stubs: { ECharts: { name: 'ECharts', props: ['option'], template: '<div class="chart-stub" />' } },
    },
  })
  await flushPromises()
  return wrapper
}

/** 供应商图例里的文字 */
function providerLabels(wrapper: VueWrapper): string[] {
  const cells = wrapper.findAll('.donut-cell')
  const providerCell = cells[cells.length - 1]!
  return providerCell.findAll('.donut-legend-label').map((node) => node.text())
}

describe('使用统计 · 分供应商', () => {
  it('供应商名用 models.yml 里的别名（自建供应商不再显示裸 id）', async () => {
    const wrapper = await mountPanel()
    const labels = providerLabels(wrapper)
    expect(labels).toContain('minimax-code-wu')
    expect(labels).not.toContain('minimax-wu')
    wrapper.unmount()
  })

  it('超过 5 家也不折叠成「其他」：小供应商仍在图例里', async () => {
    const wrapper = await mountPanel()
    const labels = providerLabels(wrapper)
    // 8 个供应商 + minimax-wu = 9 行，少一行就说明被折了
    expect(labels.length).toBe(PROVIDERS.length + 1)
    expect(labels).toContain('foxtrot')
    expect(labels).toContain('hotel')
    wrapper.unmount()
  })

  it('图例超过 6 行改为内滚动：不再把并排的模型卡片顶高错位', async () => {
    const wrapper = await mountPanel()
    const cells = wrapper.findAll('.donut-cell')
    const modelLegend = cells[0]!.find('.donut-legend')
    const providerLegend = cells[cells.length - 1]!.find('.donut-legend')
    // 9 行 > 6：内滚动 + 可键盘聚焦；4 行模型图例保持原样
    expect(providerLegend.classes()).toContain('is-scrollable')
    expect(providerLegend.attributes('tabindex')).toBe('0')
    expect(modelLegend.classes()).not.toContain('is-scrollable')
    expect(modelLegend.attributes('tabindex')).toBeUndefined()
    wrapper.unmount()
  })
})
