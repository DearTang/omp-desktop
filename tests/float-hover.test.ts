/**
 * 悬浮球 / 悬浮面板的跨窗口 hover 联动。
 *
 * 两个窗口各管各的鼠标事件，「鼠标在面板上」「鼠标还在球上」必须跨窗口同步，
 * 否则会出现「鼠标明明停在面板/球上，面板却自己消失了」。
 *
 * 这里锁四件事：
 * 1. 球被悬停 → 广播进入事件（面板据此知道鼠标还在球上）；
 * 2. 鼠标在面板内时，球的离开广播**不许**收起面板（哪怕广播晚到）；
 * 3. 鼠标从面板移回球上 → 面板不收起；
 * 4. 鼠标离开面板且不在球上 → 延迟后收起（固定态除外）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { enableAutoUnmount, flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { createPinia } from 'pinia'
import { setupMyUII18n } from 'myui'
import { i18n } from '@/languages'
import FloatBall from '@/views/float-ball/index.vue'
import FloatPanel from '@/views/float-panel/index.vue'
import * as commands from '@/api/omp/commands'

enableAutoUnmount(afterEach)

/** 面板订阅的频道 → 回调（跨窗口事件的唯一入口） */
const { channels } = vi.hoisted(() => ({
  channels: new Map<string, (payload: unknown) => void>(),
}))

vi.mock('@/api/omp/commands', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/api/omp/commands')>()
  return {
    ...actual,
    lastQuota: vi.fn(),
    floatPanelPinned: vi.fn(),
    showFloatPanel: vi.fn().mockResolvedValue(undefined),
    hideFloatPanel: vi.fn().mockResolvedValue(undefined),
    emitBallEnter: vi.fn().mockResolvedValue(undefined),
    emitBallLeave: vi.fn().mockResolvedValue(undefined),
    toggleFloatPanelPin: vi.fn(),
    showMainWindow: vi.fn(),
    quotaRefreshAll: vi.fn(),
    zcodeResetStatus: vi.fn(),
    zcodeResetIdempotencyKey: vi.fn(),
    zcodeResetUse: vi.fn(),
    minimaxResetStatus: vi.fn(),
    minimaxResetUse: vi.fn(),
    minimaxCreditStatus: vi.fn(),
    minimaxCreditSetFallback: vi.fn(),
    openLoginCapture: vi.fn(),
  }
})

vi.mock('@/api/omp/bridge', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/api/omp/bridge')>()
  return {
    ...actual,
    listenChannel: vi.fn(async (channel: string, handler: (payload: unknown) => void) => {
      channels.set(channel, handler)
      return () => undefined
    }),
    emitChannelRequest: vi.fn().mockResolvedValue(undefined),
    isTauriRuntime: vi.fn(() => false),
  }
})

setupMyUII18n(i18n)

/** 面板的延迟收起窗口（与 float-panel 的 HIDE_DELAY 一致） */
const HIDE_DELAY = 250

/** 推进虚拟时钟，越过面板的延迟收起窗口 */
async function passHideWindow(): Promise<void> {
  await vi.advanceTimersByTimeAsync(HIDE_DELAY + 50)
}

async function mountBall(): Promise<VueWrapper> {
  vi.mocked(commands.lastQuota).mockResolvedValue(null as never)
  vi.mocked(commands.floatPanelPinned).mockResolvedValue(false)
  const wrapper = mount(FloatBall, { global: { plugins: [createPinia(), i18n] } })
  await flushPromises()
  return wrapper
}

async function mountPanel(pinned = false): Promise<VueWrapper> {
  channels.clear()
  vi.mocked(commands.lastQuota).mockResolvedValue({ primary: '', snapshots: [] } as never)
  vi.mocked(commands.floatPanelPinned).mockResolvedValue(pinned)
  vi.mocked(commands.minimaxResetStatus).mockResolvedValue({
    accountLabel: '',
    cards: [],
    total: 0,
    fetchedAt: '',
  } as never)
  const wrapper = mount(FloatPanel, { global: { plugins: [createPinia(), i18n] } })
  await flushPromises()
  return wrapper
}

beforeEach(() => {
  vi.mocked(commands.hideFloatPanel).mockClear()
  vi.mocked(commands.emitBallEnter).mockClear()
  vi.mocked(commands.emitBallLeave).mockClear()
  vi.mocked(commands.showFloatPanel).mockClear()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('悬浮球 · hover 广播', () => {
  it('悬停时广播进入事件并显示面板（面板要靠它知道鼠标还在球上）', async () => {
    const wrapper = await mountBall()

    await wrapper.find('.fb-ball').trigger('mouseenter')

    expect(commands.emitBallEnter).toHaveBeenCalled()
    expect(commands.showFloatPanel).toHaveBeenCalled()
  })

  it('离开时广播离开事件', async () => {
    const wrapper = await mountBall()

    await wrapper.find('.fb-ball').trigger('mouseleave')

    expect(commands.emitBallLeave).toHaveBeenCalled()
  })
})

describe('悬浮面板 · 自动收起', () => {
  it('鼠标在面板内时，球的离开广播不许收起面板', async () => {
    const wrapper = await mountPanel()
    vi.useFakeTimers()
    await wrapper.find('.fp-root').trigger('mouseenter')

    channels.get('float://ball-leave')?.(undefined)
    await passHideWindow()

    expect(commands.hideFloatPanel).not.toHaveBeenCalled()
  })

  it('球的离开广播先到、面板进入后到时，面板同样不收起（跨窗口投递乱序）', async () => {
    const wrapper = await mountPanel()
    vi.useFakeTimers()

    // 先到：面板此刻还没收到 mouseenter，会起一个收起定时器
    channels.get('float://ball-leave')?.(undefined)
    // 后到：必须把那次收起取消掉，否则鼠标停在面板上面板却消失了
    await wrapper.find('.fp-root').trigger('mouseenter')
    await passHideWindow()

    expect(commands.hideFloatPanel).not.toHaveBeenCalled()
  })

  it('鼠标从面板移回球上时，面板不收起', async () => {
    const wrapper = await mountPanel()
    vi.useFakeTimers()
    await wrapper.find('.fp-root').trigger('mouseenter')
    await wrapper.find('.fp-root').trigger('mouseleave')

    // 鼠标落到球上：球广播进入，面板知道鼠标还在球上
    channels.get('float://ball-enter')?.(undefined)
    await passHideWindow()

    expect(commands.hideFloatPanel).not.toHaveBeenCalled()
  })

  it('鼠标离开面板且不在球上时，延迟后收起', async () => {
    const wrapper = await mountPanel()
    vi.useFakeTimers()
    await wrapper.find('.fp-root').trigger('mouseenter')

    await wrapper.find('.fp-root').trigger('mouseleave')
    await passHideWindow()

    expect(commands.hideFloatPanel).toHaveBeenCalledTimes(1)
  })

  it('固定态下面板不自动收起', async () => {
    const wrapper = await mountPanel(true)
    vi.useFakeTimers()
    await wrapper.find('.fp-root').trigger('mouseleave')

    await passHideWindow()

    expect(commands.hideFloatPanel).not.toHaveBeenCalled()
  })
})
