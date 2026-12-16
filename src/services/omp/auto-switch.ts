/**
 * 模型自动切换引擎（参考 zcode-assistant 自动切换思路，适配 omp）。
 *
 * 三种触发（规则在设置 → 自动切换中配置）：
 * - quotaDrain 配额耗尽：额度轮询（quota store）发现耗尽边沿，或会话流出现限流/欠费类系统行时触发；
 * - schedule 定时：到达设定的星期与 HH:mm 触发（每规则每天最多一次）；
 * - appStart 应用启动：引擎启动时触发一次。
 *
 * 另有 `runRuleNow` 手动执行：设置页规则行的「执行」按钮，跳过触发条件直接跑一次
 * （用于验证规则配置是否正确，不必等定时到点或额度真的耗尽）。与自动触发共用同一条
 * applyRule 链路，因此验的是真行为，不是另一条演示路径。
 *
 * 切换动作分两类会话：
 * - **运行中**（有 omp 进程）：逐个 setModel，即时生效；
 * - **未运行**（只有会话文件）：无处可发 RPC，改为登记到 `pendingModels`，
 *   等用户打开该会话时由 `sessionSpawnModelArgs` 注入 `--model` 生效。
 *   这类会话的当前模型从会话文件最后一条 `model_change` 读（见 SessionMeta.model），
 *   所以源模型过滤对它们同样成立，不靠额外登记表。
 * 另有可选的「同步设为默认模型」（新会话生效）。
 * 每次执行写入日志（设置页可查看最近 50 条）。
 */
import { i18n } from '@/languages'
import { toast } from '@/components/MyUI'
import { useOmpAutoswitchStore, type AutoSwitchRule, type AutoSwitchTrigger } from '@/stores/modules/omp-autoswitch'
import { useOmpSettingsStore } from '@/stores/modules/omp-settings'
import { isSelectorProviderDisabled } from '@/config/ompProviders'
import { useOmpTasksStore } from '@/stores/modules/omp-tasks'
import { carryThinkingLevelAfterSwitch, leanThinkingSwitchOf } from './thinking-levels'
import { allSessions } from './session-registry'
import { setSystemLineListener } from './transcript'
import { snapshotDrained } from '@/utils/quota'
import { selectorDisplayName } from '@/utils/provider-name'
import type { QuotaSnapshot } from '@/api/omp/types'

/** 限流/配额类错误特征（omp 会话流中以系统行形式出现） */
const QUOTA_ERROR_PATTERN = /(429|rate.?limit|quota|insufficient|balance|exhausted|额度|配额|欠费|余额不足)/i
/** 系统行触发配额切换的最小间隔（防错误风暴） */
const DRAIN_SIGNAL_COOLDOWN_MS = 60_000

/** 选择器宽松匹配：provider/id 与裸 id 互相兼容（status.model 可能是任一形态） */
export function selectorMatches(current: string, selector: string): boolean {
  if (!current || !selector) return false
  if (current === selector) return true
  const bareCurrent = current.split('/').pop() || current
  const bareSelector = selector.split('/').pop() || selector
  return bareCurrent === bareSelector
}

/** 额度快照是否耗尽：任一档占比打满，或余额类剩余为 0（判定细则见 utils/quota） */
export function quotaDrained(snapshot: QuotaSnapshot | null | undefined): boolean {
  return snapshotDrained(snapshot)
}

/**
 * 会话当前模型所属的 provider id。
 * `provider/model` → `provider`；裸 id（omp 目录里 provider 与 id 同名时）取自身。
 */
export function sessionProviderId(model: string | null | undefined): string {
  const value = (model ?? '').trim()
  if (!value) return ''
  return value.includes('/') ? value.split('/')[0] : value
}

const engine = {
  started: false,
  stopFns: [] as Array<() => void>,
  /** providerId → 上一轮是否已耗尽（边沿检测用，多源必须分家记） */
  drainedProviders: new Map<string, boolean>(),
  lastSignalAt: 0,
}

function localDateKey(now: Date): string {
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`
}

/** 单次执行的统计：自动触发只关心 switched，手动执行要靠 matched/已切换区分「为什么没动」 */
export interface AutoSwitchRunResult {
  /** 扫描到的可用会话数（运行中进程存活 + 侧栏里的历史会话） */
  candidates: number
  /** 通过源模型过滤的会话数（含本就处于目标模型的） */
  matched: number
  /** 运行中会话里实际完成即时切换的数量 */
  switched: number
  /** 未运行会话里登记为待切换的数量（下次打开该会话时生效） */
  pending: number
  /** 切换失败的会话数（单个失败不阻断其余会话） */
  failed: number
  /** 是否同步改了默认模型 */
  primaryChanged: boolean
  /** 未执行原因（如目标供应商被禁用）：手动执行据此给出准确提示 */
  skipped?: 'provider-disabled'
}

/**
 * 该会话当前模型是否属于某个 provider。
 * 模型未知（会话文件里没有 model_change）时返回 true：宁可多切也不要漏切，
 * 且真正生效前的 `--model` 注入本来就会覆盖 omp 的还原值。
 */
function modelBelongsTo(model: string, providerId: string): boolean {
  if (!providerId) return true
  if (!model) return true
  return sessionProviderId(model) === providerId
}

/** 执行一条规则：切换匹配的运行中会话 + 登记未运行会话（+ 可选默认模型）；返回执行统计 */
async function applyRule(
  rule: AutoSwitchRule,
  trigger: AutoSwitchTrigger,
  fromText: string,
  /** 只切这个 provider 名下的会话；空 = 不限（限流信号等与供应商无关的场景用） */
  onlyProvider = '',
  /** 手动执行：即使一个会话都没切也记日志（「点了执行但没动静」本身就是用户要看的信息） */
  forceLog = false,
): Promise<AutoSwitchRunResult> {
  const settings = useOmpSettingsStore()
  const autoswitch = useOmpAutoswitchStore()
  const result: AutoSwitchRunResult = {
    candidates: 0,
    matched: 0,
    switched: 0,
    pending: 0,
    failed: 0,
    primaryChanged: false,
  }
  if (!rule.toSelector) return result
  // 目标模型属于被禁用的供应商：整条规则不执行。候选下拉已经过滤，但已保存的规则
  // 仍留着原值——不拦就会把会话切到用户明确关掉的那家。
  // 不自动改写规则（禁用可能只是临时的），只跳过并记录原因供手动执行提示。
  if (isSelectorProviderDisabled(rule.toSelector, settings.disabledProviders)) {
    result.skipped = 'provider-disabled'
    if (forceLog) {
      autoswitch.pushLog({
        at: Date.now(),
        rule: rule.name,
        trigger,
        from: fromText,
        to: rule.toSelector,
        sessions: 0,
      })
    }
    return result
  }

  // 未运行会话的候选集来自侧栏列表；首次执行（应用刚启动、还没加载过）时先拉一次，
  // 否则会把「列表还没加载」误判成「没有可切换的会话」。
  const tasks = useOmpTasksStore()
  if (tasks.tasks.length === 0) {
    await tasks.loadTasks().catch(() => undefined)
  }

  /**
   * 源模型过滤：空选择器 = 任意模型；否则必须匹配得上。
   * 模型未知（`current` 为空，会话文件里没有 model_change）时一律放行——
   * 把"查不到"当成"不匹配"会漏切，而待切换记录真正生效时是覆盖 omp 的还原值，
   * 所以宁可多登记一条，也不要让该切不切的会话漏网。
   */
  const passesFrom = (current: string): boolean =>
    !rule.fromSelector || !current || selectorMatches(current, rule.fromSelector)

  // 运行中会话：即时生效
  const liveIds = new Set<string>()
  for (const session of allSessions()) {
    // 远程镜像会话的模型由发起端（手机/浏览器）管：这里再切一次就是两端抢写
    // set_model，界面显示与引擎实际用的模型会错配
    if (session.mirrored) continue
    const current = session.state.status.model || ''
    const meta = tasks.tasks.find((task) => task.id === session.tabId)
    if (meta) liveIds.add(meta.id)
    if (session.isDisposed || session.state.status.exitCode !== null) continue
    result.candidates += 1
    // 配额是**按供应商**结算的：A 家额度耗尽不该动正在用 B 家的会话。
    // 单供应商时代这个约束看不出来，多源一上来就是必须的。
    if (!modelBelongsTo(current, onlyProvider)) continue
    if (!passesFrom(current)) continue
    result.matched += 1
    if (selectorMatches(current, rule.toSelector)) continue
    try {
      // 快照必须在 setModel 之前取：切换后补拉的状态已是新模型的档位
      const leanSwitch = leanThinkingSwitchOf(session, session.state.models ?? [])
      // 传完整选择器：setModel 需要 provider 才能命中（裸 id 会因归属不明被拒）
      await session.setModel(rule.toSelector)
      if (leanSwitch.lean) {
        const settings = useOmpSettingsStore()
        await carryThinkingLevelAfterSwitch(session, rule.toSelector, leanSwitch, {
          available: session.state.models ?? [],
          touched: true,
          defaultThinking: settings.defaultThinking,
          profiles: settings.modelProfiles,
        })
      }
      result.switched += 1
    } catch {
      // 单个会话失败不阻断其余会话
      result.failed += 1
    }
  }

  // 未运行会话：没有对端可发 RPC，登记待切换，等打开时生效。
  // 模型取会话文件最后一条 model_change；取不到（模型未知）时按"任意模型"放行。
  const pending: Record<string, string> = {}
  for (const task of tasks.tasks) {
    if (liveIds.has(task.id)) continue
    result.candidates += 1
    const current = task.model || ''
    if (!modelBelongsTo(current, onlyProvider)) continue
    if (!passesFrom(current)) continue
    result.matched += 1
    if (selectorMatches(current, rule.toSelector)) continue
    pending[task.id] = rule.toSelector
  }
  if (Object.keys(pending).length > 0) {
    autoswitch.setPendingModels({ ...autoswitch.pendingModels, ...pending })
    result.pending = Object.keys(pending).length
  }

  if (rule.switchPrimary && settings.activeSelector !== rule.toSelector) {
    settings.setActiveSelector(rule.toSelector)
    result.primaryChanged = true
  }
  // 无任何变更（会话 0 切换 + 0 待切换 + 默认模型本就是目标）不记日志不弹提示：
  // 否则 appStart 规则每次启动都会产生一条伪「已切换」。
  // 手动执行例外（forceLog）：用户明确点了按钮，执行记录要如实留痕，
  // 否则事后无法区分「没跑过」和「跑了但没匹配上」。
  const touched = result.switched + result.pending
  if (forceLog || touched > 0 || result.primaryChanged) {
    autoswitch.pushLog({
      at: Date.now(),
      rule: rule.name,
      trigger,
      from: fromText,
      to: rule.toSelector,
      sessions: touched,
    })
  }
  // 自动触发的提示在引擎里弹（用户不在看着设置页）；手动执行的结果由面板按统计细说
  if (trigger !== 'manual' && (touched > 0 || result.primaryChanged)) {
    toast(
      i18n.global.t('omp.autoSwitched', {
        rule: rule.name,
        model: selectorDisplayName(rule.toSelector, settings.providerAliasMap),
      }),
      { type: 'info' },
    )
  }
  return result
}

/**
 * 手动执行一条规则：**不按规则种类过滤**（不看是否到点、配额是否耗尽），
 * 直接对当前所有可用会话做一次「源模型匹配 → setModel」。
 *
 * 用途是验证规则本身好不好使：等定时到点或等配额真的耗尽才能确认，反馈太慢。
 * 与自动触发共用 applyRule，验证的就是真链路，而不是另一条演示路径。
 */
export async function runRuleNow(rule: AutoSwitchRule): Promise<AutoSwitchRunResult> {
  return applyRule(rule, 'manual', rule.fromSelector || i18n.global.t('omp.autoSwitchFromAny'), '', true)
}

/**
 * 额度刷新后由 quota store 调用：耗尽边沿触发 quotaDrain 规则。
 *
 * 边沿状态按 **providerId** 分别记：多源下 A 家耗尽不能让 B 家的边沿被吞掉
 * （共用一个 lastDrained 时，B 紧接着耗尽就不会触发第二次切换）。
 */
export function evaluateQuotaDrain(snapshot: QuotaSnapshot | null | undefined): void {
  if (!snapshot?.providerId) return
  const providerId = snapshot.providerId
  const drained = quotaDrained(snapshot)
  const edge = drained && engine.drainedProviders.get(providerId) !== true
  engine.drainedProviders.set(providerId, drained)
  if (!edge) return
  const autoswitch = useOmpAutoswitchStore()
  for (const rule of autoswitch.rules) {
    if (!rule.enabled || rule.kind !== 'quotaDrain') continue
    void applyRule(
      rule,
      'quotaDrain',
      rule.fromSelector || i18n.global.t('omp.autoSwitchFromAny'),
      providerId,
    ).catch(() => undefined)
  }
}

/** 定时规则轮询（30s 一次，命中当分钟且当天未触发过才执行） */
function fireScheduleRules(): void {
  const autoswitch = useOmpAutoswitchStore()
  const now = new Date()
  const weekday = now.getDay() === 0 ? 7 : now.getDay()
  const hhmm = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`
  const today = localDateKey(now)
  for (const rule of autoswitch.rules) {
    if (!rule.enabled || rule.kind !== 'schedule') continue
    if (!rule.weekdays.includes(weekday) || rule.time !== hhmm) continue
    if (autoswitch.lastFired[rule.id] === today) continue
    autoswitch.lastFired[rule.id] = today
    void applyRule(rule, 'schedule', rule.time).catch(() => undefined)
  }
}

/** 会话系统行监听：限流/欠费类错误即时触发一次配额切换（带冷却） */
function onSystemLine(text: string): void {
  if (!QUOTA_ERROR_PATTERN.test(text)) return
  const now = Date.now()
  if (now - engine.lastSignalAt < DRAIN_SIGNAL_COOLDOWN_MS) return
  engine.lastSignalAt = now
  const autoswitch = useOmpAutoswitchStore()
  for (const rule of autoswitch.rules) {
    if (!rule.enabled || rule.kind !== 'quotaDrain') continue
    void applyRule(rule, 'quotaDrain', rule.fromSelector || i18n.global.t('omp.autoSwitchFromAny')).catch(() => undefined)
  }
}

/** 启动引擎（幂等）：appStart 立即执行 + 定时轮询 + 系统行监听 */
export function startAutoSwitchEngine(): void {
  if (engine.started) return
  engine.started = true
  const autoswitch = useOmpAutoswitchStore()
  for (const rule of autoswitch.rules) {
    if (rule.enabled && rule.kind === 'appStart') {
      void applyRule(rule, 'appStart', rule.fromSelector || i18n.global.t('omp.autoSwitchFromAny')).catch(() => undefined)
    }
  }
  const timer = window.setInterval(fireScheduleRules, 30_000)
  setSystemLineListener(onSystemLine)
  engine.stopFns.push(() => {
    window.clearInterval(timer)
    setSystemLineListener(null)
  })
}

export function stopAutoSwitchEngine(): void {
  for (const stop of engine.stopFns) stop()
  engine.stopFns = []
  engine.started = false
}
