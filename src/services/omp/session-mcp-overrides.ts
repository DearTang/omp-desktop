/**
 * 会话级 MCP 开关的临时覆盖表（白名单语义）。
 *
 * ## 模型
 *
 * 桌面端会话默认**一个 MCP 都不加载**：Rust 在会话 overlay 的 `disabledExtensions`
 * 里写入「全部已登记服务器 − 本会话允许集」的 `mcp:<name>` 条目。本模块负责算出
 * 那个「允许集」：设置页的白名单（常驻）∪ 本会话临时打开 − 本会话临时关闭。
 *
 * omp 没有运行时 MCP 增删的 RPC 命令，`/mcp enable|disable` 只会写全局 `mcp.json`；
 * overlay 的 `disabledExtensions` 是唯一只影响本进程的通道，但它只在启动时读一次
 * ——切换必须重启会话（走 --resume，历史不丢）。
 *
 * ## 键用 sessionId 而非 tabId
 *
 * 重启会铸新 tabId（`createSession` 里 `wb-<时间>-<随机>`），但 resume 用的是同一个
 * sessionId（omp 会话文件 id）。覆盖表要跨重启存活，必须挂在 sessionId 上，
 * 否则「打开 dbx → 重启会话 → dbx 又没了」。
 *
 * ## 不落盘
 *
 * 覆盖表是「这一次测试用的临时态」：会话关掉重开即回白名单默认。
 * 不存在「临时打开后忘了关，之后每个会话都默认加载」的状态。
 */
import { ref, type Ref } from 'vue'

/** 本会话对某个服务器的显式翻转（两个列表互斥，语义见 resolveSessionMcpAllowed） */
export interface McpOverride {
  /** 本会话临时关闭（不在本会话允许集里） */
  disabled: string[]
  /** 本会话临时打开（在白名单之外强制加载） */
  enabled: string[]
}

/** sessionId → 覆盖。响应式：面板与启动路径都读它。 */
export const sessionMcpOverrides: Ref<Record<string, McpOverride>> = ref({})

/**
 * 某会话最终允许加载的 MCP 服务器名：白名单 ∪ 本会话打开 − 本会话关闭。
 *
 * 空 sessionId 只返回白名单：启动窗口期还没拿到会话 id，按默认起步。
 */
export function resolveSessionMcpAllowed(
  sessionId: string,
  defaultEnabled: readonly string[],
  table: Record<string, McpOverride> = sessionMcpOverrides.value,
): string[] {
  const key = sessionId.trim()
  const override = key ? table[key] : undefined
  const forcedOff = new Set((override?.disabled ?? []).map((name) => name.trim()).filter(Boolean))
  const merged = new Set<string>()
  for (const name of defaultEnabled) {
    const trimmed = name.trim()
    if (trimmed && !forcedOff.has(trimmed)) merged.add(trimmed)
  }
  for (const name of override?.enabled ?? []) {
    const trimmed = name.trim()
    if (trimmed) merged.add(trimmed)
  }
  return [...merged]
}

/**
 * 设置某会话对某个服务器的加载状态（`allowed=true` 表示本会话加载它）。
 *
 * 收**目标状态**而不是「翻转」：面板已经从当前覆盖算好显示态，再让它自己取反
 * 等于两次反转，一不留神就反向。写覆盖表时两个列表互斥——
 * `resolveSessionMcpAllowed` 的减法（临时关闭优先于白名单）依赖这一点。
 */
export function setSessionMcpAllowed(sessionId: string, name: string, allowed: boolean): void {
  const key = sessionId.trim()
  const trimmed = name.trim()
  if (!key || !trimmed) return
  const previous = sessionMcpOverrides.value[key] ?? { disabled: [], enabled: [] }
  const disabled = previous.disabled.filter((item) => item !== trimmed)
  const enabled = previous.enabled.filter((item) => item !== trimmed)
  if (allowed) enabled.push(trimmed)
  else disabled.push(trimmed)
  sessionMcpOverrides.value = { ...sessionMcpOverrides.value, [key]: { disabled, enabled } }
}

/** 会话彻底关闭时回收（重启路径不清：同一个 sessionId 还要继续用）。 */
export function discardSessionMcpOverrides(sessionId: string): void {
  const key = sessionId.trim()
  if (!key || !(key in sessionMcpOverrides.value)) return
  const next = { ...sessionMcpOverrides.value }
  delete next[key]
  sessionMcpOverrides.value = next
}

/** 测试用：清空整张表。 */
export function resetSessionMcpOverrides(): void {
  sessionMcpOverrides.value = {}
}
