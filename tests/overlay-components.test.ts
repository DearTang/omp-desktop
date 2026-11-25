import { describe, expect, it, vi } from 'vitest'
import { h } from 'vue'
import { mount, flushPromises } from '@vue/test-utils'
import ElementPlus from 'element-plus'
import { MyDialog, MyDrawer, setOverlayLabels, setupMyUII18n } from 'myui'
import { confirmDialog, notify, toast } from '@/components/MyUI/overlay'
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
    global: { plugins: [i18n, ElementPlus] },
    attachTo: document.body,
  })
}

/**
 * flushPromises 只冲刷微任务；弹层挂载/事件绑定还需真实时间片。
 * 注意：不要在用例间清空 document.body——那会破坏 happy-dom 下续挂载弹层的插槽/事件绑定；
 * 函数式 API 用例也放在组件用例之前（抽屉关闭过渡未完成即 unmount 会污染后续 MessageBox）。
 */
async function settle(ms = 100) {
  await flushPromises()
  await new Promise((resolve) => setTimeout(resolve, ms))
}

describe('overlay 函数式 API', () => {
  it('confirmDialog 确认返回 true、取消返回 false', async () => {
    const confirmed = confirmDialog({ message: '确认删除该任务？' })
    await settle()
    const box = document.body.querySelector('.myui-messagebox')
    expect(box).toBeTruthy()
    ;[...box!.querySelectorAll<HTMLButtonElement>('.el-message-box__btns button')].at(-1)!.click()
    await expect(confirmed).resolves.toBe(true)

    const cancelled = confirmDialog({ message: '再次确认？' })
    await settle()
    document.body.querySelector<HTMLButtonElement>('.myui-messagebox .el-message-box__btns button')!.click()
    await expect(cancelled).resolves.toBe(false)
  })

  it('setOverlayLabels 提供按钮默认文案，options 仍可逐次覆盖', async () => {
    setOverlayLabels(() => ({ confirm: '确认', cancel: '退出' }))
    const confirmed = confirmDialog({ message: '归档会话？' })
    await settle()
    const buttons = [...document.body.querySelectorAll<HTMLButtonElement>('.myui-messagebox .el-message-box__btns button')]
    expect(buttons.map((button) => button.textContent?.trim())).toEqual(['退出', '确认'])
    buttons[1]!.click()
    await expect(confirmed).resolves.toBe(true)

    // 单次覆盖优先于注入的默认值
    const overridden = confirmDialog({ message: '覆盖文案？', confirmButtonText: '删除', cancelButtonText: '退出' })
    await settle()
    const overriddenButtons = [
      ...document.body.querySelectorAll<HTMLButtonElement>('.myui-messagebox .el-message-box__btns button'),
    ]
    expect(overriddenButtons.map((button) => button.textContent?.trim())).toEqual(['退出', '删除'])
    overriddenButtons[1]!.click()
    await expect(overridden).resolves.toBe(true)

    setOverlayLabels(null)
  })

  it('toast 携带 myui-message 观感 class 渲染', async () => {
    const handler = toast('已开始下载', { type: 'success' })
    await settle()
    expect(document.body.querySelector('.myui-message.el-message--success')).toBeTruthy()
    handler.close()
    await settle()
  })

  it('error 类 toast 默认带关闭按钮且点击即隐藏，其余类型默认不带', async () => {
    const errorToast = toast('模型请求失败', { type: 'error', duration: 0 })
    await settle()
    const errorEl = document.body.querySelector<HTMLElement>('.myui-message.el-message--error')
    expect(errorEl).toBeTruthy()
    // EP：showClose 时挂 is-closable 并渲染关闭钮
    expect(errorEl!.classList.contains('is-closable')).toBe(true)
    errorEl!.querySelector<HTMLElement>('.el-message__closeBtn')!.click()
    await settle()
    expect(errorEl!.style.display).toBe('none')
    errorToast.close()
    await settle()

    const infoToast = toast('已复制', { type: 'info', duration: 0 })
    await settle()
    const infoEl = document.body.querySelector<HTMLElement>('.myui-message.el-message--info')
    expect(infoEl).toBeTruthy()
    expect(infoEl!.classList.contains('is-closable')).toBe(false)
    infoToast.close()
    await settle()
  })

  it('notify 携带 myui-notification 观感 class 渲染', async () => {
    const handler = notify({ title: '下载完成', message: 'setup.exe' })
    await settle()
    expect(document.body.querySelector('.myui-notification.el-notification')).toBeTruthy()
    handler.close()
    await settle()
  })

  it('notify 未显式给 duration 时 5s 自动关闭', async () => {
    vi.useFakeTimers()
    try {
      const handler = notify({ title: '默认时长', message: '5 秒后自动关闭' })
      await vi.advanceTimersByTimeAsync(100)
      const el = document.body.querySelector<HTMLElement>('.myui-notification.el-notification')
      expect(el).toBeTruthy()
      expect(el!.style.display).not.toBe('none')
      await vi.advanceTimersByTimeAsync(5000)
      await vi.advanceTimersByTimeAsync(1000)
      expect(el!.style.display).toBe('none')
      handler.close()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('MyDialog / MyDrawer（myui v1.14/v1.15 起自绘，容器类名 my-dialog__* / my-drawer__*）', () => {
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
