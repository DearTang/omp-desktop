import { beforeEach, describe, expect, it, vi } from 'vitest'

const { listProjectDir } = vi.hoisted(() => ({
  listProjectDir: vi.fn(async () => [{ isDir: false, name: 'manual-qa.json' }]),
}))
vi.mock('@/services/omp/file-tree', () => ({ listProjectDir }))

import { manualQaChecklistPresent } from '@/services/omp/manual-qa'

describe('manualQaChecklistPresent 缓存键', () => {
  beforeEach(() => {
    listProjectDir.mockClear()
  })

  it('大小写敏感路径（Linux/macOS）不共享缓存', async () => {
    await expect(manualQaChecklistPresent('/tmp/ManualQA-Case/App')).resolves.toBe(true)
    await expect(manualQaChecklistPresent('/tmp/ManualQA-Case/app')).resolves.toBe(true)
    expect(listProjectDir).toHaveBeenCalledTimes(2)
  })

  it('Windows 盘符路径仍按大小写不敏感共享缓存', async () => {
    await expect(manualQaChecklistPresent('C:\\Work\\Proj')).resolves.toBe(true)
    await expect(manualQaChecklistPresent('c:/work/proj/')).resolves.toBe(true)
    expect(listProjectDir).toHaveBeenCalledTimes(1)
  })

  it('根目录 / 也正常探测清单（不被去尾斜杠吞成空串）', async () => {
    await expect(manualQaChecklistPresent('/')).resolves.toBe(true)
    expect(listProjectDir).toHaveBeenCalledWith('/', 'docs')
  })
})
