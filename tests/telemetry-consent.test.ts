import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { nextTick, ref } from 'vue'
import ElementPlus from 'element-plus'
import { i18n } from '@/languages'
import { setupMyUII18n } from 'myui'

const bridge = vi.hoisted(() => ({ tauri: true }))
const acknowledge = vi.fn()
const setEnabled = vi.fn()
const status = ref<Record<string, unknown>>({})
const saving = ref(false)
const ready = ref(true)
const errorText = ref('')

vi.mock('@/api/omp/bridge', () => ({
  isTauriRuntime: () => bridge.tauri,
  canInvokeCommands: () => false,
  getTauriWindowLabel: () => 'main',
  invokeCommand: vi.fn(),
}))
vi.mock('@/composables/useTelemetry', () => ({
  useTelemetry: () => ({
    status,
    ready,
    saving,
    errorText,
    load: vi.fn(async () => undefined),
    acknowledge,
    set: setEnabled,
  }),
}))

import TelemetryConsentDialog from '@/components/TelemetryConsentDialog.vue'
import TelemetrySettings from '@/views/settings/components/TelemetrySettings.vue'

setupMyUII18n(i18n)

function mountDialog() {
  return mount(TelemetryConsentDialog, {
    attachTo: document.body,
    global: { plugins: [i18n, ElementPlus] },
  })
}

afterEach(() => vi.unstubAllEnvs())

describe('遥测首次说明与设置', () => {
  beforeEach(() => {
    bridge.tauri = true
    ready.value = true
    saving.value = false
    errorText.value = ''
    acknowledge.mockReset()
    setEnabled.mockReset()
    status.value = {
      enabled: true,
      consentRequired: true,
      configured: false,
      locked: false,
      mandatory: false,
      installationId: '',
      pending: 2,
      lastSentAt: 0,
      lastError: '',
    }
    document.body.innerHTML = ''
  })

  it('首次启动说明包含字段、去重、分类、保护、保留与加粗关闭说明，且不提供弹窗关闭按钮', async () => {
    const wrapper = mountDialog()
    await nextTick()
    const dialog = document.querySelector('[role="dialog"]:not([data-state="closed"])')!
    expect(dialog).not.toBeNull()
    for (const text of [
      '仅采集应用版本',
      '随机生成的安装 ID',
      '不包含错误正文',
      'TLS',
      '不能保证绝对安全',
      '数据保留策略',
      '你可以关闭遥测；关闭后会清空本机待发送队列，之后不再采集或发送。之后可在「设置 → 基础 → 匿名使用统计」开启或关闭遥测功能。',
      '同意并继续',
    ]) {
      expect(dialog.textContent).toContain(text)
    }
    const controlStrong = dialog.querySelector('.telemetry-consent__control strong')
    expect(controlStrong?.textContent).toContain('开启或关闭遥测功能')
    const buttons = [...dialog.querySelectorAll('button')]
    expect(buttons).toHaveLength(1)
    expect(buttons[0].textContent?.trim()).toBe('同意并继续')
    expect(dialog.textContent).toContain('不会发送数据')
    wrapper.unmount()
  })

  it('默认开关为开，但同意前不采集；同意只调用 acknowledge(true)，保存成功后状态更新才关闭', async () => {
    acknowledge.mockImplementation(async (enabled: boolean) => {
      status.value = { ...status.value, consentRequired: false, enabled }
      return true
    })
    const wrapper = mountDialog()
    await nextTick()
    expect(acknowledge).not.toHaveBeenCalled()
    expect(setEnabled).not.toHaveBeenCalled()
    const agree = [...document.querySelectorAll('button')].find((button) => button.textContent?.includes('同意并继续'))!
    agree.click()
    await flushPromises()
    expect(acknowledge).toHaveBeenCalledWith(true)
    expect(setEnabled).not.toHaveBeenCalled()
    await nextTick()
    expect(document.querySelector('[role="dialog"]:not([data-state="closed"])')).toBeNull()
    wrapper.unmount()
  })

  it('保存失败保留说明与重试入口，不伪装已同意', async () => {
    acknowledge.mockImplementation(async () => {
      errorText.value = 'disk full'
      return false
    })
    const wrapper = mountDialog()
    await nextTick()
    const agree = [...document.querySelectorAll('button')].find((button) => button.textContent?.includes('同意并继续'))!
    agree.click()
    await flushPromises()
    await nextTick()
    const dialog = document.querySelector('[role="dialog"]:not([data-state="closed"])')!
    expect(dialog).not.toBeNull()
    expect(dialog.textContent).toContain('保存失败')
    expect(dialog.textContent).toContain('disk full')
    wrapper.unmount()
  })

  it('遮罩、ESC 与对话框外部关闭事件都不能静默关闭', async () => {
    const wrapper = mountDialog()
    await nextTick()
    const dialog = document.querySelector('[role="dialog"]:not([data-state="closed"])')!
    dialog.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    document.querySelector('.my-dialog__overlay')?.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))
    wrapper.findComponent({ name: 'MyDialog' }).vm.$emit('update:modelValue', false)
    await nextTick()
    expect(document.querySelector('[role="dialog"]:not([data-state="closed"])')).not.toBeNull()
    wrapper.unmount()
  })

  it('已读旧用户不重复说明；设置块是唯一开关并展示完整状态', async () => {
    status.value = { ...status.value, consentRequired: false }
    const dialog = mountDialog()
    await nextTick()
    expect(document.querySelector('[role="dialog"]:not([data-state="closed"])')).toBeNull()
    dialog.unmount()

    const settings = mount(TelemetrySettings, { global: { plugins: [i18n, ElementPlus] } })
    expect(settings.find('[role="switch"]').exists()).toBe(true)
    for (const text of ['默认开启', '待发送 2 条', '尚未发送', '不会发送数据', 'TLS', '数据保留策略']) {
      expect(settings.text()).toContain(text)
    }
    await settings.find('[role="switch"]').trigger('click')
    expect(setEnabled).toHaveBeenCalledWith(false)
    settings.unmount()
  })

  it('测试版本首次说明加粗提示不允许关闭，设置开关保持开启且不可关闭', async () => {
    status.value = { ...status.value, mandatory: true, enabled: true, consentRequired: true }
    const wrapper = mountDialog()
    await nextTick()
    const dialog = document.querySelector('[role="dialog"]:not([data-state="closed"])')!
    expect(dialog).not.toBeNull()
    const controlStrong = dialog.querySelector('.telemetry-consent__control strong')
    expect(controlStrong?.textContent).toContain('当前为测试版本，遥测默认开启且不允许关闭')
    const buttons = [...dialog.querySelectorAll('button')]
    expect(buttons).toHaveLength(1)
    expect(buttons[0].textContent?.trim()).toBe('同意并继续')
    wrapper.unmount()

    status.value = { ...status.value, mandatory: true, enabled: true, consentRequired: false }
    const settings = mount(TelemetrySettings, { global: { plugins: [i18n, ElementPlus] } })
    const toggle = settings.find('[role="switch"]')
    expect(toggle.exists()).toBe(true)
    expect(toggle.attributes('aria-checked')).toBe('true')
    const isDisabled =
      toggle.attributes('disabled') !== undefined ||
      toggle.attributes('aria-disabled') === 'true' ||
      toggle.attributes('data-disabled') !== undefined
    expect(isDisabled).toBe(true)
    expect(settings.text()).toContain('当前为测试版本，匿名使用统计默认开启且不允许关闭')
    await toggle.trigger('click')
    expect(setEnabled).not.toHaveBeenCalled()
    settings.unmount()
  })

  it('远程 Web 不展示设置开关，也不加载遥测状态', () => {
    bridge.tauri = false
    vi.stubEnv('DEV', false)
    const settings = mount(TelemetrySettings, { global: { plugins: [i18n, ElementPlus] } })
    expect(settings.find('[role="switch"]').exists()).toBe(false)
    expect(settings.text()).toBe('')
    settings.unmount()
  })
})
