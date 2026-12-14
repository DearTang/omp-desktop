import { beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { createPinia } from 'pinia'
import ElementPlus from 'element-plus'
import { i18n } from '@/languages'
import AppFeedbackDialog from '@/components/AppFeedbackDialog/index.vue'
import { classifyRemoteCmd } from '@/services/omp/remote-cmd-policy'
import type { DiagnosticsPreview } from '@/api/omp/types'

const mocks = vi.hoisted(() => ({
  preview: vi.fn(),
  exportBundle: vi.fn(),
  toast: vi.fn(),
}))

vi.mock('@/api/omp/commands', () => ({
  appLogDir: vi.fn(async () => 'C:/logs'),
  appLogTail: vi.fn(async () => ({ text: 'recent', truncated: false, retentionDays: 7 })),
  diagnosticsPreview: mocks.preview,
  exportDiagnostics: mocks.exportBundle,
  openExternalUrl: vi.fn(),
  openInApp: vi.fn(),
}))
vi.mock('@/api/omp/bridge', () => ({ isTauriRuntime: () => true }))
vi.mock('@/composables/useOmpHealth', () => ({
  useOmpHealth: () => ({ current: { value: '1.0.0' } }),
}))
vi.mock('@/services/logger', () => ({ logError: vi.fn() }))
vi.mock('@/components/MyUI', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  return {
    ...actual,
    toast: mocks.toast,
    MyDialog: { template: '<div><slot /><slot name="footer" /></div>' },
    MyButton: { template: '<button><slot /></button>' },
    MyCheckbox: {
      props: ['modelValue'],
      emits: ['update:modelValue'],
      template: '<input type="checkbox" :checked="modelValue" @change="$emit(\'update:modelValue\', $event.target.checked)" />',
    },
  }
})

const preview: DiagnosticsPreview = {
  version: '2.9.0',
  buildId: 'test-build',
  platform: 'windows x64',
  eventsSummary: { total: 1, events: { app_error: 1 } },
  health: { send_failed: 1 },
  truncated: true,
  since: '2026-12-13T00:00:00Z',
  logs: [
    { id: 0, timestamp: '2026-12-14 10:00:00', level: 'WARN', source: 'app.log', text: '<已遮罩>' },
    { id: 1, timestamp: '2026-12-14 10:01:00', level: 'ERROR', source: 'app-error.log', text: 'sensitive entry' },
  ],
}

function openDialog() {
  return mount(AppFeedbackDialog, {
    props: { modelValue: true },
    global: { plugins: [i18n, ElementPlus, createPinia()] },
  })
}

describe('反馈弹窗本地诊断包', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.preview.mockResolvedValue(preview)
    mocks.exportBundle.mockResolvedValue({ ok: true, path: 'C:/Downloads/diagnostics.zip', files: 3, error: '' })
  })

  it('打开时生成脱敏预览，可取消一条日志并把取消项传给导出', async () => {
    const wrapper = openDialog()
    await flushPromises()

    expect(mocks.preview).toHaveBeenCalledTimes(1)
    const summary = wrapper.findAll('textarea').find((area) =>
      (area.element as HTMLTextAreaElement).value.includes('app_error'),
    )
    expect(summary).toBeDefined()
    expect(wrapper.text()).toContain('sensitive entry')

    const checkboxes = wrapper.findAll('input[type="checkbox"]')
    expect(checkboxes).toHaveLength(2)
    await checkboxes[1]!.setValue(false)

    const exportButton = wrapper.findAll('button').find((button) => button.text() === '导出诊断包')
    expect(exportButton).toBeDefined()
    await exportButton!.trigger('click')
    await flushPromises()

    expect(mocks.exportBundle).toHaveBeenCalledWith(preview, [1])
    expect(mocks.toast).toHaveBeenCalledWith(
      expect.stringContaining('C:/Downloads/diagnostics.zip'),
      { type: 'success' },
    )
    expect(wrapper.text()).toContain('C:/Downloads/diagnostics.zip')
  })

  it('预览关闭后返回的旧结果不会覆盖重新打开的弹窗', async () => {
    const deferred = Promise.withResolvers<DiagnosticsPreview>()
    mocks.preview.mockImplementationOnce(() => deferred.promise)
    const wrapper = openDialog()
    await wrapper.setProps({ modelValue: false })
    deferred.resolve(preview)
    await flushPromises()
    expect(wrapper.text()).not.toContain('sensitive entry')
  })

  it('诊断预览与导出命令均拒绝远程调用', () => {
    expect(classifyRemoteCmd('diagnostics_preview')).toBe('deny')
    expect(classifyRemoteCmd('export_diagnostics')).toBe('deny')
  })
})
