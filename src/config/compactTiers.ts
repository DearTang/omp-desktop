/**
 * 压缩阈值分档（omp `compaction.modelThresholds` 的桌面端计算层）。
 *
 * 引擎侧契约（`@oh-my-pi/pi-coding-agent/dist/cli.js` 实测）：
 * - 键 = `provider/model` 或 `provider/*`（`*` 只允许出现在末尾）；
 * - 匹配顺序 = 先精确键，再通配键，多个通配命中取**最长前缀**；
 * - 值 = 百分比 `"85%"`（必须落在 (0,100]）/ 固定 token 数 / `f90000` 固定触发点；
 * - 没有任何「不压缩」的表达：0 / off / false 一律被校验拒绝。
 *
 * 因此「200k 模型 85%、>200k 模型 60%」这类按窗口分档的规则必须由桌面端算好、
 * 展开成显式记录交给引擎执行，引擎本身只有默认的一档（窗口 − max(15%, 16384)）。
 */

/** 一条分档规则：上下文窗口 ≥ minWindow 的模型用 percent 压缩 */
export interface CompactTier {
  /** 该档的窗口下界（token）；0 = 兜底档 */
  minWindow: number
  /** 压缩触发百分比，取值 (0, 100] */
  percent: number
}

/**
 * 默认分档：≥512k → 60%，≥200k → 85%，其余 → 90%。
 *
 * 大窗口压得更早是因为：窗口越大，一次压缩能腾出的绝对空间越多，而压缩成本
 * （有损摘要 + prompt cache 击穿）与窗口大小无关——早压早享受缓存重建的收益。
 */
export const DEFAULT_COMPACT_TIERS: readonly CompactTier[] = [
  { minWindow: 512_000, percent: 60 },
  { minWindow: 200_000, percent: 85 },
  { minWindow: 0, percent: 90 },
]

/** omp 未显式配置阈值时的默认触发点：窗口 − max(窗口×15%, 16384) */
export const ENGINE_DEFAULT_RESERVE_FLOOR = 16_384

/** omp 默认触发点比例的分母余量（15%） */
export const ENGINE_DEFAULT_RESERVE_RATIO = 0.15

/** 引擎默认触发点百分比（按窗口算，用于「无阈值模型」的展示与提前量推导） */
export function engineDefaultPercent(contextWindow: number): number {
  if (!Number.isFinite(contextWindow) || contextWindow <= 0) return 0
  const reserve = Math.max(
    Math.floor(contextWindow * ENGINE_DEFAULT_RESERVE_RATIO),
    ENGINE_DEFAULT_RESERVE_FLOOR,
  )
  const trigger = Math.max(1, contextWindow - reserve)
  return Math.min(100, Math.max(1, (trigger / contextWindow) * 100))
}

/**
 * 按窗口选档位（tiers 顺序无关；窗口未知走兜底档）。
 *
 * 取「所有 minWindow ≤ 窗口的档里 minWindow 最大的一条」而不是「数组里首个命中」——
 * 后者要求调用方永远保持降序，而弹窗允许用户直接编辑窗口下界，一改顺序就乱，
 * 档位会错配（实测：512k 档被改小到 128k 后，200k 的模型落到了兜底档）。
 */
export function pickTierPercent(contextWindow: number | undefined, tiers: readonly CompactTier[]): number {
  const fallback = tiers.find((tier) => tier.minWindow === 0)?.percent ?? DEFAULT_COMPACT_TIERS[0].percent
  if (!contextWindow || !Number.isFinite(contextWindow) || contextWindow <= 0) return fallback
  let best: CompactTier | undefined
  for (const tier of tiers) {
    if (contextWindow < tier.minWindow) continue
    if (!best || tier.minWindow > best.minWindow) best = tier
  }
  return best?.percent ?? fallback
}

/** 一条待管理的模型（桌面端目录/models.yml 归一后的最小形态） */
export interface CompactThresholdTarget {
  /** 引擎匹配键的第一段（models.yml providers 的键 / 目录 provider） */
  provider: string
  /** 引擎匹配键的第二段（模型 id） */
  modelId: string
  /** 上下文窗口（token）；未知时无法分档，只能归入兜底档 */
  contextWindow?: number
}

/** 引擎匹配键：`provider/model`（provider 或 model 为空时返回空串，调用方须过滤） */
export function thresholdKey(target: Pick<CompactThresholdTarget, 'provider' | 'modelId'>): string {
  const provider = target.provider.trim()
  const modelId = target.modelId.trim()
  if (!provider || !modelId) return ''
  return `${provider}/${modelId}`
}

/**
 * 生成 `compaction.modelThresholds` 记录。
 *
 * 只补缺失的键：**已存在的键一律保留原值**——用户在弹窗里手动调过的百分比是
 * 显式意图，自动分档无权覆盖。返回新建条目的数量，便于调用方提示。
 */
export function buildThresholds(
  targets: readonly CompactThresholdTarget[],
  tiers: readonly CompactTier[],
  existing?: Record<string, string>,
): { records: Record<string, string>; added: number } {
  const records: Record<string, string> = { ...(existing ?? {}) }
  let added = 0
  for (const target of targets) {
    const key = thresholdKey(target)
    if (!key) continue
    if (Object.hasOwn(records, key)) continue
    records[key] = `${pickTierPercent(target.contextWindow, tiers)}%`
    added += 1
  }
  return { records, added }
}

/**
 * 按分档规则的变化同步已有阈值。
 *
 * 判定条件是**两个都成立**：模型在当前记录里是百分比、且这个百分比正好等于
 * 「按旧分档该模型应得的百分比」。只有同时满足，才能断定这条记录当初是自动分档
 * 写进去的；用户手动设成别的值的模型一律不动。
 *
 * 只处理精确键：通配键 `provider/*` 没有单一窗口，无法判定它属于哪一档。
 * 固定 token / `f` 前缀表达的是绝对值，不随分档漂移，同样跳过。
 */
export function syncThresholdsWithTiers(
  targets: readonly CompactThresholdTarget[],
  records: Record<string, string>,
  oldTiers: readonly CompactTier[],
  newTiers: readonly CompactTier[],
): { records: Record<string, string>; changed: number } {
  const next = { ...records }
  let changed = 0
  for (const target of targets) {
    const key = thresholdKey(target)
    if (!key || !Object.hasOwn(next, key)) continue
    const raw = next[key].trim()
    if (!raw.endsWith('%')) continue
    const oldPercent = pickTierPercent(target.contextWindow, oldTiers)
    const newPercent = pickTierPercent(target.contextWindow, newTiers)
    if (oldPercent === newPercent) continue
    if (Math.abs(parseThresholdPercent(raw) - oldPercent) > 1e-6) continue
    next[key] = formatThresholdPercent(newPercent)
    changed += 1
  }
  return { records: next, changed }
}

/**
 * 阈值记录的生效来源（弹窗里逐行展示，否则用户拖动滑块时不知道改的是哪一层）。
 *
 * - `exact`：命中 `provider/model` 精确键
 * - `wildcard`：只被同供应商的 `provider/*` 覆盖
 * - `default`：没有任何键命中，走引擎默认触发点
 */
export type ThresholdSource = 'exact' | 'wildcard' | 'default'

/** 通配键匹配：`provider/*` 前缀（`*` 只允许在末尾，与引擎 RXa 校验一致） */
export function wildcardKeyFor(provider: string): string {
  const trimmed = provider.trim()
  return trimmed ? `${trimmed}/*` : ''
}

/**
 * 解析某模型当前的生效阈值（复刻引擎 `ale` 的匹配顺序）。
 *
 * 返回 raw 原文（如 `"85%"`）与来源；都没有时 source = `default`，
 * 此时 percent 取引擎默认触发点（窗口已知才有意义，否则为 0）。
 */
export function resolveModelThreshold(
  target: Pick<CompactThresholdTarget, 'provider' | 'modelId' | 'contextWindow'>,
  records: Record<string, string>,
): { raw: string | null; source: ThresholdSource; percent: number } {
  const key = thresholdKey(target)
  if (key && Object.hasOwn(records, key)) {
    const raw = records[key]
    return { raw, source: 'exact', percent: parseThresholdPercent(raw) }
  }
  const wildcard = wildcardKeyFor(target.provider)
  if (wildcard && Object.hasOwn(records, wildcard)) {
    const raw = records[wildcard]
    return { raw, source: 'wildcard', percent: parseThresholdPercent(raw) }
  }
  return {
    raw: null,
    source: 'default',
    percent: target.contextWindow ? engineDefaultPercent(target.contextWindow) : 0,
  }
}

/**
 * 阈值原文 → 百分比。用于把 `"85%"` / `"170k"` / `"200000"` 归一成可比较的数字。
 *
 * 百分比原文直接返回；token 数需要窗口才能换算——**没有窗口时返回 0**，
 * 调用方必须另行处理（弹窗里这类行显示为绝对值而非滑块位置）。
 */
export function parseThresholdPercent(raw: string, contextWindow?: number): number {
  const text = raw.trim()
  if (text.endsWith('%')) {
    const percent = Number.parseFloat(text)
    return Number.isFinite(percent) ? Math.min(100, Math.max(0, percent)) : 0
  }
  const match = /^f?(\d+)([kmb])?$/i.exec(text)
  if (!match) return 0
  const unit = match[2]?.toLowerCase()
  const scale = unit === 'k' ? 1e3 : unit === 'm' ? 1e6 : unit === 'b' ? 1e9 : 1
  const tokens = Number.parseFloat(match[1]) * scale
  if (!Number.isFinite(tokens) || tokens <= 0) return 0
  if (!contextWindow || contextWindow <= 0) return 0
  return Math.min(100, Math.max(0, (tokens / contextWindow) * 100))
}

/** token 数 → 引擎接受的原文（k/m/b 后缀，便于人读） */
export function formatThresholdTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return ''
  if (tokens >= 1e9 && tokens % 1e9 === 0) return `${tokens / 1e9}B`
  if (tokens >= 1e6 && tokens % 1e6 === 0) return `${tokens / 1e6}M`
  if (tokens >= 1e3 && tokens % 1e3 === 0) return `${tokens / 1e3}k`
  return String(Math.round(tokens))
}

/** 百分比 → 引擎接受的原文（去掉多余的 .0） */
export function formatThresholdPercent(percent: number): string {
  const clamped = Math.min(100, Math.max(1, percent))
  return `${Number.isInteger(clamped) ? clamped : clamped.toFixed(1)}%`
}

/**
 * 分档规则排序：按 minWindow 降序。
 *
 * **只为展示与存储可读**——`pickTierPercent` 已改成顺序无关（取窗口下界最大的命中档），
 * 所以用户把窗口下界改乱也不会算错；但落 store 与界面展示仍按降序，读起来才顺。
 */
export function sortTiersDesc(tiers: readonly CompactTier[]): CompactTier[] {
  return [...tiers].sort((a, b) => b.minWindow - a.minWindow)
}

/** 分档规则校验：百分比必须落在 (0,100]，阈值必须是非负整数，且至多一条兜底档 */
export function validateTiers(tiers: readonly CompactTier[]): string {
  if (tiers.length === 0) return 'empty'
  for (const tier of tiers) {
    if (!Number.isInteger(tier.minWindow) || tier.minWindow < 0) return 'minWindow'
    if (!(tier.percent > 0 && tier.percent <= 100)) return 'percent'
  }
  if (tiers.filter((tier) => tier.minWindow === 0).length > 1) return 'duplicate-fallback'
  const windows = tiers.map((tier) => tier.minWindow)
  if (new Set(windows).size !== windows.length) return 'duplicate-minWindow'
  return ''
}
