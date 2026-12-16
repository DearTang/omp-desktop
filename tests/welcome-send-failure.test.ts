import { describe, expect, it, vi } from 'vitest'
import { defineComponent, h, ref } from 'vue'
import { mount } from '@vue/test-utils'
import { createPinia } from 'pinia'
import { i18n } from '@/languages'
import { useWorkbenchWelcome } from '@/views/workbench/components/use-workbench-welcome'

vi.mock('@/components/MyUI', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/components/MyUI')>(),
  toast: vi.fn(),
}))

function setup(prompt: Promise<void>) {
  const welcomeDraft = ref('需要保留的欢迎稿')
  const welcomeGoal = ref<{ objective: string; tokenBudget?: number } | null>(null)
  const pendingSequence = ref<string[]>([])
  const promptSpy = vi.fn(() => prompt)
  const goalSpy = vi.fn(async () => null)
  const session = { prompt: promptSpy, goal: goalSpy } as never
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
        route: { query: {}, path: '/workbench' },
        router: { push: vi.fn(async () => undefined) },
        settings: {},
        projectsStore: { restoreProjectIfArchived: () => false, projectNameOf: () => '项目' },
        extras,
        activeTask: ref(null), openTasks: ref([]), activeSession: ref(null),
        welcomeDraft, welcomeGoal, creating: ref(false), pendingSequence,
        handleSlashKeydown: () => false, handleWelcomeFileKeydown: () => false,
        currentProjectHome: ref('F:/demo'), selectedRemoteHostId: ref(''), remoteWorkspace: ref(''),
        hermesMode: ref(false), newSessionBranch: ref(null), newSessionWorktree: ref(false), newSessionLean: ref(false),
        composerRef: ref(null), ensureWorkspace: async () => 'F:/demo',
        createSession: async () => ({ session, ready: Promise.resolve() }),
        defaultSessionTitle: () => '新会话', titleFromText: () => '标题',
        autoNameSession: () => undefined, refreshTasksSoon: () => undefined,
        startFailedToast: () => undefined, restartTaskSession: async () => undefined,
        sessionCommandPending: ref(false), t: (key: string) => key,
      } as never).sendWelcomeMessage
      return () => h('div')
    },
  })
  const pinia = createPinia()
  const wrapper = mount(host, { global: { plugins: [pinia, i18n] } })
  return { welcomeDraft, welcomeGoal, pendingSequence, extras, promptSpy, goalSpy, send, wrapper }
}

describe('欢迎态预选目标', () => {
  it('发送后把目标登记到新会话，并清空预选', async () => {
    localStorage.clear()
    const state = setup(Promise.resolve())
    state.welcomeGoal.value = { objective: '迁移登录到 JWT', tokenBudget: 50000 }
    await state.send()
    expect(state.goalSpy).toHaveBeenCalledWith('create', { objective: '迁移登录到 JWT', tokenBudget: 50000 })
    expect(state.welcomeGoal.value).toBe(null)
    state.wrapper.unmount()
  })

  it('没有预选目标时不调用 goal', async () => {
    localStorage.clear()
    const state = setup(Promise.resolve())
    await state.send()
    expect(state.goalSpy).not.toHaveBeenCalled()
    state.wrapper.unmount()
  })
})

describe('欢迎稿发送失败', () => {
  it('首条消息失败时恢复欢迎稿与持久化键，不消费附件', async () => {
    const failed = Promise.withResolvers<void>()
    localStorage.clear()
    localStorage.setItem('omp.welcome-draft:F:/demo', '需要保留的欢迎稿')
    const state = setup(failed.promise)
    const sending = state.send()
    await vi.waitFor(() => expect(state.promptSpy).toHaveBeenCalled())
    failed.reject(new Error('发送失败'))
    await sending
    expect(state.welcomeDraft.value).toBe('需要保留的欢迎稿')
    expect(localStorage.getItem('omp.welcome-draft:F:/demo')).toBe('需要保留的欢迎稿')
    expect(state.extras.resetAfterSend).not.toHaveBeenCalled()
    expect(state.pendingSequence.value).toEqual([])
    state.wrapper.unmount()
  })

  it('首条消息成功后清空欢迎稿、持久化键与附件状态', async () => {
    localStorage.clear()
    localStorage.setItem('omp.welcome-draft:F:/demo', '需要保留的欢迎稿')
    const state = setup(Promise.resolve())
    await state.send()
    expect(state.welcomeDraft.value).toBe('')
    expect(localStorage.getItem('omp.welcome-draft:F:/demo')).toBe(null)
    expect(state.extras.resetAfterSend).toHaveBeenCalledOnce()
    state.wrapper.unmount()
  })
})
