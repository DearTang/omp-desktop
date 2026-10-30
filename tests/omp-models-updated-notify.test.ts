/**
 * 模型配置更新后的「需重启会话」提醒链路：
 *
 * omp 子进程启动后不重读 models.yml（18.14.0 实测：热改文件后
 * get_available_models 不变、set_model 报 Model not found、无 reload 类 RPC），
 * 因此保存/删除供应商后如果有正在运行的会话，必须提醒用户重启会话才能用上
 * 新配置——否则用户切新模型只会看到报错，不知道该怎么办。
 *
 * 判定口径（runningSessionCount）的注册表侧用例见
 * omp-session-registry-refresh.test.ts；这里测面板的触发与不触发。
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
import { useOmpSettingsStore } from '@/stores/modules/omp-settings'
import type { OmpCatalogModel, OmpCustomProvider } from '@/api/omp/types'

/** 用例超时提前失败时残留的组件会继续跑异步 load 并污染后续用例 */
enableAutoUnmount(afterEach)

const { notifyMock, runningCountMock } = vi.hoisted(() => ({
  notifyMock: vi.fn<(options: Record<string, unknown>) => unknown>(),
  runningCountMock: vi.fn<() => number>(),
}))

vi.mock('@/api/omp/commands', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/api/omp/commands')>()
  return {
    ...actual,
    readModelsConfig: vi.fn(),
    listOmpModels: vi.fn(),
    openrouterCatalogStatus: vi.fn(),
    saveModelsProvider: vi.fn(),
  }
})

vi.mock('@/services/omp/session-registry', () => ({
  refreshAllSessionModels: vi.fn(),
  runningSessionCount: () => runningCountMock(),
}))

vi.mock('@/components/MyUI', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/MyUI')>()
  return {
    ...actual,
    notify: (options: Record<string, unknown>) => notifyMock(options),
  }
})

vi.mock('@/views/settings/components/ProviderLoginDialog.vue', () => ({
  default: defineComponent({ render: () => null }),
}))

setupMyUII18n(i18n)

function provider(id: string): OmpCustomProvider {
  return {
    id,
    alias: id,
    baseUrl: `https://${id}.example.com/v1`,
    apiKey: '',
    api: 'openai-completions',
    authHeader: false,
    models: [
      {
        id: 'glm-5.3-flash',
        alias: 'glm-5.3-flash',
        name: 'GLM',
        contextWindow: 200_000,
        maxTokens: 0,
        reasoning: false,
        input: ['text'],
        supportsTools: true,
      },
    ],
  }
}

const CATALOG: OmpCatalogModel[] = [
  {
    provider: 'openai',
    id: 'gpt-5',
    selector: 'openai/gpt-5',
    name: 'GPT-5',
    contextWindow: 400_000,
    maxTokens: 128_000,
    reasoning: true,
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

  const pinia = createPinia()
  const wrapper = mount(defineComponent({ render: () => h(RouterView) }), {
    global: { plugins: [router, i18n, ElementPlus, pinia] },
    attachTo: document.body,
  })
  await flushAsync()
  return { wrapper, router }
}

/** 详情表单里的「别名」输入框（改它让草稿变脏，解锁保存按钮的意义） */
function aliasInput(wrapper: VueWrapper) {
  const placeholder = i18n.global.t('omp.providerAliasHint')
  const input = wrapper.findAll('input').find((item) => item.attributes('placeholder') === placeholder)
  if (!input) throw new Error('未找到别名输入框')
  return input
}

/** 详情区模型表头的保存按钮（模型行编辑对话框里还有一个同名按钮，按区域取） */
function saveButton(wrapper: VueWrapper) {
  const button = wrapper
    .findAll('.model-head button')
    .find((item) => item.text().includes(i18n.global.t('common.save')))
  if (!button) throw new Error('未找到保存按钮')
  return button
}

/** 改别名 → 点保存，走完 saveProvider 的完整成功路径 */
async function saveEditedProvider(wrapper: VueWrapper): Promise<void> {
  await aliasInput(wrapper).setValue('renamed-alias')
  await saveButton(wrapper).trigger('click')
  await flushAsync()
}

beforeEach(() => {
  localStorage.clear()
  notifyMock.mockReset()
  runningCountMock.mockReset()
  vi.mocked(commands.readModelsConfig).mockReset()
  vi.mocked(commands.listOmpModels).mockReset()
  vi.mocked(commands.openrouterCatalogStatus).mockReset()
  vi.mocked(commands.saveModelsProvider).mockReset()
  vi.mocked(refreshAllSessionModels).mockReset()

  vi.mocked(commands.readModelsConfig).mockResolvedValue({
    path: 'C:\\Users\\you\\.omp\\agent\\models.yml',
    providers: [provider('wu-gateway')],
  })
  vi.mocked(commands.listOmpModels).mockResolvedValue(CATALOG)
  vi.mocked(commands.openrouterCatalogStatus).mockResolvedValue({
    fetched: true,
    savedAt: Date.now(),
    count: 459,
    stale: false,
  })
  vi.mocked(commands.saveModelsProvider).mockResolvedValue(undefined)
})

describe('模型配置更新 · 运行中会话提醒', () => {
  it('保存成功且存在运行中会话：弹常驻 warning 通知，正文带会话数', async () => {
    runningCountMock.mockReturnValue(2)
    const { wrapper } = await mountPanel()

    await saveEditedProvider(wrapper)

    expect(commands.saveModelsProvider).toHaveBeenCalled()
    expect(notifyMock).toHaveBeenCalledTimes(1)
    const options = notifyMock.mock.calls[0]![0]!
    expect(options.type).toBe('warning')
    expect(options.duration).toBe(0)
    expect(options.title).toBe(i18n.global.t('omp.modelsUpdatedNotifyTitle'))
    expect(options.message).toBe(i18n.global.t('omp.modelsUpdatedNotifyBody', { n: 2 }))
  })

  it('没有运行中会话：保存成功不弹提醒（新会话本来就读新配置）', async () => {
    runningCountMock.mockReturnValue(0)
    const { wrapper } = await mountPanel()

    await saveEditedProvider(wrapper)

    expect(commands.saveModelsProvider).toHaveBeenCalled()
    expect(notifyMock).not.toHaveBeenCalled()
  })

  it('保存失败：不弹提醒（用户先看到的是保存错误，重启指引只会添乱）', async () => {
    runningCountMock.mockReturnValue(1)
    vi.mocked(commands.saveModelsProvider).mockRejectedValue(new Error('disk full'))
    const { wrapper } = await mountPanel()

    await saveEditedProvider(wrapper)

    expect(notifyMock).not.toHaveBeenCalled()
  })
})
