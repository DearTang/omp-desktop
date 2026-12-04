import { computed, ref } from 'vue'
import { useOmpSettingsStore } from '@/stores/modules/omp-settings'
import { listCapabilities, listOmpConfigEntries } from '@/api/omp/commands'
import type { McpServerEntry, OmpConfigEntry } from '@/api/omp/types'
import { overlapsBuiltinBrowser } from '@/services/omp/browser-mcp-overlap'

/**
 * 新会话的 MCP 默认加载集：**全局已启用的服务器 − 用户排除的 − 确认可用的内建 browser 重叠项**。
 *
 * ## 为什么需要它
 *
 * 桌面端原先的默认集是「设置页白名单」，默认空数组 = 一个 MCP 都不加载。那与 omp CLI
 * 自身行为相反（CLI 加载 mcp.json 里所有未停用的服务器），用户每开会话都要去能力面板
 * 逐个临时打开。现在默认集改为跟随全局 `enabled` 状态，与 CLI 对齐。
 *
 * 排除清单（`mcpExcludedFromDefault`）保留一层桌面端偏好：某个服务器全局是启用的，
 * 但我不想每个新会话都起它——在设置页取消勾选即可，不动 mcp.json。
 *
 * ## 为什么按 workspace 记
 *
 * 项目级 `<cwd>/.omp/mcp.json` 也参与发现，且与用户级同名时以项目级为准。默认集必须
 * 按当前工作区算，否则切了工作区还按旧名单算，会把项目级专用服务器漏掉。
 *
 * ## 失败兜底
 *
 * `listCapabilities` 读盘失败时回落空集（一个都不加载），并在 `error` 上留下原因。
 * 选空集而不是「全部加载」：失败时静默拉起一堆服务器（chrome-devtools 单份实测
 * 1.2 GB / 21 进程）比不加载危险得多。调用方据此提示用户，不假装成功。
 *
 * ## 模块级单例缓存
 *
 * `globallyEnabled` 提到模块作用域：启动路径（workbench）与能力面板（TranscriptPane）
 * 各持一个 composable 实例，若缓存放在实例里会各打一次 IPC，且切工作区时两份缓存
 * 各存各的、永远对不上。单例 + 按 workspace 记，两处读到的始终是同一份。
 * 缓存同时包含该工作区的 `browser.enabled` 确认结果，避免切配置后复用旧的浏览器可用性。
 */

/** workspace → 原始全局启用名单及同一快照里的 browser 可用性。null = 该 workspace 拉取失败 */
interface DefaultSetSnapshot {
  names: string[]
  overlap: string[]
  browserEnabled: boolean | null
}
const cache = new Map<string, DefaultSetSnapshot | null>()
/** workspace → 确认内建 browser 可用才为 true；false = 已确认不可用；null = 无法确认 */
const browserAvailability = new Map<string, boolean | null>()
/** workspace → 在飞请求。并发调用复用同一个 promise，不打重复 IPC */
const inFlight = new Map<string, Promise<DefaultSetSnapshot | null>>()
const browserInFlight = new Map<string, Promise<boolean | null>>()
/** 最近一次 load 失败的原因（成功时为空串）。模块级：两个实例要能看到同一份 */
const lastError = ref('')
/** 缓存变更计数器：让各实例的 computed 重新求值 */
const revision = ref(0)
/**
 * 缓存代数：每次失效自增。在飞请求回来时代数已变 = 结果基于旧配置，丢弃。
 * 不做这一步的话「设置页刚改完、上一个 load 晚到」会把旧名单写回缓存，
 * 新会话继续按旧配置加载（且此后 cache.has 命中，再也不会重拉）。
 */
let cacheGeneration = 0

/**
 * 让默认集缓存失效（mcp.json 增删改 / 逐项启停后调用）：下次 load 重新读盘。
 *
 * 生产调用点在设置页（McpPanel）；测试用来在用例间清空模块级缓存。
 */
export function invalidateMcpDefaultSetCache(): void {
  cacheGeneration += 1
  cache.clear()
  browserAvailability.clear()
  inFlight.clear()
  browserInFlight.clear()
  lastError.value = ''
  revision.value += 1
}

/** 旧名（测试在用）：语义与 invalidateMcpDefaultSetCache 相同 */
export const resetMcpDefaultSetCache = invalidateMcpDefaultSetCache

export function useMcpDefaultSet(workspace?: () => string) {
  const settings = useOmpSettingsStore()

  /**
   * 拉一次全局启用集。
   *
   * 幂等：同一 workspace 已在飞或已成功的请求不重复发起。
   */
  function load(workspace?: string): Promise<void> {
    const key = workspace ?? ''
    if (cache.has(key)) return Promise.resolve()
    const existing = inFlight.get(key)
    if (existing) return existing.then(() => undefined)
    // 发起时记下代数：回来时对不上说明这期间缓存被失效过（设置页改了 mcp.json）
    const generation = cacheGeneration
    const request = listCapabilities(workspace)
      .then(async (snapshot) => {
        if (generation !== cacheGeneration) return null
        const browserEnabled = await loadBrowserAvailability(workspace)
        if (generation !== cacheGeneration) return null
        const enabledServers = snapshot.mcpServers.filter((entry: McpServerEntry) => entry.enabled)
        const result = {
          names: enabledServers.map((entry: McpServerEntry) => entry.name),
          overlap: enabledServers.filter(overlapsBuiltinBrowser).map((entry: McpServerEntry) => entry.name),
          browserEnabled,
        }
        cache.set(key, result)
        lastError.value = ''
        return result
      })
      .catch((cause: unknown) => {
        if (generation !== cacheGeneration) return null
        cache.set(key, null)
        lastError.value = cause instanceof Error ? cause.message : String(cause)
        return null
      })
      .finally(() => {
        inFlight.delete(key)
        // 无论成败都推进一次：各实例的 computed 依赖 cache，需要重新求值
        revision.value += 1
      })
    inFlight.set(key, request)
    return request.then(() => undefined)
  }

  /**
   * 只有配置明确返回 true 才认定内建 browser 可用；缺项、旧版引擎、解析失败都不排除重叠 MCP。
   * 按 workspace 缓存，与默认集共用代数：切换配置后不会复用旧可用性。
   */
  function loadBrowserAvailability(workspace?: string): Promise<boolean | null> {
    const key = workspace ?? ''
    if (browserAvailability.has(key)) return Promise.resolve(browserAvailability.get(key)!)
    const existing = browserInFlight.get(key)
    if (existing) return existing
    const generation = cacheGeneration
    const request = listOmpConfigEntries(workspace)
      .then((entries) => {
        if (generation !== cacheGeneration) return null
        const entry = entries.find((item: OmpConfigEntry) => item.key === 'browser.enabled')
        const value = entry?.value.trim().toLowerCase()
        const available = value === 'true' ? true : value === 'false' ? false : null
        browserAvailability.set(key, available)
        return available
      })
      .catch(() => {
        if (generation !== cacheGeneration) return null
        browserAvailability.set(key, null)
        return null
      })
      .finally(() => {
        browserInFlight.delete(key)
        revision.value += 1
      })
    browserInFlight.set(key, request)
    return request
  }

  /** 当前工作区的全局启用集；未拉到或失败时为 null */
  function globallyEnabledFor(workspace?: string): string[] | null {
    return cache.get(workspace ?? '')?.names ?? null
  }

  /**
   * 新会话默认加载的服务器名（全局启用 − 排除）。
   *
   * 拉取失败时为空集——静默加载一堆服务器比不加载危险。
   */
  function defaultSetFor(workspace?: string): string[] {
    const snapshot = cache.get(workspace ?? '')
    if (!snapshot) return []
    const excluded = new Set(settings.mcpExcludedFromDefault)
    const browserOverlap = snapshot.browserEnabled === true ? new Set(snapshot.overlap) : null
    return snapshot.names.filter((name) => !excluded.has(name) && !browserOverlap?.has(name))
  }

  return {
    /**
     * 默认集：按实例创建时给的 workspace getter 取（不传 = 用户级）。
     *
     * **必须传当前会话自己的 cwd**。缓存按 workspace 记（项目级 mcp.json 参与
     * 发现，同名以项目级为准），读 `''` 键永远拿不到带工作区加载的那份 —— 默认集
     * 变空，Rust 反算成「全部已登记服务器都禁」，一个 MCP 都起不来。
     */
    defaultSet: computed(() => {
      void revision.value
      return defaultSetFor(workspace?.())
    }),
    /** 是否已就绪（false = 还在飞、或拉取失败） */
    ready: computed(() => {
      void revision.value
      return [...cache.values()].some((value) => value !== null)
    }),
    error: computed(() => lastError.value),
    load,
    defaultSetFor,
    globallyEnabledFor,
  }
}
