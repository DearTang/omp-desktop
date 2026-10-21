import { afterEach, describe, expect, it, vi } from 'vitest'
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import ElementPlus from 'element-plus'
import { setupMyUII18n } from 'myui'
import { i18n } from '@/languages'
import ProviderLoginDialog from '@/views/settings/components/ProviderLoginDialog.vue'

vi.mock('@/views/settings/components/ProviderLoginPanel.vue', async () => {
  const { defineComponent, h } = await import('vue')
  return {
    default: defineComponent({
      name: 'ProviderLoginPanel',
      setup: () => () => h('div', { class: 'login-panel-stub' }, 'login'),
    }),
  }
})

setupMyUII18n(i18n)
enableAutoUnmount(afterEach)

describe('供应商订阅登录对话框', () => {
  it('只在打开时挂载登录面板，关闭后真正卸载', async () => {
    const wrapper = mount(ProviderLoginDialog, {
      props: { modelValue: false },
      global: { plugins: [i18n, ElementPlus] },
      attachTo: document.body,
    })

    expect(document.body.querySelectorAll('.login-panel-stub')).toHaveLength(0)
    await wrapper.setProps({ modelValue: true })
    await flushPromises()
    expect(document.body.querySelectorAll('.login-panel-stub')).toHaveLength(1)

    await wrapper.setProps({ modelValue: false })
    await flushPromises()
    expect(document.body.querySelectorAll('.login-panel-stub')).toHaveLength(0)
  })
})
