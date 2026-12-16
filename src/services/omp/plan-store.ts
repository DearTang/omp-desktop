/**
 * 计划持久化：把「## 实施计划」正文存到会话自己的计划文件，并在恢复会话时读回。
 *
 * 为什么需要：计划在桌面端是一条普通助手消息，判定与渲染都读消息流内容
 * （`isPlanMessage` / `findPendingPlanId`）。而 omp 的上下文压缩会改写消息流——
 * 长会话压缩后计划正文消失，待确认卡片、批注、以及「恢复会话后接着做」的依据
 * 一并丢失。引擎自带的 plan mode 用 `local://<slug>-plan.md` 解决同一问题，
 * 但它没有接到 RPC 命令表上（已对 18.13.1 取证），所以由桌面端补这一步。
 *
 * 不做的事：
 * - 不把计划注入回消息流（伪造一条助手消息会污染转录与「待确认」判定）；
 * - 不在计划消失后自动删除文件（压缩导致的消失不等于计划作废，删了就真丢了）。
 */

import { i18n } from '@/languages'
import { logWarn } from '@/services/logger'
import { loadSessionPlan, saveSessionPlan } from '@/api/omp/commands'
import { PLAN_HEADINGS } from './turn-stats'
import type { ChatMessage } from './transcript'

/**
 * 从消息流里取出「最后一份计划」的正文（含标题起的整段）。
 *
 * 取不到返回空串：调用方按「没有计划」处理，不写文件。
 * 用最后一份而不是待确认判定：计划已获批准时 `findPendingPlanId` 为 null，
 * 但正文仍是「恢复后该继续执行什么」的唯一凭据。
 */
export function latestPlanText(messages: readonly ChatMessage[]): string {
  // 按 user 切轮、轮内助手消息按顺序拼接：流中断重试续写时同一份计划跨多条消息，
  // 只看标题所在的那条会丢掉续写部分。
  const turns: string[][] = []
  let current: string[] = []
  for (const message of messages) {
    if (message.role === 'user') {
      turns.push(current)
      current = []
      continue
    }
    if (message.role === 'assistant' && message.text) current.push(message.text)
  }
  turns.push(current)
  for (let i = turns.length - 1; i >= 0; i -= 1) {
    const text = turns[i].join('\n')
    const heading = PLAN_HEADINGS.map((item) => text.indexOf(item)).find((index) => index >= 0)
    if (heading !== undefined) return text.slice(heading).trim()
  }
  return ''
}

/**
 * 把当前消息流里的计划落盘（幂等）。
 *
 * 只在正文真的变化时写：消息流每次增量帧都会触发调用，无变化就落盘等于
 * 把磁盘当热路径用。没有计划、或会话还没有 id（新建中）时直接跳过。
 */
export async function persistPlan(
  sessionId: string,
  messages: readonly ChatMessage[],
  lastSaved: { text: string },
): Promise<void> {
  if (!sessionId) return
  const text = latestPlanText(messages)
  if (!text || text === lastSaved.text) return
  lastSaved.text = text
  try {
    await saveSessionPlan(sessionId, text)
  } catch (error) {
    // 落盘失败不打扰用户：这是「比消息流更耐久」的增强，不是关键路径
    lastSaved.text = ''
    logWarn('plan', '计划落盘失败', { sessionId, message: String(error) })
  }
}

/**
 * 恢复会话时读回计划，作为提示注入给模型（**不进消息流**）。
 *
 * 为什么以用户消息形态追加：omp 的 prompt 是唯一能把内容交给模型的通道；
 * 注入内容自带明确边界（「历史计划，仅供续做参考」），并说明它与当前请求
 * 谁优先，避免模型把旧计划当成新指令——这与引擎 `## Existing Plan` 的
 * 「相关且未完成就继续，陈旧或不相关就忽略」同一口径。
 *
 * 返回空串表示没有需要注入的内容（会话没有计划文件，或计划仍完整地在
 * 消息流里——此时注入只会让模型看到两份）。
 */
export function planResumeNote(storedPlan: string, messages: readonly ChatMessage[]): string {
  const stored = storedPlan.trim()
  if (!stored) return ''
  // 消息流里还有同一份计划（没被压缩）：不重复注入
  if (latestPlanText(messages).includes(stored.slice(-80))) return ''
  return i18n.global.t('omp.planResumeNote', { plan: stored })
}

/**
 * 读回某会话的计划文件（失败按空处理）。
 *
 * 与 `persistPlan` 分开导出：调用点不同（恢复流程 vs 落盘流程），
 * 且调用方需要自己决定读不到时是「跳过」还是「提示」。
 */
export async function readStoredPlan(sessionId: string): Promise<string> {
  if (!sessionId) return ''
  try {
    return await loadSessionPlan(sessionId)
  } catch (error) {
    logWarn('plan', '读取计划文件失败', { sessionId, message: String(error) })
    return ''
  }
}
