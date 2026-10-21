/**
 * 智谱「调用通道」下拉的实际渲染与切换验证。
 *
 * 回归现场：这条链路此前只有二态勾选框（开 = 同 host 的 /api/anthropic），
 * 用户想在界面上切到 ZCode 套餐通道（ultra 路径）没有任何入口，只能手改
 * models.yml 的 baseUrl。现在改为三态下拉，必须真的能渲染出来、且选择后
 * 草稿的 baseUrl/api 随之变化。
 *
 * 挂载走 omp-models-panel-dirty.test.ts 的同一套模式：mock 掉命令层与会话
 * 注册表（不 mock 的话 DEV 环境会落进 mock.ts 的 27KB 假数据调度器，初始
 * 选中态不可控），router 用内存路由——onBeforeRouteLeave 需要注册环境。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createMemoryHistory, createRouter, RouterView } from 'vue-router'
import { enableAutoUnmount, flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { defineComponent, h } from 'vue'
import { createPinia } from 'pinia'
import ElementPlus, { ElOption, ElSelect } from 'element-plus'
import { i18n } from '@/languages'
import { setupMyUII18n } from 'myui'
import ModelsPanel from '@/views/settings/components/ModelsPanel.vue'
import * as commands from '@/api/omp/commands'
import { refreshAllSessionModels } from '@/services/omp/session-registry'
import {
  applyZcodeChannel,
  canonicalizePlanForSave,
  isProxyPlanBaseUrl,
  isZcodePlanChannel,
  planProxyBaseUrl,
  zhipuChannelOf,
} from '@/config/ompProviders'
import type { OmpCustomProvider } from '@/api/omp/types'

/** 用例超时提前失败时残留的组件会继续跑异步 load 并污染后续用例 */
enableAutoUnmount(afterEach)

vi.mock('@/api/omp/commands', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/api/omp/commands')>()
  return {
    ...actual,
    readModelsConfig: vi.fn(),
    listOmpModels: vi.fn(),
    openrouterCatalogStatus: vi.fn(),
  }
})
vi.mock('@/services/omp/session-registry', () => ({
  refreshAllSessionModels: vi.fn(),
}))

setupMyUII18n(i18n)

/** 智谱 Coding Plan 供应商：面板挂载即自动选中，通道下拉应直接可见且判为「标准端点」 */
function zhipuProvider(): OmpCustomProvider {
  return {
    id: 'zhipu-coding-plan',
    alias: '智谱',
    baseUrl: 'https://open.bigmodel.cn/api/coding/paas/v4',
    apiKey: '',
    api: 'openai-completions',
    authHeader: true,
    models: [
      { id: 'glm-5.3', alias: 'glm-5.3', name: 'GLM-5.3', contextWindow: 1_310_720, maxTokens: 131_072, reasoning: true, input: ['text'], supportsTools: true },
    ],
  }
}

async function flushAsync(): Promise<void> {
  await flushPromises()
  await new Promise((resolve) => setTimeout(resolve, 0))
  await flushPromises()
}

async function mountPanel(): Promise<VueWrapper> {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/settings', name: 'Settings', component: ModelsPanel },
      { path: '/workbench', name: 'Workbench', component: defineComponent({ render: () => null }) },
    ],
  })
  await router.push('/settings')
  await router.isReady()

  const wrapper = mount(defineComponent({ render: () => h(RouterView) }), {
    global: { plugins: [router, i18n, ElementPlus, createPinia()] },
    attachTo: document.body,
  })
  await flushAsync()
  return wrapper
}

/** 详情表单里的「接口地址」输入框（v-model="draft.baseUrl"） */
function baseUrlInput(wrapper: VueWrapper) {
  const input = wrapper.find<HTMLInputElement>(`input[aria-label="${i18n.global.t('omp.providerBaseUrl')}"]`)
  if (!input.exists()) throw new Error('未找到接口地址输入框')
  return input
}

/** 「调用通道」下拉：草稿是智谱系端点时才渲染，藏在 role=group 容器里 */
function channelSelect(wrapper: VueWrapper) {
  const group = wrapper.get(`div[role="group"][aria-label="${i18n.global.t('omp.zcodeChannelLabel')}"]`)
  return group.findComponent(ElSelect)
}

beforeEach(() => {
  localStorage.clear()
  vi.mocked(commands.readModelsConfig).mockReset()
  vi.mocked(commands.listOmpModels).mockReset()
  vi.mocked(commands.openrouterCatalogStatus).mockReset()
  vi.mocked(refreshAllSessionModels).mockReset()

  vi.mocked(commands.readModelsConfig).mockResolvedValue({
    path: 'C:\\Users\\you\\.omp\\agent\\models.yml',
    providers: [zhipuProvider()],
  })
  vi.mocked(commands.listOmpModels).mockResolvedValue([])
  vi.mocked(commands.openrouterCatalogStatus).mockResolvedValue({
    fetched: true,
    savedAt: Date.now(),
    count: 0,
    stale: false,
  })
})

describe('智谱调用通道下拉', () => {
  it('智谱供应商默认显示「标准端点」，下拉渲染出三态选项（词条与取值齐备）', async () => {
    const wrapper = await mountPanel()

    expect(baseUrlInput(wrapper).element.value).toBe('https://open.bigmodel.cn/api/coding/paas/v4')
    const select = channelSelect(wrapper)
    expect(select.props('modelValue')).toBe('standard')
    const options = select.findAllComponents(ElOption)
    expect(options.map((option) => option.props('value'))).toEqual(['standard', 'anthropic', 'plan'])
    expect(options.map((option) => option.props('label'))).toEqual([
      i18n.global.t('omp.zcodeChannelStandard'),
      i18n.global.t('omp.zcodeChannelAnthropic'),
      i18n.global.t('omp.zcodeChannelPlan'),
    ])
  })

  it('选择「Coding Plan（ZCode 方式）」后草稿换到 ultra 端点，协议随之变为 Anthropic Messages', async () => {
    const wrapper = await mountPanel()

    // el-select 在 happy-dom 里点不开 popper，从 v-model 的契约点（update:modelValue）下发，
    // 走的是真实链路：computed setter → applyZcodeChannel → 草稿就地改写 → 表单回显
    channelSelect(wrapper).vm.$emit('update:modelValue', 'plan')
    await flushAsync()

    expect(baseUrlInput(wrapper).element.value).toBe('https://zcode.z.ai/api/v1/ultra/anthropic')
    const apiLabel = i18n.global.t('omp.providerApi')
    expect(wrapper.get(`div[role="group"][aria-label="${apiLabel}"]`).findComponent(ElSelect).props('modelValue')).toBe('anthropic-messages')
    // 下拉回显跟着草稿走（get 从草稿重新推导）
    expect(channelSelect(wrapper).props('modelValue')).toBe('plan')
  })
})

describe('调用通道词条', () => {
  it('三态选项词条齐备（中英都有，且不是键名回显）', () => {
    for (const key of [
      'omp.zcodeChannelLabel',
      'omp.zcodeChannelStandard',
      'omp.zcodeChannelAnthropic',
      'omp.zcodeChannelPlan',
    ]) {
      for (const locale of ['zh-CN', 'en']) {
        // i18n.global.t 的重载不接受 locale 位置参数之外的对象形参，用 as 收窄
        const text = String(i18n.global.t(key, {}, { locale } as never))
        expect(text, `${key} @ ${locale}`).not.toBe(key)
        expect(text.length).toBeGreaterThan(0)
      }
    }
  })

  it('套餐通道选项文案点明 Coding Plan 与 ZCode 方式（用户靠它判断该选哪个）', () => {
    const zh = i18n.global.t('omp.zcodeChannelPlan', {}, { locale: 'zh-CN' })
    expect(zh).toContain('Coding Plan')
    expect(zh).toContain('ZCode')
    // 说明文案已按用户要求移除（zcodeChannelHint 不再存在，选项即全部信息）
  })
})

describe('本地转发器纯函数', () => {
  it('转发器 baseUrl 识别：loopback + /{id}/anthropic 才算', () => {
    expect(isProxyPlanBaseUrl('http://127.0.0.1:48770/zhipu-coding-plan/anthropic')).toBe(true)
    expect(isProxyPlanBaseUrl('http://localhost:48770/plan/anthropic/')).toBe(true)
    expect(isProxyPlanBaseUrl('https://zcode.z.ai/api/v1/ultra/anthropic')).toBe(false)
    expect(isProxyPlanBaseUrl('http://10.1.2.3:48770/plan/anthropic')).toBe(false)
    expect(isProxyPlanBaseUrl('http://127.0.0.1:48770/other')).toBe(false)
    expect(isProxyPlanBaseUrl('')).toBe(false)
  })

  it('isZcodePlanChannel 同时认远端 ultra 与本地转发器', () => {
    expect(isZcodePlanChannel({ baseUrl: 'https://zcode.z.ai/api/v1/ultra/anthropic' })).toBe(true)
    expect(isZcodePlanChannel({ baseUrl: 'http://127.0.0.1:48770/zhipu-coding-plan/anthropic' })).toBe(true)
    // loopback 但不是 /{id}/anthropic 形态的不算（别把任意本地服务判成套餐通道）
    expect(isZcodePlanChannel({ baseUrl: 'http://127.0.0.1:9200/anthropic' })).toBe(false)
  })

  it('planProxyBaseUrl：端口拼进 loopback，空 id 兜底 plan 段', () => {
    expect(planProxyBaseUrl({ port: 48770, token: 't' }, 'zhipu-coding-plan')).toBe(
      'http://127.0.0.1:48770/zhipu-coding-plan/anthropic',
    )
    expect(planProxyBaseUrl({ port: 48771, token: 't' }, '  ')).toBe('http://127.0.0.1:48771/plan/anthropic')
  })

  it('canonicalizePlanForSave：转发器可得 → 本地 URL + 令牌头；不可得 → 远端 ultra + 静态身份头', () => {
    const provider = zhipuProvider()
    applyZcodeChannel(provider, 'plan')
    canonicalizePlanForSave(provider, { port: 48770, token: 'tok-1' })
    expect(provider.baseUrl).toBe('http://127.0.0.1:48770/zhipu-coding-plan/anthropic')
    expect(provider.headers).toEqual({ 'x-zcode-proxy-token': 'tok-1' })
    expect(provider.authHeader).toBe(false)

    // 转发器信息拿不到但已是本地 URL：原样保留（端口漂移由 Rust 启动同步）
    canonicalizePlanForSave(provider, null)
    expect(provider.baseUrl).toBe('http://127.0.0.1:48770/zhipu-coding-plan/anthropic')
    expect(provider.headers).toEqual({ 'x-zcode-proxy-token': 'tok-1' })

    // 仍在远端 ultra 的草稿 + 转发器不可得：直连 fallback，补静态身份头
    const remote = zhipuProvider()
    applyZcodeChannel(remote, 'plan')
    canonicalizePlanForSave(remote, null)
    expect(remote.baseUrl).toBe('https://zcode.z.ai/api/v1/ultra/anthropic')
    expect(remote.headers?.['x-zcode-agent']).toBe('glm')

    // 非套餐通道不动任何字段
    const standard = zhipuProvider()
    canonicalizePlanForSave(standard, { port: 48770, token: 'tok-1' })
    expect(standard.baseUrl).toBe('https://open.bigmodel.cn/api/coding/paas/v4')
    expect(standard.headers).toBeUndefined()
  })

  it('从本地转发器切回标准端点：host 回官方域而不是 127.0.0.1', () => {
    const provider = zhipuProvider()
    applyZcodeChannel(provider, 'plan')
    canonicalizePlanForSave(provider, { port: 48770, token: 'tok-1' })
    expect(applyZcodeChannel(provider, 'standard')).toBe(true)
    expect(provider.baseUrl).toBe('https://open.bigmodel.cn/api/coding/paas/v4')
    expect(provider.api).toBe('openai-completions')
    expect(provider.headers).toBeUndefined()
    expect(zhipuChannelOf(provider)).toBe('standard')
  })
})
