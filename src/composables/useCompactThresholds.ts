/**
 * 压缩阈值的引擎通路（唯一读写出口）。
 *
 * 设计约束：
 * - **单一真源 = 引擎的 `compaction.modelThresholds`**，桌面端不另存一份阈值，
 *   否则两处必然漂移（本地那份历史上就是这么烂掉的）；
 * - 固定写**用户级**全局配置（`~/.omp/agent/config.yml`），不随工作区分叉——
 *   压缩分档是设备级偏好，跟项目无关；
 * - 所有「新增模型补阈值」都经 `ensureThresholdsForModels`，模型集合的每条
 *   变更入口都调它，漏一条就会出现无阈值模型；
 * - omp 启动时读配置、无热加载，保存后**新会话**才生效（调用方须提示用户）。
 */
import { listOmpConfigEntries, saveOmpConfigEntries } from '@/api/omp/commands'
import type { OmpConfigEntryPatch } from '@/api/omp/types'
import {
  DEFAULT_COMPACT_TIERS,
  buildThresholds,
  sortTiersDesc,
  validateTiers,
  wildcardKeyFor,
  type CompactTier,
  type CompactThresholdTarget,
} from '@/config/compactTiers'

/** 引擎侧压缩相关的配置键（集中在这里，避免字面量散落） */
export const COMPACT_CONFIG_KEYS = {
  modelThresholds: 'compaction.modelThresholds',
  modelThresholdsEnabled: 'compaction.modelThresholdsEnabled',
  idleEnabled: 'compaction.idleEnabled',
  idleThresholdTokens: 'compaction.idleThresholdTokens',
  idleTimeoutSeconds: 'compaction.idleTimeoutSeconds',
} as const

/** 引擎空闲压缩默认值（omp 19.5.0+ `compaction.idle*` 内置默认，idleEnabled 默认开启） */
export const ENGINE_IDLE_DEFAULTS = {
  enabled: true,
  thresholdTokens: 200_000,
  timeoutSeconds: 300,
} as const

/** 引擎侧空闲压缩的当前状态（未设置 = 走引擎默认） */
export interface CompactIdleState {
  enabled: boolean
  thresholdTokens: number
  timeoutSeconds: number
}

/** 空闲压缩触发 token 的下限（与弹窗滑块 :min 一致，防止把空闲压缩写成每回合压缩） */
export const ENGINE_IDLE_MIN_THRESHOLD_TOKENS = 10_000
/** 空闲等待秒数下限（omp 侧同样有 clamp，这里对齐弹窗滑块） */
export const ENGINE_IDLE_MIN_TIMEOUT_SECONDS = 60

/**
 * 读取当前阈值表。读不到（旧版 omp 没这个键 / 未配置）时返回空表——
 * 调用方据此走「默认触发点」展示，不报错。
 */
export async function readCompactThresholds(): Promise<Record<string, string>> {
  const entries = await listOmpConfigEntries()
  const entry = entries.find((item) => item.key === COMPACT_CONFIG_KEYS.modelThresholds)
  return parseThresholdRecords(entry?.value)
}

/**
 * 阈值表原文 → 记录。`omp config list` 回的是 JSON 文本（record 类型），
 * 解析失败按空表处理：宁可提示「未配置」，也不能把坏数据当成有效阈值。
 */
export function parseThresholdRecords(raw: unknown): Record<string, string> {
  if (typeof raw !== 'string') return {}
  const text = raw.trim()
  if (!text) return {}
  try {
    const parsed: unknown = JSON.parse(text)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {}
    const records: Record<string, string> = {}
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value === 'string') records[key] = value
      else if (typeof value === 'number' && Number.isFinite(value)) records[key] = String(value)
    }
    return records
  } catch {
    return {}
  }
}

/** 记录 → 引擎接受的 JSON 原文（空表返回空串，由 save 侧删键） */
export function serializeThresholdRecords(records: Record<string, string>): string {
  return Object.keys(records).length > 0 ? JSON.stringify(records) : ''
}

/**
 * 写入阈值表（整体覆盖）。空表 = 删除该键，回到引擎默认行为。
 *
 * 注意：**不传 cwd**，固定写用户级全局配置。
 */
export async function saveCompactThresholds(records: Record<string, string>): Promise<void> {
  const serialized = serializeThresholdRecords(records)
  await saveOmpConfigEntries(
    [{ key: COMPACT_CONFIG_KEYS.modelThresholds, kind: 'record', value: serialized || null }],
    undefined,
  )
}

/** 读引擎空闲压缩状态 */
export async function readCompactIdleState(): Promise<CompactIdleState> {
  const entries = await listOmpConfigEntries()
  const state: CompactIdleState = {
    enabled: ENGINE_IDLE_DEFAULTS.enabled,
    thresholdTokens: ENGINE_IDLE_DEFAULTS.thresholdTokens,
    timeoutSeconds: ENGINE_IDLE_DEFAULTS.timeoutSeconds,
  }
  const enabled = entries.find((item) => item.key === COMPACT_CONFIG_KEYS.idleEnabled)
  if (enabled?.value) state.enabled = enabled.value.trim() === 'true'
  const tokens = entries.find((item) => item.key === COMPACT_CONFIG_KEYS.idleThresholdTokens)
  const parsedTokens = Number(tokens?.value?.trim())
  if (Number.isFinite(parsedTokens) && parsedTokens > 0) state.thresholdTokens = parsedTokens
  const timeout = entries.find((item) => item.key === COMPACT_CONFIG_KEYS.idleTimeoutSeconds)
  const parsedTimeout = Number(timeout?.value?.trim())
  if (Number.isFinite(parsedTimeout) && parsedTimeout > 0) state.timeoutSeconds = parsedTimeout
  return state
}

/** 写引擎空闲压缩状态 */
export async function saveCompactIdleState(state: Partial<CompactIdleState>): Promise<void> {
  const entries: OmpConfigEntryPatch[] = []
  if (state.enabled !== undefined) {
    entries.push({ key: COMPACT_CONFIG_KEYS.idleEnabled, kind: 'boolean', value: String(state.enabled) })
  }
  if (state.thresholdTokens !== undefined) {
    entries.push({
      key: COMPACT_CONFIG_KEYS.idleThresholdTokens,
      kind: 'number',
      // 下限与弹窗滑块一致（10k）：写个 1 token 的触发点等于每次回复后都压一次，
      // 那是把「空闲压缩」用成了「每回合压缩」。
      value: String(Math.max(ENGINE_IDLE_MIN_THRESHOLD_TOKENS, Math.round(state.thresholdTokens))),
    })
  }
  if (state.timeoutSeconds !== undefined) {
    entries.push({
      key: COMPACT_CONFIG_KEYS.idleTimeoutSeconds,
      kind: 'number',
      value: String(Math.max(ENGINE_IDLE_MIN_TIMEOUT_SECONDS, Math.round(state.timeoutSeconds))),
    })
  }
  if (entries.length === 0) return
  await saveOmpConfigEntries(entries, undefined)
}

/**
 * 取出生效的分档规则：用户改过就用那份（已校验），否则内置默认。
 *
 * 排序只为落 store / 展示可读——`pickTierPercent` 本身顺序无关，校验不过则整体回落默认。
 */
export function resolveCompactTiers(stored?: readonly CompactTier[]): CompactTier[] {
  if (Array.isArray(stored) && stored.length > 0 && validateTiers(stored) === '') {
    return sortTiersDesc(stored.map((tier) => ({ ...tier })))
  }
  return sortTiersDesc(DEFAULT_COMPACT_TIERS.map((tier) => ({ ...tier })))
}

/**
 * 保存兜底：确保这批模型都有阈值，缺的按分档规则补上。
 *
 * **已存在的键一律不动**（尊重用户手改），只补缺失。返回新增数量，
 * 调用方据此决定要不要提示；返回 0 时**不写盘**，避免无谓的配置变更。
 *
 * tiers 由调用方显式传入（默认走 DEFAULT_COMPACT_TIERS）：ModelsPanel 传 store 里
 * 用户调过的那份，否则「用户改分档 → 新增模型仍按默认档补」会让调整白费。
 */
export async function ensureThresholdsForModels(
  targets: readonly CompactThresholdTarget[],
  tiers: readonly CompactTier[] = DEFAULT_COMPACT_TIERS,
): Promise<{ added: number; total: number }> {
  const usable = targets.filter((target) => target.provider.trim() && target.modelId.trim())
  if (usable.length === 0) return { added: 0, total: 0 }
  const existing = await readCompactThresholds()
  const { records, added } = buildThresholds(usable, tiers, existing)
  if (added > 0) await saveCompactThresholds(records)
  return { added, total: usable.length }
}

/**
 * 孤儿阈值清理：删除某供应商时，把它在阈值表里的键一并删掉。
 *
 * 同时清 `provider/*` 通配键——留着它会让「以后重新导入同名供应商」时
 * 莫名其妙继承一条用户没设过的规则。
 */
export async function dropThresholdsForProvider(provider: string): Promise<number> {
  const trimmed = provider.trim()
  if (!trimmed) return 0
  const existing = await readCompactThresholds()
  const prefix = `${trimmed}/`
  const wildcard = wildcardKeyFor(trimmed)
  let removed = 0
  for (const key of Object.keys(existing)) {
    if (key.startsWith(prefix) || key === wildcard) {
      delete existing[key]
      removed += 1
    }
  }
  if (removed > 0) await saveCompactThresholds(existing)
  return removed
}
