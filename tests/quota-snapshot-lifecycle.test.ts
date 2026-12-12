/**
 * 配额快照的生命周期：谁进、谁出、失败长什么样。
 *
 * 用户实测到的问题正落在这里（2026-10-17）：设置里关了 openRouter，
 * 悬浮面板关窗重开、点刷新，它还在；反过来刚启用的 minimax 一直不出现。
 * 两个症状同源：
 * 1. 快照只增不减——`quota://updated` 是逐条合并，从不剔除已停用的源；
 * 2. 查询失败的源**根本不写** `snapshots`（只有成功路径才写），于是
 *    界面既没有这家、也拿不到失败原因，看起来就是「配了没反应」。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import type { QuotaSnapshot, QuotaSource } from '@/api/omp/types'

/** quotaQueryTest 的受控行为：按 providerId 决定成功或失败 */
const queries = new Map<string, { ok: boolean; metrics?: number; error?: string }>()

vi.mock('@/api/omp/commands', () => ({
  broadcastQuota: vi.fn(async () => undefined),
  quotaSourcesGet: vi.fn(async () => []),
  quotaSourcesSet: vi.fn(async () => undefined),
  quotaQueryTest: vi.fn(async (source: QuotaSource) => {
    const plan = queries.get(source.providerId)
    if (!plan) throw new Error(`${source.providerId}: 未注册的查询`)
    if (!plan.ok) throw new Error(plan.error ?? '查询失败')
    return {
      snapshot: {
        providerId: source.providerId,
        providerName: source.providerName,
        planName: '',
        baseUrl: source.baseUrl,
        accountLabel: '',
        metrics: plan.metrics
          ? [{
              key: 'fiveHour',
              kind: 'percent',
              window: 'fiveHour',
              label: '',
              unit: '%',
              usedPercent: plan.metrics,
              used: null,
              total: null,
              remaining: null,
              resetsAt: '',
            }]
          : [],
        fetchedAt: '2026-10-17T00:00:00Z',
      } satisfies QuotaSnapshot,
    }
  }),
}))

vi.mock('@/api/omp/bridge', () => ({
  isTauriRuntime: () => false,
  canInvokeCommands: () => true,
  listenChannel: vi.fn(async () => () => undefined),
}))

import { quotaQueryTest } from '@/api/omp/commands'
import { quotaIntervalMs, useQuotaStore } from '@/stores/modules/quota'

function source(providerId: string, enabled = true): QuotaSource {
  return {
    providerId,
    providerName: providerId,
    enabled,
    preset: 'generic-http',
    international: false,
    credential: 'providerKey',
    customCredential: '',
    baseUrl: '',
    extractor: '',
    request: {
      method: 'GET',
      url: '',
      headers: {},
      authHeader: 'bearer',
      body: '',
      timeoutSec: 10,
      planName: [],
      accountLabel: [],
      metrics: [],
    },
    extraVars: {},
  }
}

describe('配额快照生命周期', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    queries.clear()
  })

  it('停用一个源后立即丢掉它的快照，不必等下一轮查询', () => {
    const quota = useQuotaStore()
    quota.sources = [source('minimax'), source('openRouter')]
    quota.snapshots = {
      minimax: { providerId: 'minimax', providerName: 'minimax', planName: '', accountLabel: '', metrics: [], fetchedAt: '' },
      openRouter: { providerId: 'openRouter', providerName: 'openRouter', planName: '', accountLabel: '', metrics: [], fetchedAt: '' },
    }

    quota.saveSources([source('minimax'), source('openRouter', false)])

    expect(Object.keys(quota.snapshots)).toEqual(['minimax'])
    expect(quota.snapshots.openRouter).toBeUndefined()
  })

  it('删除一个源同样清掉它的快照（不只是停用）', () => {
    const quota = useQuotaStore()
    quota.sources = [source('a'), source('b')]
    quota.snapshots = {
      a: { providerId: 'a', providerName: 'a', planName: '', accountLabel: '', metrics: [], fetchedAt: '' },
      b: { providerId: 'b', providerName: 'b', planName: '', accountLabel: '', metrics: [], fetchedAt: '' },
    }

    quota.saveSources([source('a')])

    expect(Object.keys(quota.snapshots)).toEqual(['a'])
  })

  it('查询失败的源仍留下条目并带失败原因（否则面板上看不到这家）', async () => {
    const quota = useQuotaStore()
    quota.sources = [source('minimax')]
    queries.set('minimax', { ok: false, error: '尚未获取 MiniMax 登录信息' })

    await quota.refreshAll()

    const snapshot = quota.snapshots.minimax
    expect(snapshot).toBeDefined()
    expect(snapshot.error).toBe('尚未获取 MiniMax 登录信息')
  })

  it('失败快照按 preset 补默认域名：面板靠它识别供应商、给「去登录」入口', async () => {
    const quota = useQuotaStore()
    const minimax = { ...source('minimax'), preset: 'minimax-coding-plan', baseUrl: '' }
    quota.sources = [minimax]
    queries.set('minimax', { ok: false, error: 'cookie is missing' })

    await quota.refreshAll()

    // api.minimaxi.com 是面板 MINIMAX_HOST_SUFFIXES 能认出的域名
    expect(quota.snapshots.minimax.baseUrl).toBe('https://api.minimaxi.com')
    // 用户显式填过 baseUrl 就用填的，不被默认值覆盖
    const custom = { ...source('custom'), preset: 'minimax-coding-plan', baseUrl: 'https://relay.example.com' }
    quota.sources = [custom]
    queries.set('custom', { ok: false, error: 'x' })
    await quota.refreshAll()
    expect(quota.snapshots.custom.baseUrl).toBe('https://relay.example.com')
  })

  it('失败源不带上一轮的旧数字（陈旧数据冒充当前状态比空着更糟）', async () => {
    const quota = useQuotaStore()
    quota.sources = [source('minimax')]
    quota.snapshots = {
      minimax: {
        providerId: 'minimax',
        providerName: 'minimax',
        planName: '',
        accountLabel: '',
        metrics: [{
          key: 'week',
          kind: 'percent',
          window: 'week',
          label: '',
          unit: '%',
          usedPercent: 42,
          used: null,
          total: null,
          remaining: null,
          resetsAt: '',
        }],
        fetchedAt: '2026-10-16T00:00:00Z',
      },
    }
    queries.set('minimax', { ok: false, error: '登录态失效' })

    await quota.refreshAll()

    expect(quota.snapshots.minimax.metrics).toEqual([])
    expect(quota.snapshots.minimax.error).toBe('登录态失效')
  })

  it('查询成功会清掉上一轮的失败原因', async () => {
    const quota = useQuotaStore()
    quota.sources = [source('minimax')]
    queries.set('minimax', { ok: false, error: '登录态失效' })
    await quota.refreshAll()
    expect(quota.snapshots.minimax.error).toBe('登录态失效')

    queries.set('minimax', { ok: true, metrics: 37 })
    await quota.refreshAll()

    expect(quota.snapshots.minimax.error).toBeUndefined()
    expect(quota.errors.minimax).toBeUndefined()
    expect(quota.snapshots.minimax.metrics[0]?.usedPercent).toBe(37)
  })

  it('失败源降频到 5 分钟，且 refreshDue 只刷已到期源不连带重刷失败源', async () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(new Date('2026-12-12T10:00:00Z'))
      const quota = useQuotaStore()
      quota.sources = [source('healthy'), source('broken')]
      queries.set('healthy', { ok: true, metrics: 20 })
      queries.set('broken', { ok: false, error: '请先填写 API Key' })

      const queryMock = vi.mocked(quotaQueryTest)
      queryMock.mockClear()

      await quota.refreshAll()
      expect(quotaIntervalMs(quota.snapshots.healthy)).toBe(30_000)
      expect(quotaIntervalMs(quota.snapshots.broken)).toBe(5 * 60_000)
      expect(queryMock).toHaveBeenCalledTimes(2)

      // 30 秒后只有正常源到期：失败源仍在 5 分钟退避窗内，不得被连带重刷
      vi.advanceTimersByTime(30_000)
      await quota.refreshDue()
      expect(queryMock).toHaveBeenCalledTimes(3)
      expect(queryMock.mock.calls[2][0].providerId).toBe('healthy')

      // 满 5 分钟后失败源重新到期
      vi.advanceTimersByTime(4 * 60_000 + 30_000)
      await quota.refreshDue()
      const calledAfter5m = queryMock.mock.calls.slice(3).map((call) => call[0].providerId)
      expect(calledAfter5m).toContain('broken')
    } finally {
      useQuotaStore().stopPolling()
      vi.useRealTimers()
    }
  })
})
