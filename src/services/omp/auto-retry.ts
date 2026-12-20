/**
 * 错误码自动重试引擎。
 *
 * 与 omp 自身重试的关系（实测 v18.2.7 / 19.8.0）：
 * omp 内部已有重试（`retry.enabled` 默认开、`retry.maxRetries` 默认 10、指数退避），
 * 但次数/间隔是全局配置、无法按错误码定制，桌面端也不便去改它（会连带影响用户在
 * CLI/TUI 里的行为；实测 `set_auto_retry{enabled:false}` 也压不住底层重试）。
 * 所以这里另做一层「按错误码定向重试」。开关开启且错误码在清单里时由本层**独占**：
 * 引擎刚要退避重发（auto_retry_start）就被 abort_retry 中止，回合以失败终态交回本层，
 * 按用户设定的次数与间隔 /retry —— 否则两层各跑各的，总次数相乘、提示交错。
 * 清单外的错误码不归本层管，引擎照常按自己的配置重试。
 *
 * 流程：
 *   回合真正失败（agent_end 且 isTerminal 不为 false；引擎内部重试的暂停帧不算）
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
import { filterDisabledModels } from '@/config/ompProviders'
import { selectorDisplayName } from '@/utils/provider-name'
import { isNetworkFailure, isTransientFailure, parseMaxTokensCeiling } from './error-explain'
import { repairMaxTokens } from './max-tokens-repair'
import { clearRetryState, pushSystemLine } from './transcript'
import { selectorMatches } from './auto-switch'
import { fallbackCandidates } from './fallback-chain'
import { carryThinkingLevelAfterSwitch, leanThinkingSwitchOf, type LeanThinkingSwitch } from './thinking-levels'
import { compactIfModelOverflow } from './context-guard'
import { probeModelHealth } from '@/api/omp/commands'
import { logWarn } from '../logger'
import type { ProbeModelHealthResult } from '@/api/omp/types'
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
  /**
   * 本次失败链里已经用过的模型（含降级前当前模型与切换失败的候选）。
   * 只在成功回合 / 用户发新消息 / 关闭开关 / 会话释放时清空 —— 降级切模型本身
   * 会走 cancelAutoRetry，不能在那里清，否则链条会绕回已经失败过的模型。
   */
  triedModels: string[]
  /**
   * 正在执行降级切换：handleModelSwitched 不再自己做「交接 + 续跑」，
   * 否则降级流程和它各发一次 /retry。
   */
  fallbackSwitching: boolean
  /** 降级后对原模型的探测链条（null = 没有在探测） */
  recovery: RecoveryState | null
}

/** 降级后探测原模型的状态：固定间隔发一次最小请求 */
interface RecoveryState {
  /** 降级前的模型 selector（恢复目标） */
  original: string
  timer: ReturnType<typeof setTimeout> | null
  /** 链条代数：与 RetryState.gen 对账，用户接管 / 关开关后旧回调自然失效 */
  gen: number
}

/** tabId → 重试状态 */
const states = new Map<string, RetryState>()

/** 设置 store 在测试中会重建；仅测试复位时停止，生产环境保持单例监听。 */
let stopSettingsWatch: (() => void) | null = null

function stateOf(tabId: string): RetryState {
  let state = states.get(tabId)
  if (!state) {
    state = {
      attempts: 0,
      timer: null,
      gen: 0,
      runningGen: null,
      handledFailureAt: 0,
      session: null,
      triedModels: [],
      fallbackSwitching: false,
      recovery: null,
    }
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
    // 代数 +1：在途的 fireRetry / runFallback 回来发现自己已失效，整段放弃
    state.gen += 1
    state.runningGen = null
    state.attempts = 0
    state.handledFailureAt = 0
    state.triedModels = []
    state.fallbackSwitching = false
  }
}

/** 关闭设置时立即撤销所有已排队重试；回调仍会二次校验，防止切换与到点竞态。 */
function ensureSettingsWatch(): void {
  if (stopSettingsWatch) return
  const settings = useOmpSettingsStore()
  stopSettingsWatch = watch(
    () => [settings.autoRetryEnabled, settings.autoRetryModelFallback] as const,
    ([enabled, fallback]) => {
      if (!enabled) clearQueuedRetries()
      // 关掉降级后，已登记的恢复探测也不该再切模型
      if (!fallback) {
        for (const state of states.values()) cancelRecovery(state)
      }
    },
    { flush: 'sync' },
  )
}

/** 恢复探测的固定间隔：3 分钟一次（用户要求，不再指数退避） */
const RECOVERY_INTERVAL_MS = 3 * 60_000

function cancelRecovery(state: RetryState): void {
  if (state.recovery?.timer) clearTimeout(state.recovery.timer)
  state.recovery = null
}

/** 排下一次「原模型是否恢复」的探测（固定 3 分钟；开关关闭时不排） */
function scheduleRecovery(session: OmpSession, state: RetryState, original: string): void {
  if (!useOmpSettingsStore().autoRetryRecoverOriginal) return
  cancelRecovery(state)
  const recovery: RecoveryState = { original, timer: null, gen: state.gen }
  state.recovery = recovery
  recovery.timer = setTimeout(() => {
    recovery.timer = null
    void probeRecovery(session, state, recovery, state.gen)
  }, RECOVERY_INTERVAL_MS)
}

/** 等会话离开流式 / 引擎退避态（中断是异步生效的） */
async function waitUntilIdle(session: OmpSession, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const status = session.state.status
    if (!status.streaming && !status.retrying) return
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
}

/**
 * 探测原模型：成功则（必要时先中断当前回合）切回并续跑，失败等下一次。
 *
 * 会话正在跑 B 的回合时也主动中断 —— 恢复优先于继续用备用模型（用户明确要求）。
 * 中断后切回原模型，再尝试 `/retry` 续跑被中断的回合；引擎不接受时提示手动继续。
 */
async function probeRecovery(
  session: OmpSession,
  state: RetryState,
  recovery: RecoveryState,
  gen: number,
): Promise<void> {
  if (gen !== state.gen || state.recovery !== recovery) return
  const settings = useOmpSettingsStore()
  if (!settings.autoRetryModelFallback || !settings.autoRetryRecoverOriginal) {
    cancelRecovery(state)
    return
  }
  if (session.isDisposed || session.state.status.exited) {
    cancelRecovery(state)
    return
  }

  let result: ProbeModelHealthResult
  try {
    result = await probeModelHealth(recovery.original)
  } catch (error) {
    result = {
      ok: false,
      kind: 'transient',
      status: null,
      latencyMs: 0,
      message: error instanceof Error ? error.message : String(error),
    }
  }
  // await 期间可能被用户接管 / 新降级覆盖：只认自己那条链条
  if (gen !== state.gen || state.recovery !== recovery) return

  if (!result.ok) {
    if (result.kind === 'auth' || result.kind === 'unsupported') {
      pushSystemLine(
        session.state,
        i18n.global.t('omp.autoRetryRecoverStopped', {
          model: selectorDisplayName(recovery.original, settings.providerAliasMap),
          reason: i18n.global.t(
            result.kind === 'auth' ? 'omp.autoRetryRecoverReasonAuth' : 'omp.autoRetryRecoverReasonUnsupported',
          ),
        }),
      )
      cancelRecovery(state)
      return
    }
    scheduleRecovery(session, state, recovery.original)
    return
  }

  let interrupted = false
  if (session.state.status.streaming || session.state.status.retrying) {
    interrupted = true
    pushSystemLine(
      session.state,
      i18n.global.t('omp.autoRetryRecoverInterrupting', {
        model: selectorDisplayName(recovery.original, settings.providerAliasMap),
      }),
    )
    try {
      if (session.state.status.streaming) await session.abort()
      else await session.abortRetry()
    } catch (error) {
      logWarn('auto-retry', '中断当前回合失败', {
        message: error instanceof Error ? error.message : String(error),
      })
    }
    await waitUntilIdle(session, 5_000)
  }
  if (session.isDisposed || session.state.status.exited) return

  await restoreOriginalModel(session, state, recovery)

  // 切回后尝试续跑被中断 / 上次失败的回合；没有可续跑的回合时 retryTurn 返回 false
  let resumed = false
  try {
    resumed = await session.retryTurn()
  } catch {
    resumed = false
  }
  if (!resumed && interrupted) {
    pushSystemLine(session.state, i18n.global.t('omp.autoRetryRecoverResumeFailed'))
  }
}

/** 切回原模型：与降级同一套收尾（思考档对齐 / 溢出压缩 / 界面同步） */
async function restoreOriginalModel(
  session: OmpSession,
  state: RetryState,
  recovery: RecoveryState,
): Promise<void> {
  const settings = useOmpSettingsStore()
  // 快照必须在 setModel 之前取：切换后补拉的状态已是新模型的档位
  const leanSwitch = leanThinkingSwitchOf(session, session.state.models ?? [])
  state.fallbackSwitching = true
  try {
    await session.setModel(recovery.original)
    await finishFallbackSwitch(session, recovery.original, leanSwitch)
    state.triedModels = []
    cancelRecovery(state)
    pushSystemLine(
      session.state,
      i18n.global.t('omp.autoRetryRecovered', {
        model: selectorDisplayName(recovery.original, settings.providerAliasMap),
      }),
    )
  } catch (error) {
    logWarn('auto-retry', '恢复原模型失败', {
      target: recovery.original,
      message: error instanceof Error ? error.message : String(error),
    })
    if (state.recovery === recovery) scheduleRecovery(session, state, recovery.original)
  } finally {
    state.fallbackSwitching = false
  }
}

/**
 * 切模型后确认界面状态真的跟上了。
 *
 * `setModel` 只下发命令，`status.model` 靠引擎 model_changed 帧 + get_state 补拉；
 * 降级发生在 agent_end 收尾期间，补拉可能被后续帧覆盖，输入栏会继续显示旧模型。
 * 这里主动刷新并按 selector 校验，最多 6 次（约 1.8 秒）。
 */
export async function syncModelView(session: OmpSession, target: string): Promise<boolean> {
  for (let attempt = 0; attempt < 6; attempt += 1) {
    try {
      await session.refreshState()
    } catch {
      // 刷新失败不是切模型的失败：下一轮再试
    }
    if (selectorMatches(session.state.status.model, target)) return true
    if (attempt < 5) await new Promise((resolve) => setTimeout(resolve, 300))
  }
  logWarn('auto-retry', '模型切换后界面状态未同步', {
    target,
    actual: session.state.status.model,
  })
  toast(i18n.global.t('omp.autoRetryModelSyncFailed'), { type: 'warning' })
  return false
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

/** 重试入口统一判定：有码按清单，无码只认明确的临时故障。 */
export function shouldRetryFailure(code: number, detail: string, codes: readonly number[] | undefined): boolean {
  return shouldRetryCode(code, codes) || (code === 0 && isTransientFailure(detail))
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

/** 降级切换后的收尾：与桌面选择器同一套（思考档对齐 + 溢出压缩） */
async function finishFallbackSwitch(
  session: OmpSession,
  selector: string,
  snapshot: LeanThinkingSwitch,
): Promise<void> {
  const settings = useOmpSettingsStore()
  await carryThinkingLevelAfterSwitch(session, selector, snapshot, {
    available: session.state.models,
    // 与远程路径同口径：没有「本机手调过等级」的记账，就近迁移而不是拉满最高档
    touched: true,
    defaultThinking: settings.defaultThinking,
    profiles: settings.modelProfiles,
  })
  void compactIfModelOverflow(session)
  // 界面上的模型选择器读 status.model：切完必须确认它真的跟上了目标模型
  await syncModelView(session, selector)
}

/**
 * 按偏好顺序逐个切模型，切成功即交出控制权。
 *
 * 续跑复用切模型后的既有链路（`continueFailedTurn`）——思考档 / 溢出 / /retry
 * 的先后关系只在这里与远程切模型两处出现，不复制第二套。
 */
async function runFallback(
  session: OmpSession,
  state: RetryState,
  candidates: string[],
  from: string,
  gen: number,
): Promise<boolean> {
  const settings = useOmpSettingsStore()
  let lastError = ''
  for (const target of candidates) {
    // 用户接管 / 关闭开关会让代数前进：放弃本次降级，不再碰新链条
    if (gen !== state.gen) return true
    if (session.isDisposed || session.state.status.exited) return true
    try {
      // 快照必须在 setModel 之前取：切换后补拉的状态已是新模型的档位
      const leanSwitch = leanThinkingSwitchOf(session, session.state.models ?? [])
      state.fallbackSwitching = true
      try {
        await session.setModel(target)
      } finally {
        state.fallbackSwitching = false
      }
      state.triedModels.push(target)
      await finishFallbackSwitch(session, target, leanSwitch)
      clearTimer(state)
      state.attempts = 0
      // tried 里此时含起点模型 + 之前切换过的模型：它的长度就是本个备用模型的序号
      const backupIndex = Math.max(1, state.triedModels.length - 1)
      pushSystemLine(
        session.state,
        i18n.global.t('omp.autoRetryFallbackSwitched', {
          from: selectorDisplayName(from, settings.providerAliasMap),
          to: selectorDisplayName(target, settings.providerAliasMap),
          n: backupIndex,
        }),
      )
      // 降级成功：登记「原模型是否恢复」的探测（开关关闭时 scheduleRecovery 自己跳过）
      scheduleRecovery(session, state, from)
      await continueFailedTurn(session, state.gen)
      return true
    } catch (error) {
      state.fallbackSwitching = false
      // setModel 成功之后的收尾若抛错，target 已经记过，不能重复计入序号
      if (!state.triedModels.some((item) => selectorMatches(item, target))) state.triedModels.push(target)
      lastError = error instanceof Error ? error.message.trim() : String(error ?? '').trim()
    }
  }
  pushSystemLine(
    session.state,
    lastError
      ? i18n.global.t('omp.autoRetryFallbackFailed', { detail: lastError })
      : i18n.global.t('omp.autoRetryFailed'),
  )
  return false
}

/**
 * 重试预算用尽 / 命中拦截规则后的出口：开关开启且偏好链里还有候选时接手降级。
 * 返回 true = 已交给降级流程，调用方不要再写「放弃」提示。
 */
function startFallback(session: OmpSession, state: RetryState): boolean {
  const settings = useOmpSettingsStore()
  if (!settings.autoRetryEnabled || !settings.autoRetryModelFallback) return false
  // 远程镜像会话的模型由发起端管：两端同时 set_model，界面显示与引擎实际用的模型会错配
  if (session.mirrored) return false
  if (state.fallbackSwitching) return true
  const status = session.state.status
  // 把起点模型记入链条：否则切到 B 之后 B 失败时，偏好表第一位的 A 会重新成为候选，
  // 两边来回横跳。selectorMatches 去重兼容裸 id / provider/id 两种写法。
  const current = status.model || ''
  if (current && !state.triedModels.some((item) => selectorMatches(item, current))) {
    state.triedModels.push(current)
  }
  const available = filterDisabledModels(session.state.models ?? [], settings.disabledProviders)
  const candidates = fallbackCandidates({
    mode: settings.modelFallbackMode,
    chain: settings.customFallbackChain,
    stats: settings.modelChoiceStats,
    available,
    current,
    tried: state.triedModels,
  })
  if (candidates.length === 0) {
    if (settings.modelFallbackMode === 'custom') {
      // 自定义链为空或全部被跳过：明确告知，不静默回落到偏好模式
      pushSystemLine(session.state, i18n.global.t('omp.autoRetryFallbackNoCandidate'))
    } else if (state.triedModels.length > 1) {
      // 只记了起点模型（length 1）说明一次都没切过：此时说「降级到最后一个模型」
      // 与实际不符，还会和调用方随后写的「重试已达上限」互相矛盾
      pushSystemLine(
        session.state,
        i18n.global.t('omp.autoRetryFallbackExhausted', { n: state.triedModels.length }),
      )
    }
    return false
  }
  void runFallback(session, state, candidates, current, state.gen).catch(() => undefined)
  return true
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
 * `terminal === false` 是暂停帧（引擎的 agent_pause），回合并未结束。
 */
export function handleTurnEnd(session: OmpSession, failed: boolean, terminal = true): void {
  const state = stateOf(session.tabId)
  // 会话引用先落进链条状态：后面 scheduleRetry 写占位、clearTimer 撤占位都要用
  state.session = session
  const status = session.state.status

  // 暂停帧不是回合结束：引擎内部重试的退避、压缩后续跑都会发它，回合还会接着跑。
  // 失败也不在本层排程或计数 —— 引擎每退避一轮本层就排一次自己的重试，两条链交错，
  // 而到点时引擎仍在流式，fireRetry 只能放弃并把计数清零（「429 一直都是第 1/3 次」
  // 的来历）；不失败也不清预算 —— 这一轮接着跑再失败时，清过的预算等于翻倍。
  // handledFailureAt 同样不碰：占了的话随后的终态帧会被当成同一失败跳过，链条起不来。
  if (terminal === false) {
    // max_tokens 自动修复与重试无关，越早告知越好，不必等到终态
    if (failed) void maybeRepairMaxTokens(session, status.lastErrorText, status.model).catch(() => undefined)
    return
  }

  // 回合正常结束（或用户主动打断）：链条到此为止，预算清零
  if (!failed) {
    clearTimer(state)
    state.attempts = 0
    state.handledFailureAt = 0
    state.triedModels = []
    return
  }

  const settings = useOmpSettingsStore()
  ensureSettingsWatch()

  if (status.lastErrorFromExtension) {
    // 扩展失败不属于模型请求：撤销上一条模型失败留下的整条重试 / 降级链。
    // 必须早于时间去重：两类错误可能在同一毫秒到达，旧标记不能保护旧计时器。
    // 扩展错误不写 handledFailureAt，避免同毫秒的模型失败被误判为重复。
    cancelAutoRetry(session.tabId)
    return
  }

  // 同一失败只处理一次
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
  const detail = status.lastErrorText
  if (!shouldRetryFailure(code, detail, settings.retryErrorCodes)) {
    // 普通连接失败没有可匹配的 HTTP 码，且同端点重试无收益；直接交给降级链。
    if (code === 0 && isNetworkFailure(detail)) {
      clearTimer(state)
      state.attempts = 0
      startFallback(session, state)
    }
    return
  }

  // 拦截规则优先于错误码：报文里出现「重试也没用」的特征（如限额耗尽、余额不足）时
  // 直接收尾，不再消耗重试次数与等待时间 —— 这类错误等到额度重置才会恢复。
  const blockedBy = firstMatchingBlockRule(detail, settings.retryBlockRules)
  if (blockedBy) {
    pushSystemLine(
      session.state,
      i18n.global.t('omp.autoRetryBlocked', { rule: blockedBy, code: code === 0 ? '无状态码' : code }),
    )
    clearTimer(state)
    state.attempts = 0
    // 「重试也没用」正是换模型的场景（典型是 429 额度耗尽）：开关开启时继续走降级链
    startFallback(session, state)
    return
  }

  const maxAttempts = clampAttempts(settings.retryMaxAttempts)
  if (state.attempts >= maxAttempts) {
    // 预算用尽：先看偏好链里还有没有下一个模型。切过去了就不该再写「放弃」，
    // 否则会话里先出现「已达上限」再出现「降级」两句话，用户读了会以为前者作废。
    clearTimer(state)
    state.attempts = 0
    if (startFallback(session, state)) return
    // attempts 清零（下一次失败重新从第 1 次计），但 handledFailureAt 保留 ——
    // 它是「这次失败已处理过」的凭据，清掉会让同一失败再次收尾时重新开一轮重试。
    pushSystemLine(session.state, i18n.global.t('omp.autoRetryExhausted', { n: maxAttempts }))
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
    i18n.global.t('omp.autoRetryScheduled', {
      attempt,
      total: maxAttempts,
      seconds,
      code: code === 0 ? '无状态码' : code,
    }),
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
  // 走到这里说明 /retry 已被引擎接受。接管后失败回合已被引擎移出活动上下文，
  // 它可能被接受却不起回合：等不到 agent_start 就按换模型续跑的同一套兜底催一次。
  // 放在锁外等 —— 这期间的下一次失败要照常排程，不能被占着的 runningGen 挡住。
  // 等待期间链条计数变过（失败再排程 / 成功清零）说明回合其实跑过并收尾了，不催。
  const attemptsAt = state.attempts
  const handledAt = state.handledFailureAt
  if (!(await awaitTurnStart(session, gen)) && state.attempts === attemptsAt && state.handledFailureAt === handledAt) {
    await nudgeContinue(session, gen)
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
  await nudgeContinue(session, gen)
}

/**
 * 引擎接受了续跑请求却没起回合时的兜底：先收掉「已等待 N 秒」占位，
 * 再补一条普通「继续」消息真正催动回合（等价于用户手动催一次）。
 */
async function nudgeContinue(session: OmpSession, gen: number): Promise<void> {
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
  // 降级流程自己负责清预算与续跑：这里再走一遍会重复下发 /retry
  if (state.fallbackSwitching) return
  // 用户手动换模型：新模型是用户的选择，既重置降级链，也停止「恢复原模型」的探测
  cancelRecovery(state)
  state.triedModels = []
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
 * 清单内的错误码与无状态码的明确临时故障归本层独占：引擎刚要退避重发就被中止
 * （rpc-client 发 abort_retry），回合以失败终态交回本层，由本层按用户设定的次数与间隔重试。
 *
 * 只问「这个码归不归本层管」，不看剩余次数与拦截规则 —— 预算用尽、报文命中拦截规则时
 * 引擎再退避几轮也是同一个结局，只是让用户多等几分钟。
 * 镜像 / 远程主机会话不接管：它的重试归发起端或对端那一份负责，本层只中止不重试
 * 等于把失败吞掉。
 */
function ownsEngineRetry(session: OmpSession): boolean {
  if (session.mirrored || session.remoteHostId) return false
  const settings = useOmpSettingsStore()
  if (!settings.autoRetryEnabled) return false
  const status = session.state.status
  return !status.lastErrorFromExtension
    && shouldRetryFailure(status.lastErrorStatus, status.lastErrorText, settings.retryErrorCodes)
}

/**
 * 用户主动取消了引擎的自动重试：随后的失败终态不得再由本层接手 —— 用户要的是
 * 「别再试了」，不是「换一层接着试」。把当前失败记为已处理，终态帧靠它去重。
 * 须在 abort_retry 之前调用：终态帧可能比 RPC 响应先到。
 */
export function skipAutoRetryForCurrentFailure(session: OmpSession): void {
  cancelAutoRetry(session.tabId)
  const state = stateOf(session.tabId)
  state.session = session
  if (session.state.status.lastFailureAt > 0) {
    state.handledFailureAt = session.state.status.lastFailureAt
  }
}

/**
 * 给会话挂上回合结束钩子（会话创建处调用；重复调用只是覆盖同一个回调，无副作用）。
 * 只挂在工作台的用户会话上 —— 提示词优化等内部静默会话不该被重试。
 */
export function attachAutoRetry(session: OmpSession): void {
  session.onTurnEnd = (failed: boolean, terminal?: boolean) => handleTurnEnd(session, failed, terminal)
  // 引擎让路判定：rpc-client 在失败的 message_end 之后问一次
  session.shouldTakeOverEngineRetry = () => ownsEngineRetry(session)
  // 用户自己发了消息 / 打断 / 插话：撤销等待中的重试与降级链，把控制权让给用户
  session.onUserInput = () => {
    const state = stateOf(session.tabId)
    state.triedModels = []
    cancelAutoRetry(session.tabId)
  }
  // 换模型：旧模型的重试链条交接给新模型（见 handleModelSwitched）
  session.onModelSwitched = () => handleModelSwitched(session)
  // 会话关闭时撤掉链条并**放下会话引用**：states Map 不按 tabId 删除，
  // 不释放的话每个已关会话连同一整份 transcript state 都无法被 GC。
  const prevRelease = session.onRuntimeRelease
  session.onRuntimeRelease = (reason: string) => {
    prevRelease?.(reason)
    cancelAutoRetry(session.tabId)
    const state = states.get(session.tabId)
    if (state) {
      state.session = null
      state.triedModels = []
      state.fallbackSwitching = false
      cancelRecovery(state)
    }
  }
}

/** 仅供测试：复位单例状态 */
export function resetAutoRetryForTest(): void {
  stopSettingsWatch?.()
  stopSettingsWatch = null
  for (const [, state] of states) {
    clearTimer(state)
    cancelRecovery(state)
  }
  states.clear()
}
