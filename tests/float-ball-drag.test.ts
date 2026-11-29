/**
 * 悬浮球 · 拖动与单击的互斥。
 *
 * 拖动本身在 Rust 侧（球窗收不到 mousedown，见 float.rs 的全局输入监视）；
 * 前端只剩一件事：拖动结束（`window://dragged`）后短暂忽略紧随其后的 click，
 * 否则「拖完松手」会被当成单击去切换面板固定态。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { enableAutoUnmount, flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { createPinia } from 'pinia'
import { setupMyUII18n } from 'myui'
import { i18n } from '@/languages'
import FloatBall from '@/views/float-ball/index.vue'
import * as commands from '@/api/omp/commands'

enableAutoUnmount(afterEach)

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
    emitBallEnter: vi.fn().mockResolvedValue(undefined),
    emitBallLeave: vi.fn().mockResolvedValue(undefined),
    toggleFloatPanelPin: vi.fn(),
    showMainWindow: vi.fn(),
    floatOpenMenu: vi.fn(),
  }
})

vi.mock('@/api/omp/bridge', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/api/omp/bridge')>()
  return {
    ...actual,
    // 频道监听在 onMounted 里受 isTauriRuntime 闸门保护：测试要拿到 handler 必须放行
    isTauriRuntime: vi.fn(() => true),
    listenChannel: vi.fn(async (channel: string, handler: (payload: unknown) => void) => {
      channels.set(channel, handler)
      return () => undefined
    }),
  }
})

setupMyUII18n(i18n)

async function mountBall(): Promise<VueWrapper> {
  vi.mocked(commands.lastQuota).mockResolvedValue(null as never)
  vi.mocked(commands.floatPanelPinned).mockResolvedValue(false)
  const wrapper = mount(FloatBall, { global: { plugins: [createPinia(), i18n] } })
  await flushPromises()
  return wrapper
}

beforeEach(() => {
  channels.clear()
  vi.mocked(commands.toggleFloatPanelPin).mockReset()
  vi.mocked(commands.toggleFloatPanelPin).mockResolvedValue(false)
})

afterEach(() => {
  vi.useRealTimers()
})

describe('悬浮球 · 拖动与单击', () => {
  it('拖动结束后紧随的 click 不切换固定态', async () => {
    vi.useFakeTimers()
    const wrapper = await mountBall()

    channels.get('window://dragged')?.('float-ball')
    await wrapper.find('.fb-ball').trigger('click')
    await vi.advanceTimersByTimeAsync(400)

    expect(commands.toggleFloatPanelPin).not.toHaveBeenCalled()
  })

  it('click 先于拖动广播到达时，定时器到期仍不切换固定态', async () => {
    vi.useFakeTimers()
    const wrapper = await mountBall()

    // 真实时序：松开 → webview 立即派发 click（排定 260ms 定时器）→ Rust 轮询
    // 最多 16ms 后才广播 window://dragged。只在入口判断的旧实现会在这里误 pin。
    await wrapper.find('.fb-ball').trigger('click')
    await vi.advanceTimersByTimeAsync(50)
    channels.get('window://dragged')?.('float-ball')
    await vi.advanceTimersByTimeAsync(400)

    expect(commands.toggleFloatPanelPin).not.toHaveBeenCalled()
  })

  it('抑制窗过去后单击照常生效', async () => {
    vi.useFakeTimers()
    const wrapper = await mountBall()

    channels.get('window://dragged')?.('float-ball')
    await vi.advanceTimersByTimeAsync(500)
    await wrapper.find('.fb-ball').trigger('click')
    await vi.advanceTimersByTimeAsync(400)

    expect(commands.toggleFloatPanelPin).toHaveBeenCalledTimes(1)
  })

  it('其它窗口的拖动广播不影响球的单击', async () => {
    vi.useFakeTimers()
    const wrapper = await mountBall()

    channels.get('window://dragged')?.('desktop-pet')
    await wrapper.find('.fb-ball').trigger('click')
    await vi.advanceTimersByTimeAsync(400)

    expect(commands.toggleFloatPanelPin).toHaveBeenCalledTimes(1)
  })
})
