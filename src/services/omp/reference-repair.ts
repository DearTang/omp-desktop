/**
 * 失效引用的收集与修复（把纯审计接到真实 store / Rust 命令上）。
 *
 * 分工：`reference-audit.ts` 只做判定与折算（纯函数，可单测）；这里负责
 * 取数据、落改动、弹确认。判定逻辑不在这里重复。
 */
import { i18n } from '@/languages'
import { confirmDialogAction } from '@/components/MyUI'
import { listCapabilities, readOmpConfig, saveOmpConfig, setSubagentModelOverride } from '@/api/omp/commands'
import type { SubagentEntry } from '@/api/omp/types'
import { liveProviderIds } from '@/config/ompProviders'
import { logWarn } from '@/services/logger'
import { useOmpAutoswitchStore } from '@/stores/modules/omp-autoswitch'
import { useOmpSchedulesStore } from '@/stores/modules/omp-schedules'
import { useOmpSettingsStore } from '@/stores/modules/omp-settings'
import { useQuotaStore } from '@/stores/modules/quota'
import { allSessions } from '@/services/omp/session-registry'
import {
  auditModelReferences,
  conflictStateLabelKey,
  planReferenceRepair,
  type ReferenceConflict,
} from './reference-audit'

/** 子代理清单（含 config.yml 的 modelOverride）；扫描失败按空表，不阻断审计 */
async function loadSubagents(): Promise<SubagentEntry[]> {
  try {
    const snapshot = await listCapabilities(useOmpSettingsStore().activeWorkspace || undefined)
    return snapshot.subagents ?? []
  } catch (error) {
    logWarn('reference-audit', '扫描子代理失败，审计跳过子代理项', {
      message: error instanceof Error ? error.message : String(error),
    })
    return []
  }
}

/** 当前全部引用指向的模型角色表（从 omp config.yml 读，读不到按空表） */
async function readModelRoles(): Promise<Record<string, string>> {
  try {
    const snapshot = await readOmpConfig(useOmpSettingsStore().activeWorkspace || undefined)
    return snapshot.modelRoles ?? {}
  } catch (error) {
    logWarn('reference-audit', '读取模型角色失败，审计跳过角色项', {
      message: error instanceof Error ? error.message : String(error),
    })
    return {}
  }
}

/**
 * 扫一遍当前设置里的全部模型引用。
 *
 * 子代理清单要 spawn 扫描，调用方已经有一份时传进来复用；没传就按空表算——
 * 少报子代理项只会让清理漏一条，不会误删任何东西。禁用供应商那条路
 * （用户主动点了按钮）值得多等一次扫描，所以那里传 `true` 现取。
 */
export async function collectReferenceConflicts(
  options: {
    withSubagents?: boolean
    /** 待禁用的供应商（禁用前扫描时把「即将关掉的那家」也算进去） */
    disabledProviders?: ReadonlyArray<string>
  } = {},
): Promise<ReferenceConflict[]> {
  const settings = useOmpSettingsStore()
  const schedules = useOmpSchedulesStore()
  const autoswitch = useOmpAutoswitchStore()
  const quota = useQuotaStore()
  const [subagents, modelRoles] = await Promise.all([
    options.withSubagents ? loadSubagents() : Promise.resolve([]),
    readModelRoles(),
  ])
  return auditModelReferences({
    // 即将被禁用的那家要算进名单：否则禁用前的扫描看不到它名下的引用
    disabledProviders: options.disabledProviders ?? settings.disabledProviders,
    knownSelectors: settings.modelCatalog.map((item) => item.selector),
    liveProviders: liveProviderIds(settings),
    defaultModel: settings.defaultModel,
    activeSelector: settings.activeSelector,
    modelRoles,
    schedules: schedules.tasks,
    autoSwitchRules: autoswitch.rules,
    fallbackChain: settings.customFallbackChain,
    subagents,
    subagentModelPolicy: settings.subagentModelPolicy,
    subagentFixedModel: settings.subagentFixedModel,
    // 不能用 enabledSources：它已按可用性筛过，被禁用那家的源恰好被筛掉，
    // 审计就永远报不出「配额源还指着已禁用/已删除供应商」这条。
    quotaProviders: quota.sources
      .filter((source) => source.enabled && source.providerId.trim())
      .map((source) => source.providerId),
  })
}

/**
 * 按计划清理失效引用。
 *
 * 每条改动独立 try：一条失败不阻断其余（用户点「清理」是想要能清的都清掉）。
 * 清理只**删引用**，不猜替代模型——清空后各自回到「跟随 omp 默认」。
 */
export async function applyReferenceRepair(conflicts: ReadonlyArray<ReferenceConflict>): Promise<number> {
  const plan = planReferenceRepair(conflicts)
  const settings = useOmpSettingsStore()
  const schedules = useOmpSchedulesStore()
  const autoswitch = useOmpAutoswitchStore()
  const quota = useQuotaStore()
  let done = 0
  const fail = (action: string, error: unknown) =>
    logWarn('reference-audit', `清理引用失败：${action}`, {
      message: error instanceof Error ? error.message : String(error),
    })

  if (plan.clearDefaultSelectors.length > 0) {
    const clear = new Set(plan.clearDefaultSelectors)
    if (settings.defaultModel && clear.has(settings.defaultModel.trim())) {
      settings.defaultModel = ''
      done += 1
    }
    if (settings.activeSelector && clear.has(settings.activeSelector.trim())) {
      settings.setActiveSelector('')
      done += 1
    }
  }

  if (plan.removeRoles.length > 0) {
    try {
      const snapshot = await readOmpConfig(settings.activeWorkspace || undefined)
      const roles: Record<string, string> = { ...snapshot.modelRoles }
      for (const role of plan.removeRoles) delete roles[role]
      await saveOmpConfig({ modelRoles: roles }, settings.activeWorkspace || undefined)
      done += plan.removeRoles.length
    } catch (error) {
      fail('模型角色', error)
    }
  }

  for (const id of plan.clearScheduleModels) {
    const task = schedules.tasks.find((item) => item.id === id)
    if (!task) continue
    schedules.upsertTask({ ...task, model: '' })
    done += 1
  }

  for (const id of plan.disableRules) {
    const rule = autoswitch.rules.find((item) => item.id === id)
    if (!rule) continue
    // 停用而不是删除：用户可能只是暂时禁用了一家供应商，删了规则就找不回来
    autoswitch.upsertRule({ ...rule, enabled: false, toSelector: '' })
    done += 1
  }

  if (plan.clearSubagentFixed) {
    settings.subagentFixedModel = ''
    done += 1
  }

  if (plan.clearSubagentOverrides.length > 0) {
    const results = await Promise.allSettled(
      plan.clearSubagentOverrides.map((name) => setSubagentModelOverride(name, null)),
    )
    results.forEach((result, index) => {
      if (result.status === 'fulfilled') done += 1
      else fail(`子代理 ${plan.clearSubagentOverrides[index]}`, result.reason)
    })
  }

  if (plan.removeFallbackSelectors.length > 0) {
    const drop = new Set(plan.removeFallbackSelectors.map((item) => item.trim().toLowerCase()))
    const kept = settings.customFallbackChain.filter(
      (entry) => !drop.has(entry.selector.trim().toLowerCase()),
    )
    done += settings.customFallbackChain.length - kept.length
    settings.customFallbackChain = kept
  }

  const quotaToDisable = new Set(plan.disableQuotaProviders)
  const disabledSources = quota.sources.filter(
    (item) => quotaToDisable.has(item.providerId) && item.enabled,
  )
  if (disabledSources.length > 0) {
    try {
      await quota.saveSources(
        quota.sources.map((item) =>
          quotaToDisable.has(item.providerId) ? { ...item, enabled: false } : item,
        ),
      )
      done += disabledSources.length
    } catch (error) {
      for (const item of disabledSources) fail(`配额源 ${item.providerId}`, error)
    }
  }

  // 存活会话的 overlay 可能还带着失效的子代理模型：同步一次让改动即时生效
  if (plan.clearSubagentOverrides.length > 0 || plan.clearSubagentFixed) {
    for (const session of allSessions()) {
      void session.syncAgentModelOverrides(true)
    }
  }
  return done
}

/**
 * 失效引用的可读摘要（弹窗正文：一条一项，最多 8 项）。
 * 弹窗按纯文本渲染（HTML 折叠换行），所以用可见分隔符而不是 `\n`。
 */
export function describeConflicts(conflicts: ReadonlyArray<ReferenceConflict>): string {
  const t = i18n.global.t
  const lines = conflicts.slice(0, 8).map((item) => {
    const reason = t(conflictStateLabelKey(item.state))
    const who = item.owner ? `${item.owner} · ` : ''
    return `${who}${item.selector} — ${reason}`
  })
  if (conflicts.length > 8) lines.push(t('omp.refConflictMore', { n: conflicts.length - 8 }))
  return lines.join(t('omp.refConflictSeparator'))
}

/**
 * 禁用供应商前的引用检查：有失效引用时三态确认。
 *
 * 返回 true = 继续禁用（用户选了「清理并禁用」或「仅禁用」），false = 用户取消。
 * 三态里 ESC / 点遮罩算取消：禁用不是破坏性操作，但连带清理是，手滑不该触发。
 */
export async function confirmProviderDisable(
  conflicts: ReadonlyArray<ReferenceConflict>,
): Promise<boolean> {
  if (conflicts.length === 0) return true
  const t = i18n.global.t
  const action = await confirmDialogAction({
    title: t('omp.refConflictTitle'),
    message: `${t('omp.refConflictBody', { n: conflicts.length })} ${describeConflicts(conflicts)}`,
    type: 'warning',
    confirmButtonText: t('omp.refConflictRepairAndDisable'),
    cancelButtonText: t('omp.refConflictDisableOnly'),
  })
  if (action === 'close') return false
  if (action === 'confirm') await applyReferenceRepair(conflicts)
  return true
}
