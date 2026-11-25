/**
 * select 分支（omp 逐题转 select 的多选问卷）的自定义回答生命周期。
 *
 * 回归现场（2026-11-21 用户报）：第 1 题在「自定义回答」里打了字，收卷后 omp
 * 发第 2 题的新帧，输入框里仍留着第 1 题的文字——用户以为第 2 题的答案已经
 * 填好，实际按那次提交会把错题的答案发出去。同题续帧（omp 勾选后重发的轮询
 * 帧）必须保留文本，那是协议的一部分，不是新的一题。
 *
 * 同时覆盖：焦点在自定义输入框里按左右键时，方向键归光标、不切选项。
 */
import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'
import ElementPlus from 'element-plus'
import { setupMyUII18n } from 'myui'
import { i18n } from '@/languages'
import UiRequestDialog from '@/views/workbench/components/UiRequestDialog.vue'
import type { OmpSession } from '@/services/omp/rpc-client'

setupMyUII18n(i18n)

vi.mock('@/api/omp/commands', () => ({ openExternalUrl: vi.fn() }))

const OTHER = 'Other (type your own)'

/** 一帧多选问卷题（测试本地形状，不走 parseUiRequest） */
interface QuestionFrame {
  id: string
  kind: 'select'
  title: string
  message: string
  selectionMarker: string
  checkedIndices: number[]
  markableCount: number
  options: Array<{ label: string; value: string }>
}

/**
 * 两个可勾选项 + Other + 收卷行。
 *
 * message 是题目身份（渲染在 .ui-request-message）：换题必然换题干，同题续帧
 * 题干不变（id 会变——omp 重发即新请求，见 omp-select-multi-checkbox.test.ts
 * 的 ui-multi-1 → ui-multi-2；title 也不能比，引擎侧对 select 恒为 'OMP'）。
 */
function questionFrame(id: string, message: string, labels: [string, string]): QuestionFrame {
  return {
    id,
    kind: 'select' as const,
    title: 'OMP',
    message,
    selectionMarker: 'checkbox',
    checkedIndices: [],
    markableCount: 2,
    options: [
      { label: labels[0], value: labels[0] },
      { label: labels[1], value: labels[1] },
      { label: OTHER, value: OTHER },
      { label: 'Next →', value: 'Next →' },
    ],
  }
}

/** 挂一帧 select；返回可整体换 props 的句柄（props.session 是浅响应式，必须整份换） */
function mountSelect(frame: QuestionFrame) {
  const respondUi = vi.fn().mockResolvedValue(undefined)
  const session = { state: { uiRequests: [frame] }, respondUi } as unknown as OmpSession
  const host = document.createElement('div')
  document.body.appendChild(host)
  const wrapper = mount(UiRequestDialog, {
    props: { session },
    attachTo: host,
    global: { plugins: [ElementPlus, i18n] },
  })
  return { respondUi, wrapper, host, session }
}

/** 原生 input 事件写值：Vue 3 的 v-model 认这个（teleport 里拿不到 wrapper.setValue） */
function typeInto(selector: string, value: string): void {
  const input = document.querySelector(selector) as HTMLInputElement | null
  if (!input) throw new Error(`找不到输入框：${selector}`)
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set
  setter?.call(input, value)
  input.dispatchEvent(new Event('input', { bubbles: true }))
}

afterEach(() => {
  document.querySelectorAll('.my-dialog,.my-dialog__overlay').forEach((node) => node.remove())
})

describe('select 分支：自定义回答换题清空', () => {
  it('换题后输入框不残留上一题的文字', async () => {
    const first = questionFrame('ui-sel-1', '第 1 题', ['A', 'B'])
    const { respondUi, wrapper, host } = mountSelect(first)
    await flushPromises()
    await flushPromises()

    typeInto('.select-custom input', '第一题的答案')
    await flushPromises()
    expect((document.querySelector('.select-custom input') as HTMLInputElement).value).toBe('第一题的答案')

    // omp 收卷后发下一题的新帧：题干与选项都不同，必然判为换题
    const second = questionFrame('ui-sel-2', '第 2 题', ['C', 'D'])
    await wrapper.setProps({ session: { state: { uiRequests: [second] }, respondUi } as unknown as OmpSession })
    await flushPromises()
    await flushPromises()

    expect((document.querySelector('.select-custom input') as HTMLInputElement).value, '换题必须清空').toBe('')

    wrapper.unmount()
    host.remove()
  })

  it('两题选项一字不差时也按换题清空（只比选项序列会漏）', async () => {
    const first = questionFrame('ui-sel-1', '第 1 题：要哪些能力？', ['缓存', '队列'])
    const { respondUi, wrapper, host } = mountSelect(first)
    await flushPromises()
    await flushPromises()

    typeInto('.select-custom input', '第一题的答案')
    await flushPromises()

    // 第 2 题选项完全相同，只有题干不同——问卷里完全可能这样问
    const second = questionFrame('ui-sel-2', '第 2 题：还要哪些能力？', ['缓存', '队列'])
    await wrapper.setProps({ session: { state: { uiRequests: [second] }, respondUi } as unknown as OmpSession })
    await flushPromises()
    await flushPromises()

    expect((document.querySelector('.select-custom input') as HTMLInputElement).value, '题干不同即换题').toBe('')
    expect(document.querySelector('.ui-request-message')?.textContent, '题干应已换成第 2 题').toContain('还要哪些能力')

    wrapper.unmount()
    host.remove()
  })

  it('同题续帧（勾选后重发）保留已输入的自定义文本', async () => {
    const first = questionFrame('ui-multi-1', '要装哪些依赖？', ['vue', 'pinia'])
    const { respondUi, wrapper, host } = mountSelect(first)
    await flushPromises()
    await flushPromises()

    typeInto('.select-custom input', '补充说明')
    await flushPromises()
    // omp 勾选后重发的同题帧：id 变（omp 重发即新请求）、题干不变、checkedIndices 变
    const continuation = { ...questionFrame('ui-multi-2', '要装哪些依赖？', ['vue', 'pinia']), checkedIndices: [0] }
    await wrapper.setProps({ session: { state: { uiRequests: [continuation] }, respondUi } as unknown as OmpSession })
    await flushPromises()
    await flushPromises()

    expect((document.querySelector('.select-custom input') as HTMLInputElement).value, '同题续帧不清空').toBe('补充说明')

    wrapper.unmount()
    host.remove()
  })
})

describe('select 分支：输入控件内方向键归光标', () => {
  it('自定义输入框里按左右键不切换选项、不搬焦点', async () => {
    const { wrapper, host } = mountSelect(questionFrame('ui-sel-1', '第 1 题', ['A', 'B']))
    await flushPromises()
    await flushPromises()

    const input = document.querySelector('.select-custom input') as HTMLInputElement
    input.focus()
    await flushPromises()
    const before = [...document.querySelectorAll('.ui-request-card')].findIndex((node) =>
      node.classList.contains('is-active'),
    )
    for (const key of ['ArrowRight', 'ArrowLeft', 'ArrowDown', 'ArrowUp']) {
      input.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))
      await flushPromises()
    }
    expect(document.activeElement, '焦点应留在输入框').toBe(input)
    const after = [...document.querySelectorAll('.ui-request-card')].findIndex((node) =>
      node.classList.contains('is-active'),
    )
    expect(after, '方向键不应切换选项').toBe(before)

    wrapper.unmount()
    host.remove()
  })
})
