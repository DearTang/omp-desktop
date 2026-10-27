/**
 * 启动异常会话弹窗：默认全选、全选/取消、确认时只回传勾选项。
 *
 * 这几条是用户明确要求的交互契约（默认全选、支持全选与全部取消），
 * 只靠源码扫描证不了「勾选框真的跟着按钮变」。
 *
 * MyDialog 默认 teleport 到 body，断言一律读 document.body，不能读 wrapper。
 */
import { afterEach, describe, expect, it } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import ElementPlus from 'element-plus'
import { i18n } from '@/languages'
import { setupMyUII18n } from 'myui'
import AbnormalSessionsDialog from '@/views/workbench/components/AbnormalSessionsDialog.vue'

setupMyUII18n(i18n)

const ITEMS = [
  { id: 's1', title: '会话一', project: 'proj', reason: 'HTTP 500', code: 500 },
  { id: 's2', title: '会话二', project: 'proj', reason: '上次未正常结束', code: 0 },
]

function mountDialog() {
  const pinia = createPinia()
  setActivePinia(pinia)
  return mount(AbnormalSessionsDialog, {
    props: { modelValue: true, items: ITEMS },
    global: { plugins: [i18n, ElementPlus, pinia] },
    attachTo: document.body,
  })
}

/** aria-label 落在 el-checkbox 的 label 上（MyCheckbox 的 bare 形态），真勾选框是它内部的 input */
function itemCheckbox(title: string): HTMLInputElement {
  const label = [...document.body.querySelectorAll<HTMLLabelElement>('label.el-checkbox')].find(
    (node) => node.getAttribute('aria-label') === title,
  )
  expect(label, `未找到「${title}」的勾选框`).toBeDefined()
  return label!.querySelector<HTMLInputElement>('input[type="checkbox"]')!
}

function buttonOf(text: string): HTMLButtonElement {
  const button = [...document.body.querySelectorAll('button')].find((node) => node.textContent?.trim() === text)
  expect(button, `未找到按钮「${text}」`).toBeDefined()
  return button!
}

afterEach(() => {
  document.body.innerHTML = ''
})

describe('异常会话弹窗', () => {
  it('打开时默认全选', async () => {
    const wrapper = mountDialog()
    await flushPromises()
    expect(itemCheckbox('会话一').checked).toBe(true)
    expect(itemCheckbox('会话二').checked).toBe(true)
    expect(document.body.textContent ?? '').toContain('已选 2 个')
    wrapper.unmount()
  })

  it('全部取消后确认按钮禁用', async () => {
    const wrapper = mountDialog()
    await flushPromises()
    buttonOf('全部取消').click()
    await wrapper.vm.$nextTick()
    expect(itemCheckbox('会话一').checked).toBe(false)
    expect(document.body.textContent ?? '').toContain('已选 0 个')
    expect(buttonOf('继续').disabled).toBe(true)
    wrapper.unmount()
  })

  it('取消部分勾选后只回传剩下的会话', async () => {
    const wrapper = mountDialog()
    await flushPromises()
    itemCheckbox('会话二').click()
    await wrapper.vm.$nextTick()
    buttonOf('继续').click()
    expect(wrapper.emitted('continue')).toEqual([[['s1']]])
    wrapper.unmount()
  })

  it('失败原因带 HTTP 码时一并展示', async () => {
    const wrapper = mountDialog()
    await flushPromises()
    expect(document.body.textContent ?? '').toContain('HTTP 500')
    wrapper.unmount()
  })
})
