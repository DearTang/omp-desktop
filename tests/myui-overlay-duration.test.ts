/**
 * overlay 出口的默认时长：toast / notify 不显式给 duration 时补 5s 自动关闭，
 * 显式值（含 0 = 常驻）与带 action 的 toast 仍走原语义。
 */
import { describe, expect, it, vi } from 'vitest'

const lib = vi.hoisted(() => ({ toast: vi.fn(), notify: vi.fn() }))

vi.mock('myui', () => ({
  toast: lib.toast,
  notify: lib.notify,
  confirmDialog: vi.fn(),
  confirmDialogAction: vi.fn(),
  promptDialog: vi.fn(),
  setOverlayLabels: vi.fn(),
  resolveOverlayLabels: vi.fn(),
}))

import { notify, toast } from '@/components/MyUI/overlay'

describe('MyUI overlay 默认提示时长', () => {
  it('toast 未给 duration 时补 5000', () => {
    toast('已保存')
    expect(lib.toast).toHaveBeenLastCalledWith('已保存', expect.objectContaining({ duration: 5000 }))
  })

  it('显式 duration 优先', () => {
    toast('字号已调整', { duration: 1200, grouping: true })
    expect(lib.toast).toHaveBeenLastCalledWith('字号已调整', expect.objectContaining({ duration: 1200 }))
  })

  it('带 action 的 toast 仍常驻', () => {
    toast('已删除', { action: { label: '撤销', onClick: () => undefined } })
    expect(lib.toast).toHaveBeenLastCalledWith('已删除', expect.objectContaining({ duration: 0 }))
  })

  it('notify 未给 duration 时补 5000，显式 0 仍常驻', () => {
    notify({ title: '后台子智能体已结束' })
    expect(lib.notify).toHaveBeenLastCalledWith(expect.objectContaining({ duration: 5000 }))
    notify({ title: '需要手动关闭', duration: 0 })
    expect(lib.notify).toHaveBeenLastCalledWith(expect.objectContaining({ duration: 0 }))
  })
})
