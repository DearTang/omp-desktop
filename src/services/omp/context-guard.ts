/**
 * 上下文守卫：压缩的「出口」与越界判定。
 *
 * 两个场景：
 * 1. 切换模型后新窗口可能比已有上下文还小 —— 不压缩的话下一轮请求会因超窗口
 *    被 provider 拒绝（omp 的 usage preflight 同样会失败），所以切完模型要
 *    主动检查并压缩；
 * 2. 手动点「压缩上下文」需要可感知的反馈：走 RPC `compact` 方法（与 omp 的
 *    /compact 同源）能拿到明确结果或错误原因，而把 "/compact" 当消息发出去
 *    只会在会话流里留下一条不易察觉的输出。
 *
 * 压缩成功后必须补拉用量（get_session_stats / get_state）：本地斜杠命令不起
 * agent 回合，没有 message_end/agent_end 帧，不刷新的话状态条会停在压缩前的数字。
 */
import { i18n } from '@/languages'
import { toast } from '@/components/MyUI'
import type { OmpSession } from './rpc-client'
import type { AgentStatus } from './transcript'

/** 有效窗口：直接用 omp 上报的模型上下文窗口（桌面端不再做占比折算） */
export function effectiveWindowOf(status: AgentStatus): number {
  return status.contextWindow > 0 ? status.contextWindow : 0
}

/** 是否已越界（上下文 token 超过有效窗口）：越界意味着不压缩就无法继续该会话 */
export function isContextOverflow(status: AgentStatus, window: number): boolean {
  return window > 0 && status.contextTokens > window
}

/** 当前会话是否越界（切换模型后、定时评估都用这一处口径） */
export function sessionContextOverflow(session: OmpSession): boolean {
  const status = session.state.status
  return isContextOverflow(status, effectiveWindowOf(status))
}

/** 可安全压缩：进程存活且不在流式中（omp 拒绝流式中的压缩） */
function canCompact(session: OmpSession): boolean {
  const status = session.state.status
  return !session.isDisposed && !status.exited && status.exitCode === null && !status.streaming
}

/** 压缩后补拉用量与会话状态：状态条 / 上下文面板随之更新 */
async function refreshUsage(session: OmpSession): Promise<void> {
  await Promise.allSettled([session.refreshSessionStats(), session.refreshState()])
}

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message.trim()
  return String(error ?? '').trim()
}

export interface CompactOptions {
  /** overflow = 越界兜底触发（提示口径不同）；manual = 用户点按钮 */
  reason: 'manual' | 'overflow'
  /** 是否先弹一条「正在压缩」：手动操作需要即时反馈，避免看起来点了没反应 */
  announce?: boolean
}

/**
 * 正在压缩的会话（tabId）：切换模型既可能由输入栏触发、也会被 omp 的
 * model_changed 帧再次触发检查，两道入口可能撞在一起 —— 压缩进行中直接跳过，
 * 既避免 omp 报「已在压缩」，也避免重复 toast。
 */
const compacting = new Set<string>()

/** 压缩当前会话；成功/失败都有 toast，并刷新用量 */
export async function compactSession(session: OmpSession, options: CompactOptions): Promise<boolean> {
  if (compacting.has(session.tabId)) return false
  const before = session.state.status.contextTokens
  if (options.announce) toast(i18n.global.t('omp.compactStarted'), { type: 'info' })
  compacting.add(session.tabId)
  try {
    await session.compact()
  } catch (error) {
    const detail = errorText(error)
    toast(detail ? i18n.global.t('omp.compactFailedDetail', { detail }) : i18n.global.t('omp.compactFailed'), { type: 'error' })
    return false
  } finally {
    compacting.delete(session.tabId)
  }
  await refreshUsage(session)
  const after = session.state.status.contextTokens
  const key = options.reason === 'overflow' ? 'omp.contextOverflowCompacted' : 'omp.compactDone'
  toast(i18n.global.t(key, { before, after }), { type: 'success' })
  return true
}

/** 手动「交接摘要」：把会话总结成交接文档并就地压缩 */
export async function handoffSession(session: OmpSession): Promise<boolean> {
  try {
    const result = await session.handoff()
    await refreshUsage(session)
    const savedPath = typeof result?.savedPath === 'string' ? result.savedPath : ''
    toast(
      savedPath ? i18n.global.t('omp.handoffDonePath', { path: savedPath }) : i18n.global.t('omp.handoffDone'),
      { type: 'success' },
    )
    return true
  } catch (error) {
    toast(i18n.global.t('omp.handoffFailed', { detail: errorText(error) }), { type: 'error' })
    return false
  }
}

/**
 * 切换模型后立即检查：先刷新拿新模型的窗口与最新用量，越界就主动压缩。
 * 返回是否触发了压缩。
 */
export async function compactIfModelOverflow(session: OmpSession): Promise<boolean> {
  if (session.isDisposed) return false
  await session.refreshState().catch(() => undefined)
  if (!canCompact(session) || !sessionContextOverflow(session)) return false
  return compactSession(session, { reason: 'overflow' })
}
