/**
 * Worktree 列表对话框：状态展示、安全移除与会话入口。
 *
 * 锁定：主/外部/锁定工作树不可移除；运行中会话直接阻止；脏树确认后 force；
 * 进入会话跳过归档项并选最近一条，列表失败不阻止工作树展示。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import ElementPlus from 'element-plus'
import { setupMyUII18n } from 'myui'
import { createPinia, setActivePinia } from 'pinia'
import { i18n } from '@/languages'
import { useOmpProjectsStore } from '@/stores/modules/omp-projects'
import { resetWorktreeOwnersForTest, worktreeOwnerOf } from '@/services/omp/worktree-owners'
import WorktreeListDialog from '@/views/workbench/components/WorktreeListDialog.vue'

setupMyUII18n(i18n)
afterEach(() => {
  document.body.innerHTML = ''
})
enableAutoUnmount(afterEach)

const mocks = vi.hoisted(() => ({
  gitWorktreeList: vi.fn(),
  gitWorktreeRemove: vi.fn(),
  listSessions: vi.fn(),
  confirmDialog: vi.fn(),
  allSessions: vi.fn(),
  push: vi.fn(),
  toast: vi.fn(),
}))

vi.mock('@/api/omp/commands', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/api/omp/commands')>()
  return {
    ...actual,
    gitWorktreeList: mocks.gitWorktreeList,
    gitWorktreeRemove: mocks.gitWorktreeRemove,
    listSessions: mocks.listSessions,
  }
})

vi.mock('@/services/omp/session-registry', () => ({
  allSessions: mocks.allSessions,
}))

vi.mock('@/components/MyUI', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/MyUI')>()
  return { ...actual, confirmDialog: mocks.confirmDialog, toast: mocks.toast }
})

vi.mock('vue-router', () => ({ useRouter: () => ({ push: mocks.push }) }))

const entries = [
  {
    dirty: false,
    untracked: false,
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
    dirty: false,
    untracked: false,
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
    dirty: true,
    untracked: true,
    path: 'C:/Users/x/.omp/wt/feat-y-01',
    head: 'd'.repeat(40),
    branch: 'feat/y',
    detached: false,
    bare: false,
    locked: null,
    prunable: null,
    isMain: false,
    managed: true,
  },
  {
    dirty: false,
    untracked: false,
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

function rowWith(text: string): HTMLElement {
  return [...document.querySelectorAll<HTMLElement>('.wt-row')].find((row) => row.textContent?.includes(text))!
}

function clickButton(row: HTMLElement, text: string): void {
  ;[...row.querySelectorAll<HTMLButtonElement>('button')]
    .find((button) => (button.textContent ?? '').includes(text))!
    .click()
}

beforeEach(() => {
  setActivePinia(createPinia())
  for (const mock of Object.values(mocks)) mock.mockReset()
  mocks.gitWorktreeList.mockResolvedValue(entries)
  mocks.gitWorktreeRemove.mockResolvedValue({ ok: true, output: '', exitCode: 0 })
  mocks.confirmDialog.mockResolvedValue(true)
  mocks.allSessions.mockReturnValue([])
  mocks.listSessions.mockResolvedValue([])
  mocks.push.mockResolvedValue(undefined)
})

describe('WorktreeListDialog', () => {
  it('列出状态；主工作树、锁定与外部检出不显示移除', async () => {
    mountDialog()
    await flushPromises()

    const rows = [...document.querySelectorAll<HTMLElement>('.wt-row')]
    expect(rows).toHaveLength(4)
    expect(rows[0]!.textContent).toContain('master')
    expect(rows[0]!.textContent).toContain('主工作树')
    expect(rows[0]!.querySelectorAll('button')).toHaveLength(3)

    expect(rows[1]!.textContent).toContain('feat/x')
    expect(rows[1]!.textContent).toContain('已锁定')
    expect([...rows[1]!.querySelectorAll('button')].map((button) => button.textContent).join('|')).not.toContain('移除')

    expect(rows[2]!.textContent).toContain('有改动')
    expect(rows[2]!.textContent).toContain('有未跟踪文件')
    expect([...rows[2]!.querySelectorAll('button')].map((button) => button.textContent).join('|')).toContain('移除')

    expect(rows[3]!.textContent).toContain('游离 HEAD')
    expect([...rows[3]!.querySelectorAll('button')].map((button) => button.textContent).join('|')).not.toContain('移除')
  })

  it('Git 未登记的空目录不出现在工作树列表', async () => {
    mocks.gitWorktreeList.mockResolvedValue([entries[0]])
    mountDialog()
    await flushPromises()

    expect(document.querySelectorAll('.wt-row')).toHaveLength(1)
    expect(document.body.textContent).not.toContain('gpui-new-e2ca3769ad66747e')
    expect(document.body.textContent).not.toContain('没有可显示的工作树')
  })

  it('干净工作树移除走确认、force=false 并重载', async () => {
    const clean = { ...entries[2], dirty: false, untracked: false }
    mocks.gitWorktreeList
      .mockResolvedValueOnce([entries[0], entries[1], clean, entries[3]])
      .mockResolvedValue([entries[0], clean, entries[3]])
    mountDialog()
    await flushPromises()
    mocks.gitWorktreeList.mockClear()

    clickButton(rowWith('feat/y'), '移除')
    await flushPromises()

    expect(mocks.confirmDialog).toHaveBeenCalledTimes(1)
    expect(mocks.confirmDialog.mock.calls[0]?.[0]).toMatchObject({ type: 'error' })
    expect(mocks.gitWorktreeRemove).toHaveBeenCalledWith('F:/demo', 'C:/Users/x/.omp/wt/feat-y-01', false)
    expect(mocks.gitWorktreeList).toHaveBeenCalledWith('F:/demo', true)
  })

  it('运行中会话显示状态并直接阻止移除', async () => {
    mocks.allSessions.mockReturnValue([
      {
        isDisposed: false,
        cwd: 'C:/Users/x/.omp/wt/feat-y-01',
        state: { status: { exited: false, exitCode: null } },
      },
    ])
    mountDialog()
    await flushPromises()

    expect(rowWith('feat/y').textContent).toContain('运行中会话：1')
    clickButton(rowWith('feat/y'), '移除')
    await flushPromises()

    expect(mocks.confirmDialog).not.toHaveBeenCalled()
    expect(mocks.gitWorktreeRemove).not.toHaveBeenCalled()
    expect(mocks.toast).toHaveBeenCalledWith(expect.stringContaining('运行中的会话'), { type: 'error' })
  })

  it('脏工作树确认说明改动与未跟踪文件丢失，确认后 force=true', async () => {
    mountDialog()
    await flushPromises()

    clickButton(rowWith('feat/y'), '移除')
    await flushPromises()

    expect(mocks.confirmDialog.mock.calls[0]?.[0]).toMatchObject({ type: 'error' })
    expect(mocks.confirmDialog.mock.calls[0]?.[0]?.message).toContain('未提交的改动和未跟踪文件都会丢失')
    expect(mocks.gitWorktreeRemove).toHaveBeenCalledWith('F:/demo', 'C:/Users/x/.omp/wt/feat-y-01', true)
  })

  it('取消确认时不调用删除', async () => {
    mocks.confirmDialog.mockResolvedValue(false)
    mountDialog()
    await flushPromises()

    clickButton(rowWith('feat/y'), '移除')
    await flushPromises()

    expect(mocks.gitWorktreeRemove).not.toHaveBeenCalled()
  })

  it('进入会话选最近的非归档会话并关闭弹窗', async () => {
    useOmpProjectsStore().setArchivedSessionsById(['archived'])
    mocks.listSessions.mockResolvedValue([
      { id: 'older', cwd: 'C:/Users/x/.omp/wt/feat-y-01', modified: 1 },
      { id: 'archived', cwd: 'C:/Users/x/.omp/wt/feat-y-01', modified: 3 },
      { id: 'latest', cwd: 'C:/Users/x/.omp/wt/feat-y-01', modified: 2 },
      { id: 'other', cwd: 'C:/Users/x/.omp/wt/feat-x-01', modified: 4 },
    ])
    const wrapper = mountDialog()
    await flushPromises()

    clickButton(rowWith('feat/y'), '进入会话')
    await flushPromises()

    expect(mocks.listSessions).toHaveBeenCalledWith(1000, true)
    expect(mocks.push).toHaveBeenCalledWith({
      path: '/workbench',
      query: { task: 'latest', cwd: 'C:/Users/x/.omp/wt/feat-y-01', t: expect.any(String) },
    })
    expect(wrapper.emitted('update:modelValue')).toEqual([[false]])
  })

  it('没有会话时进入报错；新建会话直接进 workbench', async () => {
    const wrapper = mountDialog()
    await flushPromises()

    clickButton(rowWith('feat/y'), '进入会话')
    await flushPromises()
    expect(mocks.toast).toHaveBeenCalledWith('该工作树没有可进入的会话', { type: 'error' })
    expect(mocks.push).not.toHaveBeenCalled()

    clickButton(rowWith('feat/y'), '新建会话')
    await flushPromises()
    expect(mocks.push).toHaveBeenCalledWith({
      path: '/workbench',
      query: { task: 'new', cwd: 'C:/Users/x/.omp/wt/feat-y-01', t: expect.any(String) },
    })
    expect(wrapper.emitted('update:modelValue')).toEqual([[false]])
  })

  it('会话列表加载失败不阻止工作树展示与进入错误反馈', async () => {
    mocks.listSessions.mockRejectedValue(new Error('sessions unavailable'))
    mountDialog()
    await flushPromises()

    expect(document.querySelectorAll('.wt-row')).toHaveLength(4)
    clickButton(rowWith('feat/y'), '进入会话')
    await flushPromises()
    expect(mocks.toast).toHaveBeenCalledWith(expect.stringContaining('sessions unavailable'), { type: 'error' })
  })

  it('快速切换 workspace：旧请求晚到不覆盖新列表', async () => {
    const { promise: old, resolve: resolveOld } = Promise.withResolvers<unknown>()
    mocks.gitWorktreeList.mockImplementationOnce(() => old)
    mocks.gitWorktreeList.mockResolvedValueOnce([
      {
        dirty: false,
        untracked: false,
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
    resolveOld(entries)
    await flushPromises()

    expect(document.body.textContent).toContain('other-branch')
    expect(document.body.textContent).not.toContain('feat/x')
    expect(document.body.textContent).not.toContain('feat/y')
    wrapper.unmount()
  })

  it('行内显示最近的非归档会话名（含用户改名），无会话显示占位', async () => {
    mocks.listSessions.mockResolvedValue([
      { id: 'older', cwd: 'C:/Users/x/.omp/wt/feat-y-01', modified: 1, title: '旧会话' },
      { id: 'archived', cwd: 'C:/Users/x/.omp/wt/feat-y-01', modified: 9, title: '归档会话' },
      { id: 'latest', cwd: 'C:/Users/x/.omp/wt/feat-y-01', modified: 2, title: '修 worktree 列表' },
      { id: 'renamed', cwd: 'C:/Users/x/.omp/wt/feat-x-01', modified: 4, title: '原始标题' },
    ])
    const projects = useOmpProjectsStore()
    projects.setArchivedSessionsById(['archived'])
    projects.setSessionName('renamed', '我的改名')
    mountDialog()
    await flushPromises()

    expect(mocks.listSessions).toHaveBeenCalledWith(1000, true)
    const featY = rowWith('feat/y')
    expect(featY.textContent).toContain('修 worktree 列表')
    expect(featY.textContent).not.toContain('归档会话')
    expect(featY.querySelector('.wt-session')?.getAttribute('title')).toBe('修 worktree 列表')
    expect(rowWith('feat/x').textContent).toContain('我的改名')
    expect(rowWith('master').querySelector('.wt-session')?.textContent?.trim()).toBe('无会话')
    expect(rowWith('checkout').querySelector('.wt-session')?.textContent?.trim()).toBe('无会话')
  })

  it('从工作树打开列表：归属记到主检出，不把主检出登记成工作树', async () => {
    resetWorktreeOwnersForTest()
    const wrapper = mount(WorktreeListDialog, {
      props: { modelValue: true, workspace: 'C:/Users/x/.omp/wt/feat-y-01' },
      global: { plugins: [i18n, ElementPlus] },
      attachTo: document.body,
    })
    await flushPromises()

    clickButton(rowWith('master'), '新建会话')
    await flushPromises()
    expect(worktreeOwnerOf('F:/demo')).toBe('')

    clickButton(rowWith('feat/x'), '新建会话')
    await flushPromises()
    expect(worktreeOwnerOf('C:/Users/x/.omp/wt/feat-x-01')).toBe('F:/demo')
    wrapper.unmount()
    resetWorktreeOwnersForTest()
  })

  it('进入会话复用已加载的会话列表，不重复请求', async () => {
    mocks.listSessions.mockResolvedValue([
      { id: 'latest', cwd: 'C:/Users/x/.omp/wt/feat-y-01', modified: 2, title: '最近会话' },
    ])
    mountDialog()
    await flushPromises()
    expect(mocks.listSessions).toHaveBeenCalledTimes(1)

    clickButton(rowWith('feat/y'), '进入会话')
    await flushPromises()

    expect(mocks.listSessions).toHaveBeenCalledTimes(1)
    expect(mocks.push).toHaveBeenCalledWith({
      path: '/workbench',
      query: { task: 'latest', cwd: 'C:/Users/x/.omp/wt/feat-y-01', t: expect.any(String) },
    })
  })
})
