/**
 * 模型管理 · 按模型配置默认思考强度（2026-10 需求）。
 *
 * 契约：
 * 1. 档案里的 `thinkingLevel` 存在 `modelProfiles[provider/modelId]`——这是**桌面端偏好**
 *    （选中该模型时输入栏自动切到这一档），不写 models.yml：那是 omp 的模型定义，
 *    不该塞我们的会话行为；
 * 2. 内置目录行（omp 只读）也要能设：目录里恰好集中了支持思考的模型；
 * 3. 可选档位按**该行自己上报的** thinking 规格收敛，不是全量表；
 * 4. 留空 = 跟随 omp，写 undefined 而不是空串（JSON 序列化时该键被丢掉）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createMemoryHistory, createRouter, RouterView, type Router } from 'vue-router'
import { enableAutoUnmount, flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { defineComponent, h } from 'vue'
import { createPinia } from 'pinia'
import ElementPlus from 'element-plus'
import { setupMyUII18n } from 'myui'
import { i18n } from '@/languages'
import ModelsPanel from '@/views/settings/components/ModelsPanel.vue'
import * as commands from '@/api/omp/commands'
import { useOmpSettingsStore } from '@/stores/modules/omp-settings'
import type { OmpCatalogModel } from '@/api/omp/types'

enableAutoUnmount(afterEach)
setupMyUII18n(i18n)

/** 内置目录：一个支持思考（CLI 裸数组形态）＋ 一个不支持 */
const CATALOG: OmpCatalogModel[] = [
  {
    provider: 'anthropic',
    id: 'claude-sonnet-4',
    selector: 'anthropic/claude-sonnet-4',
    name: 'Claude Sonnet 4',
    contextWindow: 200_000,
    maxTokens: 8_192,
    reasoning: true,
    input: ['text'],
    thinking: ['low', 'medium', 'high'],
  },
  {
    provider: 'anthropic',
    id: 'plain-model',
    selector: 'anthropic/plain-model',
    name: 'Plain',
    contextWindow: 8_000,
    maxTokens: 4_096,
    reasoning: false,
    input: ['text'],
  },
]

vi.mock('@/api/omp/commands', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/api/omp/commands')>()
  return {
    ...actual,
    readModelsConfig: vi.fn(),
    listOmpModels: vi.fn(),
    listProviderModels: vi.fn(),
    lookupModelMetadata: vi.fn(),
    openrouterCatalogStatus: vi.fn(),
    testProviderConnection: vi.fn(),
    saveModelsProvider: vi.fn(),
    deleteModelsProvider: vi.fn(),
    zcodeProxyInfo: vi.fn(),
  }
})

vi.mock('@/services/omp/session-registry', () => ({
  refreshAllSessionModels: vi.fn().mockResolvedValue(undefined),
}))

vi.mock('@/views/settings/components/ProviderLoginDialog.vue', () => ({
  default: defineComponent({
    props: { modelValue: { type: Boolean, default: false } },
    emits: ['update:modelValue', 'authenticated'],
    setup: () => () => null,
  }),
}))

const Empty = defineComponent({ render: () => null })

async function flushAsync(): Promise<void> {
  await flushPromises()
  await new Promise((resolve) => setTimeout(resolve, 0))
  await flushPromises()
}

async function mountPanel(): Promise<{ wrapper: VueWrapper; router: Router }> {
  vi.mocked(commands.readModelsConfig).mockResolvedValue({ path: 'C:\\models.yml', providers: [] })
  vi.mocked(commands.listOmpModels).mockResolvedValue(CATALOG)
  vi.mocked(commands.lookupModelMetadata).mockResolvedValue({ fetched: true, savedAt: 0, models: [] })
  vi.mocked(commands.openrouterCatalogStatus).mockResolvedValue({
    fetched: true,
    savedAt: Date.now(),
    count: 459,
    stale: false,
  })

  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/settings', name: 'Settings', component: ModelsPanel },
      { path: '/workbench', name: 'Workbench', component: Empty },
    ],
  })
  await router.push('/settings')
  await router.isReady()

  const wrapper = mount(defineComponent({ render: () => h(RouterView) }), {
    global: { plugins: [router, i18n, ElementPlus, createPinia()] },
    attachTo: document.body,
  })
  await flushAsync()
  return { wrapper, router }
}

beforeEach(() => {
  localStorage.clear()
  vi.mocked(commands.readModelsConfig).mockReset()
  vi.mocked(commands.listOmpModels).mockReset()
})

describe('模型管理 · 默认思考强度', () => {
  it('内置目录行只对支持思考的模型给出下拉', async () => {
    const { wrapper } = await mountPanel()
    // 目录快照按 provider 分组，面板挂载即选中第一家
    const rows = wrapper.findAll('.model-table .el-table__row')
    expect(rows.length).toBeGreaterThan(0)
    // 两个模型里只有 claude-sonnet-4 支持思考 → 只有一个下拉
    expect(wrapper.findAll('.catalog-thinking-select')).toHaveLength(1)
  })

  it('设置后写进 modelProfiles[provider/modelId]，且是持久化字段', async () => {
    await mountPanel()
    const store = useOmpSettingsStore()
    // 目录快照会为每个模型预置档案（上下文/能力元数据），但**不含**思考默认档
    expect(store.modelProfiles['anthropic/claude-sonnet-4']).toBeDefined()
    expect(store.modelProfiles['anthropic/claude-sonnet-4']?.thinkingLevel).toBeUndefined()

    store.setModelProfile('anthropic/claude-sonnet-4', { modelId: 'claude-sonnet-4', thinkingLevel: 'high' })
    expect(store.modelProfiles['anthropic/claude-sonnet-4']?.thinkingLevel).toBe('high')
    // 档案是持久化状态的一部分（不只是一次性内存态）
    expect(JSON.stringify(store.$state)).toContain('"thinkingLevel":"high"')
  })

  it('清空档位时写 undefined（回到「跟随 omp」），其它字段不被覆盖', async () => {
    const store = useOmpSettingsStore()
    store.setModelProfile('anthropic/claude-sonnet-4', { modelId: 'claude-sonnet-4', thinkingLevel: 'high' })
    store.setModelProfile('anthropic/claude-sonnet-4', { thinkingLevel: undefined })

    const profile = store.modelProfiles['anthropic/claude-sonnet-4']
    expect(profile?.thinkingLevel).toBeUndefined()
    // modelId 保留：不是整条覆盖
    expect(profile?.modelId).toBe('claude-sonnet-4')
    // 序列化时该键被丢掉（JSON.stringify 忽略 undefined）
    expect(JSON.stringify(profile)).not.toContain('thinkingLevel')
  })

  /**
   * 回归：`applyModelCatalog` 是**整条重建**档案（它要按新目录刷新上下文/能力元数据）。
   * 漏带 `thinkingLevel` 时，每次目录刷新（TTL 到期 / 换工作区 / 落盘后标脏）
   * 都会把用户设的默认思考强度静默清掉——用户视角是「设了，过一会儿自己没了」。
   */
  it('目录刷新不吞掉已配置的默认思考强度', async () => {
    const store = useOmpSettingsStore()
    store.setModelProfile('anthropic/claude-sonnet-4', { modelId: 'claude-sonnet-4', thinkingLevel: 'high' })
    // 模拟目录重拉：同样的模型，元数据被刷新
    store.applyModelCatalog(CATALOG.map((model) => ({ ...model })), '/tmp/ws')

    expect(store.modelProfiles['anthropic/claude-sonnet-4']?.thinkingLevel).toBe('high')
    // 目录侧元数据照常更新（不是整条不动）
    expect(store.modelProfiles['anthropic/claude-sonnet-4']?.contextWindow).toBe(200_000)
  })
})
