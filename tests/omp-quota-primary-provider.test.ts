/**
 * 默认配额供应商的选取规则。
 *
 * 决定悬浮球 / 悬浮面板 / 托盘「优先讲哪一家」：用户在模型管理里点亮的
 * 默认供应商优先；没点亮、或点亮的那家被删/停用时，回落到**第一个启用的源**。
 * 球与面板都读广播里的 primary，规则只此一处，避免「星星说 A、球显示 B」。
 */
import { beforeEach, describe, expect, it } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { useQuotaStore } from '@/stores/modules/quota'
import { useOmpSettingsStore } from '@/stores/modules/omp-settings'
import type { QuotaSource } from '@/api/omp/types'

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

describe('默认配额供应商', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  it('未指定时回落到第一个启用的源，跳过错用与停用的', () => {
    const quota = useQuotaStore()
    quota.sources = [source('off-a', false), source('b'), source('c')]
    expect(quota.primaryProviderId).toBe('b')
  })

  it('显式指定的供应商优先，即使它不是列表里的第一个', () => {
    const quota = useQuotaStore()
    const settings = useOmpSettingsStore()
    quota.sources = [source('a'), source('b')]
    settings.setDefaultQuotaProvider('b')
    expect(quota.primaryProviderId).toBe('b')
  })

  it('指定的那家被停用后自动回落；重新启用即恢复（显式值不丢）', () => {
    const quota = useQuotaStore()
    const settings = useOmpSettingsStore()
    quota.sources = [source('a'), source('b', false)]
    settings.setDefaultQuotaProvider('b')
    expect(quota.primaryProviderId).toBe('a')

    // 源仍在、只是没启用：显式指定留着，重新开启后自动回到它
    quota.sources = [source('a'), source('b', true)]
    expect(quota.primaryProviderId).toBe('b')
  })

  it('指定的那家被删除后回落，不留死指针', () => {
    const quota = useQuotaStore()
    const settings = useOmpSettingsStore()
    quota.sources = [source('a'), source('b')]
    settings.setDefaultQuotaProvider('b')

    quota.sources = [source('a')]
    expect(quota.primaryProviderId).toBe('a')
  })

  it('一个启用的源都没有时为空串（球显示无数据而不是乱指一家）', () => {
    const quota = useQuotaStore()
    quota.sources = [source('a', false)]
    expect(quota.primaryProviderId).toBe('')
  })

  it('默认供应商排在最前，其余保持配置顺序', () => {
    const quota = useQuotaStore()
    const settings = useOmpSettingsStore()
    quota.sources = [source('a'), source('b'), source('c')]
    quota.snapshots = {
      a: { providerId: 'a', providerName: 'a', planName: '', baseUrl: '', accountLabel: '', metrics: [], fetchedAt: '' },
      b: { providerId: 'b', providerName: 'b', planName: '', baseUrl: '', accountLabel: '', metrics: [], fetchedAt: '' },
      c: { providerId: 'c', providerName: 'c', planName: '', baseUrl: '', accountLabel: '', metrics: [], fetchedAt: '' },
    }
    expect(quota.orderedSnapshots.map((item) => item.providerId)).toEqual(['a', 'b', 'c'])
    expect(quota.primarySnapshot?.providerId).toBe('a')

    settings.setDefaultQuotaProvider('c')
    expect(quota.orderedSnapshots.map((item) => item.providerId)).toEqual(['c', 'a', 'b'])
    expect(quota.primarySnapshot?.providerId).toBe('c')
  })

  it('删除供应商会清掉指向它的默认标记', () => {
    const settings = useOmpSettingsStore()
    settings.upsertProvider({
      id: 'my-gateway',
      alias: '',
      baseUrl: 'https://gateway.example.com/v1',
      apiKey: '',
      api: 'openai-completions',
      authHeader: false,
      models: [],
    })
    settings.setDefaultQuotaProvider('my-gateway')
    expect(settings.defaultQuotaProvider).toBe('my-gateway')

    settings.removeProvider('my-gateway')
    expect(settings.defaultQuotaProvider).toBe('')
  })
})
