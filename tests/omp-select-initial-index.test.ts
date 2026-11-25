/**
 * select 帧的 `initialIndex`（omp 18.20.0+）落地产物。
 *
 * 协议：调用方建议「先看哪一项」时随 select 帧下发（如审批框默认落在允许项上）。
 * 宿主据此定初始键盘高亮——不接的宿主只是焦点位置与 omp 的倾向不一致，
 * 不影响作答正确性，所以这里只断言高亮落在哪，不断言提交结果。
 *
 * 三个分支：
 * - 有 initialIndex 且落在选项数内 → 高亮该项；
 * - 越界（>= 选项数）→ 回落第一项（夹到末项会把「引擎指向一个已不存在的选项」
 *   伪装成正常焦点）；
 * - 老版本 omp 不带该字段 → 仍是第一项（原有行为不变）。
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

function selectFrame(initialIndex?: number): OmpUiRequest {
  return {
    id: 'ui-init-1',
    kind: 'select',
    title: '选择执行方式',
    message: '',
    requestedAt: 0,
    options: [
      { label: '允许', value: 'allow' },
      { label: '拒绝', value: 'deny' },
      { label: '本次会话允许', value: 'allow-session' },
    ],
    ...(initialIndex === undefined ? {} : { initialIndex }),
  }
}

function mountSelect(initialIndex?: number) {
  const state = reactive({ uiRequests: [selectFrame(initialIndex)] })
  const respondUi = vi.fn().mockResolvedValue(undefined)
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

/** 当前键盘高亮的选项 label（is-active 类只落在高亮项上） */
function activeLabel(): string {
  const node = document.querySelector('.ui-request-card.is-active .option-label')
  return (node?.textContent ?? '').trim()
}

describe('select 的 initialIndex 初始焦点', () => {
  afterEach(() => {
    document.querySelectorAll('.my-dialog,.my-dialog__overlay').forEach((node) => node.remove())
  })

  it('initialIndex 落在选项数内时高亮该项', async () => {
    const { wrapper, host } = mountSelect(2)
    await flushPromises()
    await flushPromises()

    expect(activeLabel()).toBe('本次会话允许')

    wrapper.unmount()
    host.remove()
  })

  it('initialIndex 越界时回落第一项', async () => {
    const { wrapper, host } = mountSelect(9)
    await flushPromises()
    await flushPromises()

    expect(activeLabel()).toBe('允许')

    wrapper.unmount()
    host.remove()
  })

  it('老版本 omp 不带 initialIndex 时仍是第一项', async () => {
    const { wrapper, host } = mountSelect(undefined)
    await flushPromises()
    await flushPromises()

    expect(activeLabel()).toBe('允许')

    wrapper.unmount()
    host.remove()
  })
})
