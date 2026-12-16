/**
 * 应用控制确认弹窗：重复点击不能把队列里的下一个请求顶掉；密钥为空不能提交；
 * 组件卸载时取消仍挂起的请求并注销事件监听。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { defineComponent, h, nextTick } from 'vue'
import { enableAutoUnmount, mount } from '@vue/test-utils'
import { i18n } from '@/languages'
import type * as Bridge from '@/api/omp/bridge'
import type * as MyUI from '@/components/MyUI'

const bridge = vi.hoisted(() => ({
  invoke: vi.fn(),
  handler: null as null | ((payload: Record<string, unknown>) => void),
  unlisten: vi.fn(),
}))

vi.mock('@/api/omp/bridge', async (importOriginal) => {
  const actual = await importOriginal<typeof Bridge>()
  return {
    ...actual,
    invokeCommand: (command: string, args?: Record<string, unknown>) => bridge.invoke(command, args),
    listenChannel: vi.fn(async (channel: string, cb: (payload: Record<string, unknown>) => void) => {
      if (channel === 'app-control-ui-request') bridge.handler = cb
      return bridge.unlisten
    }),
  }
})

vi.mock('@/components/MyUI', async (importOriginal) => {
  const actual = await importOriginal<typeof MyUI>()
  const MyDialog = defineComponent({
    name: 'MyDialog',
    props: { modelValue: Boolean },
    setup(props, { slots }) {
      return () => (props.modelValue ? h('div', { class: 'dialog' }, slots.default?.()) : null)
    },
  })
  const MyButton = defineComponent({
    name: 'MyButton',
    props: { disabled: Boolean },
    emits: ['click'],
    setup(props, { slots, emit }) {
      return () =>
        h(
          'button',
          { disabled: props.disabled, onClick: () => emit('click') },
          slots.default?.(),
        )
    },
  })
  const MyInput = defineComponent({
    name: 'MyInput',
    props: { modelValue: { type: String, default: '' } },
    emits: ['update:modelValue', 'keydown'],
    setup(props, { emit }) {
      return () =>
        h('input', {
          value: props.modelValue,
          onInput: (event: Event) =>
            emit('update:modelValue', (event.target as HTMLInputElement).value),
          onKeydown: (event: KeyboardEvent) => emit('keydown', event),
        })
    },
  })
  return { ...actual, MyDialog, MyButton, MyInput }
})

import AppControlDialog from '@/components/AppControlDialog.vue'

enableAutoUnmount(afterEach)

afterEach(() => {
  bridge.invoke.mockReset()
  bridge.invoke.mockResolvedValue(undefined)
  bridge.handler = null
  bridge.unlisten.mockReset()
})

async function mountDialog() {
  bridge.invoke.mockResolvedValue(undefined)
  const wrapper = mount(AppControlDialog, { global: { plugins: [i18n] } })
  await vi.waitFor(() => expect(bridge.handler).toBeTypeOf('function'))
  return wrapper
}

describe('应用控制确认弹窗', () => {
  it('连点确认只回传一次，队列里的下一个请求不会被跳过', async () => {
    const wrapper = await mountDialog()
    bridge.handler!({ requestId: 'r1', kind: 'confirm', payload: { description: '第一个动作' } })
    bridge.handler!({ requestId: 'r2', kind: 'confirm', payload: { description: '第二个动作' } })
    await nextTick()
    expect(wrapper.text()).toContain('第一个动作')

    let finish!: () => void
    bridge.invoke.mockImplementationOnce(
      () => new Promise<void>((resolve) => (finish = resolve)),
    )
    const confirmButton = wrapper.findAll('button').at(-1)!
    await confirmButton.trigger('click')
    await confirmButton.trigger('click')
    expect(bridge.invoke).toHaveBeenCalledTimes(1)

    finish()
    await vi.waitFor(() => expect(wrapper.text()).toContain('第二个动作'))
    expect(wrapper.text()).not.toContain('第一个动作')
  })

  it('密钥为空时不能提交，输入后才回传密钥', async () => {
    const wrapper = await mountDialog()
    bridge.handler!({ requestId: 's1', kind: 'secret', payload: { message: '请输入密钥' } })
    await nextTick()
    const saveButton = wrapper.findAll('button').at(-1)!
    expect(saveButton.attributes('disabled')).toBeDefined()
    await saveButton.trigger('click')
    expect(bridge.invoke).not.toHaveBeenCalled()

    await wrapper.find('input').setValue('sk-demo')
    expect(saveButton.attributes('disabled')).toBeUndefined()
    await saveButton.trigger('click')
    await vi.waitFor(() =>
      expect(bridge.invoke).toHaveBeenCalledWith('app_control_ui_resolve', {
        requestId: 's1',
        approved: true,
        value: { secret: 'sk-demo' },
      }),
    )
  })

  it('卸载时取消挂起请求并注销监听', async () => {
    const wrapper = await mountDialog()
    bridge.handler!({ requestId: 'u1', kind: 'confirm', payload: { description: '等待确认' } })
    await nextTick()
    wrapper.unmount()
    expect(bridge.unlisten).toHaveBeenCalledTimes(1)
    expect(bridge.invoke).toHaveBeenCalledWith('app_control_ui_cancel', { requestId: 'u1' })
  })
})
