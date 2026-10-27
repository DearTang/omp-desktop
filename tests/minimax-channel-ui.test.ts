/**
 * MiniMax「调用通道」下拉的实际渲染与切换验证。
 *
 * 回归现场：这条链路此前对 MiniMax 完全不存在——只能手改 models.yml 指向
 * `agent.minimax.cn/mavis/api/v1/llm` 再用 API Key 去撞（恒 401）。现在给
 * MiniMax 端点一个两态下拉，选 code 就走本地转发器借用客户端登录态。
 *
 * 挂载沿用 zcode-channel-ui.test.ts 同一套模式（mock 命令层与会话注册表），
 * 否则 DEV 环境会落进 mock.ts 的假数据调度器、初始选中态不可控。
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
import type { OmpCustomProvider } from '@/api/omp/types'

enableAutoUnmount(afterEach)

vi.mock('@/api/omp/commands', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/api/omp/commands')>()
  return {
    ...actual,
    readModelsConfig: vi.fn(),
    listOmpModels: vi.fn(),
    openrouterCatalogStatus: vi.fn(),
    zcodeProxyInfo: vi.fn(),
    saveModelsProvider: vi.fn(),
    minimaxCodeAuthStatus: vi.fn(),
    minimaxCodeLoginStart: vi.fn(),
    minimaxCodeLoginPoll: vi.fn(),
    openExternalUrl: vi.fn(),
  }
})
vi.mock('@/services/omp/session-registry', () => ({
  refreshAllSessionModels: vi.fn(),
}))

setupMyUII18n(i18n)

const t = (key: string, params?: Record<string, string>) => String(i18n.global.t(key, params ?? {}))

/** MiniMax 标准端点供应商：面板挂载即自动选中，通道下拉直接可见 */
function minimaxProvider(): OmpCustomProvider {
  return {
    id: 'minimax',
    alias: 'MiniMax',
    baseUrl: 'https://api.minimaxi.com/v1',
    apiKey: 'sk-test',
    api: 'openai-completions',
    authHeader: true,
    models: [
      { id: 'MiniMax-M3', alias: 'MiniMax-M3', name: 'MiniMax M3', contextWindow: 1_000_000, maxTokens: 128_000, reasoning: true, input: ['text'], supportsTools: true },
    ],
  }
}

async function flushAsync(): Promise<void> {
  // 面板挂载会触发多层 watch/异步加载：连续 flush 让微任务链全部落地，
  // 不用真实定时器猜时长。
  for (let round = 0; round < 4; round += 1) await flushPromises()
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

function baseUrlInput(wrapper: VueWrapper) {
  const input = wrapper.find<HTMLInputElement>(`input[aria-label="${t('omp.providerBaseUrl')}"]`)
  if (!input.exists()) throw new Error('未找到接口地址输入框')
  return input
}

/** 通道下拉：智谱与 MiniMax 共用同一个 aria-label，MiniMax 用例里只会渲染一个 */
function channelSelect(wrapper: VueWrapper) {
  const group = wrapper.get(`div[role="group"][aria-label="${t('omp.zcodeChannelLabel')}"]`)
  return group.findComponent(ElSelect)
}

/** 切到 MiniMax Code 通道（走下拉的 v-model 契约，与面板内同一链路） */
async function selectCodeChannel(wrapper: VueWrapper): Promise<void> {
  channelSelect(wrapper).vm.$emit('update:modelValue', 'code')
  await flushAsync()
}

/** 登录按钮：登录态行的主操作（首次登录 / 重新登录同一枚） */
function loginButton(wrapper: VueWrapper) {
  const label = [t('omp.minimaxLogin'), t('omp.minimaxLoginAgain')].find((text) =>
    wrapper.text().includes(text),
  )
  if (!label) throw new Error('未找到 MiniMax 登录按钮')
  const button = wrapper
    .findAll('button')
    .find((candidate) => candidate.text().includes(label))
  if (!button) throw new Error('未找到 MiniMax 登录按钮')
  return button
}

beforeEach(() => {
  localStorage.clear()
  vi.mocked(commands.readModelsConfig).mockReset()
  vi.mocked(commands.listOmpModels).mockReset()
  vi.mocked(commands.openrouterCatalogStatus).mockReset()
  vi.mocked(commands.minimaxCodeAuthStatus).mockReset()
  vi.mocked(commands.minimaxCodeLoginStart).mockReset()
  vi.mocked(commands.minimaxCodeLoginPoll).mockReset()
  vi.mocked(refreshAllSessionModels).mockReset()
  vi.mocked(commands.readModelsConfig).mockResolvedValue({
    path: 'C:\\Users\\you\\.omp\\agent\\models.yml',
    providers: [minimaxProvider()],
  })
  vi.mocked(commands.listOmpModels).mockResolvedValue([])
  vi.mocked(commands.openrouterCatalogStatus).mockResolvedValue({
    fetched: true,
    savedAt: Date.now(),
    count: 0,
    stale: false,
  })
  vi.mocked(commands.minimaxCodeAuthStatus).mockResolvedValue({ state: 'none', expiresAtMs: 0 })
})

describe('MiniMax 调用通道下拉', () => {
  it('默认显示「标准端点」，下拉渲染两态选项', async () => {
    const wrapper = await mountPanel()

    expect(baseUrlInput(wrapper).element.value).toBe('https://api.minimaxi.com/v1')
    const select = channelSelect(wrapper)
    expect(select.props('modelValue')).toBe('standard')
    const options = select.findAllComponents(ElOption)
    expect(options.map((option) => option.props('value'))).toEqual(['standard', 'code'])
    expect(options.map((option) => option.props('label'))).toEqual([
      t('omp.minimaxChannelStandard'),
      t('omp.minimaxChannelCode'),
    ])
  })

  it('选「MiniMax Code」后草稿切到客户端上游，协议变 Anthropic，Key 输入框隐藏', async () => {
    const wrapper = await mountPanel()

    // el-select 在 happy-dom 里点不开 popper，从 v-model 契约点下发，走真实链路：
    // computed setter → applyMinimaxChannel → 草稿就地改写 → 表单回显
    channelSelect(wrapper).vm.$emit('update:modelValue', 'code')
    await flushAsync()

    expect(baseUrlInput(wrapper).element.value).toBe('https://agent.minimax.cn/mavis/api/v1/llm')
    const apiLabel = t('omp.providerApi')
    expect(
      wrapper.get(`div[role="group"][aria-label="${apiLabel}"]`).findComponent(ElSelect).props('modelValue'),
    ).toBe('anthropic-messages')
    expect(channelSelect(wrapper).props('modelValue')).toBe('code')
    // 该通道鉴权借用客户端登录态：不留手填 Key 的入口
    expect(wrapper.find(`input[aria-label="${t('omp.providerApiKey')}"]`).exists()).toBe(false)
  })
})

describe('MiniMax Code 通道的登录态行', () => {
  // 登录轮询靠 setInterval 驱动，节奏用假定时器推进，不靠真实等待。
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('标准端点下不渲染登录入口', async () => {
    const wrapper = await mountPanel()

    expect(wrapper.find('.zai-auth-badge').exists()).toBe(false)
  })

  it('切到 code 通道后显示未登录徽标与登录按钮', async () => {
    const wrapper = await mountPanel()
    await selectCodeChannel(wrapper)

    const badge = wrapper.get('.zai-auth-badge')
    expect(badge.text()).toBe(t('omp.minimaxLoginNone'))
    expect(wrapper.text()).toContain(t('omp.minimaxLogin'))
  })

  it('Rust 报已登录时显示「已登录」与到期时间，不显示授权码', async () => {
    const expiresAtMs = Date.UTC(2027, 0, 2, 3, 4, 5)
    vi.mocked(commands.minimaxCodeAuthStatus).mockResolvedValue({ state: 'valid', expiresAtMs })
    const wrapper = await mountPanel()
    await selectCodeChannel(wrapper)

    const badge = wrapper.get('.zai-auth-badge')
    expect(badge.text()).toBe(t('omp.minimaxLoginValid'))
    expect(wrapper.get('.zai-auth-time').text()).toBe(new Date(expiresAtMs).toLocaleString())
    expect(wrapper.text()).not.toContain(t('omp.minimaxLoginUserCode', { code: '' }).trim())
  })

  it('登录过期时徽标提示需重新登录，按钮换回「重新登录」', async () => {
    vi.mocked(commands.minimaxCodeAuthStatus).mockResolvedValue({ state: 'expired', expiresAtMs: 0 })
    const wrapper = await mountPanel()
    await selectCodeChannel(wrapper)

    expect(wrapper.get('.zai-auth-badge').text()).toBe(t('omp.minimaxLoginExpired'))
    expect(wrapper.text()).toContain(t('omp.minimaxLoginAgain'))
  })

  it('点登录发起设备码授权：打开授权页并展示授权码', async () => {
    const wrapper = await mountPanel()
    await selectCodeChannel(wrapper)
    vi.mocked(commands.minimaxCodeLoginStart).mockResolvedValue({
      verificationUri: 'https://account.minimax.cn/activate?code=X',
      userCode: 'WXYZ-1234',
      pollIntervalMs: 3000,
    })
    vi.mocked(commands.minimaxCodeLoginPoll).mockResolvedValue({ status: 'pending' })

    await loginButton(wrapper).trigger('click')
    await flushAsync()

    // 供应商 id 一并传给 Rust：登录态按它的账号档案落库
    expect(commands.minimaxCodeLoginStart).toHaveBeenCalledWith('cn', 'minimax')
    expect(wrapper.get('.zai-auth-account').text()).toBe(
      t('omp.minimaxLoginUserCode', { code: 'WXYZ-1234' }),
    )
  })

  it('轮询到 done 后徽标转为已登录并撤下授权码', async () => {
    const wrapper = await mountPanel()
    await selectCodeChannel(wrapper)
    vi.mocked(commands.minimaxCodeLoginStart).mockResolvedValue({
      verificationUri: 'https://account.minimax.cn/activate?code=X',
      userCode: 'WXYZ-1234',
      pollIntervalMs: 2000,
    })
    vi.mocked(commands.minimaxCodeLoginPoll).mockResolvedValue({ status: 'pending' })

    await loginButton(wrapper).trigger('click')
    await flushAsync()
    expect(wrapper.find('.zai-auth-account').exists()).toBe(true)

    // 第二轮轮询授权完成：Rust 侧已落盘，状态查询返回 valid
    vi.mocked(commands.minimaxCodeLoginPoll).mockResolvedValue({ status: 'done' })
    vi.mocked(commands.minimaxCodeAuthStatus).mockResolvedValue({
      state: 'valid',
      expiresAtMs: Date.UTC(2027, 5, 6, 7, 8, 9),
    })
    await flushAsync()
    await vi.advanceTimersByTimeAsync(2500)
    await flushAsync()

    expect(wrapper.get('.zai-auth-badge').text()).toBe(t('omp.minimaxLoginValid'))
    expect(wrapper.find('.zai-auth-account').exists()).toBe(false)
  })

  it('轮询报 failed 时透出原因并撤下授权码', async () => {
    const wrapper = await mountPanel()
    await selectCodeChannel(wrapper)
    vi.mocked(commands.minimaxCodeLoginStart).mockResolvedValue({
      verificationUri: 'https://account.minimax.cn/activate?code=X',
      userCode: 'WXYZ-1234',
      pollIntervalMs: 2000,
    })
    vi.mocked(commands.minimaxCodeLoginPoll).mockResolvedValue({
      status: 'failed',
      error: '已在浏览器里拒绝授权',
    })

    await loginButton(wrapper).trigger('click')
    await flushAsync()
    await vi.advanceTimersByTimeAsync(2500)
    await flushAsync()

    expect(wrapper.get('.zai-auth-badge').text()).toBe(t('omp.minimaxLoginNone'))
    expect(wrapper.find('.zai-auth-account').exists()).toBe(false)
  })

  /**
   * 回归：登录态是**按供应商**的，切到另一家必须重查。
   *
   * 现场是模型页把全局 zcode 会话当成每个供应商的登录态——「明明没登录却
   * 显示登录态可用」。这条同时守住两件事：切换后立刻清掉旧结论，且查询
   * 带的是新供应商 id（Rust 侧按它解析账号档案）。
   *
   * 顺序有意为之：先切供应商（草稿还干净，不会撞上未保存确认），再切通道
   * 渲染徽标——若切换时没清空，这里会读到上一家的「已登录」。
   */
  it('切换供应商后按新供应商重查登录态，旧的结论不留在徽标上', async () => {
    // 两个 MiniMax 供应商：登录态各绑各的账号档案
    vi.mocked(commands.readModelsConfig).mockResolvedValue({
      path: 'C:\\Users\\you\\.omp\\agent\\models.yml',
      providers: [minimaxProvider(), { ...minimaxProvider(), id: 'minimax-wu', alias: 'MiniMax 二号' }],
    })
    // 第一家（挂载即自动选中）是「已登录」
    vi.mocked(commands.minimaxCodeAuthStatus).mockResolvedValue({
      state: 'valid',
      expiresAtMs: Date.UTC(2027, 0, 2, 3, 4, 5),
    })
    const wrapper = await mountPanel()

    // 切到第二家：Rust 侧那边没有登录态
    vi.mocked(commands.minimaxCodeAuthStatus).mockResolvedValue({ state: 'none', expiresAtMs: 0 })
    await wrapper.findAll('.provider-card-main')[1]!.trigger('click')
    await flushAsync()

    // 防抖还没到点，此时渲染出的徽标只能是「未被清掉的旧结论」——必须是未登录
    await selectCodeChannel(wrapper)
    expect(wrapper.get('.zai-auth-badge').text()).toBe(t('omp.minimaxLoginNone'))

    await vi.advanceTimersByTimeAsync(500)
    await flushAsync()
    // 查询带的是新供应商 id（Rust 侧按它解析账号档案）
    expect(commands.minimaxCodeAuthStatus).toHaveBeenCalledWith('minimax-wu')
    expect(wrapper.get('.zai-auth-badge').text()).toBe(t('omp.minimaxLoginNone'))
  })
})
