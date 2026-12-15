import { defineStore } from 'pinia'
import { broadcastQuota, quotaLoginProfile, quotaQueryTest, quotaSourcesGet, quotaSourcesSet } from '@/api/omp/commands'
import { isTauriRuntime, listenChannel } from '@/api/omp/bridge'
import type { QuotaBroadcast, QuotaQueryTrace, QuotaSnapshot, QuotaSource } from '@/api/omp/types'
import { defaultBaseUrlForPreset, snapshotDrained, suggestQuotaPreset } from '@/utils/quota'
import { evaluateQuotaDrain } from '@/services/omp/auto-switch'
import { isProviderUsable, liveProviderIds } from '@/config/ompProviders'
import { useOmpSettingsStore } from './omp-settings'

/**
 * 通用配额中心：多供应商、单一协议。
 *
 * - `sources` 是配置（每个供应商一条，落应用私有配置目录）；`snapshots` 是最近一次查询结果；
 * - `refreshAll()` 拉取所有启用的源 → 统一广播给托盘 / 悬浮球 / 面板（单一数据源）；
 * - 轮询是**一条 setTimeout 链**而不是每源一个 setInterval：各源间隔可以不同，
 *   链式调度按 nextDueAt 排序唤醒，源增减时不会留下一堆孤儿定时器。
 */
interface QuotaState {
  sources: QuotaSource[]
  snapshots: Record<string, QuotaSnapshot>
  /** providerId → 最近一次失败原因；成功即清空 */
  errors: Record<string, string>
  loading: boolean
  lastFetchedAt: number
}

/** 配额轮询间隔（毫秒）：全局唯一节奏，所有源一致（2026-10-17 用户拍板）。
 *
 * 此前是每源一个 `refreshMinutes`（默认 10 分钟，实测被改成 0.5/10 混杂），
 * 「换个供应商就换个刷新率」没有可解释的收益，只让用户对数字的新鲜度失去预期——
 * 面板/球/托盘同屏却不同步，缺的数字是按哪个源的节奏算的说不清。统一 30 秒。 */
const QUOTA_REFRESH_MS = 30_000
/** 配额打满或查询失败后的降频间隔（毫秒）：额度到顶或配置/订阅报错不会在 30 秒内自愈，放宽到 5 分钟 */
const DRAINED_INTERVAL_MS = 5 * 60_000
/** 同时最多并发几个源：供应商多时不至于一次性打满连接池 */
const MAX_CONCURRENCY = 3

export function quotaIntervalMs(snapshot?: QuotaSnapshot | null): number {
  // 耗尽态或失败态降频：正常节奏统一 30 秒，打满或报错后放宽到 5 分钟
  // （改配置 saveSources 或手动 refreshAll 仍立即刷新）
  return snapshot?.error || snapshotDrained(snapshot) ? DRAINED_INTERVAL_MS : QUOTA_REFRESH_MS
}

/**
 * 新建一条源配置（设置页「开启配额查询」的初值）。
 * 传入供应商 baseUrl 时按域名预选模板（MiniMax / 智谱的站点能自动认出来），
 * 识别不出回落通用 HTTP。
 */
export function blankQuotaSource(providerId: string, providerName: string, baseUrl = ''): QuotaSource {
  return {
    providerId,
    providerName,
    enabled: false,
    preset: suggestQuotaPreset(baseUrl),
    international: false,
    credential: 'providerKey',
    customCredential: '',
    // 登录器：空串 = 不用（账号密码换会话那套不启用）
    authFlow: '',
    accountUsername: '',
    accountPassword: '',
    baseUrl: '',
    // 提取脚本：空串 = 用 preset 默认脚本（Rust 生成）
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
      supplements: [],
    },
    extraVars: {},
    // 账号档案：空串 = 尚未分配（Rust 侧保存时算好并落盘）
    accountProfile: '',
  }
}

/** 模块级轮询句柄（store 实例可能被 HMR 重建，定时器要独立持有） */
const poller: { timer: ReturnType<typeof setTimeout> | null; seq: number } = { timer: null, seq: 0 }
/** 全局广播监听句柄（幂等挂载，同样独立于 store 实例存活） */
let broadcastUnlisten: (() => void) | null = null
/** providerId → 下次该查的时刻 */
const dueAt: Map<string, number> = new Map()

/**
 * providerId → 该源最近一次请求的序号。
 *
 * **必须按源计**，不能用一个全局计数：多源并发时（refreshAll 分批 MAX_CONCURRENCY 个），
 * 全局序号会让先发的源永远追不上 latestSeq，结果与错误一起被当成 stale 丢掉——
 * 表现为「配了两家，只有一家显示数据，另一家永远空白」。
 */
const sourceSeq: Map<string, number> = new Map()

/**
 * preset → 登录页模板档案 id（Rust 侧算，按 preset 缓存）。
 *
 * 规则只在 Rust 侧有一份实现（`quota_login_profile`）：这里不复制映射表，
 * 复制出来的第二份必然与它漂移（前端按 A 登录、Rust 按 B 取数）。
 */
const templateCache = new Map<string, string>()

async function captureTemplateOf(source: QuotaSource): Promise<string> {
  const preset = source.preset.trim()
  if (!preset) return ''
  const cached = templateCache.get(preset)
  if (cached !== undefined) return cached
  try {
    const resolved = await quotaLoginProfile(preset, source.providerId, source.accountProfile)
    templateCache.set(preset, resolved.template)
    return resolved.template
  } catch {
    return ''
  }
}

/** 当前设置下的供应商可用性判定（disabled 名单 ∪ 真实存在的供应商清单） */
function usableProviderCheck(): (providerId: string) => boolean {
  const settings = useOmpSettingsStore()
  const live = liveProviderIds(settings)
  return (providerId) =>
    isProviderUsable(providerId, {
      disabled: settings.disabledProviders,
      liveProviders: live,
    })
}

export const useQuotaStore = defineStore('omp-quota', {
  state: (): QuotaState => ({
    sources: [],
    snapshots: {},
    errors: {},
    loading: false,
    lastFetchedAt: 0,
  }),
  getters: {
    /**
     * 真正参与查询与展示的源：已启用 ∩ 供应商仍可用。
     *
     * 配额是按供应商记账的，但「这家还在不在用」由模型管理决定：供应商被禁用或
     * 整个删掉之后，它的配额源配置还留在磁盘上，球 / 面板 / 托盘会继续展示一家
     * 用户明确关掉的供应商，甚至能被点成默认供应商。所以过滤放在这里，
     * 轮询、广播、托盘菜单三处共用同一个名单。
     */
    enabledSources(state): QuotaSource[] {
      const usable = usableProviderCheck()
      return state.sources.filter(
        (source) => source.enabled && source.providerId.trim() && usable(source.providerId),
      )
    },
    /**
     * 生效的默认供应商：用户在模型管理里点亮的「默认供应商」优先；
     * 未设置、或它已被删除 / 停用时退回**第一个启用的源**。
     * 空串 = 一个启用的源都没有（托盘/球/面板显示无数据）。
     */
    primaryProviderId(): string {
      const enabled = this.enabledSources
      const explicit = explicitDefaultQuotaProvider()
      if (explicit && enabled.some((source) => source.providerId === explicit)) return explicit
      return enabled[0]?.providerId ?? ''
    },
    /**
     * 默认供应商排最前，其余保持配置顺序。
     *
     * 与 enabledSources 同名单：广播消费端已经筛过一轮，这里再按当前名单筛一次——
     * 用户在设置里刚禁用某家时不会等下一次广播才从球/面板消失。
     */
    orderedSnapshots(state): QuotaSnapshot[] {
      const primary = this.primaryProviderId
      const usable = usableProviderCheck()
      return Object.values(state.snapshots)
        .filter((snapshot) => usable(snapshot.providerId))
        .sort((a, b) => {
          if (a.providerId === primary) return -1
          if (b.providerId === primary) return 1
          return 0
        })
    },
    /** 默认供应商快照：球与面板默认展示它 */
    primarySnapshot(): QuotaSnapshot | null {
      // 从过滤后的列表里取：直接读 state.snapshots 会绕过供应商可用性判定
      const ordered = this.orderedSnapshots
      const primary = this.primaryProviderId
      return ordered.find((snapshot) => snapshot.providerId === primary) ?? ordered[0] ?? null
    },
    /** 有没有任何可用数据（决定球上要不要转脉冲点）；按过滤后的名单算 */
    hasAny(): boolean {
      return this.orderedSnapshots.some((snapshot) => snapshot.metrics.length > 0)
    },
  },
  actions: {
    /** 读配置（含旧版智谱 Key 的迁移，首次调用会触发 Rust 侧迁移） */
    async loadSources(): Promise<void> {
      if (!isTauriRuntime()) return
      this.ensureBroadcastListener()
      try {
        const sources = await quotaSourcesGet()
        this.sources = sources ?? []
        // 配置是权威：磁盘上已停用的源，其陈旧快照不得跟着活过一帧
        this.pruneSnapshots()
        for (const source of this.enabledSources) {
          if (!dueAt.has(source.providerId)) dueAt.set(source.providerId, 0)
        }
      } catch (error) {
        // 读不到配置不是致命错误：托盘/面板显示「无数据」即可，不打断启动；
        // 但必须留痕——这里静默会让「配额一直不更新」在 app.log 里毫无线索
        console.error('[quota] 配额源配置读取失败', error)
        this.sources = []
      }
    },

    /**
     * 挂一次全局广播监听（幂等）：手动刷新（quota_refresh_all）在 Rust 侧查询并广播，
     * 面板 / 球 / 托盘直接吃事件，主窗口的快照也跟着同步——否则要等下一轮轮询才追上。
     *
     * 载荷里的 snapshots 是**当前启用源的完整快照**（Rust 侧只查 enabled 的源），
     * 所以这里按载荷整体替换而不是逐条合并：合并会让已停用的源永远留在快照里，
     * 表现为「设置里关了 openRouter，悬浮面板关窗重开、点了刷新，它还在」。
     */
    ensureBroadcastListener(): void {
      if (broadcastUnlisten || !isTauriRuntime()) return
      void listenChannel('quota://updated', (payload) => {
        const broadcast = payload as unknown as QuotaBroadcast | null
        if (!broadcast?.snapshots?.length) return
        // Rust 侧 `quota_refresh_all` 不掌握前端禁用名单（它只读磁盘上的源配置），
        // 所以载荷里仍可能带着被禁用 / 已删除的供应商。消费端按同一份名单再筛一次：
        // 不筛的话点一次「刷新」就会把刚隐藏的那家顶回球和面板。
        const usable = usableProviderCheck()
        const next: Record<string, QuotaSnapshot> = {}
        for (const snapshot of broadcast.snapshots) {
          if (!usable(snapshot.providerId)) continue
          next[snapshot.providerId] = snapshot
        }
        this.snapshots = next
        this.lastFetchedAt = Date.now()
      }).then((off) => {
        broadcastUnlisten = off
      })
    },

    /**
     * 丢弃不再启用 / 不再存在的源的陈旧快照。
     *
     * **查询失败的源不会进 `snapshots`**（只有成功路径才写），所以一个刚启用但
     * 还没查通的源在面板上根本没有条目；反过来一个曾经查通、现已停用的源，
     * 快照会一直留着。两者叠加就是用户看到的「刚开的看不到，关掉的还在」。
     * 广播走的是 Rust 侧 `quota_refresh_all`，只查启用源，所以那条路径自然收敛；
     * 缺的是这条**本地**路径——设置页保存、主窗口轮询都靠它。
     */
    pruneSnapshots(): void {
      const alive = new Set(this.enabledSources.map((source) => source.providerId))
      const kept: Record<string, QuotaSnapshot> = {}
      let dropped = false
      for (const [id, snapshot] of Object.entries(this.snapshots)) {
        if (alive.has(id)) kept[id] = snapshot
        else dropped = true
      }
      if (dropped) this.snapshots = kept
    },

    /** 整体覆盖配置并立即按新配置重排轮询 */
    async saveSources(sources: QuotaSource[]): Promise<void> {
      // 档案由 Rust 侧分配（同一家的第二个账号要另起一个档案）：
      // 先按提交值更新本地状态，保存成功后回读一次把 Rust 的分配结果带回来。
      this.sources = sources
      // 停用/删除的源必须当场失去快照：用户保存完就该看到列表变化，
      // 不用等下一轮查询（面板此时还渲染着上一份快照，看起来就是「保存没生效」）
      this.pruneSnapshots()
      if (!isTauriRuntime()) return
      await quotaSourcesSet(sources)
      // 回读：Rust 落盘时才算好每个源绑哪个账号档案，前端拿到的必须是那个结果
      // （提交值里新加的源没有档案，留着会让面板按 providerId 取别人的凭据）
      await this.loadSources()
      // 新启用的源立刻到期，别让用户保存完还要等一个旧间隔
      for (const source of this.enabledSources) {
        if (!dueAt.has(source.providerId)) dueAt.set(source.providerId, 0)
      }
      for (const id of [...dueAt.keys()]) {
        if (!sources.some((source) => source.providerId === id && source.enabled)) dueAt.delete(id)
      }
      this.scheduleNext()
    },

    /** 设置页「试查询」：用草稿查一次，不写 store、不广播。带脚本调试信息 */
    async testSource(source: QuotaSource): Promise<QuotaQueryTrace> {
      return quotaQueryTest(source, true)
    },

    /**
     * 刷新指定源。返回三态而不是布尔：
     * - `'ok'` 成功并已写入
     * - `'stale'` 本次结果已被更新的请求取代（**不是失败**，别给用户报「查询失败」）
     * - `'error'` 真的失败
     * 布尔会把 stale 当成 error，界面于是弹出与后一次成功自相矛盾的失败提示。
     */
    async refreshOne(source: QuotaSource): Promise<'ok' | 'stale' | 'error'> {
      const id = source.providerId
      // 代数对账（按源）：同一源的慢旧请求回来时不得覆盖快的新请求，否则数字会整体回退
      const seq = (sourceSeq.get(id) ?? 0) + 1
      sourceSeq.set(id, seq)
      const isCurrent = (): boolean => sourceSeq.get(id) === seq
      try {
        // 轮询不要 trace：原始响应几十 KB，30 秒一轮不值得
        const { snapshot } = await quotaQueryTest(source)
        if (!isCurrent()) return 'stale'
        this.snapshots = { ...this.snapshots, [id]: snapshot }
        const { [id]: _dropped, ...rest } = this.errors
        if (_dropped !== undefined) this.errors = rest
        this.lastFetchedAt = Date.now()
        // 耗尽边沿触发自动切换（quotaDrain 规则）
        if (snapshotDrained(snapshot)) evaluateQuotaDrain(snapshot)
        return 'ok'
      } catch (error) {
        if (!isCurrent()) return 'stale'
        const message = error instanceof Error ? error.message : String(error)
        this.errors = {
          ...this.errors,
          [id]: message,
        }
        // 失败也要在快照里留一个条目（metrics 空 + 原因）：只记 errors 的话，
        // 面板的供应商列表里根本看不到这家，用户无从判断是「没配」还是「配了查不通」。
        // 先前的快照要一起丢掉——留着上一轮的数字等于展示陈旧数据冒充当前状态。
        const previous = this.snapshots[id]
        // 模板档案要先取到再做快照赋值：把 await 放进含 `...this.snapshots` 的对象字面量里，
        // 展开会在 await 之前求值，恢复后用旧基座整体覆盖，并发刷新时后来的源会抹掉先写的源
        const captureTemplate = previous?.captureTemplate || (await captureTemplateOf(source))
        this.snapshots = {
          ...this.snapshots,
          [id]: {
            providerId: id,
            providerName: previous?.providerName || source.providerName || id,
            planName: '',
            // 失败快照也要能识别供应商（面板按域名决定重置券/积分区块与「去登录」入口）：
            // 源里 baseUrl 为空时按 preset 补默认端点，否则用户看到配额报错却没有登录入口
            baseUrl: previous?.baseUrl || source.baseUrl || defaultBaseUrlForPreset(source.preset, source.international),
            accountLabel: '',
            metrics: [],
            // 失败快照不带补充指标：没有数据可展示，空数组即可
            supplements: [],
            fetchedAt: new Date().toISOString(),
            error: message,
            // 失败态也要带档案与模板：面板的「去登录」靠它们定位该账号的捕获档案，
            // 缺了就只剩一句报错、没有入口
            accountProfile: previous?.accountProfile || source.accountProfile || '',
            // 模板档案只在 Rust 侧有一份规则：不在这里复制映射表（复制必漂移）
            captureTemplate,
          },
        }
        return 'error'
      }
    },

    /** 分批并发刷新指定源清单并更新各自的下次到期时刻 */
    async refreshSources(sources: QuotaSource[]): Promise<void> {
      if (sources.length === 0) return
      this.loading = true
      try {
        // 分批并发：源多的时候一次全开会把连接池打满，反而整体变慢
        for (let i = 0; i < sources.length; i += MAX_CONCURRENCY) {
          const batch = sources.slice(i, i + MAX_CONCURRENCY)
          await Promise.all(batch.map((source) => this.refreshOne(source)))
          const now = Date.now()
          // 正常源 30 秒，耗尽或失败的源放宽到 5 分钟
          for (const source of batch) {
            dueAt.set(source.providerId, now + quotaIntervalMs(this.snapshots[source.providerId]))
          }
        }
        this.broadcast()
      } finally {
        this.loading = false
      }
    },

    /** 刷新全部启用的源（托盘「刷新配额」与启动时都走这里） */
    async refreshAll(): Promise<void> {
      await this.refreshSources(this.enabledSources)
    },

    /** 把当前全部快照广播给托盘 / 悬浮球 / 面板（单一数据源） */
    broadcast(): void {
      if (!isTauriRuntime()) return
      const payload: QuotaBroadcast = {
        primary: this.primaryProviderId || null,
        snapshots: this.orderedSnapshots,
        // 托盘文案由 Rust 侧渲染：口径必须随载荷走，否则面板说「剩余 63%」而托盘说「已用 37%」
        displayMode: quotaDisplayMode(),
      }
      void broadcastQuota(payload).catch(() => undefined)
    },

    /**
     * 排下一次轮询：按各源 nextDueAt 取最近的唤醒。
     * 用 setTimeout 链而不是 setInterval：源间隔不同，链式调度天然按到期时间排序，
     * 且配置变化时只需重排一次，不会有旧定时器留在后台空转。
     */
    scheduleNext(): void {
      if (poller.timer !== null) {
        clearTimeout(poller.timer)
        poller.timer = null
      }
      const sources = this.enabledSources
      if (sources.length === 0) return
      const now = Date.now()
      let soonest = Infinity
      for (const source of sources) {
        const at = dueAt.get(source.providerId) ?? 0
        if (at <= now) return void void this.refreshDue() // 有到期的，立刻跑
        soonest = Math.min(soonest, at)
      }
      const seq = ++poller.seq
      poller.timer = setTimeout(() => {
        poller.timer = null
        if (seq !== poller.seq) return
        void this.refreshDue()
      }, Math.max(1000, Math.min(soonest - now, 10 * 60_000)))
    },

    /** 只跑已到期的源：不能转调 refreshAll，否则任意一个 30 秒正常源到期就会连带重刷 5 分钟降频的失败/耗尽源 */
    async refreshDue(): Promise<void> {
      const now = Date.now()
      const due = this.enabledSources.filter((source) => (dueAt.get(source.providerId) ?? 0) <= now)
      if (due.length > 0) {
        await this.refreshSources(due)
      } else {
        this.broadcast()
      }
      this.scheduleNext()
    },

    /** 启动轮询（幂等）：配好源就立即刷一次 */
    startPolling(): void {
      if (this.enabledSources.length === 0) return
      void this.refreshDue()
    },

    stopPolling(): void {
      if (poller.timer !== null) {
        clearTimeout(poller.timer)
        poller.timer = null
      }
      poller.seq += 1
    },
  },
})

/**
 * 用户在模型管理里显式点亮的「默认供应商」（providerId；空串 = 未设置）。
 *
 * 与 [[primaryProviderId]] 的分工：本函数只回答「用户选的是谁」，
 * 「选的这家还有没有在查」由 getter 结合 enabledSources 判定后回退。
 *
 * 直接 import 而不是 require：omp-settings 不引 quota，不构成环。
 */
function explicitDefaultQuotaProvider(): string {
  try {
    return useOmpSettingsStore().defaultQuotaProvider.trim()
  } catch {
    // store 尚未初始化（极早期广播）时不该让整个托盘崩掉
    return ''
  }
}

/** 当前展示口径（已用 / 剩余）；store 未就绪时按 'used'（与设置项默认值一致）。
 *  导出给配额对话框等只需要读口径、无需操作 store 的消费方——
 *  它们直接引 settings store 会把组件绑死在 Pinia 上（单测挂载时未必已激活）。 */
export function quotaDisplayMode(): 'used' | 'remaining' {
  try {
    return useOmpSettingsStore().quotaDisplayMode
  } catch {
    return 'used'
  }
}
