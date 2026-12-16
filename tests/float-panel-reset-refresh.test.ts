/**
 * 悬浮面板 · 重置成功后立刻重查配额。
 *
 * 重置改的是服务端用量，面板上显示的数字还是重置前那轮查询的结果；
 * 只重取「重置次数」（loadResetStatus）会留下「次数已扣、用量没降」的错位，
 * 而下一轮轮询要等 30 秒。两条重置路径（智谱按时间窗 / MiniMax 按券）都要触发重查。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { enableAutoUnmount, flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { createPinia } from 'pinia'
import { setupMyUII18n } from 'myui'
import { i18n } from '@/languages'
import FloatPanel from '@/views/float-panel/index.vue'
import * as commands from '@/api/omp/commands'
import { emitChannelRequest } from '@/api/omp/bridge'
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

/** 已用 95% 的两档：达到重置门槛，按钮可点 */
function zhipuSnapshot(): QuotaSnapshot {
  return {
    providerId: 'zhipu',
    providerName: '智谱',
    planName: 'pro',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    accountLabel: 'test@example.com',
    metrics: [
      { key: 'fiveHour', kind: 'percent', window: 'fiveHour', label: '', unit: '%', usedPercent: 95, used: null, total: null, remaining: null, resetsAt: '' },
      { key: 'week', kind: 'percent', window: 'week', label: '', unit: '%', usedPercent: 95, used: null, total: null, remaining: null, resetsAt: '' },
    ],
    fetchedAt: '2026-10-19T00:00:00Z',
    // 账号档案：存量智谱登录态挂在内置 `zcode` 档案下（不等于 provider id）
    accountProfile: 'zcode',
  }
}

const broadcast: QuotaBroadcast = { primary: 'zhipu', snapshots: [zhipuSnapshot()] }

async function mountPanel(): Promise<VueWrapper> {
  vi.mocked(commands.lastQuota).mockResolvedValue(broadcast as never)
  vi.mocked(commands.floatPanelPinned).mockResolvedValue(false)
  vi.mocked(commands.zcodeResetStatus).mockResolvedValue({
    accountLabel: 'test@example.com',
    fiveHour: { resetType: 'fiveHour', available: 1, expiresAt: '2026-12-01T00:00:00Z', lastUsedAt: '' },
    week: { resetType: 'week', available: 1, expiresAt: '2026-12-01T00:00:00Z', lastUsedAt: '' },
    hasUnreadHistory: false,
    fetchedAt: '2026-10-19T00:00:00Z',
  } as never)
  const wrapper = mount(FloatPanel, { global: { plugins: [createPinia(), i18n] } })
  await flushPromises()
  return wrapper
}

beforeEach(() => {
  vi.mocked(commands.quotaRefreshAll).mockReset().mockResolvedValue(undefined as never)
  vi.mocked(commands.zcodeResetUse).mockReset()
  vi.mocked(emitChannelRequest).mockClear()
})

describe('悬浮面板 · 重置后刷新配额', () => {
  it('智谱重置成功：先重取重置次数，再重查全部配额', async () => {
    vi.mocked(commands.zcodeResetIdempotencyKey).mockResolvedValue('key' as never)
    vi.mocked(commands.zcodeResetUse).mockResolvedValue({ used: true, remaining: 0 } as never)
    const wrapper = await mountPanel()

    const buttons = wrapper.findAll('.fp-reset-btn')
    expect(buttons.length).toBe(2)
    await buttons[0]!.trigger('click')
    await flushPromises()

    expect(commands.zcodeResetUse).toHaveBeenCalledTimes(1)
    // 刷新走主窗口的配额 store（已删 / 禁用的供应商在那里过滤），不直连 Rust 全量查询
    expect(emitChannelRequest).toHaveBeenCalledWith('quota://refresh-requested', {})
  })

  it('重置未生效（used=false）也重查：幂等重放可能回 false 但额度已生效', async () => {
    vi.mocked(commands.zcodeResetIdempotencyKey).mockResolvedValue('key' as never)
    vi.mocked(commands.zcodeResetUse).mockResolvedValue({ used: false, remaining: 1 } as never)
    const wrapper = await mountPanel()

    await wrapper.findAll('.fp-reset-btn')[0]!.trigger('click')
    await flushPromises()

    expect(emitChannelRequest).toHaveBeenCalledWith('quota://refresh-requested', {})
  })
})

describe('悬浮面板 · StepFun 登录态失效', () => {
  /** StepFun 快照：订阅额度查询失败（登录态没了），API 域名标识供应商 */
  function stepSnapshot(): QuotaSnapshot {
    return {
      providerId: 'stepfun',
      providerName: 'StepFun',
      planName: '',
      baseUrl: 'https://api.stepfun.com',
      accountLabel: '',
      metrics: [],
      fetchedAt: '2026-10-19T00:00:00Z',
      error: 'StepFun 控制台登录态已失效，请重新登录阶跃星辰账号',
      // 账号档案：StepFun 内置档案 id 是 `stepfun`
      accountProfile: 'stepfun',
    }
  }

  it('登录态失效时给出「去登录」入口，且打开的是该账号的档案', async () => {
    vi.mocked(commands.lastQuota).mockResolvedValue({
      primary: 'stepfun',
      snapshots: [stepSnapshot()],
    } as never)
    vi.mocked(commands.floatPanelPinned).mockResolvedValue(false)
    const wrapper = mount(FloatPanel, { global: { plugins: [createPinia(), i18n] } })
    await flushPromises()

    // StepFun 没有重置券/次数概念：不展示重置区
    expect(wrapper.find('.fp-reset').exists()).toBe(false)

    const login = wrapper.find('.fp-reset-login')
    expect(login.exists()).toBe(true)
    await login.trigger('click')
    await flushPromises()

    expect(commands.openLoginCapture).toHaveBeenCalledWith('stepfun', undefined)
  })
})
