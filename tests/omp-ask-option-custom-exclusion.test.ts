/**
 * ask 弹窗「选项 / 自定义回答互斥」契约。
 *
 * 回归现场（v1.62.0）：自由输入框曾被做成「第 4 个选项」——打字时自动清掉已选项、
 * 点选项时**不清**文本。后者让「先打了自定义回答、再想改选选项」的用户答案被静默
 * 丢弃（点的选项进了草稿，但 buildAnswer 只看 custom，发出去的还是旧文本），表现为
 * 「无法修改选项」。
 *
 * 当时回退成「单选已选 → 输入框禁用」，但用户点不动输入框、必须先取消选项，表现为
 * 「没法直接填自定义回答」（2026-11-16 用户报）。现在的口径：输入框始终可编辑、
 * 默认展示在「自定义回答」项下，聚焦即放弃已选项并视为选中本项；点选项直接清空文本，
 * 不再弹确认。两个方向都只留一个答案，omp 的单选校验不会被双答案拒掉。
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

/** 点页脚最后一个按钮（ask 末题的「确认」） */
function clickConfirm(): void {
  const buttons = document.querySelectorAll('.ui-request-actions button')
  ;(buttons[buttons.length - 1] as HTMLElement).click()
}

describe('ask 选项与自定义回答互斥', () => {
  afterEach(() => {
    document.querySelectorAll('.my-dialog,.my-dialog__overlay').forEach((node) => node.remove())
  })

  it('自定义输入框默认可用，预选推荐项也不禁用', async () => {
    const { wrapper, host } = mountSingleSelect()
    await flushPromises()
    await flushPromises()

    const input = document.querySelector('.ask-option--custom input') as HTMLInputElement
    expect(input, '应有自由输入框').toBeTruthy()
    expect(input.disabled, '输入框应默认可用（点进来就能填）').toBe(false)
    expect(
      input.getAttribute('aria-label'),
      '自定义回答项应有明确标签（aria-label，视觉行与选项同构）',
    ).toBe(i18n.global.t('omp.askCustomLabel'))

    wrapper.unmount()
    host.remove()
  })

  it('聚焦输入框即改选「自定义回答」：选项让位，提交只发文本', async () => {
    const { respondUi, wrapper, host } = mountSingleSelect()
    await flushPromises()
    await flushPromises()

    const input = document.querySelector('.ask-option--custom input') as HTMLInputElement
    input.focus()
    await flushPromises()

    // 预选的 PostgreSQL 让位：草稿里只剩自定义回答一条
    const options = document.querySelectorAll<HTMLElement>('.ask-option--custom')
    expect(options.length).toBe(1)
    expect(document.querySelectorAll('.ask-option')[0]?.getAttribute('aria-pressed')).toBe('false')
    // 聚焦即选中：不再等打字。此前「有内容才算选中」会让聚焦后的行看不出
    // 处于选中态，与旁边选项的反馈不是一回事（2026-11-21 用户报）
    expect(document.querySelector('.ask-option--custom')?.classList.contains('is-chosen')).toBe(true)

    typeInto('.ask-option--custom input', '用 MySQL')
    await flushPromises()
    expect(document.querySelector('.ask-option--custom')?.classList.contains('is-chosen'), '聚焦即选中').toBe(true)
    await flushPromises()
    clickConfirm()
    await flushPromises()
    await flushPromises()

    expect(respondUi).toHaveBeenCalledTimes(1)
    const answers = respondUi.mock.calls[0]?.[1] as { answers: { selectedOptions: string[]; customInput?: string }[] }
    expect(answers.answers[0]).toEqual({ id: 'q1', selectedOptions: [], customInput: '用 MySQL' })

    wrapper.unmount()
    host.remove()
  })

  it('填了自定义回答后点选项：选项生效、文本清空，不会双发', async () => {
    const { respondUi, wrapper, host } = mountSingleSelect()
    await flushPromises()
    await flushPromises()

    const input = document.querySelector('.ask-option--custom input') as HTMLInputElement
    input.focus()
    await flushPromises()
    typeInto('.ask-option--custom input', '用 MySQL')
    await flushPromises()

    // 再点 SQLite：互斥规则要求只留一个——直接换，不再弹确认
    const second = document.querySelectorAll('.ask-option')[1] as HTMLElement
    second.click()
    await flushPromises()

    expect(document.querySelector('.myui-messagebox'), '换选项不应再弹确认').toBeFalsy()
    expect((document.querySelector('.ask-option--custom input') as HTMLInputElement).value, '点选项应清掉已填文本').toBe('')
    expect(document.querySelector('.ask-option--custom')?.classList.contains('is-chosen')).toBe(false)

    clickConfirm()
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

/**
 * omp 的 ask 工具会把 `Other (type your own)` 当成一个选项写进 arguments
 * （cli.js 里它是 TUI 的独立行 `{kind:"other"}`，RPC 路径原样透传给宿主）。
 *
 * 桌面端此前按 options 原样渲染，用户看到一个英文选项按钮：点它只是「选中」，
 * 仍要去下方点自定义输入卡才能填内容，表现为「点一下还要二次操作」
 * （2026-11-18 用户报）。现在自定义回答本身就是常驻输入卡，这个哨兵项
 * 必须从选项序列里剔除——它既不提供选项语义，又白占一个编号。
 */
describe('ask 的 Other 哨兵项不渲染为选项', () => {
  /** 挂一题，options 里混入 omp 追加的 Other 项 */
  function mountWithOther() {
    const respondUi = vi.fn().mockResolvedValue(undefined)
    const session = {
      state: {
        uiRequests: [
          {
            id: 'ui-ask-other',
            kind: 'ask',
            title: 'OMP',
            message: '',
            options: [],
            questions: [
              {
                id: 'q1',
                question: '用哪个数据库？',
                options: [{ label: 'PostgreSQL' }, { label: 'SQLite' }, { label: 'Other (type your own)' }],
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
    return { respondUi, wrapper, host }
  }

  afterEach(() => {
    document.querySelectorAll('.my-dialog').forEach((node) => node.remove())
  })

  it('Other 项不进选项序列，编号续在真实选项之后', async () => {
    const { wrapper, host } = mountWithOther()
    await flushPromises()
    await flushPromises()

    const labels = [...document.querySelectorAll('.ask-option:not(.ask-option--custom) .option-label')].map(
      (node) => (node.textContent ?? '').replace('推荐', '').trim(),
    )
    expect(labels).toEqual(['PostgreSQL', 'SQLite'])

    // 自定义回答的编号 = 真实选项数 + 1（不是 4）：Other 不再占位
    const customIndex = document.querySelector('.ask-option--custom .ask-index')?.textContent ?? ''
    expect(customIndex.trim()).toBe('3.')

    wrapper.unmount()
    host.remove()
  })

  it('Other 被剔除不影响提交：仍只发选项或文本', async () => {
    const { respondUi, wrapper, host } = mountWithOther()
    await flushPromises()
    await flushPromises()

    const input = document.querySelector('.ask-option--custom input') as HTMLInputElement
    input.focus()
    await flushPromises()
    typeInto('.ask-option--custom input', '用 MySQL')
    await flushPromises()
    clickConfirm()
    await flushPromises()
    await flushPromises()

    expect(respondUi).toHaveBeenCalledTimes(1)
    const answers = respondUi.mock.calls[0]?.[1] as { answers: { selectedOptions: string[]; customInput?: string }[] }
    expect(answers.answers[0]).toEqual({ id: 'q1', selectedOptions: [], customInput: '用 MySQL' })

    wrapper.unmount()
    host.remove()
  })
})

/**
 * 2026-11-21 用户报的四条 ask 交互缺陷。
 *
 * 1. 多题之间自定义回答串味：第 1 题打的字出现在第 2 题输入框（ask 分支每题
 *    独立草稿本无此患；串味出在 select 分支——omp 逐题转 select 的多选问卷，
 *    selectCustomText 跨帧不清空，见 tests/omp-select-custom-carryover.test.ts）。
 * 2. 填了自定义再点其他选项要过一道确认框，选不动。
 * 3. 自定义行的选中态与普通选项不是一回事（此前「有内容才算选中」+ 只上边框）。
 * 4. 自定义输入框里按左右键会切到别的选项，光标动不了。
 */
describe('ask 交互四条缺陷', () => {
  afterEach(() => {
    document.querySelectorAll('.my-dialog,.my-dialog__overlay').forEach((node) => node.remove())
  })

  it('自定义输入框里按左右键只移动光标，不切换选项', async () => {
    const { wrapper, host } = mountSingleSelect()
    await flushPromises()
    await flushPromises()

    const input = document.querySelector('.ask-option--custom input') as HTMLInputElement
    input.focus()
    await flushPromises()
    // 高亮索引由 aria-pressed 表达：方向键劫持会把选中项从预选的 PostgreSQL 改掉
    const pressedBefore = document.querySelector('.ask-option')?.getAttribute('aria-pressed')
    for (const key of ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown']) {
      input.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))
      await flushPromises()
    }
    expect(document.activeElement, '按键后焦点应留在输入框（光标归输入控件）').toBe(input)
    expect(document.querySelector('.ask-option')?.getAttribute('aria-pressed'), '方向键不应改选项').toBe(pressedBefore)

    wrapper.unmount()
    host.remove()
  })

  it('填了自定义回答后点其他选项：直接切换，不弹确认框', async () => {
    const { respondUi, wrapper, host } = mountSingleSelect()
    await flushPromises()
    await flushPromises()

    const input = document.querySelector('.ask-option--custom input') as HTMLInputElement
    input.focus()
    await flushPromises()
    typeInto('.ask-option--custom input', '用 MySQL')
    await flushPromises()

    ;(document.querySelectorAll('.ask-option')[1] as HTMLElement).click()
    await flushPromises()
    // 此前这里会弹「更换选项将清空自定义回答」确认框：不点确认就换不动选项
    expect(document.querySelector('.myui-messagebox, .el-message-box'), '不应再弹确认框').toBeFalsy()
    expect(document.querySelectorAll('.ask-option')[1]?.getAttribute('aria-pressed'), '选项应立即生效').toBe('true')
    expect((document.querySelector('.ask-option--custom input') as HTMLInputElement).value, '选项生效即清空文本').toBe('')
    expect(document.querySelector('.ask-option--custom')?.classList.contains('is-chosen')).toBe(false)

    clickConfirm()
    await flushPromises()
    await flushPromises()
    expect(respondUi).toHaveBeenCalledTimes(1)
    const answers = respondUi.mock.calls[0]?.[1] as { answers: { selectedOptions: string[]; customInput?: string }[] }
    expect(answers.answers[0]).toEqual({ id: 'q1', selectedOptions: ['SQLite'] })

    wrapper.unmount()
    host.remove()
  })

  it('自定义行的选中态与普通选项同一种视觉', async () => {
    const { wrapper, host } = mountSingleSelect()
    await flushPromises()
    await flushPromises()

    // 聚焦即选中：与普通选项的 is-chosen 同款淡青底，不再等打字
    const input = document.querySelector('.ask-option--custom input') as HTMLInputElement
    input.focus()
    await flushPromises()
    expect(document.querySelector('.ask-option--custom')?.classList.contains('is-chosen'), '聚焦即选中').toBe(true)
    const chosenBg = getComputedStyle(document.querySelector('.ask-option--custom')!).backgroundColor
    // 普通选项的选中底色作为基准：自定义行必须落在同一视觉上
    ;(document.querySelectorAll('.ask-option')[1] as HTMLElement).click()
    await flushPromises()
    await flushPromises()
    const optionBg = getComputedStyle(document.querySelectorAll('.ask-option')[1]!).backgroundColor
    expect(chosenBg, '自定义行选中底色应与普通选项一致').toBe(optionBg)
    expect(chosenBg).not.toBe('rgba(0, 0, 0, 0)')

    wrapper.unmount()
    host.remove()
  })
})
