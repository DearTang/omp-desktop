/**
 * 会话级 worktree 的归属账本：工作树路径必须归到源项目，不能凭空多出一个项目。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import type { SessionMeta } from '@/api/omp/types'

const { gitWorktreeListMock } = vi.hoisted(() => ({ gitWorktreeListMock: vi.fn() }))

vi.mock('@/api/omp/commands', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/api/omp/commands')>()
  return { ...actual, gitWorktreeList: gitWorktreeListMock }
})

import {
  hydrateWorktreeOwners,
  isWorktreeWorkspace,
  rememberWorktreeOwner,
  rekeyWorktreeOwners,
  resetWorktreeOwnersForTest,
  resolveWorktreeOwners,
  sameWorkspacePath,
  worktreeOwnerEntries,
  worktreeOwnerOf,
  worktreePathsOwnedBy,
} from '@/services/omp/worktree-owners'
import { useOmpTasksStore } from '@/stores/modules/omp-tasks'
import { useOmpProjectsStore } from '@/stores/modules/omp-projects'

const WORKTREE = 'C:\\Users\\x\\.omp\\wt\\main-abc'

function session(id: string, cwd: string, modified: number): SessionMeta {
  return {
    id,
    title: id,
    cwd,
    file: `${cwd}/${id}.jsonl`,
    timestamp: '2026-11-27T08:00:00Z',
    modified,
    size: 1,
  }
}

beforeEach(() => {
  setActivePinia(createPinia())
  resetWorktreeOwnersForTest()
  gitWorktreeListMock.mockReset()
})

describe('worktree 归属账本', () => {
  it('登记后按归一化路径命中（分隔符 / 大小写 / 尾斜杠）', () => {
    rememberWorktreeOwner(WORKTREE, 'F:\\proj')
    expect(worktreeOwnerOf('c:/users/x/.omp/wt/main-abc/')).toBe('F:\\proj')
    expect(isWorktreeWorkspace('C:/Users/x/.omp/wt/main-abc')).toBe(true)
    expect(sameWorkspacePath('F:/proj', 'f:\\proj\\')).toBe(true)
    expect(worktreePathsOwnedBy('f:/proj/')).toEqual([WORKTREE])
  })

  it('源项目与工作树相同 / 空路径时不登记', () => {
    rememberWorktreeOwner('F:/proj', 'F:/proj')
    rememberWorktreeOwner('', 'F:/proj')
    expect(worktreeOwnerOf('F:/proj')).toBe('')
    expect(isWorktreeWorkspace('F:/proj')).toBe(false)
  })

  it('未登记的 worktree 用 git worktree list 反查，且只跑一次', async () => {
    gitWorktreeListMock.mockResolvedValue([
      { path: 'F:/proj', isMain: true },
      { path: WORKTREE, isMain: false },
    ])
    await resolveWorktreeOwners([WORKTREE])
    expect(worktreeOwnerOf(WORKTREE)).toBe('F:/proj')

    await resolveWorktreeOwners([WORKTREE])
    expect(gitWorktreeListMock).toHaveBeenCalledTimes(1)
  })

  it('普通项目路径不触发 git 反查', async () => {
    await resolveWorktreeOwners(['F:/proj'])
    expect(gitWorktreeListMock).not.toHaveBeenCalled()
  })

  it('源项目改地址后归属跟着过户', () => {
    rememberWorktreeOwner(WORKTREE, 'F:/old')
    rekeyWorktreeOwners('f:\\old', 'F:/new')
    expect(worktreeOwnerOf(WORKTREE)).toBe('F:/new')
    expect(worktreePathsOwnedBy('F:/new')).toEqual([WORKTREE])
  })

  it('账本快照/整体注入：远端可复现桌面归属，删除的映射同步移除', () => {
    rememberWorktreeOwner(WORKTREE, 'F:/proj')
    expect(worktreeOwnerEntries()).toEqual({ [WORKTREE]: 'F:/proj' })
    hydrateWorktreeOwners({ [WORKTREE]: 'F:/proj' })
    expect(worktreeOwnerOf(WORKTREE)).toBe('F:/proj')
    hydrateWorktreeOwners({})
    expect(worktreeOwnerOf(WORKTREE)).toBe('')
    expect(worktreeOwnerEntries()).toEqual({})
  })
})

describe('侧栏分组归并', () => {
  it('worktree 会话显示在源项目下，不额外产生项目', () => {
    rememberWorktreeOwner('C:/Users/x/.omp/wt/main-abc', 'F:/proj')
    const store = useOmpTasksStore()
    store.setTasks([session('main', 'F:/proj', 2), session('wt', 'C:/Users/x/.omp/wt/main-abc', 1)])

    expect(store.groupedTasks).toHaveLength(1)
    expect(store.groupedTasks[0]!.cwd).toBe('F:/proj')
    expect(store.groupedTasks[0]!.tasks.map((task) => task.id)).toEqual(['main', 'wt'])
  })

  it('归属路径与已登记项目的分隔符形态不同时，分组键对齐到登记那一份', () => {
    const projects = useOmpProjectsStore()
    projects.setProjectTags('F:\\proj', ['后端'])
    // git worktree list 给正斜杠，选择框给反斜杠：同一项目不能被拆成两个分组
    rememberWorktreeOwner('C:/Users/x/.omp/wt/main-abc', 'F:/proj')
    const store = useOmpTasksStore()
    store.setTasks([session('wt', 'C:/Users/x/.omp/wt/main-abc', 1)])

    expect(store.groupedTasks.map((group) => group.cwd)).toEqual(['F:\\proj'])
    expect(store.groupedTasks[0]!.project).toBe('proj')
  })

  it('远程注入归属表后，分组 computed 重算并归到源项目', () => {
    const store = useOmpTasksStore()
    store.setTasks([session('wt', WORKTREE, 1)])
    expect(store.groupedTasks.map((group) => group.cwd)).toEqual([WORKTREE])
    hydrateWorktreeOwners({ [WORKTREE]: 'F:/proj' })
    expect(store.groupedTasks.map((group) => group.cwd)).toEqual(['F:/proj'])
  })
})

describe('项目附加目录自动登记', () => {
  it('已登记源项目追加 worktree 目录，归一化去重且不写主路径', () => {
    const projects = useOmpProjectsStore()
    const source = 'F:/proj'
    projects.ensureMeta(source)
    projects.addProjectExtraDir(source, 'C:/Users/x/.omp/wt/main-abc')
    // 同一路径不同分隔符/大小写不重复
    projects.addProjectExtraDir(source, 'c:\\users\\x\\.omp\\wt\\main-abc\\')
    // 与主路径相同不写入
    projects.addProjectExtraDir(source, 'f:/proj/')
    expect(projects.projectExtraDirsOf(source)).toEqual(['C:/Users/x/.omp/wt/main-abc'])
  })

  it('源项目未登记时不凭空创建项目记录', () => {
    const projects = useOmpProjectsStore()
    projects.addProjectExtraDir('F:/ghost', 'C:/Users/x/.omp/wt/main-abc')
    expect(projects.projects['F:/ghost']).toBeUndefined()
    expect(projects.projectExtraDirsOf('F:/ghost')).toEqual([])
  })

  it('移除 worktree 目录后从附加目录消失，空数组删键', () => {
    const projects = useOmpProjectsStore()
    const source = 'F:/proj'
    projects.setProjectExtraDirs(source, ['D:/shared', 'C:/Users/x/.omp/wt/main-abc'])
    projects.removeProjectExtraDir(source, 'c:\\users\\x\\.omp\\wt\\main-abc\\')
    expect(projects.projectExtraDirsOf(source)).toEqual(['D:/shared'])
    projects.removeProjectExtraDir(source, 'D:/shared')
    expect(projects.projectExtraDirsOf(source)).toEqual([])
    expect(projects.projects[source]?.extraDirs).toBeUndefined()
  })
})
