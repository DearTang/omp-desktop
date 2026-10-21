/**
 * 订阅登录面板（ProviderLoginPanel）：
 * 1. 锁「承载会话后到也能出清单」的时序回归——设置页被 keep-alive 缓存，
 *    面板先于会话挂载（onMounted 时 uiCarrierSession 为 null，load 早退），
 *    用户再开工作台会话回到设置页时不会重新挂载：残留的空 providers 会被
 *    误显示成「当前 omp 版本未提供 OAuth 登录通道」。修复 = watch(session)
 *    从空变有值时自动重拉。
 * 2. 锁「无承载会话时自动拉起临时登录会话」——用户不必先去工作台开会话：
 *    挂载即调 ensureLoginCarrier；失败显示原因 + 重试按钮；登录期间钉住
 *    承载会话（setUiCarrierPreferred）并配对 busy 标记（防临时会话被回收）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { enableAutoUnmount, mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import ElementPlus from 'element-plus'
import { setupMyUII18n } from 'myui'
import ProviderLoginPanel from '@/views/settings/components/ProviderLoginPanel.vue'
import { i18n } from '@/languages'
import * as registry from '@/services/omp/session-registry'
import * as loginCarrier from '@/services/omp/login-carrier'

setupMyUII18n(i18n)
enableAutoUnmount(afterEach)

/** mock 工厂额外导出的会话注入器（真实模块无此导出，用 cast 取） */
const setCarrierSession = (value: unknown) =>
  (registry as unknown as { __setCarrierSession: (v: unknown) => void }).__setCarrierSession(value)

const setUiCarrierPreferred = (registry as unknown as { setUiCarrierPreferred: ReturnType<typeof vi.fn> })
  .setUiCarrierPreferred

vi.mock('@/services/omp/session-registry', async () => {
  const { ref } = await import('vue')
  // 组件只读 uiCarrierSession.value：mock 成普通 ref 等价；
  // factory 自包含 + setter 导出，避免 vi.mock 提升语义下跨作用域闭包取不到值
  const session = ref(null)
  return {
    uiCarrierSession: session,
    setUiCarrierPreferred: vi.fn((value: unknown) => {
      session.value = value as never
    }),
    refreshAllSessionModels: vi.fn(),
    __setCarrierSession: (value: unknown) => {
      session.value = value as never
    },
  }
})

vi.mock('@/services/omp/login-carrier', () => ({
  ensureLoginCarrier: vi.fn(async () => undefined),
  releaseLoginCarrier: vi.fn(),
  teardownLoginCarrier: vi.fn(),
  setLoginCarrierBusy: vi.fn(),
}))

const PROVIDERS = [
  { id: 'anthropic', name: 'Anthropic (Claude Pro/Max)', available: true, authenticated: true },
  { id: 'openai-codex', name: 'ChatGPT Plus/Pro (Codex)', available: true, authenticated: false },
  { id: 'kimi-code', name: 'Kimi Code', available: false, authenticated: false },
]

function makeSession() {
  return {
    loginProviders: vi.fn().mockResolvedValue(PROVIDERS),
    loginProvider: vi.fn().mockResolvedValue(undefined),
  }
}

async function flushAsync() {
  await nextTick()
  await new Promise((resolve) => setTimeout(resolve, 0))
  await nextTick()
  await new Promise((resolve) => setTimeout(resolve, 0))
  await nextTick()
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

function mountPanel() {
  return mount(ProviderLoginPanel, {
    global: { plugins: [i18n, ElementPlus] },
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  setCarrierSession(null)
})

describe('订阅登录面板', () => {
  it('无承载会话：挂载即尝试拉起临时登录会话，拉起无果显示空态文案', async () => {
    const wrapper = mountPanel()
    await flushAsync()
    expect(loginCarrier.ensureLoginCarrier).toHaveBeenCalledTimes(1)
    // ensure 未注入会话（mock 原样 resolve）：仍显示无承载文案
    expect(wrapper.text()).toContain('没有可用的登录承载会话')
    // 没有会话就不该有 provider 行
    expect(wrapper.findAll('.login-row')).toHaveLength(0)
    wrapper.unmount()
  })

  it('临时会话拉起失败：显示失败原因与重试按钮，重试会再次拉起', async () => {
    vi.mocked(loginCarrier.ensureLoginCarrier).mockRejectedValueOnce(new Error('omp 未安装'))
    const wrapper = mountPanel()
    await flushAsync()
    expect(wrapper.text()).toContain('临时登录会话启动失败')
    expect(wrapper.text()).toContain('omp 未安装')

    const retry = wrapper.findAll('button').find((button) => button.text() === '重试')
    expect(retry).toBeTruthy()
    await retry!.trigger('click')
    await flushAsync()
    expect(loginCarrier.ensureLoginCarrier).toHaveBeenCalledTimes(2)
    wrapper.unmount()
  })

  it('会话后到（keep-alive 场景）：自动重拉通道清单，不再误显「版本未提供」', async () => {
    const wrapper = mountPanel()
    await flushAsync()
    expect(wrapper.text()).toContain('没有可用的登录承载会话')

    // 用户回到工作台开会话，承载会话从 null 变为可用
    const session = makeSession()
    setCarrierSession(session)
    await flushAsync()

    expect(session.loginProviders).toHaveBeenCalledTimes(1)
    const rows = wrapper.findAll('.login-row')
    expect(rows).toHaveLength(3)
    // 已登录的排前面
    expect(rows[0]?.text()).toContain('Anthropic')
    // 误报文案不应出现
    expect(wrapper.text()).not.toContain('未提供 OAuth 登录通道')
    wrapper.unmount()
  })

  it('Provider 清单 latest-wins：切换承载后，旧会话迟到响应不能覆盖新清单', async () => {
    const oldRequest = deferred<typeof PROVIDERS>()
    const oldSession = {
      loginProviders: vi.fn(() => oldRequest.promise),
      loginProvider: vi.fn(),
    }
    setCarrierSession(oldSession)
    const wrapper = mountPanel()
    await flushAsync()

    const newProvider = { id: 'new-provider', name: 'New Provider', available: true, authenticated: true }
    const newSession = {
      loginProviders: vi.fn().mockResolvedValue([newProvider]),
      loginProvider: vi.fn(),
    }
    setCarrierSession(newSession)
    await flushAsync()
    expect(wrapper.text()).toContain('New Provider')

    oldRequest.resolve(PROVIDERS)
    await flushAsync()
    expect(wrapper.text()).toContain('New Provider')
    expect(wrapper.text()).not.toContain('Anthropic (Claude Pro/Max)')
  })

  it('清单读取失败：显示失败原因，不再落回空态文案', async () => {
    setCarrierSession({
      loginProviders: vi.fn().mockRejectedValue(new Error('命令 get_login_providers 超时')),
      loginProvider: vi.fn(),
    })
    const wrapper = mountPanel()
    await flushAsync()
    expect(wrapper.text()).toContain('登录通道读取失败')
    expect(wrapper.text()).toContain('get_login_providers')
    wrapper.unmount()
  })

  it('点击登录：钉住承载会话并配对 busy 标记（临时会话期间不可回收）', async () => {
    const session = makeSession()
    setCarrierSession(session)
    const wrapper = mountPanel()
    await flushAsync()

    // 第二行 = 未登录的 Codex，行内登录按钮
    const loginButton = wrapper.findAll('.login-row')[1]?.find('button')
    expect(loginButton).toBeTruthy()
    await loginButton!.trigger('click')
    await flushAsync()

    expect(session.loginProvider).toHaveBeenCalledWith('openai-codex')
    expect(setUiCarrierPreferred).toHaveBeenCalledWith(session)
    expect(loginCarrier.setLoginCarrierBusy).toHaveBeenCalledWith(true)
    expect(loginCarrier.setLoginCarrierBusy).toHaveBeenCalledWith(false)
    expect(wrapper.emitted('authenticated')).toEqual([[PROVIDERS[1]]])
    wrapper.unmount()
  })

  it('登录失败：显示错误且不向模型管理发成功事件', async () => {
    const session = makeSession()
    session.loginProvider.mockRejectedValueOnce(new Error('授权被拒绝'))
    setCarrierSession(session)
    const wrapper = mountPanel()
    await flushAsync()

    await wrapper.findAll('.login-row')[1]?.find('button')?.trigger('click')
    await flushAsync()

    expect(session.loginProvider).toHaveBeenCalledWith('openai-codex')
    expect(wrapper.emitted('authenticated')).toBeUndefined()
  })

  it('真正卸载会强制回收登录承载，关闭弹窗不会等待登录超时', async () => {
    setCarrierSession(makeSession())
    const wrapper = mountPanel()
    await flushAsync()

    wrapper.unmount()

    expect(loginCarrier.teardownLoginCarrier).toHaveBeenCalledWith(true)
  })
})
