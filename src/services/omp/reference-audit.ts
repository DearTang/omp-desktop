/**
 * 模型引用的失效审计与修复。
 *
 * 供应商被禁用（层 1）或模型被删/改名（层 2）之后，用户既有配置里的引用不会
 * 自动消失：默认模型、模型角色、定时任务、自动切换规则、子代理、降级链条目
 * 都还指着它。这些引用在「真正下发」时才暴露问题——会话启动即退、切模型报
 * `Model not found`、无人值守任务静默失败。
 *
 * 这里只做两件事：**扫出失效引用**、**按用户确认清理**。判据在
 * `config/ompProviders.ts` 的 selectorState；执行点的拦截在各自链路里。
 *
 * 扫的是设置与本地清单，不读磁盘、不 spawn omp：审计要能随时跑（面板每次打开）。
 */
import {
  isProviderUsable,
  selectorState,
  type SelectorState,
} from '@/config/ompProviders'
import type { FallbackChainEntry } from '@/stores/modules/omp-settings'
import { normalizeSubagentModelPolicy } from '@/config/ompSettings'
import type { AutoSwitchRule } from '@/stores/modules/omp-autoswitch'
import type { ScheduleTask } from '@/stores/modules/omp-schedules'
import type { SubagentEntry } from '@/api/omp/types'

/** 引用来源分类：修复动作与展示文案都按它分派 */
export type ReferenceKind =
  | 'default-model'
  | 'model-role'
  | 'schedule'
  | 'auto-switch'
  | 'subagent-fixed'
  | 'subagent-entry'
  | 'fallback-chain'
  | 'quota-source'

export interface ReferenceConflict {
  kind: ReferenceKind
  /** 人类可读的归属（角色名 / 任务名 / 规则名 / 子代理名 / 供应商名）；无归属为空串 */
  owner: string
  /** 修复时定位用的稳定标识（任务 id / 规则 id / 子代理名）；与 owner 相同可省略 */
  ownerId: string
  /** 该引用指向的模型选择器 */
  selector: string
  state: Exclude<SelectorState, 'ok'>
}

/** 审计输入：调用方从 store 里取好传进来（纯函数，可单测） */
export interface ReferenceAuditInput {
  disabledProviders: ReadonlyArray<string>
  knownSelectors: ReadonlyArray<string>
  /** 真实存在的供应商 id（自定义清单 ∪ 目录快照） */
  liveProviders: ReadonlyArray<string>
  defaultModel: string
  activeSelector: string
  modelRoles: Readonly<Record<string, string>>
  schedules: ReadonlyArray<ScheduleTask>
  autoSwitchRules: ReadonlyArray<AutoSwitchRule>
  fallbackChain: ReadonlyArray<FallbackChainEntry>
  /** 子代理清单（含 config.yml 的 modelOverride） */
  subagents: ReadonlyArray<SubagentEntry>
  subagentModelPolicy: string
  subagentFixedModel: string
  /** 开启配额查询的供应商 id */
  quotaProviders: ReadonlyArray<string>
}

function push(
  out: ReferenceConflict[],
  kind: ReferenceKind,
  owner: string,
  selector: string,
  input: ReferenceAuditInput,
  ownerId = owner,
): void {
  const trimmed = selector.trim()
  if (!trimmed) return
  const state = selectorState(trimmed, {
    disabled: input.disabledProviders,
    knownSelectors: input.knownSelectors,
  })
  if (state === 'ok') return
  // 去重键用 ownerId 而非 owner：两个定时任务可以同名（owner 都是「每日巡检」），
  // 按展示名去重会把后一个的修复动作吞掉，用户点了清理仍有一条没清
  if (
    out.some(
      (item) => item.kind === kind && item.ownerId === ownerId && item.selector === trimmed,
    )
  ) return
  out.push({ kind, owner, ownerId, selector: trimmed, state })
}

/**
 * 扫出全部失效引用。
 *
 * 顺序即展示顺序：默认模型最先（它影响每个新会话），配额最后。
 */
export function auditModelReferences(input: ReferenceAuditInput): ReferenceConflict[] {
  const out: ReferenceConflict[] = []
  // 会话实际用的是 activeSelector || defaultModel，两个都查：只清 defaultModel
  // 而 activeSelector 仍指着失效模型时，用户会以为「修好了」但会话照样起不来
  push(out, 'default-model', '', input.activeSelector || input.defaultModel, input)
  if (input.activeSelector && input.defaultModel && input.activeSelector !== input.defaultModel) {
    push(out, 'default-model', '', input.defaultModel, input)
  }

  for (const [role, selector] of Object.entries(input.modelRoles)) {
    push(out, 'model-role', role, selector, input)
  }

  for (const task of input.schedules) {
    push(out, 'schedule', task.name || task.id, task.model, input, task.id)
  }

  for (const rule of input.autoSwitchRules) {
    push(out, 'auto-switch', rule.name || rule.id, rule.toSelector, input, rule.id)
  }

  const policy = normalizeSubagentModelPolicy(input.subagentModelPolicy)
  if (policy === 'fixed') {
    push(out, 'subagent-fixed', '', input.subagentFixedModel, input)
  }
  for (const entry of input.subagents) {
    // 策略接管时单条 override 不生效（fixed / follow-main 覆盖全部），不报它
    if (policy !== 'custom') continue
    push(out, 'subagent-entry', entry.name, entry.modelOverride || '', input)
  }

  for (const item of input.fallbackChain) {
    push(out, 'fallback-chain', item.selector, item.selector, input)
  }

  for (const providerId of input.quotaProviders) {
    const id = providerId.trim()
    if (!id) continue
    const usable = isProviderUsable(id, {
      disabled: input.disabledProviders,
      liveProviders: input.liveProviders,
    })
    if (usable) continue
    if (out.some((item) => item.kind === 'quota-source' && item.owner === id)) continue
    // 配额按供应商记账：失效原因是「这家没了 / 被禁用」，不是某个模型不存在
    out.push({
      kind: 'quota-source',
      owner: id,
      ownerId: id,
      selector: id,
      state: 'provider-disabled',
    })
  }
  return out
}

/** 修复动作的具体载荷：调用方按 kind 分派到对应 store / Rust 命令 */
export interface ReferenceRepairPlan {
  /** 要清空的失效默认模型选择器：只清与它相等的 defaultModel / activeSelector 字段 */
  clearDefaultSelectors: string[]
  /** 要删除的角色名 */
  removeRoles: string[]
  /** 要清空模型的定时任务 id */
  clearScheduleModels: string[]
  /** 要停用并清空目标模型的规则 id */
  disableRules: string[]
  /** 要清除 config.yml 覆写的子代理名 */
  clearSubagentOverrides: string[]
  clearSubagentFixed: boolean
  /** 要从降级链里移除的选择器 */
  removeFallbackSelectors: string[]
  /** 要停用配额查询的供应商 id */
  disableQuotaProviders: string[]
}

/**
 * 把失效引用折算成一份修复计划。
 *
 * 只做「清空引用」，不猜替代品：猜一个别的模型替用户跑，比不跑更糟
 * （静默换了模型、账记在另一家）。清空后各自回到「跟随 omp 默认」。
 */
export function planReferenceRepair(conflicts: ReadonlyArray<ReferenceConflict>): ReferenceRepairPlan {
  const plan: ReferenceRepairPlan = {
    clearDefaultSelectors: [],
    removeRoles: [],
    clearScheduleModels: [],
    disableRules: [],
    clearSubagentOverrides: [],
    clearSubagentFixed: false,
    removeFallbackSelectors: [],
    disableQuotaProviders: [],
  }
  for (const item of conflicts) {
    switch (item.kind) {
      case 'default-model':
        if (item.selector && !plan.clearDefaultSelectors.includes(item.selector)) {
          plan.clearDefaultSelectors.push(item.selector)
        }
        break
      case 'model-role':
        if (item.owner) plan.removeRoles.push(item.owner)
        break
      case 'schedule':
        if (item.ownerId) plan.clearScheduleModels.push(item.ownerId)
        break
      case 'auto-switch':
        if (item.ownerId) plan.disableRules.push(item.ownerId)
        break
      case 'subagent-entry':
        if (item.ownerId) plan.clearSubagentOverrides.push(item.ownerId)
        break
      case 'subagent-fixed':
        plan.clearSubagentFixed = true
        break
      case 'fallback-chain':
        plan.removeFallbackSelectors.push(item.selector)
        break
      case 'quota-source':
        if (item.ownerId) plan.disableQuotaProviders.push(item.ownerId)
        break
    }
  }
  return plan
}

/** 失效原因 → i18n 键（展示层只查表，不自己拼文案） */
export function conflictStateLabelKey(state: ReferenceConflict['state']): string {
  return state === 'provider-disabled' ? 'omp.refConflictProviderDisabled' : 'omp.refConflictModelMissing'
}
