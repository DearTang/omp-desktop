/**
 * 新建任务分支选择器的契约守护。
 *
 * 锁三件事：
 * 1. 默认分支优先级（上次选择 → master → main → 当前分支）真的落到了
 *    update:modelValue 上——父组件靠这个值决定会话从哪起步；
 * 2. 已被其他 worktree 检出的分支可选中并复用那个工作树；目录已丢失的（prunable）不可选；
 * 3. 非仓库不查分支列表，只把选择置空并给出初始化入口。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import ElementPlus from 'element-plus'
import { setupMyUII18n } from 'myui'
import { createPinia, setActivePinia } from 'pinia'
import { i18n } from '@/languages'
import GitBranchPicker from '@/views/workbench/components/GitBranchPicker.vue'
import { resolveNewSessionBranch } from '@/views/workbench/components/session-branch'
import { WORKTREE_CHANGED_EVENT } from '@/services/omp/git-workspace'
import { useOmpProjectsStore } from '@/stores/modules/omp-projects'

setupMyUII18n(i18n)
// 顺序约束：先注册清空钩子，再 enableAutoUnmount（afterEach 逆序执行）。
// myui 的弹层以 Fragment 落在 body，先清空再卸载会让 Vue 找不到锚点。
afterEach(() => {
  document.body.innerHTML = ''
})
enableAutoUnmount(afterEach)

const mocks = vi.hoisted(() => ({
  gitStatus: vi.fn(),
  gitBranches: vi.fn(),
  gitWorktreeList: vi.fn(),
  gitInit: vi.fn(),
  promptDialog: vi.fn(),
  generateBranchName: vi.fn(),
}))

vi.mock('@/api/omp/commands', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/api/omp/commands')>()
  return {
    ...actual,
    gitStatus: mocks.gitStatus,
    gitBranches: mocks.gitBranches,
    gitWorktreeList: mocks.gitWorktreeList,
    gitInit: mocks.gitInit,
  }
})

vi.mock('@/components/MyUI', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/MyUI')>()
  return { ...actual, promptDialog: mocks.promptDialog }
})

vi.mock('@/services/omp/branch-name', () => ({
  generateBranchName: mocks.generateBranchName,
}))

function repoStatus(overrides: Record<string, unknown> = {}) {
  return {
    isRepository: true,
    gitAvailable: true,
    repoRoot: 'F:/demo',
    branch: 'feature/current',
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

function branches() {
  return [
    { name: 'master', kind: 'local', isCurrent: false, upstream: null, commit: 'a', timestamp: 1, ahead: 0, behind: 0 },
    { name: 'main', kind: 'local', isCurrent: false, upstream: null, commit: 'b', timestamp: 2, ahead: 0, behind: 0 },
    { name: 'feature/current', kind: 'local', isCurrent: true, upstream: null, commit: 'c', timestamp: 3, ahead: 0, behind: 0 },
    { name: 'feature/x', kind: 'local', isCurrent: false, upstream: null, commit: 'd', timestamp: 4, ahead: 0, behind: 0 },
  ]
}

function mountPicker(
  modelValue: {
    name: string
    isNew: boolean
    isCurrent: boolean
    worktreePath?: string
  } | null = null,
  promptText = '修侧栏红点',
  workspace = 'F:/demo',
) {
  return mount(GitBranchPicker, {
    props: { workspace, modelValue, promptText },
    global: { plugins: [i18n, ElementPlus] },
    attachTo: document.body,
  })
}

beforeEach(() => {
  setActivePinia(createPinia())
  for (const mock of Object.values(mocks)) mock.mockReset()
  mocks.gitStatus.mockResolvedValue(repoStatus())
  mocks.gitBranches.mockResolvedValue(branches())
  mocks.gitWorktreeList.mockResolvedValue([])
  mocks.gitInit.mockResolvedValue({ ok: true, output: '', exitCode: 0 })
  mocks.generateBranchName.mockResolvedValue('fix/sidebar-red-dot')
})

describe('GitBranchPicker 默认值', () => {
  it('没有上次选择时默认 master，即使当前检出是别的分支', async () => {
    const wrapper = mountPicker()
    await flushPromises()
    expect(wrapper.emitted('update:modelValue')?.[0]?.[0]).toEqual({
      name: 'master',
      isNew: false,
      isCurrent: false,
    })
  })

  it('上次选过的分支仍存在时优先选它', async () => {
    const store = useOmpProjectsStore()
    store.setProjectBranch('F:/demo', 'feature/x')
    const wrapper = mountPicker()
    await flushPromises()
    expect(wrapper.emitted('update:modelValue')?.[0]?.[0]).toEqual({
      name: 'feature/x',
      isNew: false,
      isCurrent: false,
    })
  })

  it('上次选择的分支已在其他 worktree 检出：仍默认选它并复用该工作树', async () => {
    const store = useOmpProjectsStore()
    store.setProjectBranch('F:/demo', 'master')
    mocks.gitWorktreeList.mockResolvedValue([
      { path: 'F:/demo', branch: 'feature/current', isMain: true, managed: false, dirty: false, untracked: false },
      { path: 'C:/Users/x/.omp/wt/master-1', branch: 'master', isMain: false, managed: true, dirty: false, untracked: false },
    ])
    const wrapper = mountPicker()
    await flushPromises()
    expect(wrapper.emitted('update:modelValue')?.[0]?.[0]).toEqual({
      name: 'master',
      isNew: false,
      isCurrent: false,
      worktreePath: 'C:/Users/x/.omp/wt/master-1',
    })
  })

  it('点击已在其他 worktree 检出的分支：可选，并带上该工作树路径', async () => {
    mocks.gitWorktreeList.mockResolvedValue([
      { path: 'F:/demo', branch: 'feature/current', isMain: true, managed: false, dirty: false, untracked: false },
      { path: 'C:/Users/x/.omp/wt/master-1', branch: 'master', isMain: false, managed: true, dirty: false, untracked: false },
    ])
    const wrapper = mountPicker()
    await flushPromises()
    await wrapper.find('.branch-chip').trigger('click')
    await flushPromises()

    const item = [...document.querySelectorAll<HTMLButtonElement>('.branch-item')].find((button) =>
      (button.textContent ?? '').includes('master'),
    )!
    expect(item.disabled).toBe(false)
    item.click()
    await flushPromises()

    expect(wrapper.emitted('update:modelValue')?.at(-1)?.[0]).toEqual({
      name: 'master',
      isNew: false,
      isCurrent: false,
      worktreePath: 'C:/Users/x/.omp/wt/master-1',
    })
    expect(useOmpProjectsStore().projectBranchOf('F:/demo')).toBe('master')
  })

  it('项目本身是工作树：主检出的分支也计占用，复用主检出路径', async () => {
    const workspace = 'C:/Users/x/.omp/wt/feature-current-1'
    const store = useOmpProjectsStore()
    store.setProjectBranch(workspace, 'master')
    mocks.gitWorktreeList.mockResolvedValue([
      { path: 'F:/demo', branch: 'master', isMain: true, managed: false, dirty: false, untracked: false },
      { path: workspace, branch: 'feature/current', isMain: false, managed: true, dirty: false, untracked: false },
    ])
    const wrapper = mountPicker(null, '修侧栏红点', workspace)
    await flushPromises()
    expect(wrapper.emitted('update:modelValue')?.[0]?.[0]).toEqual({
      name: 'master',
      isNew: false,
      isCurrent: false,
      worktreePath: 'F:/demo',
    })
  })

  it('工作树目录已丢失（prunable）：分支置灰且默认跳过', async () => {
    const store = useOmpProjectsStore()
    store.setProjectBranch('F:/demo', 'master')
    mocks.gitWorktreeList.mockResolvedValue([
      { path: 'F:/demo', branch: 'feature/current', isMain: true, managed: false, dirty: false, untracked: false },
      {
        path: 'C:/Users/x/.omp/wt/master-1',
        branch: 'master',
        isMain: false,
        managed: true,
        dirty: false,
        untracked: false,
        prunable: 'gitdir file points to non-existent location',
      },
    ])
    const wrapper = mountPicker()
    await flushPromises()
    expect(wrapper.emitted('update:modelValue')?.[0]?.[0]).toEqual({
      name: 'main',
      isNew: false,
      isCurrent: false,
    })

    await wrapper.find('.branch-chip').trigger('click')
    await flushPromises()
    const item = [...document.querySelectorAll<HTMLButtonElement>('.branch-item')].find((button) =>
      (button.textContent ?? '').includes('master'),
    )!
    expect(item.disabled).toBe(true)
    expect(item.textContent).toContain('工作树已丢失')
  })

  it('非仓库不展示分支列表，选择置空', async () => {
    mocks.gitStatus.mockResolvedValue(repoStatus({ isRepository: false }))
    const wrapper = mountPicker({ name: 'master', isNew: false, isCurrent: true })
    await flushPromises()
    // 三个只读查询并发发出以省一次往返；非仓库时分支结果直接丢弃，不进入界面
    expect(wrapper.emitted('update:modelValue')?.[0]?.[0]).toBeNull()
  })

  it('worktree 被移除后重算：同一分支不再复用（worktreePath 消失）', async () => {
    const store = useOmpProjectsStore()
    store.setProjectBranch('F:/demo', 'master')
    mocks.gitWorktreeList.mockResolvedValue([
      { path: 'F:/demo', branch: 'feature/current', isMain: true, managed: false, dirty: false, untracked: false },
      { path: 'C:/Users/x/.omp/wt/master-1', branch: 'master', isMain: false, managed: true, dirty: false, untracked: false },
    ])
    const wrapper = mountPicker()
    await flushPromises()
    expect(wrapper.emitted('update:modelValue')?.at(-1)?.[0]).toEqual({
      name: 'master',
      isNew: false,
      isCurrent: false,
      worktreePath: 'C:/Users/x/.omp/wt/master-1',
    })

    mocks.gitWorktreeList.mockResolvedValue([
      { path: 'F:/demo', branch: 'feature/current', isMain: true, managed: false, dirty: false, untracked: false },
    ])
    window.dispatchEvent(new Event(WORKTREE_CHANGED_EVENT))
    await flushPromises()
    expect(wrapper.emitted('update:modelValue')?.at(-1)?.[0]).toEqual({
      name: 'master',
      isNew: false,
      isCurrent: false,
    })
  })

  it('创建新分支：以 isNew 选择，且不写回「上次选择」', async () => {
    mocks.promptDialog.mockResolvedValue('feat/new')
    const wrapper = mountPicker()
    await flushPromises()
    await wrapper.find('.branch-chip').trigger('click')
    await flushPromises()

    const createButton = [...document.querySelectorAll<HTMLButtonElement>('button')].find((button) =>
      (button.textContent ?? '').includes('创建新分支'),
    )!
    createButton.click()
    await flushPromises()

    const emitted = wrapper.emitted('update:modelValue') ?? []
    expect(emitted.at(-1)?.[0]).toEqual({ name: 'feat/new', isNew: true, isCurrent: false })
    expect(useOmpProjectsStore().projectBranchOf('F:/demo')).toBe('')
  })

  it('AI 生成分支名：按当前草稿命名并以 isNew 直接切换', async () => {
    const wrapper = mountPicker()
    await flushPromises()
    await wrapper.find('.branch-chip').trigger('click')
    await flushPromises()

    const aiButton = [...document.querySelectorAll<HTMLButtonElement>('button')].find((button) =>
      (button.textContent ?? '').includes('AI 生成分支名'),
    )!
    aiButton.click()
    await flushPromises()

    expect(mocks.generateBranchName).toHaveBeenCalledWith(
      '修侧栏红点',
      expect.objectContaining({ cwd: 'F:/demo' }),
    )
    const emitted = wrapper.emitted('update:modelValue') ?? []
    expect(emitted.at(-1)?.[0]).toEqual({
      name: 'fix/sidebar-red-dot',
      isNew: true,
      isCurrent: false,
    })
  })

  it('草稿为空时不调模型，保持当前选择', async () => {
    const wrapper = mountPicker(null, '   ')
    await flushPromises()
    await wrapper.find('.branch-chip').trigger('click')
    await flushPromises()

    const aiButton = [...document.querySelectorAll<HTMLButtonElement>('button')].find((button) =>
      (button.textContent ?? '').includes('AI 生成分支名'),
    )!
    aiButton.click()
    await flushPromises()

    expect(mocks.generateBranchName).not.toHaveBeenCalled()
    expect(wrapper.emitted('update:modelValue')).toHaveLength(1)
  })
})

describe('resolveNewSessionBranch', () => {
  it('空仓库用 git 报出的初始分支名', () => {
    expect(
      resolveNewSessionBranch({
        branches: [],
        currentBranch: 'master',
        stored: '',
        occupied: [],
      }),
    ).toEqual({ name: 'master', isNew: false, isCurrent: true })
  })

  it('没有任何分支信息返回 null', () => {
    expect(
      resolveNewSessionBranch({ branches: [], currentBranch: null, stored: '', occupied: [] }),
    ).toBeNull()
  })

  it('当前分支即使出现在占用列表里也保留（它属于主检出）', () => {
    expect(
      resolveNewSessionBranch({
        branches: [{ name: 'feature/x', isCurrent: true }],
        currentBranch: 'feature/x',
        stored: '',
        occupied: [{ name: 'feature/x', path: 'C:/Users/x/.omp/wt/feature-x' }],
      }),
    ).toEqual({ name: 'feature/x', isNew: false, isCurrent: true })
  })

  it('上次选择的工作树目录已丢失：跳过它回退到未占用分支', () => {
    expect(
      resolveNewSessionBranch({
        branches: [
          { name: 'master', isCurrent: false },
          { name: 'feature/x', isCurrent: false },
        ],
        currentBranch: 'feature/current',
        stored: 'feature/x',
        occupied: [{ name: 'feature/x', path: 'C:/Users/x/.omp/wt/x-1', broken: true }],
      }),
    ).toEqual({ name: 'master', isNew: false, isCurrent: false })
  })

  it('所有分支的工作树都已丢失：不携带失效路径', () => {
    expect(
      resolveNewSessionBranch({
        branches: [{ name: 'feature/a', isCurrent: false }],
        currentBranch: 'feature/a',
        stored: '',
        occupied: [{ name: 'feature/a', path: 'C:/Users/x/.omp/wt/a-1', broken: true }],
      }),
    ).toEqual({ name: 'feature/a', isNew: false, isCurrent: false })
  })

  it('所有分支都被检出：复用第一个分支的工作树', () => {
    expect(
      resolveNewSessionBranch({
        branches: [
          { name: 'feature/a', isCurrent: false },
          { name: 'feature/b', isCurrent: false },
        ],
        currentBranch: 'feature/a',
        stored: '',
        occupied: [
          { name: 'feature/a', path: 'C:/Users/x/.omp/wt/a-1' },
          { name: 'feature/b', path: 'C:/Users/x/.omp/wt/b-1' },
        ],
      }),
    ).toEqual({
      name: 'feature/a',
      isNew: false,
      isCurrent: false,
      worktreePath: 'C:/Users/x/.omp/wt/a-1',
    })
  })
})
