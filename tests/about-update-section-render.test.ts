/**
 * 设置页「关于」的更新入口实际渲染验证。
 *
 * 契约测试（app-update-about-dialog.test.ts）只能证明源码里两处都引用了
 * AboutUpdateSection，证不了**渲染出来真的有更新按钮和更新提示**。这里挂载
 * 共用组件本身，用真实 store 状态断言用户能看到什么：
 * - 有更新 → 出现「更新」按钮 + 版本提示标签（就是用户报缺的那个）；
 * - 无更新 → 不出现待更新按钮（只有「检查更新」这个常驻入口）；
 * - 另有一条：常驻「检查更新」入口在两处都可用，不必先打开对话框。
 */
import { describe, expect, it, beforeEach } from 'vitest'
import { mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import ElementPlus from 'element-plus'
import { i18n } from '@/languages'
import { setupMyUII18n } from 'myui'
import AboutUpdateSection from '@/views/workbench/components/AboutUpdateSection.vue'
import { useAppUpdateStore } from '@/stores/modules/app-update'

setupMyUII18n(i18n)

/** 常驻的「检查更新」入口自带「更新」二字，断言待更新按钮时要把它排除 */
const CHECK_ALL_TEXT = '检查更新'

function mountSection() {
  const pinia = createPinia()
  setActivePinia(pinia)
  return mount(AboutUpdateSection, {
    global: { plugins: [i18n, ElementPlus, pinia] },
  })
}

/** 除「检查更新」外的按钮文案（= 状态机按钮） */
function actionButtons(wrapper: ReturnType<typeof mountSection>): string[] {
  return wrapper
    .findAll('button')
    .map((b) => b.text())
    .filter((text) => !text.includes(CHECK_ALL_TEXT))
}

describe('AboutUpdateSection 实际渲染', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  it('没有新版本时不出现更新按钮（不误报）', () => {
    const wrapper = mountSection()
    expect(wrapper.text()).toContain('v')         // 应用版本行在
    expect(actionButtons(wrapper)).toHaveLength(0)
    wrapper.unmount()
  })

  it('发现新版本时渲染「更新」按钮与版本提示', async () => {
    const wrapper = mountSection()
    // 挂载后取同一 pinia 实例上的 store（与组件内 useAppUpdateStore() 同源）
    const store = useAppUpdateStore()
    store.release = {
      version: '999.0.0',
      tag: 'v999.0.0',
      assetUrl: 'https://example.invalid/setup.exe',
      assetSize: 1024,
    } as never
    await wrapper.vm.$nextTick()

    expect(wrapper.text()).toContain('999.0.0')
    expect(actionButtons(wrapper).some((text) => text.includes('更新'))).toBe(true)
    wrapper.unmount()
  })

  it('提供可点的「检查更新」入口（两处共用，不依赖对话框）', () => {
    const wrapper = mountSection()
    expect(wrapper.text()).toContain(CHECK_ALL_TEXT)
    wrapper.unmount()
  })
})
