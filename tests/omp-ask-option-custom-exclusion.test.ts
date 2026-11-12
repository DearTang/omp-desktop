/**
 * ask 弹窗「选项 / 自定义回答互斥」契约。
 *
 * 回归现场（v1.62.0 → 当前）：自由输入框曾被做成「第 4 个选项」——方向键循环到它、
 * Enter/空格替它聚焦，且打字时自动清掉已选项、点选项时**不清**文本。后者让
 * 「先打了自定义回答、再想改选选项」的用户答案被静默丢弃（点的选项进了草稿，
 * 但 buildAnswer 只看 custom，发出去的还是旧文本），表现为「无法修改选项」。
 *
 * 本文件钉住回退后的口径：单选已选 → 输入框禁用（omp 拒绝两者并存的答案），
 * 用户在两个答案之间明确二选一，不会走到双答案。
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

/** 挂一个只含单题单选的 ask 请求；返回宿主替身与真实 DOM 查询句柄 */
function mountSingleSelect() {
  const respondUi = vi.fn().mockResolvedValue(undefined)
  const session = {
    state: {
      uiRequests: [
        {
          id: 'ui-ask-1',
          kind: 'ask',
          title: 'OMP',
          message: '',
          options: [],
          questions: [
            {
              id: 'q1',
              question: '用哪个数据库？',
              options: [{ label: 'PostgreSQL' }, { label: 'SQLite' }],
              multi: false,
              recommended: 0,
            },
          ],
        },
      ],
    },
    respondUi,
  } as unknown as OmpSession
  const host = document.createElement('div')
  document.body.appendChild(host)
  const wrapper = mount(UiRequestDialog, {
    props: { session },
    attachTo: host,
    global: { plugins: [ElementPlus, i18n] },
  })
  return { respondUi, session, wrapper, host }
}

/** 原生 input 事件写值：Vue 3 的 v-model 认这个（wrapper.setValue 拿不到 teleport 里的节点） */
function typeInto(selector: string, value: string): void {
  const input = document.querySelector(selector) as HTMLInputElement | null
  if (!input) throw new Error(`找不到输入框：${selector}`)
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set
  setter?.call(input, value)
  input.dispatchEvent(new Event('input', { bubbles: true }))
}

describe('ask 选项与自定义回答互斥', () => {
  afterEach(() => {
    document.querySelectorAll('.el-dialog').forEach((node) => node.remove())
  })

  it('单选预选 recommended 时输入框禁用，不会与选项构成双答案', async () => {
    const { wrapper, host } = mountSingleSelect()
    await flushPromises()
    await flushPromises()

    const input = document.querySelector('.ask-option--custom input') as HTMLInputElement
    expect(input, '应有自由输入框').toBeTruthy()
    // 预选了推荐项 → 输入框必须禁用：omp 的单选校验拒绝「选项 + 文本」并存
    expect(input.disabled, '预选推荐项后输入框应禁用').toBe(true)

    wrapper.unmount()
    host.remove()
  })

  it('取消已选项后输入框解锁，可以改填自定义回答', async () => {
    const { wrapper, host } = mountSingleSelect()
    await flushPromises()
    await flushPromises()

    // 点已选项 = 取消选择（用户想要空答案）
    const first = document.querySelectorAll('.ask-option')[0] as HTMLElement
    first.click()
    await flushPromises()

    const input = document.querySelector('.ask-option--custom input') as HTMLInputElement
    expect(input.disabled, '取消选择后输入框应解锁').toBe(false)
    typeInto('.ask-option--custom input', '用 MySQL')
    await flushPromises()

    wrapper.unmount()
    host.remove()
  })

  it('填了自定义回答后点选项：选项生效、文本清空，不会双发', async () => {
    const { respondUi, wrapper, host } = mountSingleSelect()
    await flushPromises()
    await flushPromises()

    // 先取消预选 → 填自定义回答
    ;(document.querySelectorAll('.ask-option')[0] as HTMLElement).click()
    await flushPromises()
    typeInto('.ask-option--custom input', '用 MySQL')
    await flushPromises()

    // 再点 SQLite：互斥规则要求只留一个——选项生效，文本清掉
    const second = document.querySelectorAll('.ask-option')[1] as HTMLElement
    second.click()
    await flushPromises()

    const input = document.querySelector('.ask-option--custom input') as HTMLInputElement
    expect(input.disabled, '选了选项后输入框应禁用').toBe(true)
    expect(input.value, '点选项应清掉已填文本').toBe('')

    const buttons = document.querySelectorAll('.ui-request-actions button')
    ;(buttons[buttons.length - 1] as HTMLElement).click()
    await flushPromises()
    await flushPromises()

    expect(respondUi).toHaveBeenCalledTimes(1)
    const answers = respondUi.mock.calls[0]?.[1] as { answers: { selectedOptions: string[]; customInput?: string }[] }
    const answer = answers.answers[0]
    // 双答案会让 omp 拒掉整份响应：这里必须只有一个非空
    const filled = [answer.selectedOptions.length > 0, Boolean(answer.customInput)].filter(Boolean)
    expect(filled, '单选答案不允许选项与文本并存').toHaveLength(1)
    expect(answer.selectedOptions).toEqual(['SQLite'])

    wrapper.unmount()
    host.remove()
  })
})
