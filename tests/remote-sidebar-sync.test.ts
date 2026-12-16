/**
 * 远程端侧栏与桌面端同源：桌面把 projects store / 运行记录 / 每条会话的运行态
 * 随 index 帧推下来，远程端注入后侧栏读的还是同一批 store 与同一个注册表回落链。
 *
 * 钉住的是**两端不一致**这个真实故障：远程端跑在 relay 域名下，localStorage 里
 * 那份桌面账本一样都没有，于是项目组按「各组最新会话 mtime」排（桌面 43 条 /
 * 远程 186 条那种差距）、归档会话照常显示、置顶失效、运行中点全灰。
 * 这些故障都不报错，只是「两边看到两张不同的表」，所以逐条钉死。
 */
import { beforeEach, describe, expect, it } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import {
  displayRunState,
  disposeAllSessions,
  injectRemoteRunStates,
  isTaskAlive,
  visibleRunState,
} from '@/services/omp/session-registry'
import {
  handledFailuresOf,
  injectHandledFailures,
  markFailureHandled,
  resetRunLogForTest,
} from '@/services/omp/session-run-log'
import { useOmpProjectsStore } from '@/stores/modules/omp-projects'
import { useOmpSettingsStore } from '@/stores/modules/omp-settings'
import { hydrateWorktreeOwners, resetWorktreeOwnersForTest, worktreeOwnerOf } from '@/services/omp/worktree-owners'

beforeEach(() => {
  setActivePinia(createPinia())
  disposeAllSessions()
  resetRunLogForTest()
  resetWorktreeOwnersForTest()
  // 回落源是模块级单例：上一轮注入的值必须清掉，否则用例互相污染
  injectRemoteRunStates({})
})

describe('桌面运行态注入', () => {
  it('本地注册表没有绑定时，isTaskAlive 回落桌面的 running', () => {
    // 远程端最常见的形态：会话是桌面开的 / 镜像来的，远程注册表里没有绑定
    injectRemoteRunStates({ 'sess-1': 'running' })
    expect(isTaskAlive('sess-1')).toBe(true)
    expect(isTaskAlive('sess-2')).toBe(false)
  })

  it('运行态四值之外的脏值被丢弃：不让坏数据把侧栏钉成某个状态', () => {
    injectRemoteRunStates({ 'sess-1': 'running', 'sess-2': 'busy', 'sess-3': '' })
    expect(isTaskAlive('sess-1')).toBe(true)
    expect(displayRunState('sess-2')).toBe('stopped')
    expect(displayRunState('sess-3')).toBe('stopped')
  })

  it('failed 回落成红点，done 回落成蓝点', () => {
    injectRemoteRunStates({ 'sess-1': 'failed', 'sess-2': 'done', 'sess-3': 'stopped' })
    expect(displayRunState('sess-1')).toBe('failed')
    expect(displayRunState('sess-2')).toBe('done')
    expect(displayRunState('sess-3')).toBe('stopped')
  })

  it('桌面看过的失败推下来就是 stopped：红点不出现（桌面已算过「看过即撤」）', () => {
    // 桌面端推的 runState 是它自己 visibleRunState 的结果——看过即撤在那边算过了。
    // 远程端没有失败时刻可判，二次过「已看门」只会把已撤的红点翻回来。
    injectRemoteRunStates({ 'sess-1': 'stopped' })
    expect(visibleRunState('sess-1')).toBe('stopped')
  })

  it('桌面没看过的失败推下来是 failed：红点照样挂', () => {
    injectRemoteRunStates({ 'sess-1': 'failed' })
    expect(visibleRunState('sess-1')).toBe('failed')
  })

  it('合并水位线取更晚的那个：两边都看过，早的那次不能覆盖晚的那次', () => {
    markFailureHandled('sess-1', 2_000)
    injectHandledFailures({ 'sess-1': 1_000 })
    expect(handledFailuresOf()['sess-1']).toBe(2_000)
    injectHandledFailures({ 'sess-1': 3_000 })
    expect(handledFailuresOf()['sess-1']).toBe(3_000)
  })

  it('脏值不进水位线表：非数字 / 零 / 负值一律忽略', () => {
    injectHandledFailures({ 'sess-1': 0, 'sess-2': -5, 'sess-3': Number.NaN })
    expect(handledFailuresOf()).toEqual({})
  })
})

describe('桌面侧栏账本注入', () => {
  /** 手机端 applySidebar 做的事：把桌面快照写进同一批 store。 */
  function applySidebar(snapshot: {
    activeWorkspace: string
    projectOrder: string[]
    pinnedSessionIds: string[]
    archivedSessionIds: string[]
    archivedProjectPaths: string[]
    sessionNames: Record<string, string>
    worktreeOwners?: Record<string, string>
  }): void {
    const projects = useOmpProjectsStore()
    const settings = useOmpSettingsStore()
    if (snapshot.worktreeOwners) hydrateWorktreeOwners(snapshot.worktreeOwners)
    settings.activeWorkspace = snapshot.activeWorkspace
    projects.setProjectOrder(snapshot.projectOrder)
    projects.setPinnedSessions(snapshot.pinnedSessionIds)
    projects.setArchivedSessionsById(snapshot.archivedSessionIds)
    projects.setArchivedProjects(snapshot.archivedProjectPaths)
    projects.setSessionNames(snapshot.sessionNames)
  }

  const snapshot = {
    activeWorkspace: 'F:/work/omp',
    projectOrder: ['F:/work/pet', 'F:/work/omp'],
    pinnedSessionIds: ['sess-1'],
    archivedSessionIds: ['sess-9'],
    archivedProjectPaths: ['F:/work/old'],
    sessionNames: { 'sess-1': 'MySQL 连接频繁失效' },
  }

  it('项目顺序按桌面拖出来的排，不是按各组最新会话 mtime', () => {
    const projects = useOmpProjectsStore()
    applySidebar(snapshot)
    // 桌面侧栏读的正是 projectOrder（orderProjects）
    expect(projects.projectOrder).toEqual(['F:/work/pet', 'F:/work/omp'])
  })

  it('归档会话被过滤：桌面 43 条 / 远程 186 条的差距就是这里来的', () => {
    const projects = useOmpProjectsStore()
    applySidebar(snapshot)
    expect(projects.isSessionArchived('sess-9')).toBe(true)
    expect(projects.isSessionArchived('sess-1')).toBe(false)
  })

  it('归档项目整组隐藏', () => {
    const projects = useOmpProjectsStore()
    applySidebar(snapshot)
    expect(projects.isProjectArchived('F:/work/old')).toBe(true)
    expect(projects.isProjectArchived('F:/work/omp')).toBe(false)
  })

  it('置顶与会话改名同步', () => {
    const projects = useOmpProjectsStore()
    applySidebar(snapshot)
    expect(projects.isSessionPinned('sess-1')).toBe(true)
    expect(projects.sessionTitleOf('sess-1', '原标题')).toBe('MySQL 连接频繁失效')
  })

  it('桌面撤销归档后远程端跟着恢复（整表替换，本地残留被清掉）', () => {
    const projects = useOmpProjectsStore()
    applySidebar(snapshot)
    expect(projects.isSessionArchived('sess-9')).toBe(true)
    // 桌面把 sess-9 恢复了：新快照里没有它
    applySidebar({ ...snapshot, archivedSessionIds: [] })
    expect(projects.isSessionArchived('sess-9')).toBe(false)
  })

  it('当前工作区置顶与桌面 groupedTasks 同源', () => {
    const settings = useOmpSettingsStore()
    applySidebar(snapshot)
    expect(settings.activeWorkspace).toBe('F:/work/omp')
  })

  it('注入不碰远程端自己的视图偏好（折叠态 / 视图模式）', () => {
    const projects = useOmpProjectsStore()
    projects.setSidebarView('time')
    projects.setGroupsCollapsed(['F:/work/omp'], true)
    applySidebar(snapshot)
    expect(projects.sidebarView).toBe('time')
    expect(projects.isGroupCollapsed('F:/work/omp')).toBe(true)
  })

  it('worktree 归属随账本下发：远程端按源项目归组', () => {
    applySidebar({
      ...snapshot,
      worktreeOwners: { 'C:/Users/x/.omp/wt/main-abc': 'F:/work/omp' },
    })
    expect(worktreeOwnerOf('C:/Users/x/.omp/wt/main-abc')).toBe('F:/work/omp')
  })

  it('旧桌面端不带 worktreeOwners：保留已有归属，不清空', () => {
    applySidebar({
      ...snapshot,
      worktreeOwners: { 'C:/Users/x/.omp/wt/main-abc': 'F:/work/omp' },
    })
    applySidebar(snapshot)
    expect(worktreeOwnerOf('C:/Users/x/.omp/wt/main-abc')).toBe('F:/work/omp')
  })
})
