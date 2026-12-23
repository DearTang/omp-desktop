import { beforeEach, describe, expect, it, vi } from 'vitest'
import { defineComponent, h, reactive, ref } from 'vue'
import { mount } from '@vue/test-utils'
import { createPinia } from 'pinia'
import { i18n } from '@/languages'
import { toast } from '@/components/MyUI'
import { useWorkbenchWelcome } from '@/views/workbench/components/use-workbench-welcome'
import {
  rememberWorktreeOwner,
  resetWorktreeOwnersForTest,
  worktreeOwnerOf,
} from '@/services/omp/worktree-owners'

const worktreeMocks = vi.hoisted(() => ({
  gitWorktreeCreate: vi.fn(),
  gitWorktreeList: vi.fn(),
  listContextFiles: vi.fn(async () => [{ kind: 'agents', scope: 'project', exists: true }]),
  remoteSetEnabled: vi.fn(),
}))

vi.mock('@/api/omp/commands', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/api/omp/commands')>(),
  gitWorktreeCreate: worktreeMocks.gitWorktreeCreate,
  gitWorktreeList: worktreeMocks.gitWorktreeList,
  listContextFiles: worktreeMocks.listContextFiles,
  remoteSetEnabled: worktreeMocks.remoteSetEnabled,
}))

vi.mock('@/components/MyUI', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/components/MyUI')>(),
  toast: vi.fn(),
}))

interface RouteLocation { path?: string; query?: Record<string, string> }

function setup(
  options: {
    createError?: Error
    promptThrowsSync?: Error
    worktree?: boolean
    workspace?: string
    branch?: { name: string; isNew: boolean; isCurrent: boolean; worktreePath?: string }
  } = {},
) {
  const route = reactive({
    path: '/workbench',
    query: { task: 'new' } as Record<string, string>,
  })
  const push = vi.fn(async (to: RouteLocation) => {
    route.query = { ...(to.query ?? {}) }
    return true
  })
  const replace = vi.fn(async (to: RouteLocation) => {
    route.query = { ...(to.query ?? {}) }
    return true
  })
  const ready = Promise.withResolvers<void>()
  const sessionStatus = { exited: false, sessionId: '' }
  const promptSpy = vi.fn(() => {
    if (options.promptThrowsSync) throw options.promptThrowsSync
    return Promise.resolve()
  })
  const session = {
    tabId: 'wb-1',
    isDisposed: false,
    state: { status: sessionStatus },
    prompt: promptSpy,
    goal: vi.fn(async () => null),
  } as never
  const createSession = vi.fn(async (_options: { workspace: string }) => {
    if (options.createError) throw options.createError
    return { session, ready: ready.promise }
  })
  const welcomeDraft = ref('首条消息')
  const extras = {
    optimizing: ref(false), originalPrompt: ref(''), attachments: ref([]), images: ref([]),
    buildMessage: (text: string) => text,
    buildImages: () => [],
    takeModeDirectiveCommit: () => undefined,
    resetAfterSend: vi.fn(),
  }
  let send!: (queue?: string[]) => Promise<void>
  const host = defineComponent({
    setup() {
      send = useWorkbenchWelcome({
        route,
        router: { push, replace },
        settings: {},
        projectsStore: { restoreProjectIfArchived: () => false, projectNameOf: () => '项目' },
        extras,
        activeTask: ref(null), openTasks: ref([]), activeSession: ref(null),
        welcomeDraft, creating: ref(false), pendingSequence: ref([]),
        handleSlashKeydown: () => false, handleWelcomeFileKeydown: () => false,
        currentProjectHome: ref('F:/demo'), selectedRemoteHostId: ref(''), remoteWorkspace: ref(''),
        hermesMode: ref(false), newSessionBranch: ref(options.branch ?? null), newSessionWorktree: ref(options.worktree ?? false), newSessionLean: ref(false),
        composerRef: ref(null), ensureWorkspace: async () => options.workspace ?? 'F:/demo',
        createSession,
        defaultSessionTitle: () => '新会话', titleFromText: () => '标题',
        autoNameSession: () => undefined, refreshTasksSoon: () => undefined,
        startFailedToast: () => undefined, restartTaskSession: () => undefined,
        sessionCommandPending: ref(false), t: (key: string) => key,
      } as never).sendWelcomeMessage
      return () => h('div')
    },
  })
  const wrapper = mount(host, { global: { plugins: [createPinia(), i18n] } })
  return { route, push, replace, ready, promptSpy, sessionStatus, send, wrapper, createSession, welcomeDraft }
}

beforeEach(() => {
  localStorage.clear()
  resetWorktreeOwnersForTest()
  worktreeMocks.gitWorktreeCreate.mockReset()
  worktreeMocks.gitWorktreeList.mockReset()
  worktreeMocks.gitWorktreeList.mockResolvedValue([])
  worktreeMocks.listContextFiles.mockClear()
  vi.mocked(toast).mockClear()
})

describe('新会话提前切页', () => {
  it('worktree 创建失败时中止，不在主目录启动会话', async () => {
    worktreeMocks.gitWorktreeCreate.mockRejectedValueOnce(new Error('分支已存在'))
    const state = setup({ worktree: true })
    await state.send()

    expect(worktreeMocks.gitWorktreeCreate).toHaveBeenCalledWith('F:/demo', undefined)
    expect(state.createSession).not.toHaveBeenCalled()
    expect(state.push).not.toHaveBeenCalled()
    expect(state.welcomeDraft.value).toBe('首条消息')
    expect(toast).toHaveBeenCalledWith('omp.worktreeCreateAborted', expect.objectContaining({ type: 'error' }))
    state.wrapper.unmount()
  })

  it('createSession 返回即用临时 taskId 切页，不等 ready；ready 后补成真实 id', async () => {
    const state = setup()
    const sending = state.send()
    await vi.waitFor(() => expect(state.push).toHaveBeenCalled())
    const first = state.push.mock.calls[0][0]
    expect(first.path).toBe('/workbench')
    expect(first.query?.task).toMatch(/^new-\d+-\d+$/)
    expect(first.query?.cwd).toBe('F:/demo')
    expect(state.promptSpy, '切页发生在 ready 之前，首条消息可入队等待').toHaveBeenCalled()

    state.sessionStatus.sessionId = 'real-session-id'
    state.ready.resolve()
    await sending
    expect(state.replace).toHaveBeenCalled()
    const last = state.replace.mock.calls.at(-1)?.[0]
    expect(last?.query?.task).toBe('real-session-id')
    state.wrapper.unmount()
  })

  it('分支已在其他 worktree 检出：直接在该目录开会话，不新建 worktree', async () => {
    const state = setup({
      branch: {
        name: 'gpui-new',
        isNew: false,
        isCurrent: false,
        worktreePath: 'C:/Users/x/.omp/wt/gpui-new-1',
      },
    })
    const sending = state.send()
    await vi.waitFor(() => expect(state.createSession).toHaveBeenCalled())

    expect(worktreeMocks.gitWorktreeCreate).not.toHaveBeenCalled()
    expect(state.createSession.mock.calls[0]?.[0]).toMatchObject({
      workspace: 'C:/Users/x/.omp/wt/gpui-new-1',
    })

    state.sessionStatus.sessionId = 'real-session-id'
    state.ready.resolve()
    await sending
    state.wrapper.unmount()
  })

  it('workspace 本身是工作树：复用分支的归属记到源项目，草稿按当前工作区清除', async () => {
    const workspace = 'C:/Users/x/.omp/wt/gpui-new-1'
    const target = 'C:/Users/x/.omp/wt/feature-1'
    rememberWorktreeOwner(workspace, 'F:/demo')
    localStorage.setItem(`omp.welcome-draft:${workspace}`, '首条消息')
    const state = setup({
      workspace,
      branch: { name: 'feature/x', isNew: false, isCurrent: false, worktreePath: target },
    })
    const sending = state.send()
    await vi.waitFor(() => expect(state.createSession).toHaveBeenCalled())

    expect(worktreeOwnerOf(target)).toBe('F:/demo')
    expect(state.createSession.mock.calls[0]?.[0]).toMatchObject({ workspace: target })

    state.sessionStatus.sessionId = 'real-session-id'
    state.ready.resolve()
    await sending
    expect(localStorage.getItem(`omp.welcome-draft:${workspace}`)).toBeNull()
    state.wrapper.unmount()
  })

  it('workspace 是未登记归属的工作树：复用主检出时不把主检出登记成工作树', async () => {
    const workspace = 'C:/Users/x/.omp/wt/legacy-1'
    const main = 'F:/demo'
    worktreeMocks.gitWorktreeList.mockResolvedValue([
      { path: main, branch: 'master', isMain: true, managed: false, dirty: false, untracked: false },
      { path: workspace, branch: 'feature/current', isMain: false, managed: true, dirty: false, untracked: false },
    ])
    const state = setup({
      workspace,
      branch: { name: 'master', isNew: false, isCurrent: false, worktreePath: main },
    })
    const sending = state.send()
    await vi.waitFor(() => expect(state.createSession).toHaveBeenCalled())

    expect(worktreeOwnerOf(main)).toBe('')
    expect(state.createSession.mock.calls[0]?.[0]).toMatchObject({ workspace: main })

    state.sessionStatus.sessionId = 'real-session-id'
    state.ready.resolve()
    await sending
    state.wrapper.unmount()
  })

  it('createSession 失败时不提前切页', async () => {
    const state = setup({ createError: new Error('起不来') })
    await state.send()
    expect(state.push).not.toHaveBeenCalled()
    state.wrapper.unmount()
  })

  it('切页后启动在 ready 前失败：退回欢迎态，不把用户留在空会话页', async () => {
    const state = setup({ promptThrowsSync: new Error('prompt 失败') })
    await state.send()
    expect(state.push).toHaveBeenCalled()
    const last = state.replace.mock.calls.at(-1)?.[0]
    expect(last?.query?.task).toBe('new')
    state.wrapper.unmount()
  })
})
