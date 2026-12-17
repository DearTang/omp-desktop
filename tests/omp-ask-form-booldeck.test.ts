/**
 * `<booldeck>` 卡片表单（omp 19.7+ 的 ask 工具）。
 *
 * 整份表单只有 `<card name="…">`，没有任何 input/select/textarea。桌面端
 * 此前只收集表单控件，解析结果为空分区，弹窗直接显示「表单解析失败，
 * 无法作答（只能关闭）」——用户整份提问无从作答（2026-12-17 实测会话
 * `--F--personalProject-my-gpui-kit--` 的 ask 帧）。
 *
 * omp 的应答契约（tools/html-form/data.ts）：选右发 `true`、选左发 `false`、
 * 跳过的卡片不带键；卡片 name 是身份，空 name 只展示不提交。
 */
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Mock } from 'vitest'
import ElementPlus from 'element-plus'
import { setupMyUII18n } from 'myui'
import UiRequestDialog from '@/views/workbench/components/UiRequestDialog.vue'
import { applyFrame, createTranscriptState, parseFormPayload } from '@/services/omp/transcript'
import type { TranscriptState } from '@/services/omp/transcript'
import { autoFormData } from '@/config/ompPrompts'
import type { RawFrame } from '@/api/omp/types'
import { i18n } from '@/languages'

setupMyUII18n(i18n)
enableAutoUnmount(afterEach)

const DECK_HTML = `<form>
  <p>骨架决策已定，这一轮是细粒度取舍的快速确认。</p>
  <booldeck yes="同意" no="不按此做">
    <card name="keep_layers"><p>保留三层结构，不为单点需求加旁路。</p></card>
    <card name="drop_wrapper" yes="保留" no="删除"><p>删除无人调用的包装层。</p></card>
    <card><p>没有 name 的卡片只展示。</p></card>
  </booldeck>
</form>`

describe('parseFormPayload：booldeck', () => {
  it('收集卡片 name/正文/是否文案，card 级文案覆盖 deck 级', () => {
    const { sections, deck } = parseFormPayload(DECK_HTML)
    expect(sections, 'booldeck 不产生控件字段').toEqual([])
    expect(deck?.cards.map((card) => card.name)).toEqual(['keep_layers', 'drop_wrapper', ''])
    expect(deck?.cards[0]).toMatchObject({ yes: '同意', no: '不按此做', text: '保留三层结构，不为单点需求加旁路。' })
    expect(deck?.cards[1]).toMatchObject({ yes: '保留', no: '删除' })
  })

  it('普通控件表单不带 deck', () => {
    const payload = parseFormPayload('<form><input type="text" name="note" value="x"></form>')
    expect(payload.deck).toBeUndefined()
    expect(payload.sections).toHaveLength(1)
  })

  it('完全访问档不自动作答卡片（没有模型预选值），空分区也不自动交空 data', () => {
    expect(autoFormData([]), '解析失败/卡片表单不得被自动提交成空答案').toBeNull()
  })
})

function sessionWithDeck(html: string): { respondUi: Mock; state: TranscriptState } {
  const state = createTranscriptState()
  applyFrame(state, { type: 'extension_ui_request', id: 'ui-deck-1', method: 'form', html } as never as RawFrame)
  const respondUi: Mock = vi.fn().mockResolvedValue(undefined)
  return { respondUi, state }
}

function mountDialog(session: unknown) {
  return mount(UiRequestDialog, {
    props: { session: session as never },
    global: { plugins: [i18n, ElementPlus] },
    attachTo: document.body,
  })
}

function cardButton(label: string): HTMLButtonElement | undefined {
  return [...document.querySelectorAll<HTMLButtonElement>('.form-deck-card .ui-request-card')].find((node) =>
    (node.textContent ?? '').includes(label),
  )
}

describe('UiRequestDialog booldeck 分支', () => {
  it('渲染卡片而不是「解析失败」，并能提交 true/false，跳过的卡片不带键', async () => {
    const { respondUi, state } = sessionWithDeck(DECK_HTML)
    const wrapper = mountDialog({ state, respondUi })
    await flushPromises()

    expect(document.body.textContent, '不得再显示解析失败').not.toContain('表单解析失败')
    const cards = [...document.querySelectorAll('.form-deck-card')]
    expect(cards).toHaveLength(3)
    expect(cards[0]?.textContent).toContain('保留三层结构')

    // 第 1 张选「同意」= true，第 2 张选「删除」= false，第 3 张留空 = 跳过
    cardButton('同意')?.click()
    await flushPromises()
    cardButton('删除')?.click()
    await flushPromises()

    const submit = [...document.querySelectorAll<HTMLButtonElement>('.my-button')].find((button) =>
      (button.textContent ?? '').includes('确认'),
    )
    submit?.click()
    await flushPromises()

    expect(respondUi).toHaveBeenCalledTimes(1)
    const [requestId, fields] = respondUi.mock.calls[0] as [string, { data: Record<string, unknown> }]
    expect(requestId).toBe('ui-deck-1')
    expect(fields.data).toEqual({ keep_layers: true, drop_wrapper: false })
    wrapper.unmount()
  })
})
