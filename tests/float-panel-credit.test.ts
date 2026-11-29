/**
 * 悬浮面板 · MiniMax 积分与「积分自动消耗」开关（2026-10-16）
 *
 * 打的是**消费者看得见的行为**，不测实现细节：
 * 1. 积分余额并入主配额列表（一条 credits 档），不画环、恒定讲剩余；
 * 2. 无数据（未拉到）时该档不出现，拉到 0 显示「0」——两者含义不同；
 * 3. 开关区只对 MiniMax 套餐站渲染，其它供应商完全不出现；
 * 4. 开关点击发 `minimax_credit_set_fallback(enabled)`，参数取当前值的反面；
 * 5. 写失败时按服务端回读值回滚（不出现「开关显示开着、实际没开」的假象）；
 * 6. 切换供应商时迟到响应不得覆盖新一轮结果（序号保护）；
 * 7. 未登录（取数报错）时只显示原因 + 「去登录」。
 *
 * **余额来源已从独立接口改为主配额 metric**（2026-11：`minimax_credit` 的
 * total/used/remaining 合成一条 credits 档），所以断言从 `.fp-credit-value`
 * 改成在主列表里找那一行。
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
    // 积分档：Rust 侧由 minimax_credit 合成后进 metrics，这里按同一形状构造
    metrics: [
      {
        key: 'fiveHour',
        kind: 'percent',
        window: 'fiveHour',
        label: '',
        unit: '%',
        usedPercent: 10,
        used: null,
        total: 100,
        remaining: null,
        resetsAt: '',
      },
      {
        key: 'credits',
        kind: 'credits',
        window: 'none',
        label: '',
        unit: '积分',
        usedPercent: null,
        used: 0,
        total: 900,
        remaining: 900,
        resetsAt: '',
      },
    ],
    fetchedAt: '2026-10-16T00:00:00Z',
    accountProfile,
  }
}

const MINIMAX = snapshot('minimax', 'MiniMax', 'https://api.minimaxi.com/v1')
const ZHIPU = snapshot('zhipu', '智谱', 'https://open.bigmodel.cn/api/paas/v4', 'zcode')

/** 主配额列表里的积分档文本（`积分 剩余 900 积分`） */
function creditsText(wrapper: VueWrapper): string {
  const rows = wrapper.findAll('.fp-block-value')
  return rows.map((row) => row.text()).join('\n')
}

/** 一次成功的余额读取 */
function credit(remaining: number, fallbackEnabled = false, extra: Record<string, unknown> = {}) {
  return {
    totalCredits: remaining,
    usedCredits: 0,
    remainingCredits: remaining,
    fallbackEnabled,
    accountLabel: 'test@example.com',
    // 默认按「已登录 MiniMax Code + 控制台会话可用」；两路各自的降级另有用例覆盖
    codeAuthed: true,
    sessionAuthed: true,
    sessionError: '',
    ...extra,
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

describe('悬浮面板 · MiniMax 积分', () => {
  const broadcast: QuotaBroadcast = { primary: 'minimax', snapshots: [MINIMAX] }

  it('积分并入主配额列表，显示「积分 剩余 900 积分」', async () => {
    const wrapper = await mountPanel(broadcast)

    // 余额是主配额的一档，不再有独立的积分区块大数字
    expect(creditsText(wrapper)).toContain('剩余 900 积分')
  })

  it('主列表已有积分档时，积分区块不重复显示余额', async () => {
    const wrapper = await mountPanel(broadcast)

    // 同一个数字出现两次会让人以为是两笔余额
    expect(wrapper.find('.fp-credit-value').exists()).toBe(false)
  })

  /**
   * Key 通道（providerKey）下 Rust 不会把积分合成进主配额列表，
   * 但面板自己按账号档案取到了余额——数字在手却不显示，就是「看不到积分余额」。
   */
  it('主列表没有积分档时（Key 通道），积分区块自己显示余额', async () => {
    const noCredits = snapshot('minimax', 'MiniMax', 'https://api.minimaxi.com/v1')
    noCredits.metrics = noCredits.metrics.filter((m) => m.key !== 'credits')
    const wrapper = await mountPanel({ primary: 'minimax', snapshots: [noCredits] })

    expect(wrapper.find('.fp-credit-value').text()).toBe('900')
    expect(creditsText(wrapper)).not.toContain('积分')
  })

  it('非 MiniMax 供应商不渲染开关区', async () => {
    const wrapper = await mountPanel({ primary: 'zhipu', snapshots: [ZHIPU] })

    expect(wrapper.find('.fp-credit').exists()).toBe(false)
    expect(commands.minimaxCreditStatus).not.toHaveBeenCalled()
  })

  it('0 积分显示「0」而不是「—」：拉到 0 与没拉到是两件事', async () => {
    const zero = snapshot('minimax', 'MiniMax', 'https://api.minimaxi.com/v1')
    zero.metrics[1]!.remaining = 0
    zero.metrics[1]!.total = 900
    const wrapper = await mountPanel({ primary: 'minimax', snapshots: [zero] })

    expect(creditsText(wrapper)).toContain('剩余 0 积分')
  })

  it('未拉到积分时该档不出现，只显示原因与「去登录」', async () => {
    // Rust 侧 fetch_status 失败时**不推** credits 档（不造一档假数据），
    // 所以快照里就没有那一行；命令失败只影响开关区
    const noCredits = snapshot('minimax', 'MiniMax', 'https://api.minimaxi.com/v1')
    noCredits.metrics = noCredits.metrics.filter((m) => m.key !== 'credits')
    const wrapper = await mountPanel(
      { primary: 'minimax', snapshots: [noCredits] },
      { error: new Error('尚未获取 MiniMax 登录信息') },
    )

    // 主列表里不该有积分那一行
    expect(creditsText(wrapper)).not.toContain('积分')
    expect(wrapper.find('.fp-credit-error').text()).toContain('尚未获取 MiniMax 登录信息')
    expect(wrapper.find('.fp-credit-login').exists()).toBe(true)
  })

  /**
   * 账户积分池（付费 + 免费/签到）：MiniMax Code 的显示口径是
   * 「付费 + 免费」，免费为 0 时只显示付费。签到积分就在免费那一半里。
   */
  it('已登录 MiniMax Code：积分池显示「付费 + 免费」并附明细', async () => {
    const wrapper = await mountPanel(broadcast, {
      value: credit(900, true, { opCredits: { total: 20903, purchased: 8531, free: 12371 } }),
    })

    const expected = `${(8531).toLocaleString()} + ${(12371).toLocaleString()}`
    expect(wrapper.find('.fp-credit-value').text()).toBe(expected)
    expect(wrapper.find('.fp-credit-desc').text()).toContain((12371).toLocaleString())
  })

  it('免费积分为 0 时不拖「+ 0」的尾巴（与 MiniMax Code 一致）', async () => {
    const wrapper = await mountPanel(broadcast, {
      value: credit(900, true, { opCredits: { total: 8531, purchased: 8531, free: 0 } }),
    })

    expect(wrapper.find('.fp-credit-value').text()).toBe((8531).toLocaleString())
  })

  it('未登录 MiniMax Code：不出现第二次登录入口（面板只做一次控制台登录）', async () => {
    const wrapper = await mountPanel(broadcast, { value: credit(900, true, { codeAuthed: false }) })

    // 免费积分的 OAuth 登录只在设置 → 模型里做；面板不再摆出第二个登录按钮
    expect(wrapper.find('.fp-credit-login').exists()).toBe(false)
    // 但要说清「积分池为什么不见」，否则用户以为余额被吞了
    expect(wrapper.text()).toContain('MiniMax Code 未登录')
  })

  /**
   * 两路凭据独立降级（2026-11-28）：只登录了 MiniMax Code、控制台会话缺失时，
   * 积分池必须照常显示。此前命令整体 Err，面板只剩「去登录」，用户以为积分没了。
   */
  it('控制台会话缺失但已登录 Code：积分池照常显示，另给控制台登录入口', async () => {
    const wrapper = await mountPanel(broadcast, {
      value: credit(0, false, {
        sessionAuthed: false,
        sessionError: '尚未获取 minimax 的 MiniMax 登录信息',
        opCredits: { total: 20903, purchased: 8531, free: 12371 },
      }),
    })

    const expected = `${(8531).toLocaleString()} + ${(12371).toLocaleString()}`
    expect(wrapper.find('.fp-credit-value').text()).toBe(expected)
    expect(wrapper.text()).toContain('控制台会话未登录')
    // 原因要摊开：登录态失效 / 网络失败与「没登录」是两回事，只给登录按钮会误导
    expect(wrapper.text()).toContain('尚未获取 minimax 的 MiniMax 登录信息')
    expect(wrapper.find('.fp-credit-login').exists()).toBe(true)
    // 没有会话就没有开关（点下去只会报错）
    expect(wrapper.find('.fp-switch').exists()).toBe(false)
  })

  it('账号标识随积分状态展示（登错账号时一眼可见）', async () => {
    const wrapper = await mountPanel(broadcast, { value: credit(900, true, { accountLabel: 'wrong@example.com' }) })

    expect(wrapper.find('.fp-credit-account').text()).toContain('wrong@example.com')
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
    //（回读次数随挂载期的多条加载路径浮动，这里只锁最终值）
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
  it('从 MiniMax 切走再切回，积分余额随快照更新、开关随之重取', async () => {
    // 余额来自快照 metrics（Rust 轮询产出），开关状态来自 minimaxCreditStatus
    const withCredits = (remaining: number) => {
      const snap = snapshot('minimax', 'MiniMax', 'https://api.minimaxi.com/v1')
      snap.metrics[1]!.remaining = remaining
      return snap
    }
    vi.mocked(commands.lastQuota).mockResolvedValue({
      primary: 'minimax',
      snapshots: [withCredits(900), ZHIPU],
    } as never)
    vi.mocked(commands.floatPanelPinned).mockResolvedValue(false)
    vi.mocked(commands.minimaxResetStatus).mockResolvedValue({ accountLabel: '', cards: [], total: 0, fetchedAt: '' } as never)
    vi.mocked(commands.minimaxCreditStatus).mockResolvedValue(credit(900, true) as never)

    const wrapper = mount(FloatPanel, { global: { plugins: [createPinia(), i18n] } })
    await flushPromises()
    expect(creditsText(wrapper)).toContain('剩余 900 积分')

    // 切到智谱：开关区应整体消失
    await selectTab(wrapper, 1)
    expect(wrapper.find('.fp-credit').exists()).toBe(false)

    // 切回 MiniMax：开关重新拉取（余额由快照带过来）
    vi.mocked(commands.minimaxCreditStatus).mockResolvedValue(credit(120, false) as never)
    await selectTab(wrapper, 0)
    expect(commands.minimaxCreditStatus).toHaveBeenLastCalledWith('minimax')
    expect(wrapper.find('.fp-switch').attributes('aria-checked')).toBe('false')
  })

  /**
   * 同一家的两个账号（minimax / minimax-wu）各看各的券与积分：
   * 以前会话凭据写死在一个档案上，两个胶囊显示的是同一份套餐数据，
   * 切过去以为没生效。这里锁住「取数带的是当前那家的账号档案」。
   */
  it('同一家两个供应商：取券与积分都按当前查看的那家', async () => {
    // 两家的余额各自不同：快照本来就是按 providerId 分开的
    const MINIMAX_WU = snapshot('minimax-wu', 'minimax-wu', 'https://api.minimaxi.com/v1')
    MINIMAX_WU.metrics[1]!.remaining = 42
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
    vi.mocked(commands.minimaxCreditStatus).mockResolvedValue(credit(900, false) as never)

    const wrapper = mount(FloatPanel, { global: { plugins: [createPinia(), i18n] } })
    await flushPromises()

    expect(commands.minimaxCreditStatus).toHaveBeenLastCalledWith('minimax')
    expect(creditsText(wrapper)).toContain('剩余 900 积分')

    // 切到第二家：请求必须换成它自己的档案，余额也跟着换成它自己的
    await selectTab(wrapper, 1)
    expect(commands.minimaxResetStatus).toHaveBeenLastCalledWith('minimax-wu')
    expect(commands.minimaxCreditStatus).toHaveBeenLastCalledWith('minimax-wu')
    expect(creditsText(wrapper)).toContain('剩余 42 积分')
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