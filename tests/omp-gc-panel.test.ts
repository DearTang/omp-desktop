/**
 * `omp gc` 面板的行为契约。
 *
 * 值得测的不是渲染，而是**不可逆动作的边界**：
 * 1. 预览绝不能带上 apply（omp 的 gc 默认 dry-run，多带一个 flag 就是真删数据）；
 * 2. 执行前必须有对话框确认，且用户取消时不发任何请求；
 * 3. 勾选清理项要真的传到 IPC（否则面板是个摆设按钮）。
 *
 * 白名单本身在 Rust 侧有单测（src-tauri/src/omp_env.rs 的 gc_* 用例），
 * 这里只覆盖前端这半程。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import ElementPlus from 'element-plus'
import { setupMyUII18n } from 'myui'
import OmpGcPanel from '@/views/settings/components/OmpGcPanel.vue'
import { i18n } from '@/languages'

const mocks = vi.hoisted(() => ({
  ompGcPreview: vi.fn(),
  ompGcApply: vi.fn(),
  confirmDialog: vi.fn(),
  toast: vi.fn(),
}))

vi.mock('@/api/omp/commands', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/api/omp/commands')>()
  return { ...actual, ompGcPreview: mocks.ompGcPreview, ompGcApply: mocks.ompGcApply }
})

vi.mock('@/components/MyUI', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/MyUI')>()
  return { ...actual, confirmDialog: mocks.confirmDialog, toast: mocks.toast }
})

setupMyUII18n(i18n)
enableAutoUnmount(afterEach)

const okResult = { ok: true, applied: false, output: 'dry-run: 12 blobs, 3 MiB', exitCode: 0, error: '' }

function mountPanel() {
  return mount(OmpGcPanel, { global: { plugins: [ElementPlus, i18n] } })
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.ompGcPreview.mockResolvedValue(okResult)
})

describe('omp gc 面板', () => {
  it('预览调用 omp_gc_preview，且不带任何 apply 语义', async () => {
    const panel = mountPanel()
    await panel.findAll('button').find((b) => b.text().includes('预览'))!.trigger('click')
    await flushPromises()

    expect(mocks.ompGcPreview).toHaveBeenCalledTimes(1)
    expect(mocks.ompGcApply).not.toHaveBeenCalled()
    // 全选状态下五个开关都传过去，面板不是摆设
    expect(mocks.ompGcPreview.mock.calls[0][0]).toHaveLength(5)
  })

  it('执行前必须确认；用户取消则一个请求都不发', async () => {
    mocks.confirmDialog.mockResolvedValue(false)
    const panel = mountPanel()
    await panel.findAll('button').find((b) => b.text().includes('执行清理'))!.trigger('click')
    await flushPromises()

    expect(mocks.confirmDialog).toHaveBeenCalledTimes(1)
    expect(mocks.ompGcApply).not.toHaveBeenCalled()
  })

  it('确认后才走 apply，并如实展示 applied 标记', async () => {
    mocks.confirmDialog.mockResolvedValue(true)
    mocks.ompGcApply.mockResolvedValue({ ok: true, applied: true, output: 'archived 12 blobs', exitCode: 0, error: '' })
    const panel = mountPanel()
    await panel.findAll('button').find((b) => b.text().includes('执行清理'))!.trigger('click')
    await flushPromises()

    expect(mocks.ompGcApply).toHaveBeenCalledTimes(1)
    expect(mocks.ompGcPreview).not.toHaveBeenCalled()
    // 输出走 MyTextArea（受控组件），内容在 textarea 的 value 上而非 textContent
    const areas = [...document.querySelectorAll('textarea')]
    expect(areas.some((area) => (area as HTMLTextAreaElement).value.includes('archived 12 blobs'))).toBe(true)
    expect(document.body.textContent).toContain('清理已完成')
  })

  it('失败时给 toast 并把 omp 的原话透出（不是只报退出码）', async () => {
    mocks.confirmDialog.mockResolvedValue(true)
    mocks.ompGcApply.mockResolvedValue({ ok: false, applied: false, output: 'error: database locked', exitCode: 1, error: 'error: database locked' })
    const panel = mountPanel()
    await panel.findAll('button').find((b) => b.text().includes('执行清理'))!.trigger('click')
    await flushPromises()

    expect(mocks.toast).toHaveBeenCalledWith(expect.stringContaining('database locked'), { type: 'error' })
  })

  it('IPC 直接抛错（命令未注册等）也要落到 toast，不留静默', async () => {
    mocks.ompGcPreview.mockRejectedValue(new Error('omp_gc_preview not found'))
    const panel = mountPanel()
    await panel.findAll('button').find((b) => b.text().includes('预览'))!.trigger('click')
    await flushPromises()

    expect(mocks.toast).toHaveBeenCalledWith(expect.stringContaining('omp_gc_preview not found'), { type: 'error' })
  })
})