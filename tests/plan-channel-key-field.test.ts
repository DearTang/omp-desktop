/**
 * Coding Plan 通道下不显示 API Key 输入框。
 *
 * 理由：该通道的 key 只能由 OAuth 登录换取（额度在 billing 平面，普通 bigmodel
 * key 不被那条链路接受）。若仍摆一个输入框，用户手填一把会静默覆盖自动换来的
 * zcode-api-key —— 表面「填好了」，实际通道不可用。
 *
 * 用最小宿主复刻那一段的显示条件（`v-if="zcodeChannel !== 'plan' || !showZcodeParity"`），
 * 不挂整个 ModelsPanel（1700 行、挂载期起真实定时器）。
 */
import { afterEach, describe, expect, it } from 'vitest'
import { enableAutoUnmount, mount } from '@vue/test-utils'
import { defineComponent, h, ref } from 'vue'
import { i18n } from '@/languages'
import { setupMyUII18n } from 'myui'
import { supportsZcodeParity, zhipuChannelOf } from '@/config/ompProviders'
import type { OmpCustomProvider } from '@/api/omp/types'

enableAutoUnmount(afterEach)
setupMyUII18n(i18n)

const t = (key: string) => String(i18n.global.t(key))

function zhipu(baseUrl: string): OmpCustomProvider {
  return {
    id: 'zhipu-coding-plan',
    alias: '智谱',
    baseUrl,
    apiKey: '',
    api: 'anthropic-messages',
    authHeader: false,
    models: [],
  }
}

/** 复刻 ModelsPanel 里的显示条件 */
function mountKeyField(provider: OmpCustomProvider) {
  const Host = defineComponent({
    setup() {
      const p = ref(provider)
      return () => {
        const channel = zhipuChannelOf(p.value) ?? 'standard'
        const showParity = supportsZcodeParity(p.value)
        const visible = channel !== 'plan' || !showParity
        return h('div', visible ? [h('label', { class: 'field' }, t('omp.providerApiKey'))] : [])
      }
    },
  })
  return mount(Host, { global: { plugins: [i18n] } })
}

describe('Coding Plan 通道隐藏 API Key 输入框', () => {
  it('plan 通道（ultra 端点）不渲染 Key 输入框', () => {
    const wrapper = mountKeyField(zhipu('https://zcode.z.ai/api/v1/ultra/anthropic'))
    expect(zhipuChannelOf(zhipu('https://zcode.z.ai/api/v1/ultra/anthropic'))).toBe('plan')
    expect(wrapper.find('.field').exists()).toBe(false)
    expect(wrapper.text()).not.toContain(t('omp.providerApiKey'))
  })

  it('标准端点仍渲染 Key 输入框（这条通道的 Key 必须自己填）', () => {
    const provider = zhipu('https://open.bigmodel.cn/api/coding/paas/v4')
    const wrapper = mountKeyField(provider)
    expect(zhipuChannelOf(provider)).toBe('standard')
    expect(wrapper.find('.field').exists()).toBe(true)
    expect(wrapper.text()).toContain(t('omp.providerApiKey'))
  })

  it('非智谱供应商不参与该判定（照常显示输入框）', () => {
    const other: OmpCustomProvider = {
      id: 'mine',
      alias: '我的',
      baseUrl: 'https://api.example.com/v1',
      apiKey: '',
      api: 'openai-completions',
      authHeader: true,
      models: [],
    }
    expect(supportsZcodeParity(other)).toBe(false)
    const wrapper = mountKeyField(other)
    expect(wrapper.find('.field').exists()).toBe(true)
  })
})