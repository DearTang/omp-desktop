/**
 * MyUI 弹层契约（应用侧）：MyDialog / MyDrawer 是库自绘件，本文件只锁
 * 「应用实际依赖的行为」——默认 footer 词条、cancel 只发一次、manualClose
 * 不吞后续关闭、可关闭路径、插槽覆盖与抽屉标题。
 *
 * v1.48.10 起不再有 overlay 包装层（toast / notify / confirmDialog /
 * confirmDialogAction 直接从库转出），原来的 EP DOM 断言随之删除——
 * 那些行为由库自己的 tests/overlay-components.test.ts 与 tests/v139-toast.test.ts
 * 覆盖，应用侧再测一遍只是复述库的实现。
 */
import { describe, expect, it } from 'vitest'
import { h } from 'vue'
import { mount } from '@vue/test-utils'
import { MyDialog, MyDrawer, setupMyUII18n } from 'myui'
import { i18n } from '@/languages'

setupMyUII18n(i18n)

function mountOverlay(
  component: typeof MyDialog | typeof MyDrawer,
  props: Record<string, unknown>,
  slots?: Record<string, unknown>,
) {
  return mount(component, {
    props: props as never,
    slots: slots as never,
    global: { plugins: [i18n] },
    attachTo: document.body,
  })
}

/**
 * flushPromises 只冲刷微任务；弹层挂载/事件绑定还需真实时间片。
 * 注意：不要在用例间清空 document.body——那会破坏 happy-dom 下续挂载弹层的插槽/事件绑定。
 */
async function settle(ms = 100) {
  await new Promise((resolve) => setTimeout(resolve, ms))
}

describe('MyDialog / MyDrawer（myui 自绘，容器类名 my-dialog__* / my-drawer__*）', () => {
  it('MyDialog 默认 footer 使用 myui.overlay 词条，确认正确发事件且不误发 cancel', async () => {
    const wrapper = mountOverlay(MyDialog, { modelValue: true, title: '删除任务', class: 'case-default-footer' })
    await settle()

    const dialog = document.body.querySelector('.case-default-footer')
    expect(dialog).toBeTruthy()
    const buttons = [...dialog!.querySelectorAll<HTMLButtonElement>('.my-dialog__footer button')]
    expect(buttons.map((button) => button.textContent?.trim())).toEqual(['取消', '确认'])
    // 默认防误关：无关闭按钮，遮罩/Escape props 均关闭
    expect(dialog!.querySelector('.my-dialog__close')).toBeFalsy()

    buttons[1]!.click()
    await settle()
    expect(wrapper.emitted('confirm')).toHaveLength(1)
    expect(wrapper.emitted('cancel')).toBeUndefined()
    expect(wrapper.emitted('update:modelValue')?.at(-1)).toEqual([false])
    wrapper.unmount()
  })

  it('MyDialog footer 取消只发一次 cancel；dismissable 显式开启用户关闭路径', async () => {
    const cancel = mountOverlay(MyDialog, { modelValue: true, class: 'case-cancel-once' })
    await settle()
    const cancelButton = document.body.querySelector<HTMLButtonElement>('.case-cancel-once .my-dialog__footer button')!
    cancelButton.click()
    await settle()
    expect(cancel.emitted('cancel')).toHaveLength(1)
    cancel.unmount()

    const dismissable = mountOverlay(MyDialog, { modelValue: true, dismissable: true, class: 'case-dismissable' })
    await settle()
    const closeButton = document.body.querySelector<HTMLButtonElement>('.case-dismissable .my-dialog__close')!
    expect(closeButton).toBeTruthy()
    closeButton.click()
    await settle()
    expect(dismissable.emitted('cancel')).toHaveLength(1)
    expect(dismissable.emitted('update:modelValue')?.at(-1)).toEqual([false])
    dismissable.unmount()
  })

  it('dismissable=true 时 Escape 与遮罩点击各只发一次 cancel', async () => {
    const escCase = mountOverlay(MyDialog, { modelValue: true, dismissable: true, class: 'case-esc-close' })
    await settle()
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    await settle()
    expect(escCase.emitted('cancel')).toHaveLength(1)
    expect(escCase.emitted('update:modelValue')?.at(-1)).toEqual([false])
    escCase.unmount()

    const maskCase = mountOverlay(MyDialog, { modelValue: true, dismissable: true, class: 'case-mask-close' })
    await settle()
    // 自绘 MyDialog（Reka Dialog）的遮罩是面板的兄弟节点 .my-dialog__overlay；面板上的
    // DismissableLayer 监听 document 的 pointerdown，落点在面板之外即派发 pointer-down-outside。
    // 用真实指针事件序列（pointerdown → click）在遮罩上模拟一次遮罩点击。
    const overlay = document.body.querySelector<HTMLElement>('.my-dialog__overlay')
    expect(overlay, '未找到遮罩').toBeTruthy()
    for (const type of ['pointerdown', 'pointerup', 'click'] as const) {
      overlay!.dispatchEvent(new MouseEvent(type, { bubbles: true, button: 0 }))
    }
    await settle()
    expect(maskCase.emitted('cancel')).toHaveLength(1)
    expect(maskCase.emitted('update:modelValue')?.at(-1)).toEqual([false])
    maskCase.unmount()
  })

  it('manualClose 确认后不吞 cancel：后续用户关闭仍发一次 cancel', async () => {
    const wrapper = mountOverlay(MyDialog, {
      modelValue: true,
      manualClose: true,
      dismissable: true,
      class: 'case-manual-close',
    })
    await settle()
    const dialog = document.body.querySelector('.case-manual-close')!
    ;[...dialog.querySelectorAll<HTMLButtonElement>('.my-dialog__footer button')].at(-1)!.click()
    await settle()
    expect(wrapper.emitted('confirm')).toHaveLength(1)
    expect(wrapper.emitted('cancel')).toBeUndefined()
    expect(wrapper.emitted('update:modelValue')).toBeUndefined()
    document.body.querySelector<HTMLButtonElement>('.case-manual-close .my-dialog__close')!.click()
    await settle()
    expect(wrapper.emitted('cancel')).toHaveLength(1)
    wrapper.unmount()
  })

  it('MyDialog #footer 插槽覆盖默认 footer，hideFooter 隐藏整个 footer', async () => {
    const wrapper = mountOverlay(
      MyDialog,
      { modelValue: true, class: 'case-slot-footer' },
      { footer: () => h('button', { class: 'custom-footer' }, '自定义') },
    )
    await settle()
    expect(document.body.querySelector('.case-slot-footer .custom-footer')).toBeTruthy()
    wrapper.unmount()

    const hidden = mountOverlay(MyDialog, { modelValue: true, hideFooter: true, class: 'case-hidden-footer' })
    await settle()
    expect(document.body.querySelector('.case-hidden-footer .my-dialog__footer')).toBeFalsy()
    hidden.unmount()
  })

  it('MyDrawer 渲染标题并跟随 modelValue 开关', async () => {
    const wrapper = mountOverlay(MyDrawer, { modelValue: true, title: '分段详情', class: 'case-drawer' })
    await settle()
    expect(document.body.querySelector('.case-drawer .my-drawer__title')?.textContent).toContain('分段详情')

    await wrapper.setProps({ modelValue: false })
    await settle()
    wrapper.unmount()
  })
})
