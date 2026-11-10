import { computed, ref } from 'vue'
import { useOmpSettingsStore } from '@/stores/modules/omp-settings'
import { listCapabilities } from '@/api/omp/commands'
import type { McpServerEntry } from '@/api/omp/types'

/**
 * 新会话的 MCP 默认加载集：**全局已启用的服务器 − 用户排除的**。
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
 */

/** workspace → 全局已启用的服务器名。null 值 = 该 workspace 拉取失败 */
const cache = new Map<string, string[] | null>()
/** workspace → 在飞请求。并发调用复用同一个 promise，不打重复 IPC */
const inFlight = new Map<string, Promise<string[] | null>>()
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
  inFlight.clear()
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
      .then((snapshot) => {
        if (generation !== cacheGeneration) return null
        const names = snapshot.mcpServers
          .filter((entry: McpServerEntry) => entry.enabled)
          .map((entry: McpServerEntry) => entry.name)
        cache.set(key, names)
        lastError.value = ''
        return names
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

  /** 当前工作区的全局启用集；未拉到或失败时为 null */
  function globallyEnabledFor(workspace?: string): string[] | null {
    return cache.get(workspace ?? '') ?? null
  }

  /**
   * 新会话默认加载的服务器名（全局启用 − 排除）。
   *
   * 拉取失败时为空集——静默加载一堆服务器比不加载危险。
   */
  function defaultSetFor(workspace?: string): string[] {
    const enabled = cache.get(workspace ?? '')
    if (!enabled) return []
    const excluded = new Set(settings.mcpExcludedFromDefault)
    return enabled.filter((name) => !excluded.has(name))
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
