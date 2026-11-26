/**
 * 错误码自动重试引擎。
 *
 * 与 omp 自身重试的关系（实测 v18.2.7）：
 * omp 内部已有重试（`retry.enabled` 默认开、`retry.maxRetries` 默认 10、指数退避），
 * 但次数/间隔是全局配置、无法按错误码定制，桌面端也不便去改它（会连带影响用户在
 * CLI/TUI 里的行为；实测 `set_auto_retry{enabled:false}` 也压不住底层重试）。
 * 所以这里在最外层再包一层「按错误码定向重试」——omp 内部重试放弃后由本层接手。
 *
 * 流程：
 *   回合真正失败（agent_end 且该回合以 error 收尾）
 *     → 读错误码（transcript 从 omp 的 errorStatus 提取，缺省从 errorMessage 解析）
 *     → 命中设置里列出的码才动作，否则留给用户
 *     → 报文命中「拦截规则」（关键字 / 正则）则放弃：这类错误重试也不会成功（如限额耗尽）
 *     → 等 retryIntervalSeconds 秒
 *     → 下发 /retry（OmpSession.retryTurn），该回合重发
 *     → 仍未成功则累计次数，直到 retryMaxAttempts 次后停手并提示
 *
 * 计数挂在「回合」而非「单个错误」上：一次失败安排一次重试，重试成功或用户发新消息即清零，
 * 避免中间态失败把外层预算提前烧光。
 */
import { watch } from 'vue'
import { i18n } from '@/languages'
import { toast } from '@/components/MyUI'
import { useOmpSettingsStore } from '@/stores/modules/omp-settings'
import { selectorDisplayName } from '@/utils/provider-name'
import { parseMaxTokensCeiling } from './error-explain'
import { repairMaxTokens } from './max-tokens-repair'
import { clearRetryState, pushSystemLine } from './transcript'
import type { OmpSession } from './rpc-client'

interface RetryState {
  /** 本轮失败已重试次数 */
  attempts: number
  /** 等待中的定时器 */
  timer: ReturnType<typeof setTimeout> | null
  /**
   * 链条代数：每次取消（用户接管 / 成功 / 关设置）都 +1。
   * 布尔 `running` 表达不了这个 —— 在途的 fireRetry  await 期间被取消时，
   * 强行置回 false 会让新失败排上第二个定时器，随后旧的在途把新链条的 attempts
   * 清零并释放掉新链条的锁，同一次失败被下发两次 /retry 且预算可无限重置。
   */
  gen: number
  /** 正在下发重试的那一代（null = 没有在途下发）；用代数判定归属，避免误释放别人的锁 */
  runningGen: number | null
  /** 已处理过的失败时刻（同一失败不重复安排） */
  handledFailureAt: number
  /**
   * 会话引用：等待期要把「正在重试」占位写进会话 status（retryDeadline），
   * 撤销定时器的各条路径也要借它把占位收掉 —— clearTimer 只有 state 没有 session。
   */
  session: OmpSession | null
}

/** tabId → 重试状态 */
const states = new Map<string, RetryState>()

/** 设置 store 在测试中会重建；仅测试复位时停止，生产环境保持单例监听。 */
let stopSettingsWatch: (() => void) | null = null

function stateOf(tabId: string): RetryState {
  let state = states.get(tabId)
  if (!state) {
    state = { attempts: 0, timer: null, gen: 0, runningGen: null, handledFailureAt: 0, session: null }
    states.set(tabId, state)
  }
  return state
}

function clearTimer(state: RetryState): void {
  const hadOwnTimer = state.timer !== null
  clearTimeout(state.timer ?? undefined)
  state.timer = null
  // 只有**本模块自己排的定时器**被撤时才收占位（取消 / 成功 / 预算尽 / 关开关）。
  // 引擎路径（auto_retry_start 已写 retryDeadline）的回合收尾也会走到这里——
  // omp 退避期间先以 isTerminal:false 的 agent_end settle 上一回合，此时
  // 无条件清零会把正在倒计时的引擎退避擦掉，界面退回「看起来卡死」。
  // retrying 为真说明 omp 正在退避，那套状态归它的 auto_retry_end 收，
  // 这里只收本模块排下的部分。
  if (hadOwnTimer && state.session && !state.session.state.status.retrying) {
    clearRetryState(state.session.state)
  }
}

function clearQueuedRetries(): void {
  for (const state of states.values()) {
    clearTimer(state)
    // 代数 +1：在途的 fireRetry 回来发现自己已失效，整段放弃
    state.gen += 1
    state.runningGen = null
    state.attempts = 0
    state.handledFailureAt = 0
  }
}

/** 关闭设置时立即撤销所有已排队重试；回调仍会二次校验，防止切换与到点竞态。 */
function ensureSettingsWatch(): void {
  if (stopSettingsWatch) return
  const settings = useOmpSettingsStore()
  stopSettingsWatch = watch(
    () => settings.autoRetryEnabled,
    (enabled) => {
      if (!enabled) clearQueuedRetries()
    },
    { flush: 'sync' },
  )
}

/** 重置某会话的重试链条（成功、用户接管、预算用尽都走这里） */
export function cancelAutoRetry(tabId: string): void {
  const state = states.get(tabId)
  if (!state) return
  clearTimer(state)
  state.gen += 1
  state.runningGen = null
  state.attempts = 0
  state.handledFailureAt = 0
  // 用户发了新消息 / 打断：界面上该由这一轮自己的「思考中」接管，不能还挂着
  // 「正在重试（第 a/b 次）」。退避期不清——omp 的退避还在跑，清掉会回到无提示状态。
  if (state.session && !state.session.state.status.retrying) clearRetryState(state.session.state)
}

/** 设置里的错误码清单口径：只留合法三位码、去重、升序（面板展示与匹配共用） */
export function normalizeErrorCodes(codes: readonly number[] | undefined): number[] {
  const seen = new Set<number>()
  for (const code of codes ?? []) {
    const value = Math.trunc(Number(code))
    if (Number.isFinite(value) && value >= 100 && value <= 599) seen.add(value)
  }
  return [...seen].sort((a, b) => a - b)
}

/** 该错误码是否在重试清单里（0 = 未识别，一律不重试） */
export function shouldRetryCode(code: number, codes: readonly number[] | undefined): boolean {
  if (!code) return false
  return normalizeErrorCodes(codes).includes(code)
}

/**
 * 拦截规则的录入口径：去空白、丢空串、按大小写不敏感去重、保持录入顺序。
 * 规则文本两种形态 —— 普通关键字（子串匹配）与 `/pattern/flags` 形式的正则。
 */
export function normalizeBlockRules(rules: readonly string[] | undefined): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const rule of rules ?? []) {
    const raw = String(rule ?? '').trim()
    if (!raw) continue
    const key = raw.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(raw)
  }
  return out
}

/** 规则形态判定：`/pattern/flags`（首尾斜杠且中间非空）按正则解释，其余按普通关键字 */
function regexPartsOf(raw: string): { pattern: string; flags: string } | null {
  const match = /^\/(.+)\/([a-z]*)$/is.exec(raw)
  if (!match) return null
  return { pattern: match[1], flags: match[2] }
}

/**
 * 单条规则是否命中报文文本。
 * 关键字走大小写不敏感子串匹配；正则默认补 `i`（用户显式写 flags 时以用户为准），
 * 并强制去掉 `g`/`y` —— 带这两个 flag 的正则在 `test()` 之间有 lastIndex 状态，
 * 同一规则连测多个报文会时灵时不灵。非法正则一律不命中（录入时已校验，这里兜住手改数据）。
 */
export function matchBlockRule(text: string, rule: string): boolean {
  if (!text) return false
  const raw = rule.trim()
  if (!raw) return false
  const parts = regexPartsOf(raw)
  if (!parts) return text.toLowerCase().includes(raw.toLowerCase())
  const flags = (parts.flags || 'i').replace(/[gy]/gi, '') || 'i'
  try {
    return new RegExp(parts.pattern, flags.includes('i') ? flags : `${flags}i`).test(text)
  } catch {
    return false
  }
}

/** 命中的拦截规则原文（无命中返回空串）；文本为空时不匹配任何规则 */
export function firstMatchingBlockRule(text: string, rules: readonly string[] | undefined): string {
  if (!text) return ''
  for (const rule of normalizeBlockRules(rules)) {
    if (matchBlockRule(text, rule)) return rule
  }
  return ''
}

/**
 * 录入时的规则校验：返回 'invalid'（空或正则不合法）/ 'duplicate'（与已有规则重复）/
 * ''（可用），供设置面板即时提示。重复判定与 normalizeBlockRules 同口径（大小写不敏感）。
 */
export function validateBlockRule(raw: string, existing: readonly string[] | undefined): '' | 'invalid' | 'duplicate' {
  const rule = raw.trim()
  if (!rule) return 'invalid'
  if (normalizeBlockRules(existing).some((item) => item.toLowerCase() === rule.toLowerCase())) return 'duplicate'
  const parts = regexPartsOf(rule)
  if (parts) {
    try {
      // eslint-disable-next-line no-new
      new RegExp(parts.pattern, (parts.flags || 'i').replace(/[gy]/gi, '') || 'i')
    } catch {
      return 'invalid'
    }
  }
  return ''
}

/** 次数与间隔收敛：面板已限制范围，这里兜住手改持久化数据的越界值 */
export function clampAttempts(value: number): number {
  if (!Number.isFinite(value)) return 3
  return Math.min(5, Math.max(1, Math.trunc(value)))
}

export function clampIntervalSeconds(value: number): number {
  if (!Number.isFinite(value)) return 2
  return Math.min(10, Math.max(1, Math.trunc(value)))
}

/**
 * 失败报文是「max_tokens 超上限」时，按报文里的上界改写该模型的配置。
 *
 * 只做「改配置 + 告知」：**不重启会话、不自动重试**。理由（2026-10-28 实测）：
 * 同一 omp 进程不会重读 models.yml，连 `set_model` 指向同一模型也不重读，
 * 所以改完之后当前进程依然拿旧值、重试必然同样失败。要真正生效必须换进程，
 * 而重启会打断用户当前对话，属于该由用户决定的事 —— 因此在系统行里说清
 * 「新开 / 重开会话后生效」。
 *
 * 静默失败：这是失败处理路径上的增强，修不好不能影响原本的报错提示。
 */
async function maybeRepairMaxTokens(session: OmpSession, detail: string, selector: string): Promise<void> {
  const ceiling = parseMaxTokensCeiling(detail)
  if (ceiling === null) return
  const outcome = await repairMaxTokens(selector, ceiling)
  if (!outcome.repaired) return
  // 供应商段换成展示名（alias 优先），与选择器、设置页卡片同一口径
  const model = selectorDisplayName(outcome.selector, useOmpSettingsStore().providerAliasMap)
  pushSystemLine(
    session.state,
    i18n.global.t('omp.maxTokensRepaired', {
      model,
      value: outcome.applied.toLocaleString('en-US'),
    }),
  )
  toast(i18n.global.t('omp.maxTokensRepairedToast', { value: outcome.applied.toLocaleString('en-US') }), {
    type: 'success',
  })
}

/**
 * 回合结束事件入口（由 OmpSession.onTurnEnd 调用）。
 * 成功回合清空预算；失败回合按错误码与剩余次数安排一次重试。
 */
export function handleTurnEnd(session: OmpSession, failed: boolean): void {
  const state = stateOf(session.tabId)
  // 会话引用先落进链条状态：后面 scheduleRetry 写占位、clearTimer 撤占位都要用
  state.session = session

  // 回合正常结束（或用户主动打断）：链条到此为止，预算清零
  if (!failed) {
    clearTimer(state)
    state.attempts = 0
    state.handledFailureAt = 0
    return
  }

  const settings = useOmpSettingsStore()
  ensureSettingsWatch()

  const status = session.state.status
  // 同一失败只处理一次（omp 内部重试可能让同一次失败反复收尾）
  if (status.lastFailureAt > 0 && status.lastFailureAt === state.handledFailureAt) return
  state.handledFailureAt = status.lastFailureAt

  // 「max_tokens 超上限」是可自动修的错误，与「自动重试」开关无关：它改的是
  // 模型配置而不是重试行为，开关关着也必须修（开关默认关闭，挂在它后面等于
  // 默认永不修复，而错误提示里已经写着「已尝试自动调低」）。
  // 修复是异步的（要读写 models.yml），但这条路径不能变成 fire-and-forget ——
  // 修完要告诉用户「新开/重开会话才生效」，否则他会以为已经自动恢复正常了。
  void maybeRepairMaxTokens(session, status.lastErrorText, status.model).catch(() => undefined)

  if (!settings.autoRetryEnabled) {
    clearTimer(state)
    state.attempts = 0
    // 不清 handledFailureAt：它现在是「这条失败已处理过」的凭据，
    // 清掉会让同一次失败的下一个 agent_end 再修一遍、再弹一次提示。
    return
  }

  const code = status.lastErrorStatus
  if (!shouldRetryCode(code, settings.retryErrorCodes)) return

  // 拦截规则优先于错误码：报文里出现「重试也没用」的特征（如限额耗尽、余额不足）时
  // 直接收尾，不再消耗重试次数与等待时间 —— 这类错误等到额度重置才会恢复。
  const detail = status.lastErrorText
  const blockedBy = firstMatchingBlockRule(detail, settings.retryBlockRules)
  if (blockedBy) {
    pushSystemLine(
      session.state,
      i18n.global.t('omp.autoRetryBlocked', { rule: blockedBy, code }),
    )
    clearTimer(state)
    state.attempts = 0
    return
  }

  const maxAttempts = clampAttempts(settings.retryMaxAttempts)
  if (state.attempts >= maxAttempts) {
    // 预算用尽：明确收尾并告知，避免会话静默停在失败态。
    // attempts 清零（下一次失败重新从第 1 次计），但 handledFailureAt 保留 ——
    // 它是「这次失败已处理过」的凭据，清掉会让同一失败再次收尾时重新开一轮重试。
    pushSystemLine(session.state, i18n.global.t('omp.autoRetryExhausted', { n: maxAttempts }))
    clearTimer(state)
    state.attempts = 0
    return
  }

  scheduleRetry(session, state, maxAttempts, clampIntervalSeconds(settings.retryIntervalSeconds), code)
}

function scheduleRetry(session: OmpSession, state: RetryState, maxAttempts: number, seconds: number, code: number): void {
  // 只在「本代已有在途下发」时拒绝：上一代（已被取消）的在途不影响新一代排程
  if (state.runningGen !== null && state.runningGen === state.gen) return
  clearTimer(state)
  state.attempts += 1
  const attempt = state.attempts
  const gen = state.gen

  pushSystemLine(
    session.state,
    i18n.global.t('omp.autoRetryScheduled', { attempt, total: maxAttempts, seconds, code }),
  )
  // 等待期在消息流末尾挂「正在重试」倒计时占位（与引擎 auto_retry_start 同一状态位）；
  // 到点后由 fireRetry 的各出口收掉，不会残留。
  // saga 三元组一并写：退避结束后界面靠它继续显示「已等待 N 秒」，
  // 桌面端 /retry 在途同样可能长时间没有帧（同一份报障）。
  const status = session.state.status
  if (status.retryStartedAt <= 0) status.retryStartedAt = Date.now()
  status.retryAttempt = attempt
  status.retryMaxAttempts = maxAttempts
  status.retryProduced = false
  status.retryDeadline = Date.now() + seconds * 1000

  state.timer = setTimeout(() => {
    state.timer = null
    void fireRetry(session, state, gen)
  }, seconds * 1000)
}

/**
 * 到点下发重试：会话已空闲才动作（流式中说明用户或 omp 已在跑，不能插队）。
 *
 * `gen` 是本条重试所属的链条代数。await 期间可能被用户取消 / 重建链条，
 * 回来先对账再动状态，否则会踩到新链条的计数与锁。
 */
async function fireRetry(session: OmpSession, state: RetryState, gen: number): Promise<void> {
  if (gen !== state.gen) return
  if (state.runningGen === gen) return
  if (!useOmpSettingsStore().autoRetryEnabled) {
    state.attempts = 0
    state.handledFailureAt = 0
    clearRetryState(session.state)
    return
  }
  const status = session.state.status
  if (session.isDisposed || status.exited || status.exitCode !== null || status.streaming) {
    // 等待期间会话已被关闭或用户已发起新回合：放弃本次，预算清零
    state.attempts = 0
    clearRetryState(session.state)
    return
  }
  state.runningGen = gen
  try {
    const started = await session.retryTurn()
    // 已被取消：不动新链条的任何状态
    if (gen !== state.gen) return
    // omp 认为没有可重试的失败回合（例如已被恢复）：停止链条
    if (!started) {
      state.attempts = 0
      clearRetryState(session.state)
      return
    }
    // 重试请求已下发：退避窗口到此结束，但 saga 继续 —— 在途期界面接着显示
    // 「正在重试（第 a/b 次），已等待 N 秒」，由回合终态 / 下一帧 auto_retry_end 收。
    // 起点记在此刻：文案从「N 秒后」接力到「已等待 M 秒」时不会先跳一大截。
    status.retryStartedAt = Date.now()
    status.retryDeadline = 0
  } catch (error) {
    if (gen !== state.gen) return
    const detail = error instanceof Error ? error.message.trim() : String(error ?? '').trim()
    toast(
      detail ? i18n.global.t('omp.autoRetryFailedDetail', { detail }) : i18n.global.t('omp.autoRetryFailed'),
      { type: 'error' },
    )
    state.attempts = 0
    clearRetryState(session.state)
  } finally {
    // 只释放属于自己的锁：新一代的 fireRetry 可能已经把 runningGen 换成自己的代数
    if (state.runningGen === gen) state.runningGen = null
  }
}

/**
 * 换模型后等「引擎真的开始回合」的上限。
 *
 * `/retry` 只负责排程（omp 内部是 delayMs=1 的 post-prompt 任务），真正的回合
 * 要等队列 flush 后才发 agent_start。给 10 秒：既盖住正常排程延迟，又能在
 * 「引擎接受了却没起回合」时尽快把控制权还给用户。
 */
const TURN_START_TIMEOUT_MS = 10_000

/** 轮询判定回合是否真的开始了（agent_start 会把 streaming 置 true） */
async function awaitTurnStart(session: OmpSession, gen: number): Promise<boolean> {
  const deadline = Date.now() + TURN_START_TIMEOUT_MS
  for (;;) {
    const status = session.state.status
    if (session.isDisposed || status.exited) return false
    if (status.streaming) return true
    if (stateOf(session.tabId).gen !== gen) return false
    if (Date.now() >= deadline) return false
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
}

/** 换模型后自动继续上次失败回合的时间窗口：超过就不翻旧账（重跑要花钱） */
const MODEL_SWITCH_RESUME_WINDOW_MS = 30 * 60_000

/** 继续失败回合的两条失败路径共用：把原始错误如实带给用户 */
function toastResumeFailure(error: unknown): void {
  const detail = error instanceof Error ? error.message.trim() : String(error ?? '').trim()
  toast(
    detail ? i18n.global.t('omp.restoreFailedDetail', { detail }) : i18n.global.t('omp.restoreFailed'),
    { type: 'error' },
  )
}

/**
 * 用当前（新）模型继续上次失败的回合。
 *
 * 两条退路都必须看得见，不能假装继续：
 * - 引擎说没有可重试的失败回合 → toast 如实告知；
 * - 引擎接受了 `/retry` 却没起回合（omp 19.2 在恢复会话上实测会这样：返回
 *   agentInvoked=true、输出「Retrying the last failed turn.」，随后没有任何回合）
 *   → 退化为一条普通「继续」消息，等价于用户手动催一次。
 */
async function continueFailedTurn(session: OmpSession, gen: number): Promise<void> {
  // 让同一调用栈里的后续命令先发出去：切模型后紧跟着的 set_thinking_level
  // 若被 /retry 抢在前面，重试会带着旧模型的思考等级重发。
  await new Promise((resolve) => setTimeout(resolve, 50))
  if (stateOf(session.tabId).gen !== gen) return
  if (session.isDisposed || session.state.status.exited || session.state.status.streaming) return
  let started = false
  try {
    started = await session.retryTurn()
  } catch (error) {
    toastResumeFailure(error)
    return
  }
  if (stateOf(session.tabId).gen !== gen) return
  if (!started) {
    toast(i18n.global.t('omp.modelSwitchNothingToResume'), { type: 'info' })
    return
  }
  if (await awaitTurnStart(session, gen)) return
  // 引擎接了却没起回合：先收掉「已等待 N 秒」占位，再补一条普通消息真正催动回合。
  if (stateOf(session.tabId).gen !== gen) return
  if (session.isDisposed || session.state.status.exited || session.state.status.streaming) return
  session.state.status.awaitingResponse = false
  pushSystemLine(session.state, i18n.global.t('omp.retryNotStartedFallback'))
  try {
    await session.prompt(i18n.global.t('omp.abnormalContinuePrompt'), 'followUp')
  } catch (error) {
    toastResumeFailure(error)
  }
}

/**
 * 切模型成功后的接管。
 *
 * 用户实测场景：失败回合触发自动重试 → 重试在等待/在途时换模型 → 界面显示
 * 「正在重试」却始终没有产出，随后一个终结帧把会话收成空闲态。旧模型的重试
 * 链条不知道模型已换，而引擎可能根本没起回合；两边都得在这里收口。
 */
function handleModelSwitched(session: OmpSession): void {
  const state = stateOf(session.tabId)
  state.session = session
  const status = session.state.status
  if (session.isDisposed || status.exited) return
  // 旧模型的预算与倒计时属于旧模型：先作废，避免它到点用新模型偷跑一次
  const hadRetry = state.timer !== null || state.runningGen !== null || status.retryStartedAt > 0 || status.retrying
  if (hadRetry) cancelAutoRetry(session.tabId)
  // 回合在跑：omp 下一回合自然用新模型，不插队
  if (status.streaming) return
  // 引擎自己的退避还在：它到点会用新模型重发（cancelAutoRetry 也特意保留了这段占位）
  if (status.retrying) return
  // 用户刚发了消息、还在等回应：那是他的新一轮，不能插队重跑上一轮
  if (status.awaitingResponse) return
  if (!status.lastRunFailed) return
  // 只接管「刚失败」的回合：隔了很久再换模型不该翻出旧账重跑（要花钱）
  if (status.lastFailureAt > 0 && Date.now() - status.lastFailureAt > MODEL_SWITCH_RESUME_WINDOW_MS) return
  void continueFailedTurn(session, stateOf(session.tabId).gen)
}

/**
 * 给会话挂上回合结束钩子（会话创建处调用；重复调用只是覆盖同一个回调，无副作用）。
 * 只挂在工作台的用户会话上 —— 提示词优化等内部静默会话不该被重试。
 */
export function attachAutoRetry(session: OmpSession): void {
  session.onTurnEnd = (failed: boolean) => handleTurnEnd(session, failed)
  // 用户自己发了消息 / 打断 / 插话：撤销等待中的重试，把控制权让给用户
  session.onUserInput = () => cancelAutoRetry(session.tabId)
  // 换模型：旧模型的重试链条交接给新模型（见 handleModelSwitched）
  session.onModelSwitched = () => handleModelSwitched(session)
  // 会话关闭时撤掉链条并**放下会话引用**：states Map 不按 tabId 删除，
  // 不释放的话每个已关会话连同一整份 transcript state 都无法被 GC。
  const prevRelease = session.onRuntimeRelease
  session.onRuntimeRelease = (reason: string) => {
    prevRelease?.(reason)
    cancelAutoRetry(session.tabId)
    const state = states.get(session.tabId)
    if (state) state.session = null
  }
}

/** 仅供测试：复位单例状态 */
export function resetAutoRetryForTest(): void {
  stopSettingsWatch?.()
  stopSettingsWatch = null
  for (const [, state] of states) clearTimer(state)
  states.clear()
}
