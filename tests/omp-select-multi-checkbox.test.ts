/**
 * harness ask 的多选形态回归。
 *
 * omp 把多选 ask 转成轮询式 select：`{kind:"select", selectionMarker:"checkbox",
 * checkedIndices:[...], options:[...选项, Other, 收卷行]}`。
 * 收卷行文案随版本漂移：omp 18 是 "Next →"，19.0 起是
 * `${theme.status.success} Done selecting`（带 ANSI 主题前缀，pi ask.ts 的 doneLabel）。
 * 用户每勾一项宿主应答该项 value，omp 重发新 checkedIndices 的帧；
 * 应答收卷行的**原始 value**（含 ANSI 前缀）收卷。
 *
 * 回归点：
 * - 硬编码旧文案 "Next →" 会让「确认」应答 omp 不认识的值——omp 静默重发
 *   同一帧，弹窗先关再开（闪一下）、键盘高亮重置回第一项（2026-11-19 用户报）。
 * - 收卷行 / Other 不渲染为选项；omp 未下发收卷行（必答题零勾选）时确认禁用。
 * - 勾选后 omp 重发的续帧不重置键盘高亮；应答出队到新帧到达的间隙弹窗不闪（linger）。
 * - 自定义文本非空时收卷走链式协议：应答 Other → 自动回填文本帧 → 重发帧自动收卷。
 */
import { flushPromises, mount } from '@vue/test-utils'
import ElementPlus from 'element-plus'
import { setupMyUII18n } from 'myui'
import { reactive } from 'vue'
import { i18n } from '@/languages'
import UiRequestDialog from '@/views/workbench/components/UiRequestDialog.vue'
import type { OmpUiRequest } from '@/api/omp/types'
import type { OmpSession } from '@/services/omp/rpc-client'

setupMyUII18n(i18n)

/** omp 19 askChoice 的真实收卷行：theme.status.success 前缀是 ANSI 转义 */
const DONE_LABEL = '[32m✓[0m Done selecting'
const BASE_OPTIONS = [
  { label: 'vue', value: 'vue' },
  { label: 'vue-router', value: 'vue-router' },
  { label: 'pinia', value: 'pinia' },
  { label: 'Other (type your own)', value: 'Other (type your own)' },
]

/** 拼一帧多选 select；withDone=false 模拟必答题零勾选时 omp 不下发收卷行 */
function multiFrame(id: string, checkedIndices: number[], withDone = true): OmpUiRequest {
  return {
    id,
    kind: 'select',
    title: '要装哪些依赖？',
    message: '',
    requestedAt: 0,
    selectionMarker: 'checkbox',
    checkedIndices,
    markableCount: BASE_OPTIONS.length,
    options: [...BASE_OPTIONS.map((option) => ({ ...option })), ...(withDone ? [{ label: DONE_LABEL, value: DONE_LABEL }] : [])],
  }
}

/**
 * 挂一个多选 select。respondUi 模拟真实客户端：应答即出队——
 * linger / 续帧路径要按「出队 → omp 重发」的真实时序走。
 */
function mountMultiSelect(checkedIndices: number[] = [], withDone = true) {
  const state = reactive({ uiRequests: [multiFrame('ui-multi-1', checkedIndices, withDone)] })
  const respondUi = vi.fn().mockImplementation((id: string) => {
    state.uiRequests = state.uiRequests.filter((request) => request.id !== id)
    return Promise.resolve()
  })
  const session = { state, respondUi } as unknown as OmpSession
  const host = document.createElement('div')
  document.body.appendChild(host)
  const wrapper = mount(UiRequestDialog, {
    props: { session },
    attachTo: host,
    global: { plugins: [ElementPlus, i18n] },
  })
  return { respondUi, state, wrapper, host }
}

/** 底部确认按钮（footer 的主按钮） */
function footerConfirm(): HTMLButtonElement | null {
  const text = i18n.global.t('common.confirm')
  return (
    ([...document.querySelectorAll('.ui-request-actions button')] as HTMLButtonElement[]).find(
      (button) => button.textContent?.trim() === text,
    ) ?? null
  )
}

function typeIntoCustom(value: string): void {
  const input = document.querySelector('.select-custom input') as HTMLInputElement | null
  if (!input) throw new Error('找不到自定义回答输入框')
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set
  setter?.call(input, value)
  input.dispatchEvent(new Event('input', { bubbles: true }))
}

describe('harness ask 的多选形态', () => {
  afterEach(() => {
    document.querySelectorAll('.my-dialog,.my-dialog__overlay').forEach((node) => node.remove())
  })

  it('Other 与收卷行不渲染为选项；勾选框形态生效', async () => {
    const { wrapper, host } = mountMultiSelect([1])
    await flushPromises()
    await flushPromises()

    const labels = [...document.querySelectorAll('.ui-request-card .option-label')].map((n) =>
      (n.textContent ?? '').trim(),
    )
    // 收卷行被滤掉（底部确认承担），Other 被滤掉（内联输入承担）
    expect(labels).toEqual(['vue', 'vue-router', 'pinia'])

    const markers = [...document.querySelectorAll('.option-radio')]
    expect(markers[0]?.getAttribute('data-marker')).toBe('checkbox')

    wrapper.unmount()
    host.remove()
  })

  it('checkedIndices 命中的项显示勾选态', async () => {
    const { wrapper, host } = mountMultiSelect([0, 2])
    await flushPromises()
    await flushPromises()

    const checked = [...document.querySelectorAll('.ui-request-card.is-checked .option-label')].map(
      (n) => (n.textContent ?? '').trim(),
    )
    expect(checked).toEqual(['vue', 'pinia'])

    wrapper.unmount()
    host.remove()
  })

  it('点选项应答该项；出队间隙弹窗不闪（linger）；续帧不重置高亮；确认应答收卷行原始 value', async () => {
    const { respondUi, state, wrapper, host } = mountMultiSelect([1])
    await flushPromises()
    await flushPromises()

    // 焦点与高亮落到第 3 项（pinia），模拟键盘/鼠标操作位置
    const cards = [...document.querySelectorAll('.ui-request-card')] as HTMLElement[]
    cards[2]?.focus()
    await flushPromises()
    cards[2]?.click()
    await flushPromises()

    expect(respondUi).toHaveBeenCalledTimes(1)
    expect(respondUi.mock.calls[0]?.[1]).toEqual({ value: 'pinia' })

    // 应答已出队、omp 新帧未到：linger 让弹窗保持显示（不闪）
    // UiRequestDialog 用 MyDialog（Reka Dialog）：打开态是 data-state="open" 的 .my-dialog，
    // 没有 EP 的 .el-overlay。linger 期间 request 已出队但 lingerRequest 仍挂，
    // model-value 保持 true，弹窗因此不闪。
    const overlay = [...document.querySelectorAll<HTMLElement>('.my-dialog')].find(
      (node) => node.getAttribute('data-state') === 'open' && node.querySelector('.ui-request-card'),
    )
    expect(overlay, '应答出队后弹窗应保持挂载（linger）').toBeTruthy()

    // omp 重发续帧（同可勾选项、新 checkedIndices）：高亮原地保留
    state.uiRequests.splice(0, state.uiRequests.length, multiFrame('ui-multi-2', [1, 2]))
    await flushPromises()
    await flushPromises()

    const active = document.querySelector('.ui-request-card.is-active .option-label')
    expect((active?.textContent ?? '').trim(), '续帧不应把键盘高亮重置回第一项').toBe('pinia')

    // 确认 = 应答收卷行的原始 value（ANSI 前缀原样回发）
    footerConfirm()?.click()
    await flushPromises()
    await flushPromises()

    expect(respondUi).toHaveBeenCalledTimes(2)
    expect(respondUi.mock.calls[1]?.[1]).toEqual({ value: DONE_LABEL })

    wrapper.unmount()
    host.remove()
  })

  it('omp 未下发收卷行（必答题零勾选）时确认按钮禁用', async () => {
    const { wrapper, host } = mountMultiSelect([], false)
    await flushPromises()
    await flushPromises()

    expect(footerConfirm()?.disabled, '零勾选且无收卷行时不可交卷').toBe(true)

    wrapper.unmount()
    host.remove()
  })

  it('含自定义文本收卷：Other → 文本帧自动回填 → 重发帧自动收卷', async () => {
    const { respondUi, state, wrapper, host } = mountMultiSelect([1])
    await flushPromises()
    await flushPromises()

    typeIntoCustom('都要')
    await flushPromises()
    footerConfirm()?.click()
    await flushPromises()
    await flushPromises()

    // 第一跳：应答 Other（勾选自定义回答）
    expect(respondUi.mock.calls[0]?.[0]).toBe('ui-multi-1')
    expect(respondUi.mock.calls[0]?.[1]).toEqual({ value: 'Other (type your own)' })

    // 第二跳：omp 19 形态的文本帧（kind input + 题面标题）不弹输入框、被自动应答
    state.uiRequests.splice(0, state.uiRequests.length, {
      id: 'ui-input-1',
      kind: 'input',
      title: '要装哪些依赖？',
      message: '',
      options: [],
      requestedAt: Date.now(),
    })
    await flushPromises()
    await flushPromises()
    expect(respondUi.mock.calls.find((call) => call[0] === 'ui-input-1')?.[1]).toEqual({ value: '都要' })

    // 第三跳：omp 重发带 Other 勾的 select（checkedIndices 含 Other 行下标 3）→ 自动收卷
    state.uiRequests.splice(0, state.uiRequests.length, multiFrame('ui-multi-2', [1, 3]))
    await flushPromises()
    await flushPromises()
    expect(respondUi.mock.calls.find((call) => call[0] === 'ui-multi-2')?.[1]).toEqual({ value: DONE_LABEL })

    wrapper.unmount()
    host.remove()
  })

  it('自定义输入框：有内容即勾选态，清空后回未选中', async () => {
    const { wrapper, host } = mountMultiSelect([1])
    await flushPromises()
    await flushPromises()

    const marker = document.querySelector('.select-custom .option-radio')
    expect(marker?.classList.contains('is-on'), '空输入不算选中').toBe(false)

    typeIntoCustom('都要')
    await flushPromises()
    expect(document.querySelector('.select-custom .option-radio')?.classList.contains('is-on')).toBe(true)
    expect(document.querySelector('.select-custom')?.classList.contains('is-chosen')).toBe(true)

    wrapper.unmount()
    host.remove()
  })
})
