/**
 * 悬浮球右键菜单契约。
 *
 * 球窗口只有 64×64，HTML 浮层会被窗口边界裁掉，所以菜单必须走原生菜单
 * （`float_open_menu`，与桌宠同款）。这条测试盯三件事：
 *
 * 1. 右键调 `floatOpenMenu`，文案按当前语言传入（含四项，缺一项菜单就少一条）；
 * 2. 没有广播数据时也照常弹菜单——隐藏/固定/唤起主窗口不该依赖配额是否到齐；
 * 3. 菜单动作由 Rust 执行，前端不再二次处理（这里只验证没有多发的命令）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { enableAutoUnmount, flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { createPinia } from 'pinia'
import { setupMyUII18n } from 'myui'
import { i18n } from '@/languages'
import FloatBall from '@/views/float-ball/index.vue'
import * as commands from '@/api/omp/commands'
import type { QuotaBroadcast } from '@/api/omp/types'

enableAutoUnmount(afterEach)

vi.mock('@/api/omp/commands', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/api/omp/commands')>()
  return {
    ...actual,
    lastQuota: vi.fn(),
    floatPanelPinned: vi.fn(),
    floatOpenMenu: vi.fn().mockResolvedValue(undefined),
    showFloatPanel: vi.fn(),
    emitBallLeave: vi.fn(),
    toggleFloatPanelPin: vi.fn(),
    showMainWindow: vi.fn(),
  }
})

vi.mock('@/api/omp/bridge', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/api/omp/bridge')>()
  return {
    ...actual,
    listenChannel: vi.fn().mockResolvedValue(() => undefined),
    isTauriRuntime: vi.fn(() => false),
  }
})

setupMyUII18n(i18n)

const broadcast: QuotaBroadcast = {
  primary: 'minimax',
  snapshots: [
    {
      providerId: 'minimax',
      providerName: 'MiniMax',
      planName: 'pro',
      accountLabel: '',
      metrics: [
        {
          key: 'fiveHour',
          kind: 'percent',
          window: 'fiveHour',
          label: '',
          unit: '%',
          usedPercent: 37,
          used: null,
          total: null,
          remaining: null,
          resetsAt: '',
        },
      ],
      fetchedAt: '2026-11-05T00:00:00Z',
    },
  ],
}

async function mountBall(payload: QuotaBroadcast | null): Promise<VueWrapper> {
  vi.mocked(commands.lastQuota).mockResolvedValue(payload as never)
  vi.mocked(commands.floatPanelPinned).mockResolvedValue(false)
  const wrapper = mount(FloatBall, { global: { plugins: [createPinia(), i18n] } })
  await flushPromises()
  return wrapper
}

beforeEach(() => {
  vi.mocked(commands.floatOpenMenu).mockClear()
  vi.mocked(commands.toggleFloatPanelPin).mockClear()
  vi.mocked(commands.showMainWindow).mockClear()
})

describe('悬浮球 · 右键菜单', () => {
  it('右键弹出原生菜单，四项文案按当前语言传入', async () => {
    const wrapper = await mountBall(broadcast)

    await wrapper.find('.fb-ball').trigger('contextmenu')

    expect(commands.floatOpenMenu).toHaveBeenCalledTimes(1)
    const labels = vi.mocked(commands.floatOpenMenu).mock.calls[0]![0]
    expect(labels).toEqual({
      hide: i18n.global.t('omp.floatBallHide'),
      pin: i18n.global.t('omp.floatBallPin'),
      showMain: i18n.global.t('omp.floatBallShowMain'),
      switchProvider: i18n.global.t('omp.floatBallSwitchProvider'),
    })
    // 四个文案都不能是裸键名或空串（漏词条时界面会显示成 i18n key）
    for (const value of Object.values(labels)) {
      expect(value).toBeTruthy()
      expect(value).not.toContain('omp.')
    }
  })

  it('没有配额广播时同样能弹菜单（隐藏/固定不依赖数据）', async () => {
    const wrapper = await mountBall(null)

    await wrapper.find('.fb-ball').trigger('contextmenu')

    expect(commands.floatOpenMenu).toHaveBeenCalledTimes(1)
  })

  it('右键不触发单击的固定动作（菜单打开不能被当成一次点击）', async () => {
    const wrapper = await mountBall(broadcast)
    const ball = wrapper.find('.fb-ball')

    await ball.trigger('contextmenu')

    expect(commands.toggleFloatPanelPin).not.toHaveBeenCalled()
  })
})
