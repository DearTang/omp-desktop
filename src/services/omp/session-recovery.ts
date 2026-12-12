import type { OmpSession } from './rpc-client'
import { pushSystemLine } from './transcript'
import { logWarn } from '@/services/logger'
import { i18n } from '@/languages'

export const FIRST_RESPONSE_TIMEOUT_MS = 180_000
export const TURN_STALL_TIMEOUT_MS = 15 * 60_000
export const RECOVERY_ABORT_TIMEOUT_MS = 10_000
export const RECOVERY_CHECK_INTERVAL_MS = 15_000
export const MAX_RECOVERY_ATTEMPTS = 2

export interface TurnActivity {
  generation: number
  startedAt: number
  lastProgressAt: number
  responded: boolean
  active: boolean
}

export interface TurnStall {
  kind: 'first_response' | 'streaming'
  waitedMs: number
}

export interface RecoveryRequest {
  action: 'continue' | 'restart'
  hadResponse: boolean
  restored: { steering: string[]; followUp: string[] } | null
  attempt: number
}

export interface RecoveryHandlers {
  recover: (request: RecoveryRequest) => Promise<boolean>
  attemptsChanged?: (attempts: number) => void
}

const PROGRESS_FRAMES: Record<string, true> = {
  agent_start: true,
  message_start: true,
  message_update: true,
  message_end: true,
  tool_execution_start: true,
  tool_execution_update: true,
  tool_execution_end: true,
  turn_end: true,
  auto_compaction_start: true,
  auto_compaction_end: true,
  manual_compaction_start: true,
  manual_compaction_end: true,
  auto_retry_start: true,
  auto_retry_end: true,
  advisor_catchup_start: true,
  advisor_catchup_end: true,
}

export function noteTurnStart(previous: TurnActivity, now: number): TurnActivity {
  return { generation: previous.generation + 1, startedAt: now, lastProgressAt: now, responded: false, active: true }
}

export function noteTurnProgress(type: string, previous?: TurnActivity, now = Date.now()): TurnActivity | undefined {
  if (!previous?.active || !Object.hasOwn(PROGRESS_FRAMES, type)) return previous
  return {
    ...previous,
    lastProgressAt: now,
    responded: previous.responded || type !== 'agent_start',
  }
}

function hasRecentActivity(anchors: Array<number | undefined>, fallback: number, now: number): boolean {
  const latest = Math.max(fallback, ...anchors.map((anchor) => anchor ?? 0))
  return latest > 0 && now - latest < TURN_STALL_TIMEOUT_MS
}

export function diagnoseTurnStall(
  session: OmpSession,
  activity: TurnActivity,
  now = Date.now(),
  attempts = 0,
): TurnStall | null {
  if (!activity.active || session.isDisposed || session.mirrored || attempts >= MAX_RECOVERY_ATTEMPTS) return null
  const state = session.state
  const status = state.status
  if (status.exited || status.exitCode != null || (!status.streaming && !status.awaitingResponse)) return null
  if (state.uiRequests.length > 0 || status.retrying || status.compacting) return null
  if (status.advisorCatchup && hasRecentActivity([status.advisorCatchupStartedAt, activity.lastProgressAt], state.lastFrameAt, now)) return null
  if (status.hasPendingAsyncWork && hasRecentActivity([activity.lastProgressAt], activity.lastProgressAt, now)) return null
  if (state.subagents.some((agent) => agent.status === 'running' && hasRecentActivity([agent.lastUpdate], state.lastFrameAt, now))) return null
  for (const message of state.messages ?? []) {
    for (const tool of message.tools) {
      if (tool.status !== 'running') continue
      const anchors = [tool.startedAt, tool.lastActivityAt].filter((value): value is number => typeof value === 'number' && value > 0)
      const latest = anchors.length > 0 ? Math.max(...anchors) : activity.lastProgressAt
      if (hasRecentActivity([latest], 0, now)) return null
    }
  }
  const waitedMs = now - (activity.responded ? activity.lastProgressAt : activity.startedAt)
  const timeout = activity.responded ? TURN_STALL_TIMEOUT_MS : FIRST_RESPONSE_TIMEOUT_MS
  return waitedMs >= timeout ? { kind: activity.responded ? 'streaming' : 'first_response', waitedMs } : null
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export async function awaitTurnStart(session: OmpSession, isCurrent: () => boolean, timeoutMs = 10_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (session.isDisposed || session.state.status.exited || !isCurrent()) return false
    if (session.state.status.streaming) return true
    if (Date.now() >= deadline) return false
    await delay(100)
  }
}

/** 只负责检测与软中断；重建会话和续跑由工作台复用现有生命周期。 */
export class SessionRecovery {
  private readonly session: OmpSession
  private readonly handlers: RecoveryHandlers
  private activity: TurnActivity
  private timer: ReturnType<typeof setInterval> | null = null
  private running = false
  private cancelled = false
  private attempts: number

  constructor(session: OmpSession, handlers: RecoveryHandlers, attempts = 0) {
    this.session = session
    this.handlers = handlers
    this.activity = { generation: 0, startedAt: 0, lastProgressAt: 0, responded: false, active: false }
    this.attempts = attempts
  }

  start(intervalMs = RECOVERY_CHECK_INTERVAL_MS): void {
    if (this.timer || this.session.mirrored) return
    this.timer = setInterval(() => this.check(), intervalMs)
  }

  dispose(): void {
    if (this.timer !== null) {
      clearInterval(this.timer)
      this.timer = null
    }
    this.cancel()
  }

  cancel(): void {
    this.cancelled = true
    this.activity = { ...this.activity, active: false }
  }

  beginTurn(): void {
    this.cancelled = false
    this.activity = noteTurnStart(this.activity, Date.now())
    if (this.session.state.status.recoveryPhase !== 'recovering') {
      this.session.state.status.recoveryPhase = 'idle'
      this.session.state.status.recoveryAttempt = 0
    }
  }

  frame(type: string): void {
    const next = noteTurnProgress(type, this.activity)
    if (!next) return
    this.activity = next
    if (type === 'message_update') this.session.state.status.recoveryPhase = 'idle'
    if (type === 'agent_end' && !this.session.state.status.streaming) this.activity.active = false
    if (this.attempts > 0 && next.responded) {
      this.attempts = 0
      this.handlers.attemptsChanged?.(0)
    }
  }

  private isCurrent(): boolean {
    return !this.cancelled && !this.session.isDisposed && !this.session.state.status.exited
  }

  private check(): void {
    if (this.running || !this.isCurrent()) return
    const stall = diagnoseTurnStall(this.session, this.activity, Date.now(), this.attempts)
    if (!stall) return
    this.running = true
    const generation = this.activity.generation
    void this.recover(stall).finally(() => {
      // 只在同一回合内收尾：recover 期间用户可能已发下一条消息（beginTurn 换 generation），
      // 这里若无条件置 active=false，新回合就再也不会被检测到卡死。
      if (this.activity.generation === generation) {
        this.activity = { ...this.activity, active: false }
      }
      this.running = false
    })
  }

  private async recover(stall: TurnStall): Promise<void> {
    const generation = this.activity.generation
    const hadResponse = this.activity.responded
    this.attempts += 1
    this.handlers.attemptsChanged?.(this.attempts)
    this.session.state.status.recoveryPhase = 'recovering'
    this.session.state.status.recoveryAttempt = this.attempts
    pushSystemLine(this.session.state, i18n.global.t('omp.autoRecoveryStarted', {
      kind: stall.kind === 'first_response' ? i18n.global.t('omp.autoRecoveryFirstResponse') : i18n.global.t('omp.autoRecoveryStalled'),
      attempt: this.attempts,
      max: MAX_RECOVERY_ATTEMPTS,
    }))
    let restored: RecoveryRequest['restored'] = null
    let softRecovered = false
    try {
      restored = await this.session.abortAndRestoreQueue(RECOVERY_ABORT_TIMEOUT_MS, true)
      const deadline = Date.now() + RECOVERY_ABORT_TIMEOUT_MS
      while (this.isCurrent() && this.activity.generation === generation && Date.now() < deadline) {
        if (!this.session.state.status.streaming && !this.session.state.status.awaitingResponse) {
          softRecovered = true
          break
        }
        await delay(100)
      }
    } catch (error) {
      logWarn('session', '自动恢复的中断请求失败', { tabId: this.session.tabId, message: error instanceof Error ? error.message : String(error) })
    }
    if (!this.isCurrent() || this.activity.generation !== generation) return
    try {
      const recovered = await this.handlers.recover({ action: softRecovered ? 'continue' : 'restart', hadResponse, restored, attempt: this.attempts })
      if (recovered && this.isCurrent()) {
        this.session.state.status.recoveryPhase = 'idle'
        this.session.state.status.recoveryAttempt = 0
        pushSystemLine(this.session.state, i18n.global.t('omp.autoRecoveryDone'))
      } else if (!recovered && this.isCurrent()) {
        this.session.state.status.recoveryPhase = 'failed'
        pushSystemLine(this.session.state, i18n.global.t('omp.autoRecoveryFailed'))
      }
    } catch (error) {
      logWarn('session', '自动恢复失败', { tabId: this.session.tabId, message: error instanceof Error ? error.message : String(error) })
      if (this.isCurrent()) {
        this.session.state.status.recoveryPhase = 'failed'
        pushSystemLine(this.session.state, i18n.global.t('omp.autoRecoveryFailed'))
      }
    }
  }
}
