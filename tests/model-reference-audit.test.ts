/**
 * 模型引用失效判据（两层）与审计修复计划。
 *
 * 层 1 = 供应商被禁用（localStorage 名单）；层 2 = 选择器在 omp 目录里查不到。
 * 两条判据共用 selectorState，但「目录为空」时层 2 必须跳过——冷启动还没拉目录时
 * 判「不存在」会把所有引用误判成失效。
 */
import { describe, expect, it } from 'vitest'
import {
  filterDisabledSelectors,
  isProviderUsable,
  isSelectorProviderDisabled,
  liveProviderIds,
  selectorProvider,
  selectorState,
} from '@/config/ompProviders'
import {
  auditModelReferences,
  conflictStateLabelKey,
  planReferenceRepair,
  type ReferenceAuditInput,
} from '@/services/omp/reference-audit'
import type { ScheduleTask } from '@/stores/modules/omp-schedules'
import type { AutoSwitchRule } from '@/stores/modules/omp-autoswitch'

function schedule(overrides: Partial<ScheduleTask> = {}): ScheduleTask {
  return {
    id: 'sched-1',
    name: '每日巡检',
    cwd: 'C:/repo',
    cron: '0 9 * * *',
    prompt: '巡检',
    model: 'live/model-a',
    thinking: '',
    mode: 'edit',
    attachments: [],
    enabled: true,
    createdAt: 0,
    lastFiredAt: 0,
    ...overrides,
  }
}

function rule(overrides: Partial<AutoSwitchRule> = {}): AutoSwitchRule {
  return {
    id: 'rule-1',
    name: '额度耗尽切备用',
    kind: 'quotaDrain',
    enabled: true,
    time: '09:00',
    weekdays: [1, 2, 3, 4, 5],
    fromSelector: '',
    toSelector: 'live/model-a',
    switchPrimary: false,
    ...overrides,
  }
}

function input(overrides: Partial<ReferenceAuditInput> = {}): ReferenceAuditInput {
  return {
    disabledProviders: [],
    knownSelectors: ['live/model-a', 'live/model-b'],
    liveProviders: ['live', 'dead'],
    defaultModel: '',
    activeSelector: '',
    modelRoles: {},
    schedules: [],
    autoSwitchRules: [],
    fallbackChain: [],
    subagents: [],
    subagentModelPolicy: 'custom',
    subagentFixedModel: '',
    quotaProviders: [],
    ...overrides,
  }
}

describe('selectorProvider', () => {
  it('取供应商段，兼容思考档位后缀', () => {
    expect(selectorProvider('zhipu/glm-5.3:high')).toBe('zhipu')
    expect(selectorProvider('openai/gpt-5')).toBe('openai')
  })

  it('裸 id 返回空串（归属不明，调用方据此放行）', () => {
    expect(selectorProvider('glm-5.3')).toBe('')
    expect(selectorProvider('')).toBe('')
  })
})

describe('isSelectorProviderDisabled', () => {
  it('供应商段在禁用名单里返回 true（名单项带空白也认）', () => {
    expect(isSelectorProviderDisabled('dead/model-x', [' dead '])).toBe(true)
    expect(isSelectorProviderDisabled('dead/model-x:high', ['dead'])).toBe(true)
    expect(isSelectorProviderDisabled('live/model-a', ['dead'])).toBe(false)
  })

  it('裸 id / 空串放行（与 filterDisabledSelectors 同口径）', () => {
    expect(isSelectorProviderDisabled('dead', ['dead'])).toBe(false)
    expect(isSelectorProviderDisabled('', ['dead'])).toBe(false)
  })
})

describe('selectorState 两层判据', () => {
  it('供应商被禁用 → provider-disabled（优先于缺失判定）', () => {
    expect(
      selectorState('dead/model-x', { disabled: ['dead'], knownSelectors: ['live/model-a'] }),
    ).toBe('provider-disabled')
  })

  it('目录里查不到 → model-missing', () => {
    expect(selectorState('live/gone', { disabled: [], knownSelectors: ['live/model-a'] })).toBe(
      'model-missing',
    )
  })

  it('目录为空时跳过缺失判定：冷启动不误伤', () => {
    expect(selectorState('live/gone', { disabled: [], knownSelectors: [] })).toBe('ok')
  })

  it('带思考档位后缀时，目录只登记裸 id 也算命中', () => {
    expect(
      selectorState('live/model-a:high', { disabled: [], knownSelectors: ['live/model-a'] }),
    ).toBe('ok')
  })

  it('裸 id 一律放行（与 filterDisabledSelectors 同口径）', () => {
    expect(selectorState('glm-5.3', { disabled: ['glm-5.3'], knownSelectors: ['live/model-a'] })).toBe('ok')
  })

  it('大小写不敏感：目录记 live/model-a，引用写 LIVE/MODEL-A 仍算在', () => {
    expect(selectorState('LIVE/MODEL-A', { disabled: [], knownSelectors: ['live/model-a'] })).toBe('ok')
  })
})

describe('isProviderUsable', () => {
  it('被禁用或不在清单里都算不可用', () => {
    expect(isProviderUsable('dead', { disabled: ['dead'], liveProviders: ['live', 'dead'] })).toBe(false)
    expect(isProviderUsable('gone', { disabled: [], liveProviders: ['live'] })).toBe(false)
    expect(isProviderUsable('live', { disabled: [], liveProviders: ['live'] })).toBe(true)
  })

  it('清单为空时不判「不存在」，只判禁用', () => {
    expect(isProviderUsable('anything', { disabled: [], liveProviders: [] })).toBe(true)
    expect(isProviderUsable('anything', { disabled: ['anything'], liveProviders: [] })).toBe(false)
  })

  it('空 id 一律不可用', () => {
    expect(isProviderUsable('  ', { disabled: [], liveProviders: ['live'] })).toBe(false)
  })
})

describe('liveProviderIds 部分加载保护', () => {
  it('目录未加载或清单未加载时不判存在性（返回空数组）', () => {
    expect(liveProviderIds({ providers: [{ id: 'custom' }], modelCatalog: [], providersLoaded: true })).toEqual([])
    expect(
      liveProviderIds({ providers: [{ id: 'custom' }], modelCatalog: [{ provider: 'builtin' }], providersLoaded: false }),
    ).toEqual([])
  })

  it('两个清单都就绪时返回并集', () => {
    expect(
      liveProviderIds({ providers: [{ id: 'custom' }], modelCatalog: [{ provider: 'builtin' }] }).sort(),
    ).toEqual(['builtin', 'custom'])
  })
})

describe('auditModelReferences', () => {
  it('默认模型失效时命中', () => {
    const conflicts = auditModelReferences(
      input({ defaultModel: 'dead/model-x', disabledProviders: ['dead'] }),
    )
    expect(conflicts).toHaveLength(1)
    expect(conflicts[0]).toMatchObject({
      kind: 'default-model',
      selector: 'dead/model-x',
      state: 'provider-disabled',
    })
  })

  it('activeSelector 与 defaultModel 都失效时两条都报（清一条另一条还在）', () => {
    const both = auditModelReferences(
      input({ defaultModel: 'dead/model-a', activeSelector: 'live/gone' }),
    )
    expect(both.map((item) => item.selector)).toEqual(['live/gone', 'dead/model-a'])
  })

  it('activeSelector 与 defaultModel 相同时只报一条', () => {
    const conflicts = auditModelReferences(
      input({ defaultModel: 'dead/model-x', activeSelector: 'dead/model-x' }),
    )
    expect(conflicts).toHaveLength(1)
  })

  it('模型角色、定时任务、自动切换规则逐条报出归属', () => {
    const conflicts = auditModelReferences(
      input({
        modelRoles: { vision: 'live/gone', default: 'live/model-a' },
        schedules: [schedule({ model: 'dead/model-x' }), schedule({ id: 's2', name: '好的', model: 'live/model-b' })],
        autoSwitchRules: [rule({ toSelector: 'live/gone' })],
      }),
    )
    const byKind = new Map(conflicts.map((item) => [item.kind, item]))
    expect(byKind.get('model-role')).toMatchObject({ owner: 'vision', state: 'model-missing' })
    expect(byKind.get('schedule')).toMatchObject({ owner: '每日巡检', ownerId: 'sched-1' })
    expect(byKind.get('auto-switch')).toMatchObject({ owner: '额度耗尽切备用', ownerId: 'rule-1' })
    // 可用的那些一条都不该进结果
    expect(conflicts.some((item) => item.selector === 'live/model-a')).toBe(false)
    expect(conflicts.some((item) => item.selector === 'live/model-b')).toBe(false)
  })

  it('子代理：策略为 fixed 时报统一模型，custom 时报单条 override', () => {
    const subagents = [{ name: 'scout', modelOverride: 'live/gone' } as never]
    const fixed = auditModelReferences(
      input({ subagents, subagentModelPolicy: 'fixed', subagentFixedModel: 'dead/model-x' }),
    )
    expect(fixed.map((item) => item.kind)).toEqual(['subagent-fixed'])

    const custom = auditModelReferences(input({ subagents, subagentModelPolicy: 'custom' }))
    expect(custom.map((item) => item.kind)).toEqual(['subagent-entry'])
    expect(custom[0]).toMatchObject({ owner: 'scout', ownerId: 'scout' })
  })

  it('策略接管时单条 override 不生效，不报它', () => {
    const subagents = [{ name: 'scout', modelOverride: 'live/gone' } as never]
    const conflicts = auditModelReferences(
      input({ subagents, subagentModelPolicy: 'follow-main' }),
    )
    expect(conflicts).toHaveLength(0)
  })

  it('降级链条目失效时报出', () => {
    const conflicts = auditModelReferences(
      input({ fallbackChain: [{ selector: 'dead/model-x', windows: [] }] }),
    )
    expect(conflicts).toHaveLength(1)
    expect(conflicts[0].kind).toBe('fallback-chain')
  })

  it('配额源按供应商判定，被禁用或已删除都报', () => {
    const conflicts = auditModelReferences(
      input({ quotaProviders: ['dead', 'gone', 'live'], disabledProviders: ['dead'] }),
    )
    expect(conflicts.map((item) => item.ownerId)).toEqual(['dead', 'gone'])
    expect(conflicts.every((item) => item.kind === 'quota-source')).toBe(true)
  })

  it('目录为空时一条都不报（冷启动不误伤）', () => {
    const conflicts = auditModelReferences(
      input({
        knownSelectors: [],
        defaultModel: 'live/whatever',
        modelRoles: { vision: 'live/gone' },
        schedules: [schedule({ model: 'live/gone' })],
      }),
    )
    expect(conflicts).toHaveLength(0)
  })
})

describe('planReferenceRepair', () => {
  it('按 kind 折算成各 store 的动作，用 ownerId 定位', () => {
    const conflicts = auditModelReferences(
      input({
        defaultModel: 'dead/model-x',
        modelRoles: { vision: 'live/gone' },
        schedules: [schedule({ model: 'dead/model-x' })],
        autoSwitchRules: [rule({ toSelector: 'live/gone' })],
        fallbackChain: [{ selector: 'dead/model-x', windows: [] }],
        quotaProviders: ['dead'],
        disabledProviders: ['dead'],
        subagentModelPolicy: 'fixed',
        subagentFixedModel: 'live/gone',
      }),
    )
    const plan = planReferenceRepair(conflicts)
    expect(plan.clearDefaultSelectors).toEqual(['dead/model-x'])
    expect(plan.removeRoles).toEqual(['vision'])
    expect(plan.clearScheduleModels).toEqual(['sched-1'])
    expect(plan.disableRules).toEqual(['rule-1'])
    expect(plan.removeFallbackSelectors).toEqual(['dead/model-x'])
    expect(plan.disableQuotaProviders).toEqual(['dead'])
    expect(plan.clearSubagentFixed).toBe(true)
  })

  it('空清单产出空计划（修复是幂等的：没有可清的就不动）', () => {
    const plan = planReferenceRepair([])
    expect(plan).toEqual({
      clearDefaultSelectors: [],
      removeRoles: [],
      clearScheduleModels: [],
      disableRules: [],
      clearSubagentOverrides: [],
      clearSubagentFixed: false,
      removeFallbackSelectors: [],
      disableQuotaProviders: [],
    })
  })

  it('同一条引用重复出现只清理一次', () => {
    const conflicts = auditModelReferences(
      input({
        schedules: [schedule({ id: 's1', model: 'dead/m' }), schedule({ id: 's2', model: 'dead/m' })],
      }),
    )
    const plan = planReferenceRepair(conflicts)
    expect(plan.clearScheduleModels).toEqual(['s1', 's2'])
  })

  it('default-model 冲突按选择器分别记录，修复时只清该字段', () => {
    const conflicts = auditModelReferences(
      input({ activeSelector: 'live/model-a', defaultModel: 'dead/model-x' }),
    )
    const plan = planReferenceRepair(conflicts)
    expect(plan.clearDefaultSelectors).toEqual(['dead/model-x'])
  })
})

describe('conflictStateLabelKey', () => {
  it('两种失效原因各自映射到词条键', () => {
    expect(conflictStateLabelKey('provider-disabled')).toBe('omp.refConflictProviderDisabled')
    expect(conflictStateLabelKey('model-missing')).toBe('omp.refConflictModelMissing')
  })
})

describe('既有过滤函数与判据口径一致', () => {
  it('filterDisabledSelectors 放行的裸 id，selectorState 也放行', () => {
    const selectors = ['glm-5.3', 'dead/model-x', 'live/model-a']
    const kept = filterDisabledSelectors(selectors, ['dead', 'glm-5.3'])
    expect(kept).toEqual(['glm-5.3', 'live/model-a'])
    expect(selectorState('glm-5.3', { disabled: ['glm-5.3'], knownSelectors: [] })).toBe('ok')
  })
})
