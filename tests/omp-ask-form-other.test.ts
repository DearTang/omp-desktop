/**
 * form 提问（omp 19.1.0+ 的 ask 工具）中 radio/checkbox 组的「自定义回答」。
 *
 * omp 的 parseHtmlForm 给每组选项（≥2、没有 Other 行）自动开一个 Other 自由条目，
 * 提交时一个不匹配任何选项 value 的字符串会被当成 Other 文本。桌面端要按同一
 * 规则渲染输入行并按同一规则提交，否则用户只能从给定选项里挑。
 */
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import type { VueWrapper } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Mock } from 'vitest'
import ElementPlus from 'element-plus'
import { setupMyUII18n } from 'myui'
import UiRequestDialog from '@/views/workbench/components/UiRequestDialog.vue'
import { applyFrame, createTranscriptState, parseFormHtml } from '@/services/omp/transcript'
import type { RawFrame } from '@/api/omp/types'
import { i18n } from '@/languages'

setupMyUII18n(i18n)
enableAutoUnmount(afterEach)

afterEach(() => {
  document.querySelectorAll('.my-dialog,.my-dialog__overlay').forEach((node) => node.remove())
})

describe('parseFormHtml：Other 能力判定（与 omp 同规则）', () => {
  it('radio 与 checkbox 组（选项 ≥2）带 Other', () => {
    const [section] = parseFormHtml(`
      <form><fieldset><legend>q</legend>
        <label><input type="radio" name="pick" value="x"> X</label>
        <label><input type="radio" name="pick" value="y"> Y</label>
        <label><input type="checkbox" name="multi" value="m"> M</label>
        <label><input type="checkbox" name="multi" value="n"> N</label>
      </fieldset></form>`)
    expect(section.fields.map((field) => field.other)).toEqual([true, true])
  })

  it('组里已有 Other 行时不再提供', () => {
    const [section] = parseFormHtml(`
      <form>
        <label><input type="radio" name="pick" value="x"> X</label>
        <label><input type="radio" name="pick" value="other"> Other (type your own)</label>
      </form>`)
    expect(section.fields[0].other).toBe(false)
  })

  it('select 与单个 checkbox 不提供', () => {
    const [section] = parseFormHtml(`
      <form>
        <select name="sel"><option>A</option><option>B</option></select>
        <label><input type="checkbox" name="one" value="1"> One</label>
      </form>`)
    expect(section.fields.find((field) => field.name === 'sel')?.other).toBe(false)
    expect(section.fields.find((field) => field.name === 'one')?.other).toBe(false)
  })
})

const FORM_HTML = `
  <form>
    <fieldset><legend>单选</legend>
      <label><input type="radio" name="pick" value="a" checked> A</label>
      <label><input type="radio" name="pick" value="b"> B</label>
    </fieldset>
    <fieldset><legend>多选</legend>
      <label><input type="checkbox" name="multi" value="m" checked> M</label>
      <label><input type="checkbox" name="multi" value="n"> N</label>
    </fieldset>
    <fieldset><legend>下拉</legend>
      <select name="sel"><option>A</option><option>B</option></select>
    </fieldset>
  </form>`

function mountForm(html = FORM_HTML): { respondUi: Mock; wrapper: VueWrapper } {
  const state = createTranscriptState()
  applyFrame(state, { type: 'extension_ui_request', id: 'ui-form-other', method: 'form', html } as never as RawFrame)
  const respondUi = vi.fn().mockResolvedValue(undefined)
  const session = { state, respondUi }
  const wrapper = mount(UiRequestDialog, {
    props: { session: session as never },
    global: { plugins: [i18n, ElementPlus] },
    attachTo: document.body,
  })
  return { respondUi, wrapper }
}

/** 原生 input 事件写值：Vue 3 的 v-model 认这个（teleport 里拿不到 wrapper.setValue） */
function typeInto(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set
  setter?.call(input, value)
  input.dispatchEvent(new Event('input', { bubbles: true }))
}

function confirmButton(): HTMLButtonElement {
  const text = i18n.global.t('common.confirm')
  const button = ([...document.querySelectorAll('.ui-request-actions button')] as HTMLButtonElement[]).find(
    (node) => node.textContent?.trim() === text,
  )
  if (!button) throw new Error('找不到确认按钮')
  return button
}

describe('form 提问：自定义回答行', () => {
  it('只有 radio/checkbox 组各有一行，标记与选项同形', async () => {
    const { wrapper } = mountForm()
    await flushPromises()

    const rows = [...document.querySelectorAll('.option-custom')]
    expect(rows).toHaveLength(2)
    expect(rows[0]?.querySelector('.option-radio')?.getAttribute('data-marker')).toBe('radio')
    expect(rows[1]?.querySelector('.option-radio')?.getAttribute('data-marker')).toBe('checkbox')

    wrapper.unmount()
  })

  it('单选填自定义后提交该文本，不再带预选项', async () => {
    const { respondUi, wrapper } = mountForm()
    await flushPromises()

    const input = document.querySelectorAll<HTMLInputElement>('.option-custom input')[0]
    expect(input).toBeTruthy()
    typeInto(input!, 'RustRover')
    await flushPromises()
    expect(document.querySelectorAll('.option-custom')[0]?.classList.contains('is-chosen')).toBe(true)

    confirmButton().click()
    await flushPromises()

    expect(respondUi).toHaveBeenCalledWith(
      'ui-form-other',
      expect.objectContaining({ data: expect.objectContaining({ pick: 'RustRover', multi: ['m'] }) }),
    )
    wrapper.unmount()
  })

  it('多选保留已勾项，自定义作为额外一项提交', async () => {
    const { respondUi, wrapper } = mountForm()
    await flushPromises()

    const input = document.querySelectorAll<HTMLInputElement>('.option-custom input')[1]
    typeInto(input!, 'Tailwind')
    await flushPromises()

    confirmButton().click()
    await flushPromises()

    const data = respondUi.mock.calls[0]?.[1] as { data: Record<string, unknown> }
    expect(data.data.multi).toEqual(['m', 'Tailwind'])
    expect(data.data.sel).toBe('A')
    wrapper.unmount()
  })

  it('多选输入自定义后再点选项，自定义文本保留并一起提交', async () => {
    // 多选的选项与自定义是两项（buildFormData 会追加）；点选项不该抹掉用户
    // 刚输入的文本。修前 toggleFormChoice 无条件清空 custom，输入框会自己变空。
    const { respondUi, wrapper } = mountForm()
    await flushPromises()

    typeInto(document.querySelectorAll<HTMLInputElement>('.option-custom input')[1]!, 'Tailwind')
    await flushPromises()

    const multiCards = [...document.querySelectorAll<HTMLElement>('.ui-request-options--cards')][1]!
    const optionCards = [...multiCards.querySelectorAll<HTMLElement>('.ui-request-card')]
    optionCards[1]!.click()
    await flushPromises()

    expect(document.querySelectorAll<HTMLInputElement>('.option-custom input')[1]!.value).toBe('Tailwind')

    confirmButton().click()
    await flushPromises()

    const data = respondUi.mock.calls[0]?.[1] as { data: Record<string, unknown> }
    expect(data.data.multi).toEqual(['m', 'n', 'Tailwind'])
    wrapper.unmount()
  })
})
