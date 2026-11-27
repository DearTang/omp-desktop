/**
 * Worktree 列表对话框：只读展示 + 仅 omp 管理的目录可移除。
 *
 * 锁两件事：
 * 1. 主工作树与别处创建的检出没有「移除」按钮（Rust 也会拒绝）；
 * 2. 移除前二次确认，确认后带正确路径调用 git_worktree_remove 并重载。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import ElementPlus from 'element-plus'
import { setupMyUII18n } from 'myui'
import { createPinia, setActivePinia } from 'pinia'
import { i18n } from '@/languages'
import WorktreeListDialog from '@/views/workbench/components/WorktreeListDialog.vue'

setupMyUII18n(i18n)
afterEach(() => {
  document.body.innerHTML = ''
})
enableAutoUnmount(afterEach)

const mocks = vi.hoisted(() => ({
  gitWorktreeList: vi.fn(),
  gitWorktreeRemove: vi.fn(),
  confirmDialog: vi.fn(),
  allSessions: vi.fn(),
}))

vi.mock('@/api/omp/commands', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/api/omp/commands')>()
  return {
    ...actual,
    gitWorktreeList: mocks.gitWorktreeList,
    gitWorktreeRemove: mocks.gitWorktreeRemove,
  }
})

vi.mock('@/services/omp/session-registry', () => ({
  allSessions: mocks.allSessions,
}))

vi.mock('@/components/MyUI', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/MyUI')>()
  return { ...actual, confirmDialog: mocks.confirmDialog }
})

const entries = [
  {
    path: 'F:/demo',
    head: 'a'.repeat(40),
    branch: 'master',
    detached: false,
    bare: false,
    locked: null,
    prunable: null,
    isMain: true,
    managed: false,
  },
  {
    path: 'C:/Users/x/.omp/wt/feat-x-01',
    head: 'b'.repeat(40),
    branch: 'feat/x',
    detached: false,
    bare: false,
    locked: 'manual',
    prunable: null,
    isMain: false,
    managed: true,
  },
  {
    path: 'F:/elsewhere/checkout',
    head: 'c'.repeat(40),
    branch: null,
    detached: true,
    bare: false,
    locked: null,
    prunable: 'missing',
    isMain: false,
    managed: false,
  },
]

function mountDialog() {
  return mount(WorktreeListDialog, {
    props: { modelValue: true, workspace: 'F:/demo' },
    global: { plugins: [i18n, ElementPlus] },
    attachTo: document.body,
  })
}

beforeEach(() => {
  setActivePinia(createPinia())
  for (const mock of Object.values(mocks)) mock.mockReset()
  mocks.gitWorktreeList.mockResolvedValue(entries)
  mocks.gitWorktreeRemove.mockResolvedValue({ ok: true, output: '', exitCode: 0 })
  mocks.confirmDialog.mockResolvedValue(true)
  mocks.allSessions.mockReturnValue([])
})

describe('WorktreeListDialog', () => {
  it('列出全部工作树；只有 omp 管理的非主工作树有移除按钮', async () => {
    mountDialog()
    await flushPromises()

    const rows = [...document.querySelectorAll<HTMLElement>('.wt-row')]
    expect(rows).toHaveLength(3)
    expect(rows[0]!.textContent).toContain('master')
    expect(rows[0]!.textContent).toContain('主工作树')
    expect(rows[0]!.querySelectorAll('button')).toHaveLength(1) // 只有「打开」

    expect(rows[1]!.textContent).toContain('feat/x')
    expect(rows[1]!.textContent).toContain('已锁定')
    expect([...rows[1]!.querySelectorAll('button')].map((b) => b.textContent).join('|')).toContain('移除')

    expect(rows[2]!.textContent).toContain('游离 HEAD')
    expect([...rows[2]!.querySelectorAll('button')].map((b) => b.textContent).join('|')).not.toContain('移除')
  })

  it('移除走二次确认并重新加载列表', async () => {
    // 删除后的重载返回不含该工作树的列表：真实 git 不会再列出它
    mocks.gitWorktreeList
      .mockResolvedValueOnce(entries)
      .mockResolvedValue([entries[0], entries[2]])
    mountDialog()
    await flushPromises()
    mocks.gitWorktreeList.mockClear()

    const removeButton = [...document.querySelectorAll<HTMLButtonElement>('.wt-row button')].find((button) =>
      (button.textContent ?? '').includes('移除'),
    )!
    removeButton.click()
    await flushPromises()

    expect(mocks.confirmDialog).toHaveBeenCalledTimes(1)
    expect(mocks.gitWorktreeRemove).toHaveBeenCalledWith('F:/demo', 'C:/Users/x/.omp/wt/feat-x-01')
    expect(mocks.gitWorktreeList).toHaveBeenCalledWith('F:/demo', true)
    expect(document.body.textContent).not.toContain('feat/x')
  })

  it('工作树里还有运行中的会话时，确认文案提示先关闭会话', async () => {
    mocks.allSessions.mockReturnValue([
      {
        isDisposed: false,
        cwd: 'C:/Users/x/.omp/wt/feat-x-01',
        state: { status: { exited: false, exitCode: null } },
      },
    ])
    mountDialog()
    await flushPromises()

    const removeButton = [...document.querySelectorAll<HTMLButtonElement>('.wt-row button')].find((button) =>
      (button.textContent ?? '').includes('移除'),
    )!
    removeButton.click()
    await flushPromises()

    expect(mocks.confirmDialog.mock.calls[0]?.[0]?.message).toContain('运行中的会话')
  })

  it('取消确认时不调用删除', async () => {
    mocks.confirmDialog.mockResolvedValue(false)
    mountDialog()
    await flushPromises()

    const removeButton = [...document.querySelectorAll<HTMLButtonElement>('.wt-row button')].find((button) =>
      (button.textContent ?? '').includes('移除'),
    )!
    removeButton.click()
    await flushPromises()

    expect(mocks.gitWorktreeRemove).not.toHaveBeenCalled()
  })

  it('快速切换 workspace：旧请求晚到不覆盖新列表', async () => {
    const { promise: old, resolve: resolveOld } = Promise.withResolvers<unknown>()
    mocks.gitWorktreeList.mockImplementationOnce(() => old)
    mocks.gitWorktreeList.mockResolvedValueOnce([
      {
        path: 'F:/other',
        head: null,
        branch: 'other-branch',
        detached: false,
        bare: false,
        locked: null,
        prunable: null,
        isMain: true,
        managed: false,
      },
    ])
    const wrapper = mountDialog()
    await flushPromises()

    await wrapper.setProps({ workspace: 'F:/other' })
    await flushPromises()
    // 旧请求晚到：不能被写回，否则列表显示上一个项目的工作树
    resolveOld(entries)
    await flushPromises()

    expect(document.body.textContent).toContain('other-branch')
    expect(document.body.textContent).not.toContain('feat/x')
    wrapper.unmount()
  })
})
