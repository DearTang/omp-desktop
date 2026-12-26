/**
 * billion-context（bili）会话压缩账本的加载与展示门控。
 *
 * 只有同时满足三条才把快照交给上下文容量面板（任一不满足返回 null → 整段隐藏）：
 * 1. 会话已有 sessionId（omp 上报的会话 id，即 bili 的 conversationId）；
 * 2. 本会话实际加载了 bili 的工具（插件停用/启用后未重启会话时不在工具表里）；
 * 3. Rust 侧 read_bili_status 返回有效快照（插件已安装且全局启用，且本机回环能读到）。
 */
import { readBiliStatus } from '@/api/omp/commands'
import type { BiliSessionStatus } from '@/api/omp/types'

/** bili 注入 omp 的工具名（取其特有命令，避免把通用 compress 工具错认成 bili） */
const BILI_TOOL_NAMES = ['acp_status', 'acp_cache']

export function hasBiliTools(runtimeTools: readonly { name: string }[]): boolean {
  return runtimeTools.some((tool) => BILI_TOOL_NAMES.includes(tool.name))
}

export async function loadBiliStatus(
  tabId: string,
  sessionId: string,
  runtimeTools: readonly { name: string }[],
): Promise<BiliSessionStatus | null> {
  if (!tabId || !sessionId || !hasBiliTools(runtimeTools)) return null
  try {
    const snapshot = await readBiliStatus(tabId, sessionId)
    if (!snapshot || !snapshot.installed || !snapshot.enabled) return null
    return snapshot
  } catch {
    return null
  }
}
