import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'

const commands = vi.hoisted(() => ({
  quotaSourcesGet: vi.fn(),
  quotaSourcesSet: vi.fn(),
  quotaQueryTest: vi.fn(),
  broadcastQuota: vi.fn(),
  quotaRefreshAll: vi.fn(),
}))

vi.mock('@/api/omp/commands', () => commands)
vi.mock('@/api/omp/bridge', () => ({
  isTauriRuntime: () => true,
  canInvokeCommands: () => true,
  // listenChannel 恒返回退订 Promise：store 的广播监听靠 .then 拿句柄，裸 vi.fn() 返回 undefined 会炸
  listenChannel: vi.fn(() => Promise.resolve(() => {})),
}))

const { serializeSettingsForPersist, useOmpSettingsStore } = await import('@/stores/modules/omp-settings')
const { useQuotaStore, blankQuotaSource } = await import('@/stores/modules/quota')

/**
 * 凭据落盘位置的契约。
 *
 * localStorage 里任何 webview 脚本可读（应用会渲染不可信的工具输出），
 * 所以供应商 Key 与配额查询凭据都不允许在那里留明文副本。
 *
 * 架构变更后两者都**不再由 settings store 持有**：
 * - 供应商 Key 真身在 models.yml（模型面板打开时经 readModelsConfig 回填）
 * - 配额查询凭据真身在应用私有配置目录 `quota-sources.json`，由 quota store
 *   经 quota_sources_get/set 单独管理。settings store 序列化时连字段都不该有它。
 */
describe('凭据不落 localStorage', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    commands.quotaSourcesGet.mockReset()
    commands.quotaSourcesSet.mockReset()
    commands.quotaQueryTest.mockReset()
    commands.broadcastQuota.mockReset()
    // invokeCommand 恒返回 Promise：广播桩也必须给 Promise，否则 .catch 会炸在桩上
    commands.broadcastQuota.mockResolvedValue(undefined)
  })

  it('持久化序列化器剥离供应商 Key；配额凭据根本不在这个 store 里', () => {
    const dumped = serializeSettingsForPersist({
      providers: [{ id: 'p', apiKey: 'provider-secret-key' }],
      sidebarWidth: 260,
    })
    expect(dumped).not.toContain('provider-secret-key')
    // 非凭据字段照常落盘
    expect(JSON.parse(dumped).sidebarWidth).toBe(260)
    // 旧版的 zhipuApiKey 已随「账户级配额卡」一起移除
    expect(dumped).not.toContain('zhipu')
    expect(useOmpSettingsStore().$state).not.toHaveProperty('zhipuApiKey')
    expect(useOmpSettingsStore().$state).not.toHaveProperty('zhipuInternational')
  })

  it('logRetentionDays 也剔除（真身在 Rust 配置）', () => {
    expect(serializeSettingsForPersist({ logRetentionDays: 30 })).not.toContain('logRetentionDays')
  })

  /**
   * 网络代理整体不进 localStorage：企业代理常写成 `http://user:pass@host:8080`，
   * userinfo 段就是凭据；真身在应用私有配置目录（Rust `network-proxy.json`），
   * 设置页打开时经 `proxySettingsGet()` 回填。
   */
  it('网络代理（含账号密码）不落 localStorage，真身在 Rust', () => {
    const dumped = serializeSettingsForPersist({
      proxyEnabled: true,
      proxyScheme: 'socks5',
      proxyHost: 'proxy.corp',
      proxyPort: 1080,
      proxyUsername: 'dom\\user',
      proxyPassword: 'p@ss:word',
      sidebarWidth: 260,
    })
    for (const secret of ['p@ss:word', 'dom\\user', 'proxy.corp', 'socks5']) {
      expect(dumped, `${secret} 不该出现在 localStorage 里`).not.toContain(secret)
    }
    // 其余字段照常落盘（只有代理那组被剥掉）
    expect(JSON.parse(dumped).sidebarWidth).toBe(260)
    // store 里仍然持有这些字段（内存镜像，供设置页渲染）
    const state = useOmpSettingsStore().$state as unknown as Record<string, unknown>
    expect(state).toHaveProperty('proxyHost')
    expect(state).toHaveProperty('proxyPassword')
    // 旧版的单个 proxyUrl 字段已随结构化拆分移除
    expect(state).not.toHaveProperty('proxyUrl')
  })

  it('providersLoaded 是进程内标志，不持久化（重启后要重读 models.yml）', () => {
    expect(serializeSettingsForPersist({ providersLoaded: true, providers: [{ id: 'p' }] })).not.toContain(
      'providersLoaded',
    )
  })

  it('配额源配置只经 Rust 命令读写，不进 settings store', async () => {
    commands.quotaSourcesGet.mockResolvedValue([blankQuotaSource('zhipu', '智谱 GLM')])
    const store = useQuotaStore()
    await store.loadSources()
    expect(store.sources).toHaveLength(1)
    expect(store.sources[0].providerId).toBe('zhipu')

    store.sources[0].customCredential = 'quota-secret-key'
    await store.saveSources(store.sources)
    expect(commands.quotaSourcesSet).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(useOmpSettingsStore().$state)).not.toContain('quota-secret-key')
  })

  it('读取配置失败时退化为「无源」，不打断启动', async () => {
    commands.quotaSourcesGet.mockRejectedValue(new Error('后端不可用'))
    const store = useQuotaStore()
    await expect(store.loadSources()).resolves.toBeUndefined()
    expect(store.sources).toEqual([])
    expect(store.enabledSources).toEqual([])
  })

  it('试查询不写 store、不广播', async () => {
    const source = blankQuotaSource('relay', '中转站')
    source.enabled = true
    commands.quotaQueryTest.mockResolvedValue({
      snapshot: {
        providerId: 'relay',
        providerName: '中转站',
        planName: '',
        accountLabel: '',
        metrics: [],
        fetchedAt: '2026-01-02T03:04:05.000Z',
      },
    })
    const store = useQuotaStore()
    await store.testSource(source)
    expect(store.snapshots).toEqual({})
    expect(commands.broadcastQuota).not.toHaveBeenCalled()
  })

  it('单个源查询失败只记该源的错误，不影响其他源', async () => {
    commands.quotaSourcesGet.mockResolvedValue([
      { ...blankQuotaSource('a', 'A'), enabled: true },
      { ...blankQuotaSource('b', 'B'), enabled: true },
    ])
    commands.quotaQueryTest.mockImplementation((source: { providerId: string }) => {
      if (source.providerId === 'a') return Promise.reject(new Error('Key 无效'))
      return Promise.resolve({
        snapshot: {
          providerId: 'b',
          providerName: 'B',
          planName: '',
          accountLabel: '',
          metrics: [],
          fetchedAt: '2026-01-02T03:04:05.000Z',
        },
      })
    })
    const store = useQuotaStore()
    await store.loadSources()
    await store.refreshAll()
    expect(store.errors.a).toContain('Key 无效')
    expect(store.snapshots.b).toBeDefined()
    expect(store.errors.b).toBeUndefined()
  })

  it('关闭的源不参与轮询', async () => {
    commands.quotaSourcesGet.mockResolvedValue([blankQuotaSource('off', '未开启')])
    const store = useQuotaStore()
    await store.loadSources()
    expect(store.enabledSources).toEqual([])
    await store.refreshAll()
    expect(commands.quotaQueryTest).not.toHaveBeenCalled()
  })

  it('多源并发时每个源都能写回（代数按源计，不能用全局计数）', async () => {
    // 回归：曾用单个全局 latestSeq，批量刷新时先发的源永远追不上 latestSeq，
    // 结果与错误一起被当 stale 丢掉 —— 表现为「配了多家却只显示一家」。
    const make = (id: string) => ({
      snapshot: {
        providerId: id,
        providerName: id,
        planName: '',
        accountLabel: '',
        metrics: [] as unknown[],
        fetchedAt: '2026-01-02T03:04:05.000Z',
      },
    })
    commands.quotaSourcesGet.mockResolvedValue([
      { ...blankQuotaSource('a', 'A'), enabled: true },
      { ...blankQuotaSource('b', 'B'), enabled: true },
      { ...blankQuotaSource('c', 'C'), enabled: true },
    ])
    commands.quotaQueryTest.mockImplementation((source: { providerId: string }) =>
      source.providerId === 'b' ? Promise.reject(new Error('B 挂了')) : Promise.resolve(make(source.providerId)),
    )
    const store = useQuotaStore()
    await store.loadSources()
    await store.refreshAll()
    // 三个源都在：a / c 是成功快照，b 带着失败原因（查询失败的源仍进载荷，
    // 否则界面既看不到这家、也拿不到原因，表现为「配了没反应、刷新没用」）
    expect(Object.keys(store.snapshots).sort()).toEqual(['a', 'b', 'c'])
    expect(store.snapshots.a.metrics).toEqual([])
    expect(store.snapshots.c.metrics).toEqual([])
    expect(store.snapshots.b.error).toContain('B 挂了')
    expect(store.snapshots.a.error).toBeUndefined()
    expect(store.errors.b).toContain('B 挂了')
  })
})
