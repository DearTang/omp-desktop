import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { computed, defineComponent, h, KeepAlive, nextTick, ref } from 'vue'
import { mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { createMemoryHistory, createRouter } from 'vue-router'
import type { RouteLocationNormalizedLoaded, Router } from 'vue-router'
import { useWorkbenchPanels } from '@/views/workbench/components/use-workbench-panels'
import { useWorkbenchSessions, restartOptionsForTask } from '@/views/workbench/components/use-workbench-sessions'
import type { SessionOptions, WorkbenchSessions } from '@/views/workbench/components/use-workbench-sessions'
import type { OpenTask } from '@/views/workbench/components/workbench-types'
import { OmpSession } from '@/services/omp/rpc-client'
import { createTranscriptState } from '@/services/omp/transcript'
import { useSessionUi } from '@/views/workbench/components/session-ui-state'
import { useOmpSettingsStore } from '@/stores/modules/omp-settings'
import { markMcpApplyPending, pendingMcpApply, resetPendingMcpApply } from '@/services/omp/mcp-pending'
import { setSessionMcpAllowed, sessionMcpOverrides } from '@/services/omp/session-mcp-overrides'
import { setMcpSessionOverride } from '@/api/omp/commands'
import { addTempPrompt } from '@/views/workbench/components/temp-prompts'
import { useOmpQueueStore } from '@/stores/modules/omp-queue'
import { composerStateKey, saveComposerState, takeComposerState } from '@/views/workbench/components/composer-extras'
import { disposeAllSessions, registerSession } from '@/services/omp/session-registry'
import { rememberWorktreeOwner, resetWorktreeOwnersForTest } from '@/services/omp/worktree-owners'
import { createGuardrail, createMemory, resetSessionMemoriesForTest, setSessionGuardrails, setSessionMemories } from '@/services/omp/session-memories'
import { useOmpProjectsStore } from '@/stores/modules/omp-projects'

vi.mock('@/components/MyUI', () => ({
  confirmDialog: vi.fn(async () => true),
  notify: vi.fn(),
  toast: vi.fn(),
}))

vi.mock('@/api/omp/bridge', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  canInvokeCommands: () => true,
  listenChannel: vi.fn(async () => () => undefined),
}))

vi.mock('@/api/omp/commands', () => ({
  pickFolder: vi.fn(),
  setMcpSessionOverride: vi.fn(async () => undefined),
  setSessionMcpOverlay: vi.fn(async () => undefined),
  listCapabilities: vi.fn(async () => ({ mcpServers: [{ name: 'project-mcp', enabled: true }] })),
  listOmpConfigEntries: vi.fn(async () => []),
  stopAgent: vi.fn(async () => undefined),
}))

vi.mock('@/services/omp/session-run-log', () => ({
  attachRunLog: vi.fn(),
  failedRunRecords: vi.fn(() => []),
  INTERRUPTED_REASON: 'interrupted',
  reconcileOnStart: vi.fn(),
  rekeyRunLog: vi.fn(),
  clearRunningRecord: vi.fn(),
}))

const router = createRouter({
  history: createMemoryHistory(),
  routes: [
    { path: '/workbench', component: defineComponent({ render: () => null }) },
    { path: '/settings', component: defineComponent({ render: () => null }) },
  ],
})

function useSessions(
  onTaskClosed = vi.fn(),
  overrides: Partial<SessionOptions> = {},
) {
  return useWorkbenchSessions({
    route: router.currentRoute.value as unknown as RouteLocationNormalizedLoaded,
    router: router as unknown as Router,
    settings: useOmpSettingsStore(),
    health: { current: ref('19.0.0') } as never,
    tasksStore: {} as never,
    projectsStore: {} as never,
    terminalStore: { terminateOwner: () => [] } as never,
    locale: ref('zh-CN'),
    t: ((key: string) => key) as never,
    getRemoteHosts: () => [],
    getWelcomeRemote: () => false,
    getRemoteWorkspace: () => '',
    openRemoteFileTree: () => undefined,
    onTaskClosed,
    onTaskRestarted: vi.fn(),
    ensureWelcomeModelsFresh: vi.fn(),
    ...overrides,
  })
}

function mountedSessions(
  onTaskClosed = vi.fn(),
  overrides: Partial<SessionOptions> = {},
) {
  let sessions!: WorkbenchSessions
  const wrapper = mount(defineComponent({
    setup() {
      sessions = useSessions(onTaskClosed, overrides)
      return () => h('div')
    },
  }))
  return { sessions, wrapper }
}

function seedTask(sessions: WorkbenchSessions, taskId = 'task-1', tabId = 'tab-1') {
  sessions.openTasks.value.push({
    taskId,
    tabId,
    title: 'task',
    workspace: '',
    ready: true,
    pendingTitle: false,
    pendingUnnamedTitle: false,
  })
}

beforeEach(async () => {
  setActivePinia(createPinia())
  resetPendingMcpApply()
  sessionMcpOverrides.value = {}
  disposeAllSessions()
  resetWorktreeOwnersForTest()
  resetSessionMemoriesForTest()
  vi.clearAllMocks()
  vi.useFakeTimers()
  await router.push('/workbench')
  await router.isReady()
})

afterEach(() => {
  disposeAllSessions()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('worktree 源项目配置继承', () => {
  it('附加目录、专家团、MCP、记忆与护栏来自源项目，cwd 仍是工作树', async () => {
    const source = 'F:/work/source'
    const worktree = 'C:/Users/x/.omp/wt/source-1'
    rememberWorktreeOwner(worktree, source)
    const projects = useOmpProjectsStore()
    projects.setProjectExtraDirs(source, ['D:/shared'])
    projects.setProjectExpertAgents(source, ['team-source'])
    const memory = createMemory(source, '源项目记忆', '只改源项目模块')!
    const guard = createGuardrail(source, '源项目护栏', ['src/**'])!
    setSessionMemories('new-worktree', [memory.id])
    setSessionGuardrails('new-worktree', [guard.id])
    const start = vi.spyOn(OmpSession.prototype, 'start').mockImplementation(async function (this: OmpSession, options) {
      this.cwd = options.cwd
    })
    vi.spyOn(OmpSession.prototype, 'refreshState').mockResolvedValue(undefined)
    vi.spyOn(OmpSession.prototype, 'loadHistory').mockResolvedValue(undefined)
    vi.spyOn(OmpSession.prototype, 'deferStartupRefresh').mockImplementation(() => undefined)
    const { sessions, wrapper } = mountedSessions(vi.fn(), {
      projectsStore: projects,
      tasksStore: { loadTasks: vi.fn().mockResolvedValue(undefined) } as never,
    })

    const created = await sessions.createSession({
      taskId: 'new-worktree',
      title: '工作树会话',
      workspace: worktree,
    })

    expect(start).toHaveBeenCalledWith(expect.objectContaining({
      cwd: worktree,
      projectPath: source,
      extraDirs: ['D:/shared'],
      expertAgents: ['team-source'],
      mcpAllowed: ['project-mcp'],
      appendSystemPrompt: expect.stringContaining('只改源项目模块'),
      guardPaths: expect.stringContaining('src/**'),
    }))
    expect(projects.projectExtraDirsOf(source)).toContain(worktree)
    expect(created.session.cwd).toBe(worktree)
    wrapper.unmount()
  })
})

describe('resume 会话的项目附加目录', () => {
  it('恢复历史会话也下发项目附加目录（旧会话 header 没有后来新增的目录）', async () => {
    const source = 'F:/work/project'
    const projects = useOmpProjectsStore()
    projects.setProjectExtraDirs(source, ['G:/tmp'])
    const start = vi.spyOn(OmpSession.prototype, 'start').mockImplementation(async function (this: OmpSession, options) {
      this.cwd = options.cwd
    })
    vi.spyOn(OmpSession.prototype, 'refreshState').mockResolvedValue(undefined)
    vi.spyOn(OmpSession.prototype, 'loadHistory').mockResolvedValue(undefined)
    vi.spyOn(OmpSession.prototype, 'deferStartupRefresh').mockImplementation(() => undefined)
    const { sessions, wrapper } = mountedSessions(vi.fn(), {
      projectsStore: projects,
      tasksStore: { loadTasks: vi.fn().mockResolvedValue(undefined), recordedModelOf: () => '' } as never,
    })

    await sessions.createSession({
      taskId: 'resume-task',
      title: '恢复会话',
      workspace: source,
      resumeId: '01a2a60f-0000-7000-8000-000000000000',
    })

    expect(start).toHaveBeenCalledWith(expect.objectContaining({
      cwd: source,
      resume: '01a2a60f-0000-7000-8000-000000000000',
      extraDirs: ['G:/tmp'],
    }))
    wrapper.unmount()
  })
})

describe('工作台后台轮询与关闭回收', () => {
  it('失活停表，激活按 pending 表恢复且不丢 pending', async () => {
    let sessions!: WorkbenchSessions
    const visible = ref(true)
    const Child = defineComponent({
      setup() {
        sessions = useSessions()
        return () => h('div')
      },
    })
    const wrapper = mount(defineComponent({
      setup() {
        return () => h(KeepAlive, null, {
          default: () => visible.value ? h(Child) : h(defineComponent({ render: () => h('div') })),
        })
      },
    }))
    vi.clearAllTimers()
    markMcpApplyPending('task-1')
    visible.value = false
    await nextTick()
    expect(pendingMcpApply.value).toEqual({ 'task-1': true })
    expect(vi.getTimerCount()).toBe(0)
    visible.value = true
    await nextTick()
    expect(pendingMcpApply.value).toEqual({ 'task-1': true })
    expect(vi.getTimerCount()).toBe(2)
    sessions.stopMcpPendingTimer()
    wrapper.unmount()
  })

  it('refreshTasksSoon 的补刷定时器在失活/卸载/关闭时取消，独立刷新不受影响', async () => {
    const loadTasks = vi.fn().mockResolvedValue(undefined)
    let sessions!: WorkbenchSessions
    const visible = ref(true)
    const Child = defineComponent({
      setup() {
        sessions = useSessions(vi.fn(), { tasksStore: { loadTasks } as never })
        return () => h('div')
      },
    })
    // 用 keep-alive 测试失活；另用独立实例测关闭/卸载。
    const cached = mount(defineComponent({
      setup() {
        return () => h(KeepAlive, null, {
          default: () => visible.value ? h(Child) : h('div'),
        })
      },
    }))
    sessions.refreshTasksSoon()
    expect(loadTasks).toHaveBeenCalledTimes(1)
    window.setTimeout(() => loadTasks(), 100)
    await vi.advanceTimersByTimeAsync(1500)
    expect(loadTasks).toHaveBeenCalledTimes(3)
    visible.value = false
    await nextTick()
    expect(vi.getTimerCount()).toBe(0)
    await vi.advanceTimersByTimeAsync(20_000)
    expect(loadTasks).toHaveBeenCalledTimes(3)
    visible.value = true
    await nextTick()
    expect(loadTasks).toHaveBeenCalledTimes(4)
    await vi.advanceTimersByTimeAsync(20_000)
    expect(loadTasks).toHaveBeenCalledTimes(4)
    cached.unmount()
    expect(loadTasks).toHaveBeenCalledTimes(4)

    const closing = mountedSessions(vi.fn(), { tasksStore: { loadTasks } as never })
    seedTask(closing.sessions)
    closing.sessions.refreshTasksSoon()
    const closingBaseline = vi.getTimerCount()
    closing.sessions.closeTask('task-1')
    expect(vi.getTimerCount()).toBeLessThan(closingBaseline)
    closing.wrapper.unmount()

    const unmounting = mountedSessions(vi.fn(), { tasksStore: { loadTasks } as never })
    unmounting.sessions.refreshTasksSoon()
    const unmountBaseline = vi.getTimerCount()
    unmounting.wrapper.unmount()
    expect(vi.getTimerCount()).toBeLessThan(unmountBaseline)
  })

  it('重开保留终端、草稿与待发送队列，仍清理临时 UI 和 MCP 覆盖', async () => {
    const terminateOwner = vi.fn(() => [])
    const closed = vi.fn()
    const restarted = vi.fn()
    const { sessions, wrapper } = mountedSessions(closed, {
      tasksStore: { loadTasks: vi.fn().mockResolvedValue(undefined) } as never,
      terminalStore: { terminateOwner } as never,
      onTaskRestarted: restarted,
    })
    seedTask(sessions)
    addTempPrompt('tab-1', { label: '临时', prompt: '仅本次' })
    const ui = useSessionUi(() => 'tab-1')
    ui.value.btwOpen = true
    const queue = useOmpQueueStore()
    queue.ensureScope('task-1')
    queue.enqueue({
      text: '待发送', preview: '待发送', behavior: 'followUp', images: [], attachments: [], summary: '',
    })
    saveComposerState(composerStateKey('tab-1'), {
      draft: '草稿', attachments: [], images: [], originalPrompt: '草稿',
    })
    setSessionMcpAllowed('task-1', 'legacy', true, true)
    markMcpApplyPending('task-1')
    const state = createTranscriptState()
    state.status.sessionId = 'task-1'
    const session = Object.assign(new OmpSession('tab-1'), { state })
    registerSession(session)
    sessions.refreshTasksSoon()
    const refreshBaseline = vi.getTimerCount()
    await sessions.restartTaskSession(sessions.openTasks.value[0], 'omp.sessionMemoryRestartDone')
    expect(session.isDisposed).toBe(true)
    expect(terminateOwner).not.toHaveBeenCalled()
    expect(closed).toHaveBeenCalledWith(expect.objectContaining({ taskId: 'task-1', tabId: 'tab-1' }))
    expect(restarted).toHaveBeenCalledWith('tab-1')
    expect(sessionStorage.getItem('omp-temp-prompts:tab-1')).toBeNull()
    expect(useSessionUi(() => 'tab-1').value.btwOpen).toBe(false)
    expect(queue.buckets['task-1']).toHaveLength(1)
    expect(queue.buckets['task-1']?.[0]?.text).toBe('待发送')
    expect(takeComposerState(composerStateKey('tab-1'))?.draft).toBe('草稿')
    expect(sessionMcpOverrides.value['task-1']).toBeUndefined()
    expect(pendingMcpApply.value['task-1']).toBeUndefined()
    expect(setMcpSessionOverride).toHaveBeenCalledWith('legacy', false)
    expect(vi.getTimerCount()).toBeLessThanOrEqual(refreshBaseline)
    wrapper.unmount()
  })

  it('关闭会话复用 closeTask 路径清理三张 Map', () => {
    let panels!: ReturnType<typeof useWorkbenchPanels>
    const sessionUi = useSessionUi(() => 'tab-1')
    const noSession = computed<OmpSession | null>(() => null)
    const panelsWrapper = mount(defineComponent({
      setup() {
        panels = useWorkbenchPanels({
          activeSession: noSession,
          activeTask: computed<OpenTask | null>(() => null),
          sessionUi,
          settings: useOmpSettingsStore(),
          welcomeRemote: ref(false),
          t: ((key: string) => key) as never,
        })
        return () => h('div')
      },
    }))
    panels.notifiedBackgroundAgents.set('tab-1', new Set(['agent-1']))
    panels.backgroundRunningSnapshot.set('tab-1', new Set(['agent-1']))
    panels.notifiedFailures.set('tab-1', 123)

    const closed = vi.fn((task: OpenTask) => panels.clearTaskPanelNotifications(task.tabId))
    let sessions!: WorkbenchSessions
    const wrapper = mount(defineComponent({
      setup() {
        sessions = useSessions(closed)
        return () => h('div')
      },
    }))
    sessions.openTasks.value.push({
      taskId: 'task-1',
      tabId: 'tab-1',
      title: 'task',
      workspace: '',
      ready: true,
      pendingTitle: false,
      pendingUnnamedTitle: false,
    })
    sessions.closeTask('task-1')
    expect(closed).toHaveBeenCalledOnce()
    expect(panels.notifiedBackgroundAgents.has('tab-1')).toBe(false)
    expect(panels.backgroundRunningSnapshot.has('tab-1')).toBe(false)
    expect(panels.notifiedFailures.has('tab-1')).toBe(false)
    panelsWrapper.unmount()
    wrapper.unmount()
  })

  it('切到远程欢迎态时丢弃残留的预览面板与激活项', () => {
    let panels!: ReturnType<typeof useWorkbenchPanels>
    const sessionUi = useSessionUi(() => '')
    sessionUi.value.sideTabs = ['preview', 'files']
    sessionUi.value.sideTab = 'preview'
    const welcomeRemote = ref(true)
    const wrapper = mount(defineComponent({
      setup() {
        panels = useWorkbenchPanels({
          activeSession: computed<OmpSession | null>(() => null),
          activeTask: computed<OpenTask | null>(() => null),
          sessionUi,
          settings: useOmpSettingsStore(),
          welcomeRemote,
          t: ((key: string) => key) as never,
        })
        return () => h('div')
      },
    }))
    expect(panels.welcomeSideTab.value).toBe('files')
    welcomeRemote.value = false
    expect(panels.welcomeSideTab.value).toBe('preview')
    wrapper.unmount()
  })

  it('重开与自动恢复共用参数映射，成本上限不会丢失', () => {
    const task: OpenTask = {
      taskId: 'task-1',
      tabId: 'tab-1',
      title: 'task',
      workspace: 'F:/repo',
      maxCost: 2.5,
      backend: 'omp',
      ready: true,
      pendingTitle: false,
      pendingUnnamedTitle: false,
    }
    expect(restartOptionsForTask(task, 'sess-1', true)).toMatchObject({
      taskId: 'sess-1',
      resumeId: 'sess-1',
      workspace: 'F:/repo',
      maxCost: 2.5,
      restoreInterrupted: true,
    })
    expect(restartOptionsForTask(task, 'sess-1')).not.toHaveProperty('restoreInterrupted')
    // 临时占位 id 不存在于 omp 磁盘，不得作为 --resume 传入
    const tempRestart = restartOptionsForTask(task, 'new-1797061093758-4')
    expect(tempRestart.taskId).toBe('new-1797061093758-4')
    expect(tempRestart.resumeId).toBeUndefined()
  })
})
