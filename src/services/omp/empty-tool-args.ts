/**
 * 空参工具调用提示：模型发出的工具调用 arguments 是空对象 `{}`，被 omp 的参数校验
 * 直接拒绝（`Validation failed for tool "bash" … Received arguments: {}`）。
 *
 * 实测（2026-12，本机 810 个会话、23.8 万次工具调用）这是特定模型在超长上下文下的
 * 输出退化：workbuddy/mimo-v2.6-pro 上下文 ≥200K 时 42.6% 的调用参数为空，
 * 150–200K 时 16%，不到 100K 为 0；同长度下其他模型约 0.02%。模型看到校验失败后
 * 往往误判成「工具链路 / 传输层坏了」并反复重试（某会话连败 62 次、拖了 5 天），
 * 用户也就一直以为是桌面端故障。
 *
 * 所以在会话流里把原因和出路直接告诉用户。只提示：不中止回合、不代发消息，
 * 换模型还是压缩上下文由用户定。判定放在工具结束帧上——工具自己已经判定过
 * 必填参数缺失，桌面端不必维护各工具的参数清单（wait / glob 的空参是合法的）。
 */
import { i18n } from '@/languages'
import { pushSystemLine, toolResultText } from './transcript'
import type { OmpSession } from './rpc-client'

/** 连续几次空参失败才提示：偶发一次下一次多半就对了，连续两次才是退化 */
export const EMPTY_TOOL_ARGS_STREAK = 2

const VALIDATION_FAILED_RE = /Validation failed for tool[\s\S]*Received arguments:\s*\{\s*\}/

/** 该工具结束帧是不是「参数为空对象」被 omp 的参数校验拒绝 */
export function isEmptyToolArgsFailure(frame: Record<string, unknown>): boolean {
  if (frame.type !== 'tool_execution_end') return false
  // RPC 契约输出在 result.content，老帧直接给 output 字符串
  const output = frame.output
  const text = toolResultText(frame.result) || (typeof output === 'string' ? output : '')
  return VALIDATION_FAILED_RE.test(text)
}

interface StreakState {
  streak: number
  notified: boolean
}

const states = new WeakMap<OmpSession, StreakState>()
const counted = new WeakMap<OmpSession, Set<string>>()

/**
 * rpc-client 在每个 tool_execution_end 帧后调：维护连续空参失败计数，达到阈值时
 * 在会话流里提示一次。中间出现任何一次正常结束的工具就归零，重新连续达到阈值会再提示。
 */
export function reportEmptyToolArgs(session: OmpSession, frame: Record<string, unknown>): void {
  if (!isEmptyToolArgsFailure(frame)) {
    states.delete(session)
    return
  }
  // 事件重放（会话恢复 / 重连）会重发同一帧：同一调用只计一次
  const callId = String(frame.toolCallId ?? frame.id ?? '')
  if (callId) {
    const seen = counted.get(session) ?? new Set<string>()
    if (seen.has(callId)) return
    if (seen.size >= 512) seen.clear()
    seen.add(callId)
    counted.set(session, seen)
  }
  const state = states.get(session) ?? { streak: 0, notified: false }
  state.streak++
  states.set(session, state)
  if (state.streak < EMPTY_TOOL_ARGS_STREAK || state.notified) return
  state.notified = true
  pushSystemLine(
    session.state,
    i18n.global.t('omp.emptyToolArgsHint', {
      n: state.streak,
      tool: String(frame.toolName ?? frame.name ?? ''),
      model: session.state.status.model || '?',
    }),
  )
}
