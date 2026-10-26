/**
 * 悬浮面板 · MiniMax 积分余额与「积分自动消耗」开关（2026-10-16）
 *
 * 打的是**消费者看得见的行为**，不测实现细节：
 * 1. 只对 MiniMax 套餐站渲染积分区，其它供应商（智谱等）完全不出现；
 * 2. 余额主数字来自 `remaining_credits`；无数据（未拉到）显示「—」，
 *    拉到 0 显示「0」——两者含义不同，不能混成一个「0」；
 * 3. 开关点击发 `minimax_credit_set_fallback(enabled)`，参数取当前值的反面；
 * 4. 写失败时按服务端回读值回滚（不出现「开关显示开着、实际没开」的假象）；
 * 5. 切换供应商时迟到响应不得覆盖新一轮结果（序号保护）；
 * 6. 未登录（取数报错）时不显示余额与开关，只显示原因 + 「去登录」。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { enableAutoUnmount, flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { createPinia } from 'pinia'
import { setupMyUII18n } from 'myui'
import { i18n } from '@/languages'
import FloatPanel from '@/views/float-panel/index.vue'
import * as commands from '@/api/omp/commands'
import type { QuotaBroadcast, QuotaSnapshot } from '@/api/omp/types'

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
    listenChannel: vi.fn().mockResolvedValue(() => undefined),
    emitChannelRequest: vi.fn().mockResolvedValue(undefined),
    isTauriRuntime: vi.fn(() => false),
  }
})

setupMyUII18n(i18n)

function snapshot(providerId: string, providerName: string, baseUrl: string, accountProfile = providerId): QuotaSnapshot {
  return {
    providerId,
    providerName,
    planName: 'pro',
    baseUrl,
    accountLabel: 'test@example.com',
    metrics: [],
    fetchedAt: '2026-10-16T00:00:00Z',
    accountProfile,
  }
}

const MINIMAX = snapshot('minimax', 'MiniMax', 'https://api.minimaxi.com/v1')
const ZHIPU = snapshot('zhipu', '智谱', 'https://open.bigmodel.cn/api/paas/v4', 'zcode')

/** 一次成功的余额读取 */
function credit(remaining: number, fallbackEnabled = false) {
  return {
    totalCredits: remaining,
    usedCredits: 0,
    remainingCredits: remaining,
    fallbackEnabled,
    accountLabel: 'test@example.com',
  }
}

async function mountPanel(
  broadcast: QuotaBroadcast,
  creditOverride?: { value?: unknown; error?: Error },
): Promise<VueWrapper> {
  vi.mocked(commands.lastQuota).mockResolvedValue(broadcast as never)
  vi.mocked(commands.floatPanelPinned).mockResolvedValue(false)
  // 默认无券：重置区走「无可用券」分支，不影响积分区
  vi.mocked(commands.minimaxResetStatus).mockResolvedValue({ accountLabel: '', cards: [], total: 0, fetchedAt: '' } as never)
  // 覆盖必须在 mount 之前设好：组件挂载即拉数，之后改 mock 无效
  if (creditOverride?.error) vi.mocked(commands.minimaxCreditStatus).mockRejectedValue(creditOverride.error as never)
  else vi.mocked(commands.minimaxCreditStatus).mockResolvedValue((creditOverride?.value ?? credit(900, true)) as never)
  const wrapper = mount(FloatPanel, { global: { plugins: [createPinia(), i18n] } })
  await flushPromises()
  return wrapper
}

/** 切到指定供应商胶囊 */
async function selectTab(wrapper: VueWrapper, index: number): Promise<void> {
  await wrapper.findAll('.fp-tab')[index]!.trigger('click')
  await flushPromises()
}

beforeEach(() => {
  vi.mocked(commands.minimaxCreditStatus).mockReset()
  vi.mocked(commands.minimaxCreditSetFallback).mockReset()
})

describe('悬浮面板 · MiniMax 积分余额', () => {
  const broadcast: QuotaBroadcast = { primary: 'minimax', snapshots: [MINIMAX] }

  it('MiniMax 套餐站渲染积分区，余额显示 remaining_credits', async () => {
    const wrapper = await mountPanel(broadcast)

    const value = wrapper.find('.fp-credit-value')
    expect(value.exists()).toBe(true)
    expect(value.text()).toBe('900')
    expect(wrapper.find('.fp-credit-unit').text()).toBeTruthy()
  })

  it('非 MiniMax 供应商完全不渲染积分区', async () => {
    const wrapper = await mountPanel({ primary: 'zhipu', snapshots: [ZHIPU] })

    expect(wrapper.find('.fp-credit').exists()).toBe(false)
    expect(commands.minimaxCreditStatus).not.toHaveBeenCalled()
  })

  it('0 积分显示「0」而不是「—」：拉到 0 与没拉到是两件事', async () => {
    const wrapper = await mountPanel(broadcast, { value: credit(0, true) })

    const value = wrapper.find('.fp-credit-value')
    expect(value.text()).toBe('0')
    // 0 值降为弱化色（不发红：0 积分不是错误，是未充值）
    expect(value.classes()).toContain('is-zero')
  })

  it('未拉到余额时只显示原因与「去登录」，不摆一个假的 0', async () => {
    const wrapper = await mountPanel(broadcast, { error: new Error('尚未获取 MiniMax 登录信息') })

    expect(wrapper.find('.fp-credit-value').exists()).toBe(false)
    expect(wrapper.find('.fp-credit-error').text()).toContain('尚未获取 MiniMax 登录信息')
    expect(wrapper.find('.fp-credit-login').exists()).toBe(true)
  })
})

describe('悬浮面板 · 积分自动消耗开关', () => {
  const broadcast: QuotaBroadcast = { primary: 'minimax', snapshots: [MINIMAX] }

  it('开关状态反映服务端返回值，点击发反面值', async () => {
    const wrapper = await mountPanel(broadcast)

    const toggle = wrapper.find('.fp-switch')
    expect(toggle.attributes('aria-checked')).toBe('true')

    vi.mocked(commands.minimaxCreditSetFallback).mockResolvedValue({ fallbackEnabled: false } as never)
    await toggle.trigger('click')
    await flushPromises()

    // 写入必须带上当前供应商 id：两个 MiniMax 账号各自独立，不带就会写到别人账号上
    expect(commands.minimaxCreditSetFallback).toHaveBeenCalledWith('minimax', false)
    // 以服务端回读值收敛：写成功后 UI 跟着翻
    expect(wrapper.find('.fp-switch').attributes('aria-checked')).toBe('false')
  })

  it('写失败时按服务端回读值回滚，不出现「显示开着、实际没开」', async () => {
    const wrapper = await mountPanel(broadcast)
    vi.mocked(commands.minimaxCreditSetFallback).mockRejectedValue(new Error('boom') as never)

    await wrapper.find('.fp-switch').trigger('click')
    await flushPromises()

    // 失败后回读一次真实状态：仍应是原来的 true
    expect(commands.minimaxCreditStatus).toHaveBeenCalledTimes(2)
    expect(wrapper.find('.fp-switch').attributes('aria-checked')).toBe('true')
  })

  it('连续快点点不并发写：写入中禁用', async () => {
    const wrapper = await mountPanel(broadcast)
    // 挂起不 resolve，模拟写入中的窗口期
    let release: (v: unknown) => void = () => undefined
    vi.mocked(commands.minimaxCreditSetFallback).mockImplementation(
      () => new Promise((resolve) => { release = resolve }) as never,
    )

    await wrapper.find('.fp-switch').trigger('click')
    await flushPromises()
    await wrapper.find('.fp-switch').trigger('click')
    await flushPromises()

    expect(commands.minimaxCreditSetFallback).toHaveBeenCalledTimes(1)
    release({ fallbackEnabled: false })
    await flushPromises()
  })
})

describe('悬浮面板 · 供应商切换与积分', () => {
  it('从 MiniMax 切走再切回，积分状态随之重取且不串号', async () => {
    vi.mocked(commands.lastQuota).mockResolvedValue({ primary: 'minimax', snapshots: [MINIMAX, ZHIPU] } as never)
    vi.mocked(commands.floatPanelPinned).mockResolvedValue(false)
    vi.mocked(commands.minimaxResetStatus).mockResolvedValue({ accountLabel: '', cards: [], total: 0, fetchedAt: '' } as never)
    vi.mocked(commands.minimaxCreditStatus).mockResolvedValue(credit(900, true) as never)

    const wrapper = mount(FloatPanel, { global: { plugins: [createPinia(), i18n] } })
    await flushPromises()
    expect(wrapper.find('.fp-credit-value').text()).toBe('900')

    // 切到智谱：积分区应整体消失
    await selectTab(wrapper, 1)
    expect(wrapper.find('.fp-credit').exists()).toBe(false)

    // 切回 MiniMax：重新拉取，余额再现
    vi.mocked(commands.minimaxCreditStatus).mockResolvedValue(credit(120, false) as never)
    await selectTab(wrapper, 0)
    expect(wrapper.find('.fp-credit-value').text()).toBe('120')
    expect(wrapper.find('.fp-switch').attributes('aria-checked')).toBe('false')
  })

  /**
   * 同一家的两个账号（minimax / minimax-wu）各看各的券与积分：
   * 以前会话凭据写死在一个档案上，两个胶囊显示的是同一份套餐数据，
   * 切过去以为没生效。这里锁住「取数带的是当前那家的账号档案」。
   */
  it('同一家两个供应商：取券与积分都按当前查看的那家', async () => {
    const MINIMAX_WU = snapshot('minimax-wu', 'minimax-wu', 'https://api.minimaxi.com/v1')
    vi.mocked(commands.lastQuota).mockResolvedValue({ primary: 'minimax', snapshots: [MINIMAX, MINIMAX_WU] } as never)
    vi.mocked(commands.floatPanelPinned).mockResolvedValue(false)
    vi.mocked(commands.minimaxResetStatus).mockImplementation(
      async (accountProfile: string) =>
        ({
          accountLabel: accountProfile,
          cards: accountProfile === 'minimax-wu' ? [{ cardId: 'wu-card' }] : [{ cardId: 'a' }, { cardId: 'b' }],
          total: 0,
          fetchedAt: '',
        }) as never,
    )
    vi.mocked(commands.minimaxCreditStatus).mockImplementation(
      async (accountProfile: string) => credit(accountProfile === 'minimax-wu' ? 42 : 900, false) as never,
    )

    const wrapper = mount(FloatPanel, { global: { plugins: [createPinia(), i18n] } })
    await flushPromises()

    expect(commands.minimaxCreditStatus).toHaveBeenLastCalledWith('minimax')
    expect(wrapper.find('.fp-credit-value').text()).toBe('900')

    // 切到第二家：请求必须换成它自己的档案，数字跟着换
    await selectTab(wrapper, 1)
    expect(commands.minimaxResetStatus).toHaveBeenLastCalledWith('minimax-wu')
    expect(commands.minimaxCreditStatus).toHaveBeenLastCalledWith('minimax-wu')
    expect(wrapper.find('.fp-credit-value').text()).toBe('42')
  })

  /**
   * 智谱的账号档案**不等于** provider id：存量登录态挂在内置 `zcode` 档案下，
   * 而 provider id 是 `zhipu-coding-plan`。取错键就是「明明登录了却说未登录」。
   */
  it('智谱按账号档案取重置次数，不按 provider id', async () => {
    const PLAN = snapshot('zhipu-coding-plan', 'zhipu-coding-plan', 'https://open.bigmodel.cn/api/paas/v4', 'zcode')
    vi.mocked(commands.lastQuota).mockResolvedValue({ primary: 'zhipu-coding-plan', snapshots: [PLAN] } as never)
    vi.mocked(commands.floatPanelPinned).mockResolvedValue(false)
    vi.mocked(commands.zcodeResetStatus).mockResolvedValue({
      accountLabel: 'argustang',
      fiveHour: { resetType: 'fiveHour', available: 1, expiresAt: '', lastUsedAt: '' },
      week: { resetType: 'week', available: 1, expiresAt: '', lastUsedAt: '' },
    } as never)

    const wrapper = mount(FloatPanel, { global: { plugins: [createPinia(), i18n] } })
    await flushPromises()

    expect(commands.zcodeResetStatus).toHaveBeenCalledWith('zcode')
    expect(wrapper.find('.fp-reset').exists()).toBe(true)
  })

  it('「去登录」打开的是当前这家（以内置 minimax 档案为模板派生）', async () => {
    const MINIMAX_WU = {
      ...snapshot('minimax-wu', 'minimax-wu', 'https://api.minimaxi.com/v1'),
      captureTemplate: 'minimax',
    }
    vi.mocked(commands.lastQuota).mockResolvedValue({ primary: 'minimax-wu', snapshots: [MINIMAX_WU] } as never)
    vi.mocked(commands.floatPanelPinned).mockResolvedValue(false)
    vi.mocked(commands.minimaxResetStatus).mockRejectedValue(new Error('尚未获取 minimax-wu 的 MiniMax 登录信息') as never)
    vi.mocked(commands.minimaxCreditStatus).mockRejectedValue(new Error('尚未获取 minimax-wu 的 MiniMax 登录信息') as never)

    const wrapper = mount(FloatPanel, { global: { plugins: [createPinia(), i18n] } })
    await flushPromises()

    const login = wrapper.find('.fp-credit-login')
    expect(login.exists()).toBe(true)
    await login.trigger('click')
    await flushPromises()

    expect(commands.openLoginCapture).toHaveBeenCalledWith('minimax-wu', 'minimax')
  })
})