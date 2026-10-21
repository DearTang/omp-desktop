/**
 * 上下文占用口径：状态条 / 上下文面板 / 空闲自动压缩共用同一份计算，
 * 避免多处各自推导后口径漂移。
 *
 * 规则（与 TranscriptPane 原实现一致）：
 * - 配置了上下文占比（有效窗口 ≠ 真实窗口）且已有用量的会话，按 有效窗口 自算占比；
 * - 其余情况沿用 omp 上报的 contextPercent（0-100，夹取后返回）。
 */

/** 状态条告警档位：占用达到该值即高亮并提供一键压缩 */
export const CONTEXT_ALERT_PERCENT = 85

interface ContextFillSource {
  contextWindow: number
  contextTokens: number
  contextPercent: number
}

export function computeContextFill(status: ContextFillSource, effectiveWindow: number): number {
  if (status.contextTokens > 0 && effectiveWindow > 0 && effectiveWindow !== status.contextWindow) {
    return Math.min(100, (status.contextTokens / effectiveWindow) * 100)
  }
  const percent = status.contextPercent > 0 ? status.contextPercent : 0
  return Math.min(100, Math.max(0, percent))
}
