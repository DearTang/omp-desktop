import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import ElementPlus from 'element-plus'
import { defineComponent, h, KeepAlive, nextTick, reactive, ref } from 'vue'
import { createPinia, setActivePinia } from 'pinia'
import { setupMyUII18n } from 'myui'
import { i18n } from '@/languages'
import UiRequestDialog from '@/views/workbench/components/UiRequestDialog.vue'
import { applyFrame, createTranscriptState } from '@/services/omp/transcript'
import type { RawFrame } from '@/api/omp/types'
import { useOmpSettingsStore } from '@/stores/modules/omp-settings'

setupMyUII18n(i18n)
enableAutoUnmount(afterEach)

function mountKeepAliveDialog() {
  const state = reactive(createTranscriptState())
  const respondUi = vi.fn().mockResolvedValue(undefined)
  const session = { state, respondUi }
  const visible = ref(true)
  const Dialog = defineComponent({
    setup: () => () => h(UiRequestDialog, { session: session as never }),
  })
  const wrapper = mount(defineComponent({
    setup: () => () => h(KeepAlive, null, {
      default: () => visible.value ? h(Dialog) : h('span', 'hidden'),
    }),
  }), {
    global: { plugins: [i18n, ElementPlus] },
    attachTo: document.body,
  })
  return { state, respondUi, visible, wrapper }
}

function request(state: ReturnType<typeof createTranscriptState>, frame: Record<string, unknown>) {
  applyFrame(state, {
    type: 'extension_ui_request', id: 'request-1', ...frame,
  } as never as RawFrame)
}

beforeEach(() => {
  setActivePinia(createPinia())
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
  document.querySelectorAll('.my-dialog,.my-dialog__overlay').forEach((node) => node.remove())
})

describe('UiRequestDialog keep-alive 生命周期', () => {
  it('失活保留 linger 帧但不倒计时，激活后重新计时', async () => {
    const { state, respondUi, visible } = mountKeepAliveDialog()
    request(state, {
      kind: 'select', message: '选择', selectionMarker: 'checkbox',
      options: [{ label: 'A', value: 'a' }],
    })
    await flushPromises()
    await vi.advanceTimersByTimeAsync(50)
    const card = document.querySelector<HTMLButtonElement>('.ui-request-card')
    if (!card) throw new Error('找不到选项卡片')
    card.click()
    expect(respondUi).toHaveBeenCalledWith('request-1', { value: 'a' })
    state.uiRequests.splice(0)
    await flushPromises()
    await vi.advanceTimersByTimeAsync(50)
    expect(vi.getTimerCount()).toBeGreaterThanOrEqual(1)
    const baseline = vi.getTimerCount()
    visible.value = false
    await nextTick()
    await vi.advanceTimersByTimeAsync(50)
    expect(vi.getTimerCount()).toBeLessThan(baseline)
    await vi.advanceTimersByTimeAsync(1000)
    visible.value = true
    await nextTick()
    await vi.advanceTimersByTimeAsync(50)
    expect(vi.getTimerCount()).toBeGreaterThanOrEqual(1)
    await vi.advanceTimersByTimeAsync(549)
    expect(document.querySelector('.ui-request-message')?.textContent).toContain('选择')
    await vi.advanceTimersByTimeAsync(1)
    await flushPromises()
    expect(document.querySelector('.ui-request-message')).toBeNull()
  })

  it('失活保留真实待应答 ask，激活后从剩余时长恢复且不自动提交', async () => {
    useOmpSettingsStore().askTimeoutEnabled = true
    const { state, respondUi, visible } = mountKeepAliveDialog()
    request(state, {
      kind: 'ask', message: '提问',
      questions: [{ id: 'q1', question: '选择方案', options: [{ label: 'A' }, { label: 'B' }], recommended: 0 }],
    })
    await flushPromises()
    await vi.advanceTimersByTimeAsync(2050)
    expect(document.querySelector('.ask-countdown')?.textContent).toContain('04:58')
    visible.value = false
    await nextTick()
    await vi.advanceTimersByTimeAsync(50)
    expect(vi.getTimerCount()).toBe(0)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(respondUi).not.toHaveBeenCalled()
    expect(state.uiRequests).toHaveLength(1)
    visible.value = true
    await nextTick()
    await vi.advanceTimersByTimeAsync(50)
    expect(document.querySelector('.ask-countdown')?.textContent).toContain('05:00')
    expect(state.uiRequests).toHaveLength(1)
  })

  it('多选 Other 收卷的兜底计时失活时暂停，激活后恢复', async () => {
    const { state, visible } = mountKeepAliveDialog()
    request(state, {
      kind: 'select', message: '多选', selectionMarker: 'checkbox',
      options: [
        { label: 'A', value: 'a' },
        { label: 'Next →', value: 'done' },
        { label: 'Other (type your own)', value: 'other' },
      ],
    })
    await flushPromises()
    await vi.advanceTimersByTimeAsync(50)
    const input = document.querySelector<HTMLInputElement>('.option-custom input')
    if (!input) throw new Error('找不到 Other 输入框')
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set
    setter?.call(input, '自定义')
    input.dispatchEvent(new Event('input', { bubbles: true }))
    await flushPromises()
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    await flushPromises()
    await vi.advanceTimersByTimeAsync(50)
    expect(vi.getTimerCount()).toBeGreaterThanOrEqual(1)
    visible.value = false
    await nextTick()
    await vi.advanceTimersByTimeAsync(50)
    expect(vi.getTimerCount()).toBe(0)
    await vi.advanceTimersByTimeAsync(10_000)
    visible.value = true
    await nextTick()
    await vi.advanceTimersByTimeAsync(50)
    expect(vi.getTimerCount()).toBeGreaterThan(0)
    expect(document.querySelector('.ui-request-card')).not.toBeNull()
  })
})
