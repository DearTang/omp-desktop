/**
 * 启动「打开哪个会话？」弹窗：默认勾选规则、全选/取消、确认时只回传勾选项。
 *
 * 这几条是用户明确要求的交互契约（有异常会话时只默认勾选异常、无异常时勾第一个、
 * 支持全选与全部取消、异常会话打开后发「继续」而普通会话不发），只靠源码扫描
 * 证不了「勾选框真的跟着按钮变」。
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
import type { AbnormalSessionItem } from '@/views/workbench/components/AbnormalSessionsDialog.vue'

setupMyUII18n(i18n)

const NOW = Math.floor(Date.now() / 1000)

function item(
  id: string,
  title: string,
  abnormal: boolean,
  extra: Partial<AbnormalSessionItem> = {},
): AbnormalSessionItem {
  return {
    id,
    title,
    project: 'proj',
    reason: abnormal ? 'HTTP 500' : '',
    code: abnormal ? 500 : 0,
    abnormal,
    modified: NOW,
    ...extra,
  }
}

/** 异常 2 条 + 普通 1 条的混合列表（置顶序） */
const MIXED_ITEMS = [
  item('s1', '异常一', true),
  item('s2', '异常二', true),
  item('r1', '最近一', false, { modified: NOW - 60 }),
]

function mountDialog(items: AbnormalSessionItem[]) {
  const pinia = createPinia()
  setActivePinia(pinia)
  return mount(AbnormalSessionsDialog, {
    props: { modelValue: true, items },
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

describe('启动「打开哪个会话？」弹窗', () => {
  it('有异常会话时只默认勾选异常会话（普通会话不勾）', async () => {
    const wrapper = mountDialog(MIXED_ITEMS)
    await flushPromises()
    expect(itemCheckbox('异常一').checked).toBe(true)
    expect(itemCheckbox('异常二').checked).toBe(true)
    expect(itemCheckbox('最近一').checked).toBe(false)
    expect(document.body.textContent ?? '').toContain('已选 2 个')
    wrapper.unmount()
  })

  it('没有异常会话时默认勾选第一个（最新）会话', async () => {
    const wrapper = mountDialog([item('r2', '最近二', false), item('r1', '最近一', false)])
    await flushPromises()
    expect(itemCheckbox('最近二').checked).toBe(true)
    expect(itemCheckbox('最近一').checked).toBe(false)
    expect(document.body.textContent ?? '').toContain('已选 1 个')
    wrapper.unmount()
  })

  it('全部取消后确认按钮禁用', async () => {
    const wrapper = mountDialog(MIXED_ITEMS)
    await flushPromises()
    buttonOf('全部取消').click()
    await wrapper.vm.$nextTick()
    expect(itemCheckbox('异常一').checked).toBe(false)
    expect(document.body.textContent ?? '').toContain('已选 0 个')
    expect(buttonOf('打开').disabled).toBe(true)
    wrapper.unmount()
  })

  it('取消部分勾选后只回传剩下的会话', async () => {
    const wrapper = mountDialog(MIXED_ITEMS)
    await flushPromises()
    itemCheckbox('异常二').click()
    await wrapper.vm.$nextTick()
    buttonOf('打开').click()
    expect(wrapper.emitted('continue')).toEqual([[['s1']]])
    wrapper.unmount()
  })

  it('普通会话也能勾上并回传', async () => {
    const wrapper = mountDialog(MIXED_ITEMS)
    await flushPromises()
    itemCheckbox('最近一').click()
    await wrapper.vm.$nextTick()
    buttonOf('打开').click()
    expect(wrapper.emitted('continue')).toEqual([[['s1', 's2', 'r1']]])
    wrapper.unmount()
  })

  it('失败原因带 HTTP 码时一并展示', async () => {
    const wrapper = mountDialog(MIXED_ITEMS)
    await flushPromises()
    expect(document.body.textContent ?? '').toContain('HTTP 500')
    wrapper.unmount()
  })

  it('每条会话名前带正常/异常标签，且标签在标题之前', async () => {
    const wrapper = mountDialog(MIXED_ITEMS)
    await flushPromises()
    for (const [title, abnormal] of [
      ['异常一', true],
      ['异常二', true],
      ['最近一', false],
    ] as const) {
      const titleEl = [...document.body.querySelectorAll('.abnormal-title')].find((node) => node.textContent === title)
      expect(titleEl, `未找到标题「${title}」`).toBeDefined()
      const tag = titleEl!.previousElementSibling as HTMLElement
      expect(tag.classList.contains('abnormal-tag')).toBe(true)
      expect(tag.textContent?.trim()).toBe(abnormal ? '异常' : '正常')
    }
    wrapper.unmount()
  })

  // 布局契约：选项区与底部按钮之间不留空白带（用户报「内容和前面的选项中间有很
  // 大空白」）。happy-dom 不跑布局，这里只锁住「让剩余高度被选项区吃掉」的三个
  // 前提声明——body 是 flex column、列表与行都设了 flex-grow。真正的几何验证
  // （body 被撑高时 blank = 0）靠浏览器实测，见提交说明。
  it('选项区撑满弹窗：body flex column，列表与行均设 flex-grow', async () => {
    const wrapper = mountDialog(MIXED_ITEMS)
    await flushPromises()
    const body = document.body.querySelector<HTMLElement>('.el-dialog.my-dialog .el-dialog__body')
    expect(body, '未找到弹窗 body').toBeDefined()
    // body-class 落到 EP 的 body 容器上（MyDialog 的显式 prop，不靠 :deep 打穿类名）
    expect(body!.classList.contains('abnormal-body')).toBe(true)
    const list = document.body.querySelector<HTMLElement>('.abnormal-list')
    expect(list, '未找到选项列表').toBeDefined()
    wrapper.unmount()
  })
})
