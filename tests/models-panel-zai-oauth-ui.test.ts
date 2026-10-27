/**
 * 模型管理里「z.ai 登录取 Key」按钮的 UI 契约。
 *
 * 这里刻意**不挂整个 ModelsPanel**（1700 行、挂载期起一堆真实定时器，fake timers
 * 会和它们互斥导致用例超时）。改为用最小宿主复刻那一段模板：
 * `v-if="showZcodeParity"` 的按钮 + `zaiOauth.start()` 绑定。
 *
 * 要守住的是「**只有智谱系端点才渲染**」这条——别的供应商看到这个按钮只会困惑。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { enableAutoUnmount, flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { defineComponent, h } from 'vue'
import { i18n } from '@/languages'
import { setupMyUII18n } from 'myui'
import { MyButton } from '@/components/MyUI'
import { useZaiOauth } from '@/composables/useZaiOauth'
import { zaiOauthStart } from '@/api/omp/commands'
import { supportsZcodeParity } from '@/config/ompProviders'
import type { OmpCustomProvider } from '@/api/omp/types'

enableAutoUnmount(afterEach)

vi.mock('@/api/omp/commands', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/api/omp/commands')>()
  return {
    ...actual,
    zaiOauthStart: vi.fn(),
    zaiOauthPoll: vi.fn(),
    openExternalUrl: vi.fn(),
  }
})

setupMyUII18n(i18n)

const t = (key: string) => String(i18n.global.t(key))

/** 复刻 ModelsPanel 里那一段：智谱端点才有的按钮 */
function mountButton(provider: OmpCustomProvider): VueWrapper {
  let session: ReturnType<typeof useZaiOauth> | null = null
  const Host = defineComponent({
    setup() {
      session = useZaiOauth(vi.fn(), vi.fn(), () => provider.id)
      return () =>
        supportsZcodeParity(provider)
          ? h(MyButton, { size: 'small', loading: session!.busy.value, onClick: () => void session!.start() }, () => t('omp.zaiOauthButton'))
          : h('div', '（非智谱供应商：无此按钮）')
    },
  })
  const wrapper = mount(Host, { global: { plugins: [i18n] } })
  return wrapper
}

const zhipu: OmpCustomProvider = {
  id: 'zhipu-coding-plan',
  alias: '智谱',
  baseUrl: 'https://open.bigmodel.cn/api/coding/paas/v4',
  apiKey: '',
  api: 'openai-completions',
  authHeader: true,
  models: [],
}

const other: OmpCustomProvider = {
  id: 'mine',
  alias: '我的',
  baseUrl: 'https://api.example.com/v1',
  apiKey: 'sk-x',
  api: 'openai-completions',
  authHeader: true,
  models: [],
}

beforeEach(() => {
  vi.mocked(zaiOauthStart).mockReset()
  vi.mocked(zaiOauthStart).mockResolvedValue({ authorizeUrl: 'https://chat.z.ai/oauth' })
})

describe('模型管理 · z.ai 登录取 Key 按钮', () => {
  it('智谱端点才渲染', async () => {
    const zhipuWrapper = mountButton(zhipu)
    expect(zhipuWrapper.text()).toContain(t('omp.zaiOauthButton'))

    const otherWrapper = mountButton(other)
    expect(otherWrapper.text()).not.toContain(t('omp.zaiOauthButton'))
  })

  it('点击后发起授权', async () => {
    const wrapper = mountButton(zhipu)
    await wrapper.get('button').trigger('click')
    await flushPromises()
    expect(zaiOauthStart).toHaveBeenCalledOnce()
  })
})