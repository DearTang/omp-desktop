/**
 * 「新建任务」统一入口的回归（项目栏「+」/侧栏项目行「+」→ 欢迎态）。
 *
 * 锁三处修复：
 * 1. 两个「+」都不再直接建会话进程：一律进 `?task=new` 欢迎态，
 *    未提交的输入走欢迎态按项目键的 localStorage 持久化（重启 / 切走都不丢）。
 *    此前「新建会话」另起一条 createSession 链路，草稿只在内存快照里，重启即丢。
 * 2. `?task=new&cwd=<项目>` 的 cwd 必须被消费：否则「+」跳过去项目没切，
 *    草稿键还是上一个项目的（手机端新建会话同样跳这条路由）。
 * 3. 欢迎态草稿按 cwd 分键、发送后清键：切项目不串稿，发送成功不复活旧内容。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createMemoryHistory, createRouter } from 'vue-router'
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import type { VueWrapper } from '@vue/test-utils'
import { createPinia } from 'pinia'
import ElementPlus from 'element-plus'
import { i18n } from '@/languages'
import { setupMyUII18n } from 'myui'
import WorkbenchHome from '@/views/workbench/index.vue'
import { useOmpSettingsStore } from '@/stores/modules/omp-settings'
import { useOmpProjectsStore } from '@/stores/modules/omp-projects'
import { disposeAllSessions, getTaskSession } from '@/services/omp/session-registry'

const mocks = vi.hoisted(() => ({
  toast: vi.fn(),
  // sendAgentInput 是所有 RPC 的唯一出口：保留真实实现，只借它记录写入顺序
  sendAgentInput: vi.fn<(tabId: string, line: string) => Promise<void>>(),
}))

// toast 是 MyUI 的 re-export 绑定，spyOn 拿不到可替换的槽位，必须整模块 mock
vi.mock('@/components/MyUI', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/MyUI')>()
  return { ...actual, toast: mocks.toast }
})

/** 每个 tab 分配唯一 mock sessionId：mock 默认把所有会话推成同一个 'mock-session'，
 *  那会让 openTasks 出现重复 taskId、activeTask 的 find 命中旧条目——mock 伪影，
 *  不是真实行为（omp 每个会话文件 id 唯一）。 */
const mockSessionIds = new Map<string, string>()
function sessionIdForTab(tabId: string): string {
  let id = mockSessionIds.get(tabId)
  if (!id) mockSessionIds.set(tabId, (id = `mock-session-${tabId}`))
  return id
}

vi.mock('@/api/omp/commands', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/api/omp/commands')>()
  mocks.sendAgentInput.mockImplementation(actual.sendAgentInput)
  return { ...actual, sendAgentInput: mocks.sendAgentInput }
})

vi.mock('@/api/omp/bridge', async () => {
  const mock = await import('@/api/omp/mock')
  return {
    isTauriRuntime: () => true,
    canInvokeCommands: () => true,
    invokeCommand: <T,>(cmd: string, args?: Record<string, unknown>) => mock.invokeMock<T>(cmd, args),
    listenChannel: (channel: string, handler: (payload: Record<string, unknown>) => void) =>
      mock.subscribeMock(channel, (payload: Record<string, unknown>) => {
        const frame = payload.frame
        if (typeof frame === 'string' && typeof payload.tabId === 'string' && frame.includes('mock-session')) {
          const unique = sessionIdForTab(payload.tabId)
          try {
            const parsed = JSON.parse(frame) as Record<string, unknown>
            if (parsed.sessionId === 'mock-session') parsed.sessionId = unique
            const nested = parsed.payload
            if (nested && typeof nested === 'object') {
              const state = (nested as { state?: { sessionId?: string } }).state
              if (state && typeof state === 'object' && state.sessionId === 'mock-session') {
                state.sessionId = unique
              }
            }
            handler({ ...payload, frame: JSON.stringify(parsed) })
            return
          } catch {
            // 解析失败按原样透传
          }
        }
        handler(payload)
      }),
    parseFrame: (line: string) => {
      try {
        return JSON.parse(line) as Record<string, unknown>
      } catch {
        return null
      }
    },
  }
})

setupMyUII18n(i18n)

const emptyView = { render: () => null }

async function mountWorkbench() {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/', redirect: '/workbench' },
      { path: '/workbench', name: 'WorkbenchHome', component: WorkbenchHome },
      { path: '/settings', name: 'Settings', component: emptyView },
      { path: '/terminal', name: 'Terminal', component: emptyView },
    ],
  })
  await router.push('/workbench')
  await router.isReady()
  const pinia = createPinia()
  const wrapper = mount(WorkbenchHome, {
    global: { plugins: [router, i18n, ElementPlus, pinia] },
    attachTo: document.body,
  })
  await flushPromises()
  return { wrapper, router, pinia }
}

const REFRESH_TYPES = ['get_available_models', 'get_available_commands', 'get_session_stats']

function welcomeText(wrapper: VueWrapper): string {
  const el = wrapper.find('.welcome-input textarea').element as HTMLTextAreaElement
  return el.value
}

afterEach(() => {
  disposeAllSessions()
  mocks.toast.mockClear()
  mocks.sendAgentInput.mockClear()
})

enableAutoUnmount(afterEach)

describe('新建任务入口（统一进欢迎态）', () => {
  it('?task=new&cwd=<项目> 切到该项目，草稿按该项目键落盘（重启不丢）', async () => {
    localStorage.clear()
    const { wrapper, router, pinia } = await mountWorkbench()
    const settings = useOmpSettingsStore(pinia)
    const draftOf = (cwd: string) => localStorage.getItem(`omp.welcome-draft:${cwd}`)

    // 先停在另一个项目：证明 cwd 真的把全局工作区切了过去
    settings.activeWorkspace = 'F:\\projA'
    await flushPromises()

    // 等价「项目行 +」/ 手机端新建会话的路由
    await router.push({ path: '/workbench', query: { task: 'new', cwd: 'F:\\projY', t: '1' } })
    await flushPromises()

    expect(settings.activeWorkspace, 'cwd 应把工作区切到目标项目').toBe('F:\\projY')
    expect(wrapper.find('.welcome').exists(), '应停在欢迎态（不建会话）').toBe(true)
    expect(wrapper.find('.composer-bar').exists(), '不得直接起会话输入栏').toBe(false)

    await wrapper.find('.welcome-input textarea').setValue('没提交的内容')
    await flushPromises()
    expect(draftOf('F:\\projY'), '未提交内容应按目标项目键持久化').toBe('没提交的内容')

    // 切走再回来（等价重启后重新进入）：内容从键里恢复
    await router.push({ path: '/workbench', query: { task: 'new', cwd: 'F:\\projA', t: '2' } })
    await flushPromises()
    expect(welcomeText(wrapper), '切到别的项目应读那个项目的草稿').toBe('')

    await router.push({ path: '/workbench', query: { task: 'new', cwd: 'F:\\projY', t: '3' } })
    await flushPromises()
    expect(welcomeText(wrapper), '回到该项目应恢复上次未提交的内容').toBe('没提交的内容')
    wrapper.unmount()
  })

  it('归档项目里点「+」：视为重新启用，不弹归档拦截', async () => {
    localStorage.clear()
    const { wrapper, router, pinia } = await mountWorkbench()
    const settings = useOmpSettingsStore(pinia)
    const projects = useOmpProjectsStore(pinia)
    projects.ensureMeta('F:\\archived')
    projects.archiveProject('F:\\archived')

    await router.push({ path: '/workbench', query: { task: 'new', cwd: 'F:\\archived', t: '1' } })
    await flushPromises()

    expect(settings.activeWorkspace).toBe('F:\\archived')
    expect(projects.isProjectArchived('F:\\archived'), '归档项目里继续开工应恢复可用').toBe(false)
    expect(wrapper.find('.welcome').exists()).toBe(true)
    wrapper.unmount()
  })

  it('欢迎态发送后建会话，草稿键被清掉（不复活已发送内容）', async () => {
    localStorage.clear()
    localStorage.setItem('omp.welcome-draft:F:\\projZ', '待发送的内容')
    const { wrapper, router, pinia } = await mountWorkbench()
    const settings = useOmpSettingsStore(pinia)

    await router.push({ path: '/workbench', query: { task: 'new', cwd: 'F:\\projZ', t: '1' } })
    await flushPromises()
    expect(welcomeText(wrapper), '进入欢迎态应恢复该项目的草稿').toBe('待发送的内容')

    // 走真实发送链路（与「新建任务界面发出首条消息」同一条）
    await wrapper.find('.welcome-send-btn').trigger('click')
    await vi.waitFor(() => expect(wrapper.find('.composer-bar').exists()).toBe(true), { timeout: 8000 })
    await flushPromises()

    expect(getTaskSession(String(router.currentRoute.value.query.task)), '应已建立会话进程').toBeTruthy()
    await vi.waitFor(() => expect(localStorage.getItem('omp.welcome-draft:F:\\projZ')).toBe(null), { timeout: 8000 })
    wrapper.unmount()
  })

  it('首条消息先写入管道，模型/命令/统计刷新紧随其后（不被引擎的模型刷新挡住）', async () => {
    localStorage.clear()
    localStorage.setItem('omp.welcome-draft:F:\\projOrder', '首条消息')
    const { wrapper, router } = await mountWorkbench()

    await router.push({ path: '/workbench', query: { task: 'new', cwd: 'F:\\projOrder', t: '1' } })
    await flushPromises()
    await wrapper.find('.welcome-send-btn').trigger('click')
    const writtenTypes = () => mocks.sendAgentInput.mock.calls.map(([, line]) => (JSON.parse(line) as { type: string }).type)
    // 刷新在首条消息的管道写入返回后才发出：等三个都到齐再比顺序
    await vi.waitFor(() => {
      for (const type of REFRESH_TYPES) expect(writtenTypes()).toContain(type)
    }, { timeout: 8000 })

    const types = writtenTypes()
    const promptAt = types.indexOf('prompt')
    expect(promptAt, '应已发出首条消息').toBeGreaterThanOrEqual(0)
    for (const type of REFRESH_TYPES) {
      expect(types.indexOf(type), `${type} 应排在首条消息之后`).toBeGreaterThan(promptAt)
    }
    wrapper.unmount()
  })

  it('刷新后 URL 残留临时 taskId：回欢迎页，不把它当历史会话 resume', async () => {
    localStorage.clear()
    const { wrapper, router } = await mountWorkbench()
    await router.push({ path: '/workbench', query: { task: 'new-1797305777753-8', cwd: 'F:\\projTmp', t: '1' } })
    await flushPromises()
    await vi.waitFor(() => expect(router.currentRoute.value.query.task).toBe('new'), { timeout: 4000 })
    expect(wrapper.find('.welcome').exists(), '临时 id 无在册进程时应回欢迎态').toBe(true)
    wrapper.unmount()
  })

  it('归档项目里发首条消息：重新启用的提示带上项目名', async () => {
    localStorage.clear()
    const { wrapper, router, pinia } = await mountWorkbench()
    const projects = useOmpProjectsStore(pinia)

    await router.push({ path: '/workbench', query: { task: 'new', cwd: 'F:\\archived2', t: '1' } })
    await flushPromises()
    // 进欢迎态时路由带的 cwd 已把项目恢复过一次；发送前再归档，
    // 才能走到 sendWelcomeMessage 自己的恢复分支
    projects.archiveProject('F:\\archived2')

    await wrapper.find('.welcome-input textarea').setValue('在归档项目里继续')
    await wrapper.find('.welcome-send-btn').trigger('click')
    await vi.waitFor(() => expect(projects.isProjectArchived('F:\\archived2')).toBe(false), { timeout: 8000 })

    const infos = mocks.toast.mock.calls
      .filter(([, options]) => options?.type === 'info')
      .map(([message]) => String(message))
    // 占位符键写错时 vue-i18n 把缺失的命名参数渲染成空串：提示变成「项目「」已重新启用」
    expect(infos).toEqual(['项目「archived2」已重新启用（原归档状态已解除）'])
  })

  it('欢迎态连续拖入两次：依次接在光标后，不因旧光标把第二项插到前面', async () => {
    localStorage.clear()
    const { wrapper } = await mountWorkbench()
    const textarea = wrapper.find('.welcome-input textarea')
    await textarea.setValue('开头')
    // 模拟用户在文本末尾落光标（welcomeCursor 同步为 2）
    const el = textarea.element as HTMLTextAreaElement
    el.selectionStart = el.selectionEnd = '开头'.length
    await textarea.trigger('keyup')

    const drop = (path: string) => {
      window.dispatchEvent(new CustomEvent('omp:insert-draft', { detail: { path } }))
    }
    drop('src/a.ts')
    await flushPromises()
    drop('src/b.ts')
    await flushPromises()
    expect(welcomeText(wrapper)).toBe('开头@src/a.ts @src/b.ts ')
    wrapper.unmount()
  })
})
