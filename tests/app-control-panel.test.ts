/**
 * 「应用接口」设置页：加载失败时保持开关禁用并显示加载失败（不能把默认值写回），
 * 清空审计需确认且失败时 toast 报错。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { defineComponent, h } from 'vue'
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { i18n } from '@/languages'
import type * as Bridge from '@/api/omp/bridge'
import type * as MyUI from '@/components/MyUI'

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  confirm: vi.fn(),
  toast: vi.fn(),
}))

vi.mock('@/api/omp/bridge', async (importOriginal) => {
  const actual = await importOriginal<typeof Bridge>()
  return {
    ...actual,
    isTauriRuntime: () => true,
    invokeCommand: (command: string, args?: Record<string, unknown>) =>
      mocks.invoke(command, args),
  }
})

vi.mock('@/components/MyUI', async (importOriginal) => {
  const actual = await importOriginal<typeof MyUI>()
  const MyToggle = defineComponent({
    name: 'MyToggle',
    props: { modelValue: Boolean, disabled: Boolean },
    emits: ['update:modelValue'],
    setup(props, { emit }) {
      return () =>
        h('button', {
          class: 'toggle',
          disabled: props.disabled,
          onClick: () => emit('update:modelValue', !props.modelValue),
        })
    },
  })
  const MyButton = defineComponent({
    name: 'MyButton',
    props: { disabled: Boolean },
    emits: ['click'],
    setup(props, { emit, slots }) {
      return () =>
        h(
          'button',
          { class: 'btn', disabled: props.disabled, onClick: () => emit('click') },
          slots.default?.(),
        )
    },
  })
  return {
    ...actual,
    MyToggle,
    MyButton,
    confirmDialog: (...args: unknown[]) => mocks.confirm(...args),
    toast: (...args: unknown[]) => mocks.toast(...args),
  }
})

import AppControlPanel from '@/views/settings/components/AppControlPanel.vue'

enableAutoUnmount(afterEach)

afterEach(() => {
  mocks.invoke.mockReset()
  mocks.confirm.mockReset()
  mocks.toast.mockReset()
})

describe('应用接口设置页', () => {
  it('加载失败时显示加载失败文案并禁用全部开关', async () => {
    mocks.invoke.mockRejectedValue(new Error('读取失败'))
    const wrapper = mount(AppControlPanel, { global: { plugins: [i18n] } })
    await flushPromises()
    await flushPromises()

    expect(wrapper.text()).toContain('读取失败')
    const toggles = wrapper.findAll('.toggle')
    expect(toggles.length).toBe(3)
    expect(toggles.every((item) => item.attributes('disabled') !== undefined)).toBe(true)
  })

  it('清空审计需用户确认，失败时给出错误 toast', async () => {
    mocks.invoke.mockImplementation(async (command: string) => {
      if (command === 'app_control_settings_get') {
        return { enabled: true, writeEnabled: true, adminEnabled: false }
      }
      if (command === 'app_state_status') {
        return { dir: '', readOnly: false, schemaVersion: 1, lockPid: null, lastError: null, files: [] }
      }
      if (command === 'app_control_audit_tail') {
        return [{ ts: 1, tabId: 'tab', action: 'schedules.list', risk: 'read', outcome: 'ok' }]
      }
      if (command === 'app_control_audit_clear') throw new Error('磁盘只读')
      return null
    })
    const wrapper = mount(AppControlPanel, { global: { plugins: [i18n] } })
    await flushPromises()
    await flushPromises()
    const clearButton = wrapper.find('button.btn')
    expect(clearButton.exists()).toBe(true)

    mocks.confirm.mockResolvedValueOnce(false)
    await clearButton.trigger('click')
    expect(mocks.confirm).toHaveBeenCalledTimes(1)
    expect(mocks.invoke).not.toHaveBeenCalledWith('app_control_audit_clear')

    mocks.confirm.mockResolvedValueOnce(true)
    await clearButton.trigger('click')
    await flushPromises()
    expect(mocks.invoke.mock.calls.some(([command]) => command === 'app_control_audit_clear')).toBe(true)
    expect(mocks.toast).toHaveBeenCalledTimes(1)
  })
})
