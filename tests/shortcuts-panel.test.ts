/**
 * 快捷键分区面板的挂载级验证：默认键渲染、录制改键、撞键拒绝、Esc 取消、
 * 单条/全部恢复默认，以及「录制期间注册表静默」这条端到端链路。
 *
 * 纯函数部分在 shortcuts.test.ts；这里只关心面板与注册表接起来之后的行为。
 */
import { afterEach, describe, expect, it } from 'vitest'
import { mount } from '@vue/test-utils'
import { createPinia } from 'pinia'
import ElementPlus from 'element-plus'
import { i18n } from '@/languages'
import { setupMyUII18n } from 'myui'
import ShortcutsPanel from '@/views/settings/components/ShortcutsPanel.vue'
import { useGlobalStore } from '@/stores/modules/global'
import {
  installShortcuts,
  registerShortcutHandler,
  uninstallShortcuts,
} from '@/composables/useShortcuts'

setupMyUII18n(i18n)

const t = (key: string) => String(i18n.global.t(key))

/** 键位格的定位锚：行按 label 文本找，格取同行的 .shortcut-binding */
async function mountPanel() {
  uninstallShortcuts()
  installShortcuts({})
  return mount(ShortcutsPanel, {
    global: { plugins: [createPinia(), i18n, ElementPlus] },
    attachTo: document.body,
  })
}

function rowOf(wrapper: Awaited<ReturnType<typeof mountPanel>>, label: string) {
  const rows = wrapper.findAll('.field-row')
  const row = rows.find((item) => item.text().includes(label))
  if (!row) throw new Error(`未找到「${label}」行`)
  return row
}

function press(init: KeyboardEventInit): void {
  window.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init }))
}

describe('快捷键分区面板', () => {
  afterEach(() => {
    uninstallShortcuts()
  })

  it('五条快捷键按默认键渲染', async () => {
    const wrapper = await mountPanel()
    for (const label of ['打开命令面板', '新建会话', '放大字号', '缩小字号', '恢复默认字号']) {
      expect(rowOf(wrapper, label).text()).toContain('Ctrl')
    }
    expect(rowOf(wrapper, '打开命令面板').find('.shortcut-binding').text()).toBe('Ctrl + K')
    expect(rowOf(wrapper, '放大字号').find('.shortcut-binding').text()).toBe('Ctrl + +')
    expect(rowOf(wrapper, '恢复默认字号').find('.shortcut-binding').text()).toBe('Ctrl + 0')
    // 未改过的行不显示「恢复默认」
    expect(rowOf(wrapper, '打开命令面板').text()).not.toContain('恢复默认')
  })

  it('录制新键：按下的组合键成为新绑定，并写进 store', async () => {
    const wrapper = await mountPanel()
    const row = rowOf(wrapper, '放大字号')
    await row.findAll('button')[0].trigger('click')
    expect(row.find('.shortcut-binding').text()).toBe(t('omp.shortcutRecording'))

    press({ key: 'p', ctrlKey: true, shiftKey: true })
    await wrapper.vm.$nextTick()

    expect(row.find('.shortcut-binding').text()).toBe('Ctrl + Shift + P')
    expect(row.text()).toContain('恢复默认')
    expect(useGlobalStore().shortcutBindings.fontIncrease).toBe('mod+shift+p')
  })

  it('录制期间注册表静默：录制的组合键不会先把动作触发一遍', async () => {
    const wrapper = await mountPanel()
    const fired: string[] = []
    const off = registerShortcutHandler('fontIncrease', () => fired.push('inc'))
    const row = rowOf(wrapper, '放大字号')
    await row.findAll('button')[0].trigger('click')

    press({ key: '=', ctrlKey: true })
    expect(fired).toEqual([])
    expect(useGlobalStore().shortcutBindings.fontIncrease).toBe('mod+=')
    off()
  })

  it('撞键即时拒绝并说明占用者，原绑定不动', async () => {
    const wrapper = await mountPanel()
    const row = rowOf(wrapper, '新建会话')
    await row.findAll('button')[0].trigger('click')

    press({ key: 'k', ctrlKey: true })
    await wrapper.vm.$nextTick()

    expect(row.find('.shortcut-binding').text()).toBe('Ctrl + N')
    expect(useGlobalStore().shortcutBindings.newSession).toBeUndefined()
  })

  it('不带 Ctrl/⌘ 的按键判非法，Esc 直接取消', async () => {
    const wrapper = await mountPanel()
    const row = rowOf(wrapper, '缩小字号')
    await row.findAll('button')[0].trigger('click')
    press({ key: 'x' })
    await wrapper.vm.$nextTick()
    expect(row.find('.shortcut-binding').text()).toBe('Ctrl + -')

    await row.findAll('button')[0].trigger('click')
    press({ key: 'Escape' })
    await wrapper.vm.$nextTick()
    expect(row.find('.shortcut-binding').text()).toBe('Ctrl + -')
    expect(useGlobalStore().shortcutBindings.fontDecrease).toBeUndefined()
  })

  it('单条恢复默认与全部恢复默认', async () => {
    const wrapper = await mountPanel()
    const row = rowOf(wrapper, '放大字号')
    await row.findAll('button')[0].trigger('click')
    press({ key: 'p', ctrlKey: true, shiftKey: true })
    await wrapper.vm.$nextTick()
    expect(useGlobalStore().shortcutBindings.fontIncrease).toBe('mod+shift+p')

    await row.findAll('button')[1].trigger('click')
    await wrapper.vm.$nextTick()
    expect(useGlobalStore().shortcutBindings.fontIncrease).toBeUndefined()
    expect(row.find('.shortcut-binding').text()).toBe('Ctrl + +')

    await rowOf(wrapper, '缩小字号').findAll('button')[0].trigger('click')
    press({ key: 'j', ctrlKey: true })
    await wrapper.vm.$nextTick()
    expect(useGlobalStore().shortcutBindings.fontDecrease).toBe('mod+j')

    await wrapper.find('button.block-link').trigger('click')
    await wrapper.vm.$nextTick()
    expect(useGlobalStore().shortcutBindings).toEqual({})
  })

  it('离开面板时结束录制（监听器不能留在 window 上吞按键）', async () => {
    const wrapper = await mountPanel()
    const row = rowOf(wrapper, '放大字号')
    await row.findAll('button')[0].trigger('click')
    wrapper.unmount()

    const fired: string[] = []
    const off = registerShortcutHandler('fontDecrease', () => fired.push('dec'))
    press({ key: '-', ctrlKey: true })
    expect(fired).toEqual(['dec'])
    off()
  })
})
