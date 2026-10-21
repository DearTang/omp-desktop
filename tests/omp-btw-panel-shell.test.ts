import { describe, expect, it } from 'vitest'
import { mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import ElementPlus from 'element-plus'
import { setupMyUII18n } from 'myui'
import { i18n } from '@/languages'
import BtwPanel from '@/views/workbench/components/BtwPanel.vue'

setupMyUII18n(i18n)

/**
 * 侧问面板的两种宿主形态。
 *
 * 用户报的问题：侧问对话框里「一个框被另一个框包起来」。根因是面板沿用停靠形态的
 * 整套外壳（自己的标题行 + 关闭键 + 左边框），叠在 MyDialog 的标题与外框之上。
 * 这层守护钉住：嵌进对话框时面板不得再画自己的头部，外壳也不得留边框。
 */
function mountPanel(embedded: boolean) {
  setActivePinia(createPinia())
  return mount(BtwPanel, {
    props: { session: null, modelValue: true, embedded },
    global: { plugins: [i18n, ElementPlus] },
  })
}

describe('侧问面板外壳', () => {
  it('嵌进对话框时不再重画标题行（标题与关闭键由 MyDialog 提供）', () => {
    const wrapper = mountPanel(true)
    expect(wrapper.find('.btw-panel').classes()).toContain('is-dialog')
    expect(wrapper.find('.btw-head').exists()).toBe(false)
    wrapper.unmount()
  })

  it('停靠形态保留自己的标题行', () => {
    const wrapper = mountPanel(false)
    expect(wrapper.find('.btw-head').exists()).toBe(true)
    wrapper.unmount()
  })
})
