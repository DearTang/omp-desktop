/**
 * 模型管理的两处「选不动的模型」问题：
 *
 * 1. **拉取候选可搜索**：部分供应商 `GET /models` 返回上百个条目，对话框原本只能
 *    一条条勾。加搜索后：过滤按 id 子串、「全选」只作用于可见项、跨过滤保留已勾选，
 *    否则「搜下一个词就得重勾一遍」在百条量级下依然不可用。
 * 2. **列表与 omp 实际供给一致**：models.yml 的自定义模型是按 provider+id **合并**进
 *    omp 内置目录的（同名替换、其余保留），所以自定义供应商 id 与内置目录撞名时，
 *    目录里没写进列表的模型在会话选择器里照样可选。面板原先把整组目录条目藏掉了，
 *    于是出现「列表 2 个、会话十多个」的错觉。现在要把这些模型如实列出来。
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
import { refreshAllSessionModels } from '@/services/omp/session-registry'
import type { OmpCatalogModel, OmpCustomProvider } from '@/api/omp/types'

/** 用例超时提前失败时残留的组件会继续跑异步 load 并污染后续用例 */
enableAutoUnmount(afterEach)

vi.mock('@/api/omp/commands', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/api/omp/commands')>()
  return {
    ...actual,
    readModelsConfig: vi.fn(),
    listOmpModels: vi.fn(),
    listProviderModels: vi.fn(),
    saveModelsProvider: vi.fn(),
    lookupModelMetadata: vi.fn(),
    openrouterCatalogStatus: vi.fn(),
  }
})

vi.mock('@/services/omp/session-registry', () => ({
  refreshAllSessionModels: vi.fn(),
}))

vi.mock('@/views/settings/components/ProviderLoginDialog.vue', () => ({
  default: defineComponent({
    props: { modelValue: { type: Boolean, default: false } },
    emits: ['update:modelValue', 'authenticated'],
    setup: () => () => null,
  }),
}))

setupMyUII18n(i18n)

const t = (key: string, params?: Record<string, unknown>) => i18n.global.t(key, params as never)

/** 自定义供应商：只留一个模型（复刻「列表里只保留 2 个」的真实场景） */
function provider(): OmpCustomProvider {
  return {
    id: 'zhipu-coding-plan',
    alias: '智谱',
    baseUrl: 'https://open.bigmodel.cn/api/coding/paas/v4',
    apiKey: 'sk-test',
    api: 'openai-completions',
    authHeader: true,
    models: [
      {
        id: 'glm-5.3',
        alias: 'glm-5.3',
        name: 'GLM-5.3',
        contextWindow: 200_000,
        maxTokens: 0,
        reasoning: false,
        input: ['text'],
        supportsTools: true,
      },
    ],
  }
}

/** omp 目录：同 id 供应商下另有三个模型（其中两个不在列表里） */
const CATALOG: OmpCatalogModel[] = [
  {
    provider: 'zhipu-coding-plan',
    id: 'glm-5.3',
    selector: 'zhipu-coding-plan/glm-5.3',
    name: 'GLM-5.3',
    contextWindow: 200_000,
    maxTokens: 64_000,
    reasoning: true,
    input: ['text'],
  },
  {
    provider: 'zhipu-coding-plan',
    id: 'glm-4.6',
    selector: 'zhipu-coding-plan/glm-4.6',
    name: 'GLM-4.6',
    contextWindow: 131_072,
    maxTokens: 98_304,
    reasoning: true,
    input: ['text'],
  },
  {
    provider: 'zhipu-coding-plan',
    id: 'glm-4.5-air',
    selector: 'zhipu-coding-plan/glm-4.5-air',
    name: 'GLM-4.5 Air',
    contextWindow: 131_072,
    maxTokens: 32_768,
    reasoning: false,
    input: ['text'],
  },
]

async function flushAsync(): Promise<void> {
  await flushPromises()
  await new Promise((resolve) => setTimeout(resolve, 0))
  await flushPromises()
}

const Empty = defineComponent({ render: () => null })

async function mountPanel(): Promise<{ wrapper: VueWrapper; router: Router }> {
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

/** 详情区里可编辑的模型行（自定义分支） */
const modelRows = (wrapper: VueWrapper) => wrapper.findAll('.model-rows .model-row')

beforeEach(() => {
  localStorage.clear()
  vi.mocked(commands.readModelsConfig).mockReset()
  vi.mocked(commands.listOmpModels).mockReset()
  vi.mocked(commands.listProviderModels).mockReset()
  vi.mocked(commands.saveModelsProvider).mockReset()
  vi.mocked(commands.lookupModelMetadata).mockReset()
  vi.mocked(commands.openrouterCatalogStatus).mockReset()
  vi.mocked(refreshAllSessionModels).mockReset()

  vi.mocked(commands.readModelsConfig).mockResolvedValue({
    path: 'C:\\Users\\you\\.omp\\agent\\models.yml',
    providers: [provider()],
  })
  vi.mocked(commands.listOmpModels).mockResolvedValue(CATALOG)
  vi.mocked(commands.lookupModelMetadata).mockResolvedValue({ fetched: true, savedAt: 0, models: [] })
  vi.mocked(commands.openrouterCatalogStatus).mockResolvedValue({
    fetched: true,
    savedAt: Date.now(),
    count: 459,
    stale: false,
  })
})

describe('模型管理 · 拉取候选可搜索', () => {
  const PULLED = ['gpt-5', 'gpt-5-mini', 'o4-mini', 'claude-sonnet-4']

  beforeEach(() => {
    vi.mocked(commands.listProviderModels).mockResolvedValue({ ok: true, message: '', models: PULLED })
  })

  /**
   * 打开拉取对话框。按钮在**模型列表区头部**（与「添加模型 / 保存」同排），
   * 不再挂在详情头部——它是「对这张模型表动手」的操作。对话框 teleport 到 body，
   * 只能走 DOM 查询。
   */
  async function openPullDialog(wrapper: VueWrapper): Promise<void> {
    const button = wrapper
      .findAll('.model-head button')
      .find((item) => item.text().replace(/\s+/g, ' ').trim() === t('omp.pullModels'))
    expect(button).toBeTruthy()
    await button!.trigger('click')
    await flushAsync()
  }

  /** 当前可见候选的模型 id（按渲染顺序） */
  const visibleIds = (): string[] =>
    [...document.querySelectorAll<HTMLElement>('.pull-list .pull-item-id')].map((item) => item.textContent ?? '')

  const dialogText = (selector: string): string => document.querySelector(selector)?.textContent?.trim() ?? ''

  function search(keyword: string): void {
    const input = document.querySelector<HTMLInputElement>('.pull-search input')
    if (!input) throw new Error('未找到候选搜索框')
    input.value = keyword
    input.dispatchEvent(new Event('input', { bubbles: true }))
  }

  function toggleSelectAll(): void {
    const label = document.querySelector<HTMLElement>('.pull-toolbar .el-checkbox')
    if (!label) throw new Error('未找到全选复选框')
    // EP 的 change 由内部原生 input 派发：直接 click 标签容器不会触发
    const input = label.querySelector<HTMLInputElement>('input[type="checkbox"]')
    if (input) input.click()
    else label.click()
  }

  /** 原生 el-checkbox 的半选态落在内部 input 的 indeterminate 属性上（EP 不写类名） */
  const isIndeterminate = (): boolean =>
    document.querySelector<HTMLInputElement>('.pull-toolbar .el-checkbox input')?.indeterminate ?? false

  /** 底部「导入所选（n）」按钮的文案 —— 用它断言已勾选数量（跨过滤累计） */
  /** 只取打开态的 MyDialog 页脚：关闭后内容仍挂载（destroyOnClose=false），会读到别的弹窗 */
  const importText = (): string => {
    const dialogs = [...document.querySelectorAll<HTMLElement>('.my-dialog')].filter(
      (node) => node.getAttribute('data-state') === 'open',
    )
    const dialog = dialogs.at(-1)
    const buttons = [...(dialog?.querySelectorAll<HTMLElement>('.my-dialog__footer button') ?? [])]
    return buttons.at(-1)?.textContent?.replace(/\s+/g, ' ').trim() ?? ''
  }

  async function commitImport(): Promise<void> {
    // 只取打开态弹窗的页脚：MyDialog 关闭后内容仍挂载，全局取最后一个会点到别的弹窗
    const dialog = [...document.querySelectorAll<HTMLElement>('.my-dialog')]
      .filter((node) => node.getAttribute('data-state') === 'open')
      .at(-1)
    const buttons = [...(dialog?.querySelectorAll<HTMLElement>('.my-dialog__footer button') ?? [])]
    buttons.at(-1)!.click()
    await flushAsync()
  }

  it('获取列表只打开候选弹窗，默认不勾选且取消不写入模型', async () => {
    const { wrapper } = await mountPanel()
    await openPullDialog(wrapper)

    expect(visibleIds()).toEqual(PULLED)
    expect([...document.querySelectorAll<HTMLInputElement>('.pull-list input[type="checkbox"]')].every((input) => !input.checked)).toBe(true)
    expect(importText()).toBe(t('omp.pullImportSelected', { n: 0 }))
    expect(modelRows(wrapper).map((row) => row.get('input').element.value)).toEqual(['glm-5.3'])

    const dialog = [...document.querySelectorAll<HTMLElement>('.my-dialog')]
      .filter((node) => node.getAttribute('data-state') === 'open')
      .at(-1)
    const cancel = [...(dialog?.querySelectorAll<HTMLElement>('.my-dialog__footer button') ?? [])].at(-2)
    expect(cancel).toBeTruthy()
    cancel!.click()
    await flushAsync()

    expect(modelRows(wrapper).map((row) => row.get('input').element.value)).toEqual(['glm-5.3'])
    expect(commands.saveModelsProvider).not.toHaveBeenCalled()
  })

  it('候选排除已导入模型，只导入用户勾选的新模型', async () => {
    vi.mocked(commands.listProviderModels).mockResolvedValue({
      ok: true,
      message: '',
      models: ['glm-5.3', ...PULLED],
    })
    const { wrapper } = await mountPanel()
    await openPullDialog(wrapper)

    expect(visibleIds()).toEqual(PULLED)
    expect(modelRows(wrapper).map((row) => row.get('input').element.value)).toEqual(['glm-5.3'])

    toggleCandidate('o4-mini')
    await flushAsync()
    await commitImport()

    expect(modelRows(wrapper).map((row) => row.get('input').element.value)).toEqual(['glm-5.3', 'o4-mini'])
    expect(commands.saveModelsProvider).not.toHaveBeenCalled()
  })

  it('按 id 子串过滤候选，并给出「显示 n / 共 m」', async () => {
    const { wrapper } = await mountPanel()
    await openPullDialog(wrapper)

    expect(visibleIds()).toEqual(PULLED)

    search('gpt')
    await flushAsync()

    expect(visibleIds()).toEqual(['gpt-5', 'gpt-5-mini'])
    expect(dialogText('.pull-count')).toBe(t('omp.pullFilteredCount', { shown: 2, total: 4 }))
  })

  /** 勾选/取消列表里的单个候选（复选框组） */
  function toggleCandidate(id: string): void {
    const item = [...document.querySelectorAll<HTMLElement>('.pull-list .el-checkbox')].find((node) =>
      node.textContent?.includes(id),
    )
    // EP 的 change 由内部原生 input 派发：直接 click 标签容器不会触发
    const input = item?.querySelector<HTMLInputElement>('input[type="checkbox"]')
    if (input) input.click()
    else item?.click()
  }

  it('「全选」只作用于可见项，且跨过滤保留已勾选的模型', async () => {
    const { wrapper } = await mountPanel()
    await openPullDialog(wrapper)

    // 搜 gpt → 全选可见的两条
    search('gpt')
    await flushAsync()
    toggleSelectAll()
    await flushAsync()
    expect(importText()).toBe(t('omp.pullImportSelected', { n: 2 }))

    // 换成搜 o4：可见的一条还没勾，全选态回到未选；勾上后累计三条而不是重置成一条
    search('o4')
    await flushAsync()
    expect(isIndeterminate()).toBe(false)
    toggleSelectAll()
    await flushAsync()
    expect(importText()).toBe(t('omp.pullImportSelected', { n: 3 }))

    // 取消勾选可见项，不影响被过滤掉的 gpt 两条
    toggleSelectAll()
    await flushAsync()
    expect(importText()).toBe(t('omp.pullImportSelected', { n: 2 }))

    // 确认导入：只剩两条 gpt 被勾着，o4 在上一步被摘掉且没有混进来
    await commitImport()
    const ids = modelRows(wrapper).map((row) => row.get('input').element.value)
    expect(ids).toEqual(['glm-5.3', 'gpt-5', 'gpt-5-mini'])
  })

  it('可见项只勾了一部分时全选呈半选态，再点一次补齐这一批', async () => {
    const { wrapper } = await mountPanel()
    await openPullDialog(wrapper)

    search('gpt')
    await flushAsync()
    toggleSelectAll()
    await flushAsync()
    expect(isIndeterminate()).toBe(false)

    toggleCandidate('gpt-5-mini')
    await flushAsync()
    expect(importText()).toBe(t('omp.pullImportSelected', { n: 1 }))
    expect(isIndeterminate()).toBe(true)

    toggleSelectAll()
    await flushAsync()
    expect(isIndeterminate()).toBe(false)
    expect(importText()).toBe(t('omp.pullImportSelected', { n: 2 }))
  })

  it('没有匹配项时给出空态而不是空白列表', async () => {
    const { wrapper } = await mountPanel()
    await openPullDialog(wrapper)

    search('不存在的模型')
    await flushAsync()

    expect(visibleIds()).toEqual([])
    expect(dialogText('.pull-empty')).toBe(t('omp.pullNoMatch'))
  })
})

describe('模型管理 · 同名目录的额外模型如实计数', () => {
  it('卡片计数按 omp 实际供给（列表 1 + 目录另有 2），不再铺开提示区', async () => {
    const { wrapper } = await mountPanel()

    // 列表只有一行（用户刻意保留的 glm-5.3），目录另有 glm-4.6 / glm-4.5-air
    expect(modelRows(wrapper)).toHaveLength(1)

    // 提示区已按用户要求删除：不再出现「目录还提供 N 个模型」等说明
    expect(wrapper.find('.model-extras').exists()).toBe(false)

    // 卡片计数 = 列表 1 + 目录另有 2
    expect(wrapper.get('.provider-card .pc-count').text()).toBe('3')
    expect(wrapper.get('.provider-card .pc-count').attributes('title')).toBe(
      t('omp.providerCountHint', { custom: 1, builtin: 2 }),
    )
  })
})
