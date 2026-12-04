import { nextTick } from 'vue'
import { describe, expect, it } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { createMemoryHistory, createRouter } from 'vue-router'
import { createPinia } from 'pinia'
import { setupMyUII18n } from 'myui'
import { i18n } from '@/languages'
import { useAuthStore } from '@/stores/modules/auth'
import SearchMenu from '@/layouts/components/TopBar/components/SearchMenu.vue'

setupMyUII18n(i18n)

describe('SearchMenu 的 MyDialog 迁移', () => {
  it('打开后隐藏标题栏并聚焦输入框，Escape 关闭', async () => {
    const pinia = createPinia()
    const auth = useAuthStore(pinia)
    await auth.fetchMe()
    const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/', component: { template: '<div />' } }] })
    await router.push('/')
    await router.isReady()

    const wrapper = mount(SearchMenu, {
      global: { plugins: [pinia, router, i18n] },
      attachTo: document.body,
    })
    await wrapper.get('button').trigger('click')
    await flushPromises()
    await nextTick()

    const dialog = document.querySelector<HTMLElement>('.my-dialog[role="dialog"]')
    expect(dialog?.getAttribute('data-state')).toBe('open')
    expect(dialog?.classList.contains('my-dialog--hide-header')).toBe(true)
    const input = dialog?.querySelector<HTMLInputElement>('input[role="combobox"]')
    expect(input).toBeTruthy()
    expect(document.activeElement).toBe(input)

    input!.value = '设置'
    input!.dispatchEvent(new Event('input', { bubbles: true }))
    input!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    await flushPromises()
    expect(dialog?.getAttribute('data-state')).toBe('closed')
    wrapper.unmount()
  })
})
