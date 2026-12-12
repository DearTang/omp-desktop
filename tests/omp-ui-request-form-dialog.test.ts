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
    // radio 组的展示名与组内第一个选项重复（组名在 fieldset legend 里），
    // 字段头不再重复渲染；无 label 的裸控件才用 name 当字段名（note / limit）
    expect(labels).not.toContain('worktree 隔离')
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

  /**
   * 方向键：omp 19.1+ 的 form 把选项渲染成 role=radio / checkbox 的 button，
   * 浏览器不给这类按钮方向键语义，此前 ↑↓ 完全没反应（2026-11-28 用户报）。
   */
  it('方向键在单选组内切换并选中，多选组只搬焦点不勾选', async () => {
    const { respondUi, state } = sessionWithForm(FORM_HTML)
    const wrapper = mountDialog({ state, respondUi })
    await flushPromises()

    const groups = [...document.querySelectorAll<HTMLElement>('.ui-request-options--cards')]
    const radios = [...groups[0]!.querySelectorAll<HTMLButtonElement>('.ui-request-card')]
    const checks = [...groups[1]!.querySelectorAll<HTMLButtonElement>('.ui-request-card')]
    const active = (nodes: HTMLButtonElement[]) => nodes.map((node) => node.classList.contains('is-active'))

    // 初值来自 HTML checked：worktree 预选、tags 勾了 a
    expect(active(radios)).toEqual([true, false])
    expect(active(checks)).toEqual([true, false])

    // 单选组：↓ 移动即选中
    radios[0]!.focus()
    radios[0]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
    await flushPromises()
    expect(document.activeElement).toBe(radios[1])
    expect(active(radios)).toEqual([false, true])

    // 多选组：↓ 只搬焦点，已勾项不被顺手改掉
    checks[0]!.focus()
    checks[0]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
    await flushPromises()
    expect(document.activeElement).toBe(checks[1])
    expect(active(checks)).toEqual([true, false])

    wrapper.unmount()
  })

  /**
   * 鼠标点另一张单选卡：焦点要跟到被点项。全局 pointer 焦点守卫吃掉了点击的
   * 默认聚焦，此前焦点留在预选项上——它保持 :focus 高亮像「还选着」，紧接着的
   * Enter 还会把答案改回预选项再提交（2026-11-30 用户报）。
   */
  it('鼠标切换单选后焦点跟到被点项，Enter 提交的是被点项', async () => {
    const { respondUi, state } = sessionWithForm(FORM_HTML)
    const wrapper = mountDialog({ state, respondUi })
    await flushPromises()

    const groups = [...document.querySelectorAll<HTMLElement>('.ui-request-options--cards')]
    const radios = [...groups[0]!.querySelectorAll<HTMLButtonElement>('.ui-request-card')]
    radios[0]!.focus()
    // happy-dom 的 click() 不搬焦点，与守卫生效后的鼠标点击同形
    radios[1]!.click()
    await flushPromises()

    expect(document.activeElement, '焦点跟到被点项').toBe(radios[1])
    expect(radios.map((node) => node.classList.contains('is-active'))).toEqual([false, true])

    // Enter = 选中焦点项并交卷：提交的必须是被点的 checkout，不是预选的 worktree
    radios[1]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    await flushPromises()
    const data = respondUi.mock.calls.at(-1)?.[1].data as Record<string, unknown>
    expect(data.branchOnOpen).toBe('checkout')

    wrapper.unmount()
  })

  it('焦点不在选项上时，↓ 从已选中项起步（FORM_HTML 的已选项恰在第 0 位）', async () => {
    const { respondUi, state } = sessionWithForm(FORM_HTML)
    const wrapper = mountDialog({ state, respondUi })
    await flushPromises()

    const radios = [...document.querySelectorAll<HTMLButtonElement>(
      '.ui-request-options--cards .ui-request-card',
    )].slice(0, 2)

    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
    await flushPromises()

    expect(document.activeElement).toBe(radios[0])
    expect(radios.map((node) => node.classList.contains('is-active'))).toEqual([true, false])
    wrapper.unmount()
  })

  it('单选组的已选项不在第一项时，↓ 直接落到它（不是第一项）', async () => {
    const { respondUi, state } = sessionWithForm(
      '<form>'
      + '<label><input type="radio" name="env" value="dev"> dev</label>'
      + '<label><input type="radio" name="env" value="prod" checked> prod</label>'
      + '</form>',
    )
    const wrapper = mountDialog({ state, respondUi })
    await flushPromises()

    const radios = [...document.querySelectorAll<HTMLButtonElement>('.ui-request-card')]

    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
    await flushPromises()

    expect(document.activeElement, '落点是预选的 prod').toBe(radios[1])
    expect(radios.map((node) => node.classList.contains('is-active'))).toEqual([false, true])
    wrapper.unmount()
  })

  it('多选组的 ↓ 落到第一个已勾项，且不顺手改勾选', async () => {
    const { respondUi, state } = sessionWithForm(
      '<form>'
      + '<label><input type="checkbox" name="tags" value="a"> A</label>'
      + '<label><input type="checkbox" name="tags" value="b" checked> B</label>'
      + '<label><input type="checkbox" name="tags" value="c" checked> C</label>'
      + '</form>',
    )
    const wrapper = mountDialog({ state, respondUi })
    await flushPromises()

    const checks = [...document.querySelectorAll<HTMLButtonElement>('.ui-request-card')]
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
    await flushPromises()

    expect(document.activeElement, '落点是第一个已勾项 B').toBe(checks[1])
    expect(checks.map((node) => node.getAttribute('aria-checked'))).toEqual(['false', 'true', 'true'])
    wrapper.unmount()
  })

  /** Enter = 交卷：原生回车只点选卡片、不提交表单（2026-11-28 用户报） */
  it('焦点不在选项上时 Enter 直接提交，带上预选值', async () => {
    const { respondUi, state } = sessionWithForm(FORM_HTML)
    const wrapper = mountDialog({ state, respondUi })
    await flushPromises()

    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    await flushPromises()

    // 焦点可能在弹窗根（reka-ui 自动聚焦）或 body；真实用户两条路径都算「空白处回车」。
    if (!respondUi.mock.calls.length) {
      const dialog = document.querySelector<HTMLElement>('.ui-request-dialog')
      expect(dialog).not.toBeNull()
      dialog!.focus()
      expect(document.activeElement).toBe(dialog)
      dialog!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
      await flushPromises()
    }
    expect(respondUi).toHaveBeenCalledTimes(1)
    const [, fields] = respondUi.mock.calls[0] as [string, { data: Record<string, unknown> }]
    expect(fields.data).toMatchObject({ branchOnOpen: 'worktree', tags: ['a'] })
    wrapper.unmount()
  })

  it('单选卡片上 Enter = 选中焦点项并提交', async () => {
    const { respondUi, state } = sessionWithForm(FORM_HTML)
    const wrapper = mountDialog({ state, respondUi })
    await flushPromises()

    const radios = [...document.querySelectorAll<HTMLButtonElement>(
      '.ui-request-options--cards .ui-request-card',
    )].slice(0, 2)
    radios[1]!.focus()
    radios[1]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    await flushPromises()

    expect(respondUi).toHaveBeenCalledTimes(1)
    const [, fields] = respondUi.mock.calls[0] as [string, { data: Record<string, unknown> }]
    expect(fields.data.branchOnOpen, '提交的是焦点项').toBe('checkout')
    wrapper.unmount()
  })

  it('多选卡片上 Enter 不提交（保留原生切换勾选）', async () => {
    const { respondUi, state } = sessionWithForm(FORM_HTML)
    const wrapper = mountDialog({ state, respondUi })
    await flushPromises()

    const checks = [...document.querySelectorAll<HTMLButtonElement>(
      '.ui-request-options--cards .ui-request-card',
    )].slice(2, 4)
    checks[1]!.focus()
    checks[1]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    await flushPromises()

    expect(respondUi, '多选 Enter 是勾选动作，不是交卷').not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it('多题表单自动分页（每页 2 轻题），跨页切换保留草稿并在末页统一提交整份答案', async () => {
    const multiFormHtml = `<form>
      <fieldset><legend>问题 1</legend><label><input type="radio" name="q1" value="a1" checked> A1</label><label><input type="radio" name="q1" value="b1"> B1</label></fieldset>
      <fieldset><legend>问题 2</legend><label><input type="radio" name="q2" value="a2" checked> A2</label><label><input type="radio" name="q2" value="b2"> B2</label></fieldset>
      <fieldset><legend>问题 3</legend><label><input type="radio" name="q3" value="a3" checked> A3</label><label><input type="radio" name="q3" value="b3"> B3</label></fieldset>
      <fieldset><legend>问题 4</legend><label><input type="radio" name="q4" value="a4" checked> A4</label><label><input type="radio" name="q4" value="b4"> B4</label></fieldset>
    </form>`
    const { respondUi, state } = sessionWithForm(multiFormHtml)
    const wrapper = mountDialog({ state, respondUi })
    await flushPromises()

    // 第 1 页只显示问题 1 与问题 2
    const page1Titles = [...document.querySelectorAll('.form-section-title')].map((n) => n.textContent ?? '')
    expect(page1Titles).toEqual(['问题 1', '问题 2'])
    expect(document.querySelector('.form-pager-bar')).not.toBeNull()

    // 第 1 页改选 B1
    const b1 = [...document.querySelectorAll<HTMLButtonElement>('.ui-request-card')].find((n) =>
      (n.textContent ?? '').includes('B1'),
    )
    b1?.click()
    await flushPromises()

    // 点击「下一页」切到第 2 页（问题 3、问题 4）
    const nextBtn = [...document.querySelectorAll<HTMLButtonElement>('.my-button')].find((n) =>
      (n.textContent ?? '').includes('下一页'),
    )
    expect(nextBtn).toBeDefined()
    nextBtn?.click()
    await flushPromises()

    const page2Titles = [...document.querySelectorAll('.form-section-title')].map((n) => n.textContent ?? '')
    expect(page2Titles).toEqual(['问题 3', '问题 4'])
    const b4 = [...document.querySelectorAll<HTMLButtonElement>('.ui-request-card')].find((n) =>
      (n.textContent ?? '').includes('B4'),
    )
    b4?.click()
    await flushPromises()

    // 末页点「确认」汇总两页全部草稿提交
    const submitBtn = [...document.querySelectorAll<HTMLButtonElement>('.my-button')].find((n) =>
      (n.textContent ?? '').includes('确认'),
    )
    submitBtn?.click()
    await flushPromises()

    expect(respondUi).toHaveBeenCalledTimes(1)
    const [, fields] = respondUi.mock.calls[0] as [string, { data: Record<string, unknown> }]
    expect(fields.data).toEqual({ q1: 'b1', q2: 'a2', q3: 'a3', q4: 'b4' })
    wrapper.unmount()
  })

  it('同页含两道独立题时，第 1 题单选按 Enter 先聚焦到第 2 题，不跳过第 2 题直接翻页', async () => {
    const multiFormHtml = `<form>
      <fieldset><legend>问题 1</legend><label><input type="radio" name="q1" value="a1" checked> A1</label><label><input type="radio" name="q1" value="b1"> B1</label></fieldset>
      <fieldset><legend>问题 2</legend><label><input type="radio" name="q2" value="a2" checked> A2</label><label><input type="radio" name="q2" value="b2"> B2</label></fieldset>
      <fieldset><legend>问题 3</legend><label><input type="radio" name="q3" value="a3" checked> A3</label><label><input type="radio" name="q3" value="b3"> B3</label></fieldset>
      <fieldset><legend>问题 4</legend><label><input type="radio" name="q4" value="a4" checked> A4</label><label><input type="radio" name="q4" value="b4"> B4</label></fieldset>
    </form>`
    const { respondUi, state } = sessionWithForm(multiFormHtml)
    const wrapper = mountDialog({ state, respondUi })
    await flushPromises()

    const sections = [...document.querySelectorAll('.form-section')]
    expect(sections).toHaveLength(2)
    const firstRadio = sections[0]!.querySelector<HTMLButtonElement>('.ui-request-card')!
    firstRadio.focus()
    firstRadio.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    await flushPromises()

    // 仍停在第 1 页，且焦点已落在第 2 题的已选项上
    expect([...document.querySelectorAll('.form-section-title')].map((n) => n.textContent ?? '')).toEqual([
      '问题 1',
      '问题 2',
    ])
    expect(sections[1]!.contains(document.activeElement)).toBe(true)
    expect(respondUi).not.toHaveBeenCalled()

    // 在第 2 题按 Enter 才推进到第 2 页
    ;(document.activeElement as HTMLElement).dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    await flushPromises()
    expect([...document.querySelectorAll('.form-section-title')].map((n) => n.textContent ?? '')).toEqual([
      '问题 3',
      '问题 4',
    ])
    wrapper.unmount()
  })
})
