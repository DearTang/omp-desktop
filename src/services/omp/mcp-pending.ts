/**
 * 会话级 MCP 开关的待应用表（taskId 集合）。
 *
 * 回合进行中翻转 MCP：覆盖表立即写入（界面开关显示目标态），但引擎只在重启
 * 或 `/mcp reload` 时重读名单。这里记下「还有改动没落进引擎」，由工作台在
 * 会话空闲后统一应用（热重载优先，旧引擎重启）。
 *
 * 键用 taskId 而不是 tabId：重启铸新 tabId，resume 前后 taskId 不变；
 * 会话关闭时覆盖表随 closeTask 丢弃，待应用项一并清掉。
 */
import { ref, type Ref } from 'vue'

/** taskId → true（只需知道「这个会话有未应用改动」，最终状态以覆盖表为准） */
export const pendingMcpApply: Ref<Record<string, true>> = ref({})

export function markMcpApplyPending(taskId: string): void {
  const key = taskId.trim()
  if (!key || pendingMcpApply.value[key]) return
  pendingMcpApply.value = { ...pendingMcpApply.value, [key]: true }
}

export function clearMcpApplyPending(taskId: string): void {
  const key = taskId.trim()
  if (!(key in pendingMcpApply.value)) return
  const next = { ...pendingMcpApply.value }
  delete next[key]
  pendingMcpApply.value = next
}

/** 测试用：清空整张表。 */
export function resetPendingMcpApply(): void {
  pendingMcpApply.value = {}
}
