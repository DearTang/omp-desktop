/**
 * 模型管理面板的「未保存改动」判定：
 * 1. **进面板不该弹确认**——草稿基准必须与草稿同时初始化。基准留空串时，
 *    面板一挂载就自判有未保存改动，而 onMounted 的 loadConfig 紧接着会调
 *    selectProvider 自动选中首个供应商，于是「点进模型页必弹有变更未保存」；
 * 2. **切到内置供应商后不能卡住脏状态**——那时草稿复位成空表单、基准却留空串，
 *    之后任何一次点击都弹确认，且点「保存」必然校验失败（空表单），脏状态再也回不去；
 * 3. 真改了内容仍要确认：点关闭（X / 遮罩 / ESC）留在原地、点不保存丢弃草稿继续；
 *    路由离开（onBeforeRouteLeave）走同一套确认。
 *
 * 按真实结构挂载：面板由路由记录渲染，onBeforeRouteLeave 才会如期注册。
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
import { useQuotaStore } from '@/stores/modules/quota'
import { useOmpSettingsStore } from '@/stores/modules/omp-settings'
import type { OmpCatalogModel, OmpCustomProvider } from '@/api/omp/types'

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
  runningSessionCount: vi.fn(() => 0),
}))

vi.mock('@/views/settings/components/ProviderLoginDialog.vue', async () => {
  const { defineComponent, h } = await import('vue')
  return {
    default: defineComponent({
      props: { modelValue: { type: Boolean, default: false } },
      emits: ['update:modelValue', 'authenticated'],
      setup(props, { emit }) {
        return () => props.modelValue
          ? h('div', [
            h('button', {
              class: 'stub-login-auth',
              onClick: () => emit('authenticated', { id: 'openai-codex', name: 'Codex', available: true, authenticated: true }),
            }, 'emit'),
            h('button', {
              class: 'stub-login-close',
              onClick: () => emit('update:modelValue', false),
            }, 'close'),
          ])
          : null
      },
    }),
  }
})

/** 确认框由用例决定用户动作（真实 MessageBox 在 happy-dom 里点不动） */
const { confirmActionMock, confirmMock } = vi.hoisted(() => ({
  confirmActionMock: vi.fn<(options: unknown) => Promise<'confirm' | 'cancel' | 'close'>>(),
  confirmMock: vi.fn<(options: unknown) => Promise<boolean>>(),
}))
vi.mock('@/components/MyUI', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/MyUI')>()
  return {
    ...actual,
    confirmDialogAction: (options: unknown) => confirmActionMock(options),
    confirmDialog: (options: unknown) => confirmMock(options),
  }
})

setupMyUII18n(i18n)

function provider(id: string, alias: string): OmpCustomProvider {
  return {
    id,
    alias,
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

async function mountPanel(): Promise<{ wrapper: VueWrapper; router: Router; pinia: ReturnType<typeof createPinia> }> {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/settings', name: 'Settings', component: ModelsPanel },
      { path: '/workbench', name: 'Workbench', component: Empty },
    ],
  })
  await router.push('/settings')
  await router.isReady()

  // 面板自带一个 pinia：用例要断言 store 状态时必须用**同一个**实例，
  // 否则 useQuotaStore() 会落到另一份（或上一轮用例残留的）store 上，断言看着像业务出错
  const pinia = createPinia()
  const wrapper = mount(defineComponent({ render: () => h(RouterView) }), {
    global: { plugins: [router, i18n, ElementPlus, pinia] },
    attachTo: document.body,
  })
  await flushAsync()
  return { wrapper, router, pinia }
}

/** 供应商卡片：前两张是自定义（models.yml），末张是内置目录 openai */
const cards = (wrapper: VueWrapper) => wrapper.findAll('.provider-card')

/** 详情表单里的「别名」输入框（id 字段在选中已有供应商时是 disabled，拿它做脏标记不方便） */
function aliasInput(wrapper: VueWrapper) {
  const placeholder = i18n.global.t('omp.providerAliasHint')
  const input = wrapper.findAll('input').find((item) => item.attributes('placeholder') === placeholder)
  if (!input) throw new Error('未找到别名输入框')
  return input
}

beforeEach(() => {
  localStorage.clear()
  vi.mocked(commands.readModelsConfig).mockReset()
  vi.mocked(commands.listOmpModels).mockReset()
  vi.mocked(commands.openrouterCatalogStatus).mockReset()
  vi.mocked(refreshAllSessionModels).mockReset()
  confirmActionMock.mockReset()
  confirmMock.mockReset()

  vi.mocked(commands.readModelsConfig).mockResolvedValue({
    path: 'C:\\Users\\you\\.omp\\agent\\models.yml',
    providers: [provider('wu-gateway', 'wu 网关'), provider('zhipu-coding-plan', '智谱')],
  })
  vi.mocked(commands.listOmpModels).mockResolvedValue(CATALOG)
  vi.mocked(commands.openrouterCatalogStatus).mockResolvedValue({
    fetched: true,
    savedAt: Date.now(),
    count: 459,
    stale: false,
  })
})

describe('模型管理面板 · 未保存改动判定', () => {
  it('进面板不弹「有变更未保存」（挂载即选中首个供应商也只静默载入）', async () => {
    const { wrapper } = await mountPanel()

    // 已按清单选中首个供应商，详情表单就绪
    expect(cards(wrapper)).toHaveLength(3)
    expect(aliasInput(wrapper).element.value).toBe('wu 网关')
    expect(confirmActionMock).not.toHaveBeenCalled()
  })

  it('顶部保留六个配置操作（配额查询作用于当前选中供应商，压缩阈值作用于全部模型），且不暴露目录手动刷新入口', async () => {
    const { wrapper } = await mountPanel()
    const labels = wrapper.findAll('.panel-toolbar button').map((button) => button.text().replace(/\s+/g, ' ').trim())

    expect(labels).toEqual([
      i18n.global.t('omp.importModelsTitle'),
      i18n.global.t('omp.modelExport'),
      i18n.global.t('omp.settingsLogin'),
      i18n.global.t('omp.quotaQuery'),
      i18n.global.t('omp.compactManage'),
      i18n.global.t('omp.providerAdd'),
    ])
    expect(wrapper.get('.panel-toolbar').text()).not.toContain(i18n.global.t('omp.fetchOmpModels'))
    expect(wrapper.get('.panel-toolbar').text()).not.toContain(i18n.global.t('omp.catalogFetch'))
  })

  it('供应商必填字段有星号，别名和 API Key 保持可选且提示进入 placeholder', async () => {
    const { wrapper } = await mountPanel()
    const form = wrapper.get('.connection-section .detail-form')

    expect(form.findAll('.field-required')).toHaveLength(3)
    expect(form.findAll('.field-optional')).toHaveLength(2)
    for (const key of ['omp.providerId', 'omp.providerApi', 'omp.providerBaseUrl']) {
      expect(form.get(`[aria-label="${i18n.global.t(key)}"]`).attributes('aria-required')).toBe('true')
    }
    expect(form.get(`input[placeholder="${i18n.global.t('omp.providerAliasHint')}"]`).attributes('required')).toBeUndefined()
    expect(form.get(`input[placeholder="${i18n.global.t('omp.providerApiKeyHint')}"]`).attributes('required')).toBeUndefined()
    expect(form.findAll('.field-hint')).toHaveLength(0)
    expect(wrapper.get('.connection-heading').text()).toContain(i18n.global.t('omp.providerConnectionHint'))
  })

  it('切到内置供应商再切回自定义：不会卡在脏状态反复弹确认', async () => {
    const { wrapper } = await mountPanel()

    await cards(wrapper)[2]!.trigger('click')
    await flushAsync()
    await cards(wrapper)[0]!.trigger('click')
    await flushAsync()

    expect(confirmActionMock).not.toHaveBeenCalled()
    expect(aliasInput(wrapper).element.value).toBe('wu 网关')
  })

  it('改了内容再切换：弹确认，用户点关闭（X / 遮罩 / ESC）留在原地且草稿不丢', async () => {
    confirmActionMock.mockResolvedValue('close')
    const { wrapper } = await mountPanel()

    await aliasInput(wrapper).setValue('改过的别名')
    await cards(wrapper)[1]!.trigger('click')
    await flushAsync()

    expect(confirmActionMock).toHaveBeenCalledTimes(1)
    expect(confirmActionMock.mock.calls[0]?.[0]).toMatchObject({
      title: i18n.global.t('omp.unsavedTitle'),
    })
    // 留在原地：没切到第二个供应商，草稿保留
    expect(aliasInput(wrapper).element.value).toBe('改过的别名')
  })

  it('改了内容再切换：点不保存丢弃草稿并继续切换', async () => {
    confirmActionMock.mockResolvedValue('cancel')
    const { wrapper } = await mountPanel()

    await aliasInput(wrapper).setValue('改过的别名')
    await cards(wrapper)[1]!.trigger('click')
    await flushAsync()

    expect(confirmActionMock).toHaveBeenCalledTimes(1)
    // 已切到第二个供应商，草稿换成它的内容（未保存的编辑被丢弃）
    expect(aliasInput(wrapper).element.value).toBe('智谱')
  })

  it('订阅登录按钮打开子模块；登录成功刷新目录与会话且不丢当前草稿', async () => {
    const { wrapper } = await mountPanel()
    await aliasInput(wrapper).setValue('正在编辑的供应商')

    const loginButton = wrapper.findAll('button').find((button) => button.text() === '订阅登录')
    expect(loginButton).toBeTruthy()
    await loginButton!.trigger('click')
    expect(wrapper.find('.stub-login-auth').exists()).toBe(true)

    await wrapper.find('.stub-login-auth').trigger('click')
    await flushAsync()

    expect(commands.listOmpModels).toHaveBeenCalledTimes(2)
    expect(refreshAllSessionModels).toHaveBeenCalledTimes(1)
    expect(aliasInput(wrapper).element.value).toBe('正在编辑的供应商')
    expect(confirmActionMock).not.toHaveBeenCalled()

    await wrapper.find('.stub-login-close').trigger('click')
    expect(wrapper.find('.stub-login-auth').exists()).toBe(false)
  })

  it('路由守卫：无改动直接离开不弹确认；有改动则先确认', async () => {
    const { wrapper, router } = await mountPanel()

    await router.push('/workbench')
    await flushAsync()
    expect(confirmActionMock).not.toHaveBeenCalled()
    expect(router.currentRoute.value.path).toBe('/workbench')

    // 回到模型页改点东西再离开
    await router.push('/settings')
    await flushAsync()
    await aliasInput(wrapper).setValue('改过的别名')
    confirmActionMock.mockResolvedValue('close')
    await router.push('/workbench')
    await flushAsync()

    expect(confirmActionMock).toHaveBeenCalledTimes(1)
    // 关掉确认框 = 留在设置页
    expect(router.currentRoute.value.path).toBe('/settings')
  })
})

/**
 * 给某个供应商开一条启用的配额源。
 * 必须传组件实际用的那个 pinia：面板挂载时自带一份，另起一份的话
 * 组件读到的 sources 永远是空的，星星与量杯会一直置灰。
 */
function enableQuotaFor(pinia: ReturnType<typeof createPinia>, providerIds: string[]): void {
  useQuotaStore(pinia).sources = providerIds.map((providerId) => ({
    providerId,
    providerName: providerId,
    enabled: true,
    preset: 'generic-http',
    international: false,
    credential: 'providerKey',
    customCredential: '',
    baseUrl: '',
    extractor: '',
    request: {
      method: 'GET',
      url: '',
      headers: {},
      authHeader: 'bearer',
      body: '',
      timeoutSec: 10,
      planName: [],
      accountLabel: [],
      metrics: [],
    },
    extraVars: {},
  }))
}

/**
 * 默认配额供应商：模型管理左栏每张供应商卡片上的星标。
 * 只有已开启配额查询的供应商可点亮——没开配额的设了也不会出现在球/面板里。
 */
describe('模型管理面板 · 默认供应商星标', () => {
  /** 卡片上的星标按钮（按卡片顺序） */
  const stars = (wrapper: VueWrapper) => wrapper.findAll('.provider-card .pc-action.primary')

  it('未开启配额的供应商星标置灰且点击只提示，不写入默认值', async () => {
    const { wrapper, pinia } = await mountPanel()
    const settings = useOmpSettingsStore(pinia)

    const star = stars(wrapper)[0]!
    expect(star.attributes('aria-disabled')).toBe('true')

    await star.trigger('click')
    await flushAsync()

    expect(settings.defaultQuotaProvider).toBe('')
  })

  it('只有一家开了配额时它就是默认（回退规则），星标默认点亮', async () => {
    const { wrapper, pinia } = await mountPanel()
    enableQuotaFor(pinia, ['wu-gateway'])
    await flushAsync()

    // 未显式指定，但「第一个启用的源」就是生效中的默认，星标如实反映
    expect(stars(wrapper)[0]!.attributes('aria-disabled')).toBe('false')
    expect(stars(wrapper)[0]!.attributes('aria-current')).toBe('true')
    // 其余没开配额的仍是灰的
    expect(stars(wrapper)[1]!.attributes('aria-disabled')).toBe('true')
    expect(stars(wrapper)[2]!.attributes('aria-disabled')).toBe('true')
  })

  it('点亮另一家会顶掉前一家（默认只有一个）', async () => {
    const { wrapper, pinia } = await mountPanel()
    const settings = useOmpSettingsStore(pinia)
    enableQuotaFor(pinia, ['wu-gateway', 'zhipu-coding-plan'])
    await flushAsync()

    // 回退规则下第一个启用源是默认
    expect(stars(wrapper)[0]!.attributes('aria-current')).toBe('true')

    await stars(wrapper)[1]!.trigger('click')
    await flushAsync()

    expect(settings.defaultQuotaProvider).toBe('zhipu-coding-plan')
    expect(stars(wrapper)[0]!.attributes('aria-current')).toBeUndefined()
    expect(stars(wrapper)[1]!.attributes('aria-current')).toBe('true')
  })

  it('关掉默认那家的配额后，默认回落到仍启用的另一家', async () => {
    const { wrapper, pinia } = await mountPanel()
    const settings = useOmpSettingsStore(pinia)
    enableQuotaFor(pinia, ['wu-gateway', 'zhipu-coding-plan'])
    await flushAsync()
    await stars(wrapper)[1]!.trigger('click')
    await flushAsync()
    expect(settings.defaultQuotaProvider).toBe('zhipu-coding-plan')

    // 智谱被关掉配额（源仍在，只是 enabled=false）
    const quota = useQuotaStore(pinia)
    quota.sources = quota.sources.map((source) =>
      source.providerId === 'zhipu-coding-plan' ? { ...source, enabled: false } : source,
    )
    await flushAsync()

    // 显式值留着（重新开启即恢复），但生效默认已回落，星标跟着走
    expect(stars(wrapper)[0]!.attributes('aria-current')).toBe('true')
    expect(stars(wrapper)[1]!.attributes('aria-current')).toBeUndefined()
    expect(stars(wrapper)[1]!.attributes('aria-disabled')).toBe('true')
  })
})

/**
 * 供应商卡片右侧图标区：
 * 上排只有默认供应商星标，下排是量杯（用量查询）+ 启用开关 + 删除，全靠右。
 */
describe('模型管理面板 · 卡片图标区', () => {
  /** 量杯按钮（按卡片顺序） */
  const cups = (wrapper: VueWrapper) => wrapper.findAll('.provider-card .pc-action.quota')

  it('上排只有星标，下排是量杯 + 开关 + 删除', async () => {
    const { wrapper } = await mountPanel()

    // 上排容器里只有星标一枚（按卡片取第一张：三张卡片各有一个上排容器）
    const tops = wrapper.findAll('.provider-card .pc-actions-top')
    expect(tops).toHaveLength(3)
    expect(tops[0]!.findAll('.pc-action')).toHaveLength(1)
    expect(tops[0]!.find('.pc-action.primary').exists()).toBe(true)

    // 下排三枚，顺序固定：量杯 → 开关 → 删除
    const actions = tops[0]!.element.parentElement!.querySelectorAll('.pc-actions .pc-action')
    expect(actions).toHaveLength(3)
    expect(actions[0]!.classList.contains('quota')).toBe(true)
    expect(actions[1]!.classList.contains('power')).toBe(true)
    expect(actions[2]!.classList.contains('danger')).toBe(true)
  })

  it('量杯分两态：开启高亮、未开启置灰', async () => {
    const { wrapper, pinia } = await mountPanel()
    expect(cups(wrapper)[0]!.classes()).not.toContain('is-on')

    enableQuotaFor(pinia, ['wu-gateway'])
    await flushAsync()

    expect(cups(wrapper)[0]!.classes()).toContain('is-on')
    expect(cups(wrapper)[1]!.classes()).not.toContain('is-on')
  })

  it('点量杯打开的是这家供应商的配额管理对话框', async () => {
    const { wrapper } = await mountPanel()

    await cups(wrapper)[1]!.trigger('click')
    await flushAsync()

    // 对话框 Teleport 到 body，从 document 取标题；
    // 第二张卡片的供应商是「智谱」——打开的必须是它，不是当前选中的第一家
    // MyDialog 关闭后内容仍挂载（destroyOnClose=false）：必须只取打开态的那份，
    // 否则会读到先前用例残留的弹窗（DOM 顺序上排在后面）。
    const dialogs = [...document.body.querySelectorAll<HTMLElement>('.my-dialog')].filter(
      (node) => node.getAttribute('data-state') === 'open',
    )
    const dialog = dialogs.at(-1)!
    expect(dialog.textContent).toContain(i18n.global.t('omp.quotaDialogTitle', { name: '智谱' }))
  })

  it('「配额」文字徽标不再出现（改由量杯两态表达）', async () => {
    const { wrapper, pinia } = await mountPanel()
    enableQuotaFor(pinia, ['wu-gateway'])
    await flushAsync()

    expect(wrapper.find('.provider-card .quota-badge').exists()).toBe(false)
    expect(
      wrapper.findAll('.provider-card .pc-badge').some((badge) => badge.text().trim() === '配额'),
    ).toBe(false)
  })
})

/**
 * 删除是常显的破坏性按钮：两条路（自定义真删 / 内置本地隐藏）都必须先弹确认，
 * 否则「点一下就没了」。
 */
describe('模型管理面板 · 删除二次确认', () => {
  it('内置供应商移除前先确认；取消则卡片仍在列表里', async () => {
    const { wrapper, pinia } = await mountPanel()
    const settings = useOmpSettingsStore(pinia)

    // 末张是内置目录 openai
    const del = cards(wrapper)[2]!.find('.pc-action.danger')
    confirmMock.mockResolvedValue(false)
    await del.trigger('click')
    await flushAsync()

    expect(confirmMock).toHaveBeenCalledTimes(1)
    const options = confirmMock.mock.calls[0]![0] as { message: string }
    // 提示里说的是**展示名**（内置供应商走品牌名，与卡片、模型选择器一致）
    expect(options.message).toBe(
      i18n.global.t('omp.providerRemoveLocalConfirm', { name: 'OpenAI' }),
    )
    // 取消：没有被本地隐藏，卡片还在
    expect(settings.hiddenProviders).toHaveLength(0)
    expect(cards(wrapper)).toHaveLength(3)
  })

  it('内置供应商移除：确认后才本地隐藏', async () => {
    const { wrapper, pinia } = await mountPanel()
    const settings = useOmpSettingsStore(pinia)

    const del = cards(wrapper)[2]!.find('.pc-action.danger')
    confirmMock.mockResolvedValue(true)
    await del.trigger('click')
    await flushAsync()

    expect(settings.hiddenProviders).toHaveLength(1)
    expect(cards(wrapper)).toHaveLength(2)
  })

  it('删除按钮常显（不靠悬停才出现）', async () => {
    const { wrapper } = await mountPanel()
    const del = cards(wrapper)[0]!.find('.pc-action.danger')

    // 未悬停时可聚焦、可点：opacity 由样式表给出，这里只锁住模板上的类与语义
    expect(del.exists()).toBe(true)
    expect(del.attributes('aria-label')).toContain('wu 网关')
    expect(del.classes()).toContain('danger')
  })
})
