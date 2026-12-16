import { describe, expect, it, vi } from 'vitest'
import { defineComponent, h, reactive, ref } from 'vue'
import { mount } from '@vue/test-utils'
import { createPinia } from 'pinia'
import { i18n } from '@/languages'
import { useWorkbenchWelcome } from '@/views/workbench/components/use-workbench-welcome'

vi.mock('@/components/MyUI', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/components/MyUI')>(),
  toast: vi.fn(),
}))

interface RouteLocation { path?: string; query?: Record<string, string> }

function setup(options: { createError?: Error; promptThrowsSync?: Error } = {}) {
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
        hermesMode: ref(false), newSessionBranch: ref(null), newSessionWorktree: ref(false), newSessionLean: ref(false),
        composerRef: ref(null), ensureWorkspace: async () => 'F:/demo',
        createSession: async () => {
          if (options.createError) throw options.createError
          return { session, ready: ready.promise }
        },
        defaultSessionTitle: () => '新会话', titleFromText: () => '标题',
        autoNameSession: () => undefined, refreshTasksSoon: () => undefined,
        startFailedToast: () => undefined, restartTaskSession: async () => undefined,
        sessionCommandPending: ref(false), t: (key: string) => key,
      } as never).sendWelcomeMessage
      return () => h('div')
    },
  })
  const wrapper = mount(host, { global: { plugins: [createPinia(), i18n] } })
  return { route, push, replace, ready, promptSpy, sessionStatus, send, wrapper }
}

describe('新会话提前切页', () => {
  it('createSession 返回即用临时 taskId 切页，不等 ready；ready 后补成真实 id', async () => {
    localStorage.clear()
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

  it('createSession 失败时不提前切页', async () => {
    localStorage.clear()
    const state = setup({ createError: new Error('起不来') })
    await state.send()
    expect(state.push).not.toHaveBeenCalled()
    state.wrapper.unmount()
  })

  it('切页后启动在 ready 前失败：退回欢迎态，不把用户留在空会话页', async () => {
    localStorage.clear()
    const state = setup({ promptThrowsSync: new Error('prompt 失败') })
    await state.send()
    expect(state.push).toHaveBeenCalled()
    const last = state.replace.mock.calls.at(-1)?.[0]
    expect(last?.query?.task).toBe('new')
    state.wrapper.unmount()
  })
})
