/**
 * 悬浮面板的默认供应商星标（v1.33.0 加的整行「⭐ 设为默认供应商」按钮，2026-10 先改为
 * 供应商胶囊旁的小星标，再按用户要求移到「供应商」行末尾靠右）：设主的交互契约不能因为
 * 这两次挪位丢掉——
 *
 * 1. 星标只对**当前查看的**那家生效，位于「供应商」行值文本的右侧（不再挂在胶囊上）；
 * 2. 点空心星 = 发 `quota://set-primary-requested` 意图给主窗口（面板不直接写 store）；
 * 3. 点已是默认的那颗**不再发**请求（否则白跑一次，且键盘焦点会掉）；
 * 4. 设主成功后胶囊立刻按「主供应商排最前」换位：星已不随胶囊移动，无需抑制窗口；
 * 5. 单供应商时胶囊行与星标都不渲染。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { enableAutoUnmount, flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { createPinia } from 'pinia'
import { setupMyUII18n } from 'myui'
import { i18n } from '@/languages'
import FloatPanel from '@/views/float-panel/index.vue'
import * as commands from '@/api/omp/commands'
import { emitChannelRequest, listenChannel } from '@/api/omp/bridge'
import type { QuotaBroadcast, QuotaSnapshot } from '@/api/omp/types'

/** 监听句柄登记处：测试要手动推广播，模拟主窗口改完 store 后的回传 */
const { channelHandlers } = vi.hoisted(() => ({
  channelHandlers: new Map<string, (payload: unknown) => void>(),
}))

/** 用例超时提前失败时残留的组件会继续跑异步监听并污染后续用例 */
enableAutoUnmount(afterEach)

vi.mock('@/api/omp/commands', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/api/omp/commands')>()
  return {
    ...actual,
    lastQuota: vi.fn(),
    floatPanelPinned: vi.fn(),
    quotaRefreshAll: vi.fn(),
    zcodeResetStatus: vi.fn(),
    zcodeResetIdempotencyKey: vi.fn(),
    zcodeResetUse: vi.fn(),
    openLoginCapture: vi.fn(),
  }
})

vi.mock('@/api/omp/bridge', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/api/omp/bridge')>()
  return {
    ...actual,
    // 测试环境没有 Tauri：登记 handler 后给一个可退订的空句柄
    listenChannel: vi.fn().mockImplementation((name: string, handler: (payload: unknown) => void) => {
      channelHandlers.set(name, handler)
      return Promise.resolve(() => undefined)
    }),
    emitChannelRequest: vi.fn().mockResolvedValue(undefined),
    isTauriRuntime: vi.fn(() => false),
  }
})

setupMyUII18n(i18n)

function snapshot(providerId: string, providerName: string): QuotaSnapshot {
  return {
    providerId,
    providerName,
    planName: 'pro',
    // 非智谱域名：可重置额度区不出现，用例只关心 tab 与星标
    baseUrl: 'https://api.minimax.io/v1',
    accountLabel: 'test@example.com',
    metrics: [],
    fetchedAt: '2026-10-11T00:00:00Z',
  }
}

const MINIMAX = snapshot('minimax', 'MiniMax')
const ZHIPU = snapshot('zhipu-coding-plan', '智谱')

async function mountPanel(broadcast: QuotaBroadcast | null): Promise<VueWrapper> {
  vi.mocked(commands.lastQuota).mockResolvedValue(broadcast as never)
  vi.mocked(commands.floatPanelPinned).mockResolvedValue(false)
  const wrapper = mount(FloatPanel, {
    global: {
      plugins: [createPinia(), i18n],
    },
  })
  await flushPromises()
  return wrapper
}

/** 模拟主窗口改完 store 后的广播回传 */
function pushBroadcast(broadcast: QuotaBroadcast): void {
  channelHandlers.get('quota://updated')?.(broadcast)
}

/** 面板上的供应商胶囊顺序 */
function tabOrder(wrapper: VueWrapper): string[] {
  return wrapper.findAll('.fp-tab').map((tab) => tab.text())
}

beforeEach(() => {
  channelHandlers.clear()
  vi.mocked(emitChannelRequest).mockClear()
})

describe('悬浮面板 · 「供应商」行末尾的默认供应商星标', () => {
  const broadcast: QuotaBroadcast = { primary: 'minimax', snapshots: [MINIMAX, ZHIPU] }

  it('星标在「供应商」行内、位于值文本之后；胶囊本身不再带星', async () => {
    const wrapper = await mountPanel(broadcast)

    const tabs = wrapper.findAll('.fp-tab')
    expect(tabs).toHaveLength(2)
    // 旧的「⭐ 设为默认供应商」整行按钮与胶囊旁的星都不复存在
    expect(wrapper.find('.fp-primary').exists()).toBe(false)
    expect(wrapper.find('.fp-tab-star').exists()).toBe(false)

    const providerRow = wrapper.find('.fp-row-provider')
    expect(providerRow.exists()).toBe(true)
    const value = providerRow.find('.fp-row-value')
    const star = providerRow.find('.fp-provider-star')
    expect(star.exists()).toBe(true)
    // DOM 顺序即视觉顺序：星在值之后（flex 靠右）
    expect(value.element.compareDocumentPosition(star.element) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    // 默认展示第一家（primary=minimax），星跟着当前查看的这家
    expect(value.text()).toBe('MiniMax')
  })

  it('默认供应商的星实心且不可点，其余空心可点', async () => {
    const wrapper = await mountPanel(broadcast)

    let star = wrapper.find('.fp-provider-star')
    expect(star.classes()).toContain('is-primary')
    expect(star.attributes('aria-disabled')).toBe('true')

    // 切到另一家查看：星随「当前查看的供应商」变，这家不是默认 → 空心可点
    await wrapper.findAll('.fp-tab')[1]!.trigger('click')
    star = wrapper.find('.fp-provider-star')
    expect(star.classes()).not.toContain('is-primary')
    expect(star.attributes('aria-disabled')).toBe('false')
  })

  it('点空心星发「设为主供应商」意图给主窗口（面板不直接写 store）', async () => {
    const wrapper = await mountPanel(broadcast)

    await wrapper.findAll('.fp-tab')[1]!.trigger('click')
    await wrapper.find('.fp-provider-star').trigger('click')

    expect(emitChannelRequest).toHaveBeenCalledExactlyOnceWith('quota://set-primary-requested', {
      providerId: 'zhipu-coding-plan',
    })
  })

  it('点已是默认的那颗不再发请求', async () => {
    const wrapper = await mountPanel(broadcast)

    await wrapper.find('.fp-provider-star').trigger('click')

    expect(emitChannelRequest).not.toHaveBeenCalled()
  })

  it('设主成功后胶囊立刻把主供应商排到最前（不再有抑制窗口）', async () => {
    const wrapper = await mountPanel(broadcast)
    expect(tabOrder(wrapper)).toEqual(['MiniMax', '智谱'])

    await wrapper.findAll('.fp-tab')[1]!.trigger('click')
    await wrapper.find('.fp-provider-star').trigger('click')
    // 主窗口改完 store 后回传：primary 变成 zhipu-coding-plan
    pushBroadcast({ primary: 'zhipu-coding-plan', snapshots: [MINIMAX, ZHIPU] })
    await flushPromises()

    expect(tabOrder(wrapper)).toEqual(['智谱', 'MiniMax'])
    // 星实心跟着 primary 走
    expect(wrapper.find('.fp-provider-star').classes()).toContain('is-primary')
  })

  it('单供应商时胶囊行与星标都不渲染（无需选默认）', async () => {
    const wrapper = await mountPanel({ primary: 'minimax', snapshots: [MINIMAX] })

    expect(wrapper.find('.fp-tabs').exists()).toBe(false)
    expect(wrapper.find('.fp-provider-star').exists()).toBe(false)
  })
})
