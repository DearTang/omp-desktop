/**
 * form 提问弹窗的提交契约（omp 19.1.0+ 的 ask 工具）。
 *
 * 19.1.0 起 RPC 宿主必须处理 `{ method:'form', html }` 并以
 * `extension_ui_response { id, data }` 应答；桌面端此前不认 form，把提问
 * 降级成「仅关闭」弹窗并回 cancelled，ask 工具以 isError 收场
 * （会话日志：`Ask tool was cancelled by the user`）。
 *
 * 这里钉三条最易错的：
 * - 提交键是控件 name，多选发字符串数组、number 发数字（omp YSp 的 lpl/rot
 *   校验对类型与字段名都是整份拒绝）；
 * - HTML 里的 checked/selected 作为初值预选（模型的推荐答案）；
 * - 必填未齐不再禁用提交：omp 19.2 起只标记缺失项、照样收下应答。
 */
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'
import ElementPlus from 'element-plus'
import { i18n } from '@/languages'
import { setupMyUII18n } from 'myui'
import type { Mock } from 'vitest'
import UiRequestDialog from '@/views/workbench/components/UiRequestDialog.vue'
import { applyFrame, createTranscriptState } from '@/services/omp/transcript'
import type { TranscriptState } from '@/services/omp/transcript'
import type { RawFrame } from '@/api/omp/types'

setupMyUII18n(i18n)
// 断言失败时 wrapper.unmount() 不会执行，残留弹窗会污染后一个测试的
// document 查询（两个弹窗的按钮混在一起）。自动卸载兜住这条。
enableAutoUnmount(afterEach)

/** 真实解析链路：form 帧进 transcript state（不手搓 uiRequests 形状） */
function sessionWithForm(html: string): { respondUi: Mock; state: TranscriptState } {
  const state = createTranscriptState()
  applyFrame(state, {
    type: 'extension_ui_request',
    id: 'ui-form-1',
    method: 'form',
    html,
  } as never as RawFrame)
  const respondUi: Mock = vi.fn().mockResolvedValue(undefined)
  return { respondUi, state }
}

function mountDialog(session: unknown) {
  // MyDialog 走 teleport 到 body，wrapper.find 看不到弹层内容——从 document 取
  return mount(UiRequestDialog, {
    props: { session: session as never },
    global: { plugins: [i18n, ElementPlus] },
    attachTo: document.body,
  })
}

const FORM_HTML = `<form>
  <fieldset>
    <legend>落地语义</legend>
    <label><input type="radio" name="branchOnOpen" value="worktree" checked> worktree 隔离</label>
    <label><input type="radio" name="branchOnOpen" value="checkout"> 直接 checkout</label>
    <label><input type="checkbox" name="tags" value="a" checked> A</label>
    <label><input type="checkbox" name="tags" value="b"> B</label>
    <input type="text" name="note" value="先看 P1">
    <input type="number" name="limit" value="20">
  </fieldset>
</form>`

describe('UiRequestDialog form 分支', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('提交形状：name 为键，多选发数组、number 发数字', async () => {
    const { respondUi, state } = sessionWithForm(FORM_HTML)
    const wrapper = mountDialog({ state, respondUi })
    await flushPromises()

    // 分区标题与字段标签上屏
    const titles = [...document.querySelectorAll('.form-section-title')].map((node) => node.textContent ?? '')
    expect(titles).toContain('落地语义')
    const labels = [...document.querySelectorAll('.form-field-label')].map((node) => node.textContent ?? '')
    // radio 组的展示名取组内第一个选项的 label 文字（「worktree 隔离」），
    // 无 label 的裸控件才退回 name（note / limit）
    expect(labels).toContain('worktree 隔离')
    expect(labels).toContain('note')
    expect(labels).toContain('limit')

    // 初值来自 HTML 的 checked（模型的推荐答案）：worktree 与 A 已选中
    const cards = [...document.querySelectorAll<HTMLButtonElement>('.ui-request-card')]
    const chosen = cards.filter((card) => card.classList.contains('is-active')).length
    expect(chosen, 'radio worktree + checkbox a 预选').toBe(2)

    // 勾上 B 再提交：多选必须是数组（不是拼接字符串）
    const bCard = cards.find((card) => (card.textContent ?? '').includes('B'))
    bCard?.click()
    await flushPromises()

    const buttons = [...document.querySelectorAll<HTMLButtonElement>('.my-button')]
    const submit = buttons.find((button) => (button.textContent ?? '').includes('确认'))
    submit?.click()
    await flushPromises()

    expect(respondUi).toHaveBeenCalledTimes(1)
    const [requestId, fields] = respondUi.mock.calls[0] as [string, Record<string, unknown>]
    expect(requestId).toBe('ui-form-1')
    const data = fields.data as Record<string, unknown>
    expect(data.branchOnOpen, '单选发字符串').toBe('worktree')
    expect(data.tags, '多选发字符串数组').toEqual(['a', 'b'])
    expect(data.note, 'text 发字符串').toBe('先看 P1')
    expect(data.limit, 'number 发数字').toBe(20)
    // data 里不能出现 options/questions 之类的旧协议键
    expect(Object.keys(data).sort()).toEqual(['branchOnOpen', 'limit', 'note', 'tags'])

    wrapper.unmount()
  })

  it('必填未齐时仍可提交（omp 19.2 只标记缺失项，不拦截应答）', async () => {
    const { respondUi, state } = sessionWithForm(
      '<form><input type="text" name="why" required placeholder="说明原因"></form>',
    )
    const wrapper = mountDialog({ state, respondUi })
    await flushPromises()

    const submit = [...document.querySelectorAll<HTMLButtonElement>('.my-button')].find((button) =>
      (button.textContent ?? '').includes('确认'),
    )
    expect(submit?.disabled, '必填文本为空时不再禁用').toBe(false)
    expect(document.body.textContent, '仍给出未填完提示').toContain('也可以直接提交')
    submit?.click()
    await flushPromises()
    expect(respondUi).toHaveBeenCalledTimes(1)
    const [, fields] = respondUi.mock.calls[0] as [string, Record<string, unknown>]
    expect(fields.data, '空必填原样提交').toEqual({ why: '' })

    wrapper.unmount()
  })

  it('取消走 cancelled（与 omp 的 CancelUiResponse 契约一致）', async () => {
    const { respondUi, state } = sessionWithForm(FORM_HTML)
    const wrapper = mountDialog({ state, respondUi })
    await flushPromises()

    const cancel = [...document.querySelectorAll<HTMLButtonElement>('.my-button')].find((button) =>
      (button.textContent ?? '').includes('取消'),
    )
    cancel?.click()
    await flushPromises()

    expect(respondUi).toHaveBeenCalledWith('ui-form-1', { cancelled: true })

    wrapper.unmount()
  })

  it('提交形态对齐 omp 校验：单个 checkbox 发字符串，未选中的单选不带键', async () => {
    const { respondUi, state } = sessionWithForm(
      '<form>'
      + '<label><input type="checkbox" name="agree" value="yes"> 同意</label>'
      + '<label><input type="radio" name="env" value="dev"> dev</label>'
      + '<label><input type="radio" name="env" value="prod"> prod</label>'
      + '</form>',
    )
    const wrapper = mountDialog({ state, respondUi })
    await flushPromises()

    /** 点确认并返回刚发出去的 data；respondUi 第二个参数的形状由被测组件决定 */
    async function submit(): Promise<Record<string, unknown>> {
      const button = [...document.querySelectorAll<HTMLButtonElement>('.my-button')].find(
        (item) => (item.textContent ?? '').includes('确认'),
      )
      button?.click()
      await flushPromises()
      const sent = respondUi.mock.calls.at(-1)?.[1] as { data: Record<string, unknown> }
      return sent.data
    }

    // 什么都不勾直接提交：两个键都不该出现（数组 / 空串都会被 omp 整份拒绝）
    expect(await submit()).toEqual({})

    // 勾上单个 checkbox：发字符串而不是数组
    document.querySelector<HTMLButtonElement>('.ui-request-card')?.click()
    await flushPromises()
    expect(await submit()).toEqual({ agree: 'yes' })
    wrapper.unmount()
  })
})
