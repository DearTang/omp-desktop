import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { providerKey, useOmpSettingsStore } from '@/stores/modules/omp-settings'
import type { OmpCatalogModel, OmpCustomProvider } from '@/api/omp/types'

function provider(id: string): OmpCustomProvider {
  return {
    id,
    alias: '',
    baseUrl: 'https://gateway.example.com/v1',
    apiKey: '',
    api: 'openai-completions',
    authHeader: false,
    models: [
      { id: 'deepseek-chat', alias: '', name: 'DeepSeek', contextWindow: 131072, maxTokens: 8192, reasoning: false, input: ['text'], supportsTools: true },
    ],
  }
}

function catalogModel(id: string, providerId = 'openai'): OmpCatalogModel {
  return {
    provider: providerId,
    id,
    selector: `${providerId}/${id}`,
    name: id,
    contextWindow: 400_000,
    maxTokens: 128_000,
    reasoning: true,
    input: ['text'],
  }
}

describe('模型档案与供应商管理', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  it('供应商展示顺序整体写入（自定义与内置用来源前缀区分）', () => {
    const store = useOmpSettingsStore()
    store.upsertProvider(provider('my-gateway'))
    store.setProviderOrder([providerKey('omp', 'openai'), providerKey('custom', 'my-gateway')])
    expect(store.providerOrder).toEqual(['omp:openai', 'custom:my-gateway'])
  })

  it('内置供应商本地移除后可单个 / 整体恢复', () => {
    const store = useOmpSettingsStore()
    store.hideProvider(providerKey('omp', 'anthropic'))
    store.hideProvider(providerKey('omp', 'openai'))
    store.hideProvider(providerKey('omp', 'openai'))
    expect(store.hiddenProviders).toEqual(['omp:anthropic', 'omp:openai'])

    store.restoreProviders(providerKey('omp', 'openai'))
    expect(store.hiddenProviders).toEqual(['omp:anthropic'])
    store.restoreProviders()
    expect(store.hiddenProviders).toEqual([])
  })

  it('删除自定义供应商时清掉它的顺序与隐藏记录', () => {
    const store = useOmpSettingsStore()
    store.upsertProvider(provider('my-gateway'))
    store.setProviderOrder([providerKey('custom', 'my-gateway'), providerKey('omp', 'openai')])
    store.hideProvider(providerKey('custom', 'my-gateway'))

    store.removeProvider('my-gateway')

    expect(store.providerOrder).toEqual(['omp:openai'])
    expect(store.hiddenProviders).toEqual([])
  })

  it('供应商禁用开关：禁用后进名单，重新启用即移除', () => {
    const store = useOmpSettingsStore()
    store.setProviderEnabled('my-gateway', false)
    store.setProviderEnabled('my-gateway', false)
    expect(store.disabledProviders).toEqual(['my-gateway'])

    store.setProviderEnabled('my-gateway', true)
    expect(store.disabledProviders).toEqual([])
  })

  it('删除自定义供应商时一并清掉它的禁用记录（重新添加不继承旧状态）', () => {
    const store = useOmpSettingsStore()
    store.upsertProvider(provider('my-gateway'))
    store.setProviderEnabled('my-gateway', false)

    store.removeProvider('my-gateway')

    expect(store.disabledProviders).toEqual([])
  })

  it('目录与档案一次写入：带时间戳、保留用户手调值且不逐条调用 action', () => {
    const store = useOmpSettingsStore()
    expect(store.modelCatalog).toEqual([])
    expect(store.modelCatalogAt).toBe(0)
    store.setModelProfile('openai/gpt-5', {
      modelId: 'gpt-5',
      contextWindow: 111_111,
      maxTokens: 22_222,
      reasoning: false,
    })
    const profileAction = vi.spyOn(store, 'setModelProfile')

    store.applyModelCatalog([catalogModel('gpt-5'), catalogModel('gpt-5-mini')])

    expect(store.modelCatalog).toHaveLength(2)
    expect(store.modelCatalogAt).toBeGreaterThan(0)
    expect(store.modelProfiles['openai/gpt-5']).toMatchObject({
      contextWindow: 111_111,
      maxTokens: 22_222,
      reasoning: false,
      tools: true,
    })
    expect(store.modelProfiles['openai/gpt-5-mini']?.contextWindow).toBe(400_000)
    expect(profileAction).not.toHaveBeenCalled()
  })

  it('供应商与档案增删联动', () => {
    const store = useOmpSettingsStore()
    store.upsertProvider(provider('my-gateway'))
    store.setModelProfile('my-gateway/deepseek-chat', { modelId: 'deepseek-chat', contextWindow: 131_072 })
    store.setActiveSelector('my-gateway/deepseek-chat')
    expect(store.resolvedModel).toBe('my-gateway/deepseek-chat')
    expect(store.modelProfiles['my-gateway/deepseek-chat']?.contextWindow).toBe(131_072)

    store.removeProvider('my-gateway')
    expect(store.providers).toHaveLength(0)
    expect(store.modelProfiles['my-gateway/deepseek-chat']).toBeUndefined()
    expect(store.resolvedModel).toBe('')
  })

  it('删除自定义供应商时同步剔除目录快照里的条目（配额过滤依赖 liveProviderIds）', () => {
    const store = useOmpSettingsStore()
    store.upsertProvider(provider('my-gateway'))
    store.applyModelCatalog([catalogModel('deepseek-chat', 'my-gateway'), catalogModel('gpt-5', 'openai')])

    store.removeProvider('my-gateway')

    expect(store.modelCatalog.map((model) => model.selector)).toEqual(['openai/gpt-5'])
  })

  /**
   * 目录快照的失效标记：模型面板落盘后调 invalidateModelCatalog 把时间戳归零，
   * 欢迎页/设置页据此判定「该重拉了」。**归零而非清空**——清空会让选择器在
   * 重拉完成前（omp 冷启动秒级）显示空列表。
   */
  it('invalidateModelCatalog 只归零时间戳，不清空清单', () => {
    const store = useOmpSettingsStore()
    store.applyModelCatalog([catalogModel('gpt-5')], 'F:\\proj')
    expect(store.modelCatalog).toHaveLength(1)
    expect(store.modelCatalogAt).toBeGreaterThan(0)

    store.invalidateModelCatalog()

    expect(store.modelCatalogAt).toBe(0)
    expect(store.modelCatalog).toHaveLength(1)
  })

  /** 快照记下取自哪个工作区：omp models --json 带 cwd，只比时间戳会串项目 */
  it('applyModelCatalog 记录来源工作区', () => {
    const store = useOmpSettingsStore()
    expect(store.modelCatalogWorkspace).toBe('')
    store.applyModelCatalog([catalogModel('gpt-5')], 'F:\\proj-a')
    expect(store.modelCatalogWorkspace).toBe('F:\\proj-a')
    store.applyModelCatalog([catalogModel('gpt-5')])
    expect(store.modelCatalogWorkspace).toBe('')
  })

  it('显式选择优先于 omp 默认模型', () => {
    const store = useOmpSettingsStore()
    store.defaultModel = 'glm-5.3-flash'
    expect(store.resolvedModel).toBe('glm-5.3-flash')
    store.setActiveSelector('zhipu-coding-plan/glm-4.5')
    expect(store.resolvedModel).toBe('zhipu-coding-plan/glm-4.5')
    store.setActiveSelector('')
    expect(store.resolvedModel).toBe('glm-5.3-flash')
  })

  it('记录模型选择偏好：同键累加，空白忽略', () => {
    const store = useOmpSettingsStore()
    store.modelChoiceStats = {}
    store.noteModelChoice('zhipu/glm-5.2')
    store.noteModelChoice('zhipu/glm-5.2')
    store.noteModelChoice('openai/gpt-5.2')
    store.noteModelChoice('   ')

    expect(store.modelChoiceStats['zhipu/glm-5.2'].count).toBe(2)
    expect(store.modelChoiceStats['openai/gpt-5.2'].count).toBe(1)
    expect(Object.keys(store.modelChoiceStats)).toHaveLength(2)
  })

  it('偏好条目超过 20 条时按次数 + 最近使用裁剪', () => {
    const store = useOmpSettingsStore()
    store.modelChoiceStats = {}
    // 先把 m0 抬到 3 次再灌入 25 个新键：高频条目必须能扛过裁剪
    store.noteModelChoice('p/m0')
    store.noteModelChoice('p/m0')
    for (let i = 0; i < 25; i += 1) store.noteModelChoice(`p/m${i}`)

    expect(Object.keys(store.modelChoiceStats)).toHaveLength(20)
    expect(store.modelChoiceStats['p/m0'].count).toBe(3)
    expect(Object.values(store.modelChoiceStats).filter((stat) => stat.count === 1)).toHaveLength(19)
  })

  it('偏好键按 provider 大小写归一，同一模型不会分成两份', () => {
    const store = useOmpSettingsStore()
    store.modelChoiceStats = {}
    store.noteModelChoice('StepFun/step-2')
    store.noteModelChoice('stepfun/step-2')

    expect(Object.keys(store.modelChoiceStats)).toEqual(['stepfun/step-2'])
    expect(store.modelChoiceStats['stepfun/step-2'].count).toBe(2)
  })
})
