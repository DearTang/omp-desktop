/**
 * 空回合兜底：模型只输出思考、既没有正文也没有工具调用时，omp 会以
 * `stopReason=stop` 正常收尾——界面上一个字都没有，任务却停在半路。
 *
 * 这里在回合结束时识别这种收尾，自动发一条「继续」把任务推下去，上限 1 次：
 * 长上下文里模型可能持续退化，反复催促只会重复烧上下文。
 *
 * 为什么放在桌面端：根因是模型输出格式退化，omp 引擎把它当正常回合；
 * 外部 CLI 不可控，而这里已有 onTurnEnd 链路可复用（错误码自动重试只管 error 收尾）。
 */
import { logWarn } from '@/services/logger'
import { i18n } from '@/languages'
import { useOmpSettingsStore } from '@/stores/modules/omp-settings'
import { pushSystemLine, type ChatMessage } from './transcript'
import type { OmpSession } from './rpc-client'

/** 每个会话最多自动催促几次（用户要求先按 1 次试效果） */
export const EMPTY_TURN_RESUME_LIMIT = 1

export interface EmptyTurnVerdict {
  empty: boolean
  /** 本回合的用户消息 id：同一回合重复收尾（多个 agent_end）据此去重 */
  turnKey: string
  /** 本回合的 user 消息是自动催促发出来的（连续空回合要累加而不是重置） */
  nudged: boolean
}

/**
 * 判定「刚结束的回合是不是空回合」。
 *
 * 只看最后一条用户消息之后的 assistant 消息：出现任何正文、任何工具调用、
 * 或明确以 error / aborted 收尾，都不算空——宁可漏判也不误催。
 */
export function detectEmptyTurn(messages: ChatMessage[]): EmptyTurnVerdict {
  let lastUser = -1
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === 'user') {
      lastUser = i
      break
    }
  }
  if (lastUser < 0) return { empty: false, turnKey: '', nudged: false }
  const turnKey = messages[lastUser].id
  const nudged = messages[lastUser].text.trim() === i18n.global.t('omp.abnormalContinuePrompt')
  const replies = messages.slice(lastUser + 1).filter((item) => item.role === 'assistant')
  if (!replies.length) return { empty: false, turnKey, nudged }
  const last = replies[replies.length - 1]
  const empty =
    !replies.some((item) => item.text.trim() !== '') &&
    !replies.some((item) => item.tools.length > 0) &&
    replies.some((item) => item.thinking.trim() !== '') &&
    !/error|fail/i.test(last.stopReason ?? '') &&
    !last.interrupted
  return { empty, turnKey, nudged }
}

interface ResumeState {
  attempts: number
  handledKey: string
}

const states = new WeakMap<OmpSession, ResumeState>()

/**
 * 挂上空回合兜底（会话创建处调用，须在 attachAutoRetry 之后）。
 * 会话回调是单槽位的，链式包装保留先前挂上的回调（同 done-notice 的做法）。
 */
export function attachEmptyTurnResume(session: OmpSession): void {
  const prevTurnEnd = session.onTurnEnd
  session.onTurnEnd = (failed: boolean, terminal?: boolean) => {
    prevTurnEnd?.(failed, terminal)
    if (failed || terminal === false) return
    if (!useOmpSettingsStore().emptyTurnResumeEnabled) return
    const status = session.state.status
    if (session.isDisposed || status.exited || status.streaming || status.awaitingResponse) return
    const { empty, turnKey, nudged } = detectEmptyTurn(session.state.messages)
    if (!empty) {
      states.delete(session)
      return
    }
    const previous = states.get(session)
    if (previous && previous.handledKey === turnKey) return
    // 只有自动催促链才累加；用户主动发的消息把计数重置。不能按时间重置：
    // 退化回合本身可能超过一分钟，按时间会无限催下去。
    const attempts = previous && nudged ? previous.attempts + 1 : 1
    states.set(session, { attempts, handledKey: turnKey })
    if (attempts > EMPTY_TURN_RESUME_LIMIT) {
      pushSystemLine(
        session.state,
        i18n.global.t('omp.emptyTurnGaveUp', { n: EMPTY_TURN_RESUME_LIMIT }),
      )
      return
    }
    void session.prompt(i18n.global.t('omp.abnormalContinuePrompt'), 'followUp').then(() => {
      pushSystemLine(
        session.state,
        i18n.global.t('omp.emptyTurnResume', { n: attempts, max: EMPTY_TURN_RESUME_LIMIT }),
      )
    }).catch((error) => {
      logWarn('session', '空回合自动催促发送失败', {
        message: error instanceof Error ? error.message : String(error),
      })
    })
  }
}
