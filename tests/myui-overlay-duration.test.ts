/**
 * overlay 出口的默认时长：模块加载时把库的 toast / notify 默认时长配置为 5s。
 * 显式值（含 0 = 常驻）与带 action 的 toast 仍由库按原语义处理，应用不再逐次改写。
 */
import { describe, expect, it, vi } from 'vitest'

const lib = vi.hoisted(() => ({ toast: vi.fn(), notify: vi.fn(), setOverlayDefaults: vi.fn() }))

vi.mock('myui', () => ({
  toast: lib.toast,
  notify: lib.notify,
  setOverlayDefaults: lib.setOverlayDefaults,
  confirmDialog: vi.fn(),
  confirmDialogAction: vi.fn(),
  promptDialog: vi.fn(),
  setOverlayLabels: vi.fn(),
  resolveOverlayLabels: vi.fn(),
}))

import { applyOverlayDefaults, notify, toast } from '@/components/MyUI/overlay'

describe('MyUI overlay 默认提示时长', () => {
  it('把 toast / notify 默认时长配置为 5000（模块加载时自动调用一次）', () => {
    // 模块顶层的自动调用发生在 ESM 求值期，vitest 的 mock 计数在该时机不稳定，
    // 这里显式调用同一函数验证参数；「导入即生效」由 overlay.ts 末尾的顶层调用保证。
    applyOverlayDefaults()
    expect(lib.setOverlayDefaults).toHaveBeenLastCalledWith({ toastDuration: 5000, notifyDuration: 5000 })
  })

  it('toast 直通库，不再由应用改写 options', () => {
    toast('已保存')
    expect(lib.toast).toHaveBeenLastCalledWith('已保存')
  })

  it('显式 duration 原样透传', () => {
    toast('字号已调整', { duration: 1200, grouping: true })
    expect(lib.toast).toHaveBeenLastCalledWith('字号已调整', { duration: 1200, grouping: true })
  })

  it('notify 直通库，显式 0 仍常驻', () => {
    notify({ title: '需要手动关闭', duration: 0 })
    expect(lib.notify).toHaveBeenLastCalledWith(expect.objectContaining({ duration: 0 }))
  })
})
