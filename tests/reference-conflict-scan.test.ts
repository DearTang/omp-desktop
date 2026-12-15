/**
 * 禁用供应商前的引用扫描。
 *
 * 关键行为：扫描「即将被禁用的那家」时必须把它算进禁用名单，
 * 否则查不出它名下的默认模型 / 角色 / 定时任务等引用，弹窗永远显示「无冲突」。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const settings = {
  activeWorkspace: '',
  disabledProviders: [] as string[],
  providers: [{ id: 'live' }],
  modelCatalog: [{ selector: 'live/model-a' }],
  defaultModel: 'live/model-a',
  activeSelector: 'live/model-a',
  customFallbackChain: [],
  subagentModelPolicy: 'followMain',
  subagentFixedModel: '',
  setActiveSelector: vi.fn((selector: string) => {
    settings.activeSelector = selector.trim()
  }),
}

vi.mock('@/stores/modules/omp-settings', () => ({ useOmpSettingsStore: () => settings }))
vi.mock('@/stores/modules/omp-schedules', () => ({ useOmpSchedulesStore: () => ({ tasks: [] }) }))
vi.mock('@/stores/modules/omp-autoswitch', () => ({ useOmpAutoswitchStore: () => ({ rules: [] }) }))
vi.mock('@/stores/modules/quota', () => ({
  useQuotaStore: () => ({
    // enabledSources 已被可用性筛过：被禁用那家的源不在其中
    enabledSources: [],
    sources: [{ providerId: 'live', enabled: true }],
  }),
}))
vi.mock('@/api/omp/commands', () => ({
  listCapabilities: vi.fn(async () => ({ subagents: [] })),
  readOmpConfig: vi.fn(async () => ({ modelRoles: {} })),
  saveOmpConfig: vi.fn(async () => undefined),
  setSubagentModelOverride: vi.fn(async () => undefined),
}))
vi.mock('@/components/MyUI', () => ({ confirmDialogAction: vi.fn(async () => 'close') }))
vi.mock('@/services/omp/session-registry', () => ({ allSessions: () => [] }))

import {
  applyReferenceRepair,
  collectReferenceConflicts,
  confirmProviderDisable,
  describeConflicts,
} from '@/services/omp/reference-repair'
import type { ReferenceConflict } from '@/services/omp/reference-audit'
import { confirmDialogAction } from '@/components/MyUI'

describe('collectReferenceConflicts', () => {
  beforeEach(() => {
    settings.disabledProviders = []
    settings.defaultModel = 'live/model-a'
    settings.activeSelector = 'live/model-a'
    vi.mocked(confirmDialogAction).mockResolvedValue('close')
  })
  it('默认模型指向待禁用供应商时必须报出冲突', async () => {
    const conflicts = await collectReferenceConflicts({ disabledProviders: ['live'] })
    expect(conflicts.some((item) => item.kind === 'default-model')).toBe(true)
  })

  it('待禁用供应商不在禁用名单时不报冲突', async () => {
    const conflicts = await collectReferenceConflicts({ disabledProviders: [] })
    expect(conflicts.some((item) => item.kind === 'default-model')).toBe(false)
  })

  it('配额源指向不可用供应商时也要报出（不能被 enabledSources 预先滤掉）', async () => {
    const conflicts = await collectReferenceConflicts({ disabledProviders: ['live'] })
    expect(conflicts.some((item) => item.kind === 'quota-source')).toBe(true)
  })
})

describe('失效引用清理与弹窗文案', () => {
  beforeEach(() => {
    settings.disabledProviders = []
    settings.defaultModel = 'live/model-a'
    settings.activeSelector = 'live/model-a'
    vi.mocked(confirmDialogAction).mockResolvedValue('close')
  })

  it('default-model 冲突只清失效字段，保留有效的 activeSelector', async () => {
    settings.defaultModel = 'gone/model-x'
    settings.activeSelector = 'live/model-a'
    const conflicts = await collectReferenceConflicts({ disabledProviders: [] })
    const done = await applyReferenceRepair(conflicts)
    expect(settings.defaultModel).toBe('')
    expect(settings.activeSelector).toBe('live/model-a')
    expect(done).toBe(1)
  })

  it('弹窗摘要与确认框消息使用可见分隔符（不依赖被 HTML 折叠的换行）', async () => {
    const conflicts: ReferenceConflict[] = [
      { kind: 'default-model', owner: '', ownerId: '', selector: 'dead/model-a', state: 'provider-disabled' },
      { kind: 'default-model', owner: '', ownerId: '', selector: 'gone/model-b', state: 'model-missing' },
    ]
    const summary = describeConflicts(conflicts)
    expect(summary).not.toContain('\n')
    expect(summary).toContain('dead/model-a')
    expect(summary).toContain('gone/model-b')

    await confirmProviderDisable(conflicts)
    const message = vi.mocked(confirmDialogAction).mock.calls[0]?.[0]?.message ?? ''
    expect(message).not.toContain('\n')
    expect(message).toContain('dead/model-a')
  })
})
