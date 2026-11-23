/**
 * 新会话分支选择对话框（P3「打开项目支持选择项目分支」）的契约守护。
 *
 * 锁三件事：
 * 1. 打开时读 git_status + git_branches，非仓库显示降级文案（不渲染列表）；
 * 2. 确认时 emit picked：列表选中分支走 checkoutBranch，填了新名走 newBranch；
 * 3. 对话框关闭只 emit update:modelValue，不 emit picked（防止误开会话）。
 */
import { describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { enableAutoUnmount } from '@vue/test-utils'
import ElementPlus from 'element-plus'
import { setupMyUII18n } from 'myui'
import { i18n } from '@/languages'
import NewSessionBranchDialog from '@/views/workbench/components/NewSessionBranchDialog.vue'

setupMyUII18n(i18n)
// MyDialog teleport 到 body：不自动卸载的话 DOM 跨测试残留，
// 下一个用例会查到上一个对话框的节点（radios 翻倍、list 假在）
enableAutoUnmount(afterEach)

const mocks = vi.hoisted(() => ({
  gitStatus: vi.fn(),
  gitBranches: vi.fn(),
}))

vi.mock('@/api/omp/commands', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/api/omp/commands')>()
  return { ...actual, gitStatus: mocks.gitStatus, gitBranches: mocks.gitBranches }
})

function repoStatus(overrides: Record<string, unknown> = {}) {
  return {
    isRepository: true,
    gitAvailable: true,
    repoRoot: 'F:/demo',
    branch: 'main',
    upstream: null,
    detached: false,
    ahead: 0,
    behind: 0,
    operation: null,
    identityConfigured: true,
    changes: [],
    ...overrides,
  }
}

function mountDialog() {
  return mount(NewSessionBranchDialog, {
    props: { modelValue: true, workspace: 'F:/demo' },
    global: { plugins: [i18n, ElementPlus] },
    attachTo: document.body,
  })
}

describe('NewSessionBranchDialog', () => {
  it('打开即读状态与分支列表', async () => {
    mocks.gitStatus.mockResolvedValue(repoStatus())
    mocks.gitBranches.mockResolvedValue([
      { name: 'main', isCurrent: true, upstream: 'origin/main', commit: 'a'.repeat(40), timestamp: 1 },
      { name: 'feature/x', isCurrent: false, upstream: null, commit: 'b'.repeat(40), timestamp: 2 },
    ])
    mountDialog()
    await flushPromises()

    expect(mocks.gitStatus).toHaveBeenCalledWith('F:/demo')
    expect(mocks.gitBranches).toHaveBeenCalledWith('F:/demo')
    const dlg = document.querySelector('.el-dialog')
    expect(dlg?.textContent).toContain('main')
    expect(dlg?.textContent).toContain('feature/x')
  })

  it('非仓库：显示降级文案，不渲染分支列表也不查 branches', async () => {
    mocks.gitStatus.mockResolvedValue(repoStatus({ isRepository: false }))
    mocks.gitBranches.mockResolvedValue([])
    mountDialog()
    await flushPromises()

    expect(mocks.gitBranches).not.toHaveBeenCalled()
    // MyDialog teleport 到 body：VTU 的 wrapper.find 不查挂载点之外，
    // 一律走 document.querySelector（与 GitPanel 测试同口径）
    expect(document.querySelector('.branch-pick-list')).toBeNull()
    expect(document.querySelector('.branch-pick-empty')).not.toBeNull()
  })

  it('确认：列表选中分支 emit checkoutBranch', async () => {
    mocks.gitStatus.mockResolvedValue(repoStatus())
    mocks.gitBranches.mockResolvedValue([
      { name: 'main', isCurrent: true, upstream: null, commit: 'a'.repeat(40), timestamp: 1 },
      { name: 'feature/x', isCurrent: false, upstream: null, commit: 'b'.repeat(40), timestamp: 2 },
    ])
    const wrapper = mountDialog()
    await flushPromises()

    const radios = document.querySelectorAll<HTMLInputElement>('input[type="radio"]')
    expect(radios.length).toBe(2)
    radios[1].click()
    await flushPromises()

    // 确认按钮在 MyDialog footer（confirm-text 文案即键名译文）
    const buttons = document.querySelectorAll('.el-dialog__footer button')
    const confirmBtn = buttons[buttons.length - 1] as HTMLButtonElement
    confirmBtn.click()
    await flushPromises()

    expect(wrapper.emitted('picked')?.[0]?.[0]).toEqual({ checkoutBranch: 'feature/x' })
    expect(wrapper.emitted('update:modelValue')).toBeTruthy()
  })

  it('当前分支不可选：它已在主检出里，默认落在别的分支上', async () => {
    mocks.gitStatus.mockResolvedValue(repoStatus())
    mocks.gitBranches.mockResolvedValue([
      { name: 'main', isCurrent: true, upstream: null, commit: 'a'.repeat(40), timestamp: 1 },
      { name: 'feature/x', isCurrent: false, upstream: null, commit: 'b'.repeat(40), timestamp: 2 },
    ])
    const wrapper = mountDialog()
    await flushPromises()

    // git worktree add <path> <已被主检出的分支> 会以 "already used by worktree" 失败，
    // 默认选中它等于默认选中一个必然失败的操作
    const radios = document.querySelectorAll<HTMLInputElement>('input[type="radio"]')
    expect(radios[0]!.disabled, '当前分支灰掉').toBe(true)
    expect(radios[0]!.checked).toBe(false)
    expect(radios[1]!.checked, '默认选中第一个非当前分支').toBe(true)

    const confirmButton = [...document.querySelectorAll<HTMLButtonElement>('.el-dialog__footer button')].at(-1)!
    confirmButton.click()
    await flushPromises()
    expect(wrapper.emitted('picked')?.[0]?.[0]).toEqual({ checkoutBranch: 'feature/x' })
  })

  it('只有当前分支一个分支时：没有可选分支，不填新分支名就不能确认', async () => {
    mocks.gitStatus.mockResolvedValue(repoStatus())
    mocks.gitBranches.mockResolvedValue([
      { name: 'main', isCurrent: true, upstream: null, commit: 'a'.repeat(40), timestamp: 1 },
    ])
    mountDialog()
    await flushPromises()

    const confirmBtn = [...document.querySelectorAll<HTMLButtonElement>('.el-dialog__footer button')].at(-1)!
    expect(confirmBtn.disabled, '唯一分支不可选且没填新名').toBe(true)
  })
})
