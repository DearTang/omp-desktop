/**
 * 新建会话（项目栏「+」）的回归。
 *
 * 锁四处修复：
 * 1. `newSessionInProject` 用 `settings.activeWorkspace` 而非 `currentProjectPath`：
 *    会话态时后者是**那个会话自己的 workspace**（开了 worktree 就是 wt 子目录），
 *    照它建新会话会把新会话建进 wt，并把 activeWorkspace 永久改成 wt 路径。
 * 2. 草稿搬家只在新会话真的切到前台时才发生：建会话耗时（omp 冷启动秒级），用户可能
 *    已经点了别的会话，此时 `composerRef` 是那个会话的输入栏，照搬会把草稿写进
 *    无关会话；未搬成的草稿留在原键，不丢。
 * 3. `adoptSessionFileId` 先改路由再改 openTasks 键：反序会让 activeTask 的 find
 *    瞬间谁都匹配不上 → 会话态整棵卸载重挂。
 * 4. 路由 watcher 增加 sessionId 反查兜底：openTasks 还留着 new-<ts> 而侧栏已扫到
 *    文件 id 时，按文件 id 找不到条目会 resume 同一会话文件、起第二个 omp 进程并
 *    新开 tab——原 tab 里未发送的草稿按 tabId 存档，从此取不回来。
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
import { disposeAllSessions, getTaskSession } from '@/services/omp/session-registry'

/** 每个 tab 分配唯一 mock sessionId：mock 默认把所有会话推成同一个 'mock-session'，
 *  那会让 openTasks 出现重复 taskId、activeTask 的 find 命中旧条目——mock 伪影，
 *  不是真实行为（omp 每个会话文件 id 唯一）。 */
const mockSessionIds = new Map<string, string>()
function sessionIdForTab(tabId: string): string {
  let id = mockSessionIds.get(tabId)
  if (!id) mockSessionIds.set(tabId, (id = `mock-session-${tabId}`))
  return id
}

vi.mock('@/api/omp/bridge', async () => {
  const mock = await import('@/api/omp/mock')
  return {
    isTauriRuntime: () => true,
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
              const state = (nested as Record<string, unknown>).state
              if (state && typeof state === 'object' && (state as Record<string, unknown>).sessionId === 'mock-session') {
                ;(state as Record<string, unknown>).sessionId = unique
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

function composerText(wrapper: VueWrapper): string {
  const el = wrapper.find('.composer-bar textarea').element as HTMLTextAreaElement
  return el.value
}

afterEach(() => {
  disposeAllSessions()
})

enableAutoUnmount(afterEach)

describe('新建会话（项目栏「+」）', () => {
  it('建会话时不切走：存留草稿照常搬进新会话，键被清掉', async () => {
    localStorage.clear()
    localStorage.setItem('omp.welcome-draft:F:\\projY', '欢迎页未发出的草稿')
    const { wrapper, router, pinia } = await mountWorkbench()
    const settings = useOmpSettingsStore(pinia)
    settings.activeWorkspace = 'F:\\projY'
    await flushPromises()

    await router.push({ path: '/workbench', query: { task: 'new', cwd: 'F:\\projY', create: '1', t: '1' } })
    await vi.waitFor(() => expect(wrapper.find('.composer-bar').exists()).toBe(true), { timeout: 8000 })
    await new Promise((resolve) => setTimeout(resolve, 600))
    await flushPromises()

    expect(composerText(wrapper), '存留草稿应搬进新会话').toBe('欢迎页未发出的草稿')
    expect(localStorage.getItem('omp.welcome-draft:F:\\projY'), '搬家后键应清掉').toBe(null)
    wrapper.unmount()
  })

  it('新建会话在欢迎页之后切换再切回，草稿保留', async () => {
    localStorage.clear()
    const { wrapper, router, pinia } = await mountWorkbench()
    const settings = useOmpSettingsStore(pinia)
    settings.activeWorkspace = 'F:\\projX'
    await flushPromises()

    await router.push({ path: '/workbench', query: { task: 'new', cwd: 'F:\\projX', create: '1', t: '1' } })
    await vi.waitFor(() => expect(wrapper.find('.composer-bar').exists()).toBe(true), { timeout: 8000 })
    const newTaskId = await vi.waitFor(() => {
      const id = String(router.currentRoute.value.query.task)
      expect(id, '应已迁移到文件 id').toMatch(/^mock-session-/)
      return id
    }, { timeout: 8000 })
    await new Promise((resolve) => setTimeout(resolve, 500))
    await flushPromises()

    await wrapper.find('.composer-bar textarea').setValue('新会话里未发送的内容')
    await flushPromises()

    // 切到历史会话再切回
    await router.push({ path: '/workbench', query: { task: 'mock-task-1', cwd: 'F:\\projX', t: '2' } })
    await vi.waitFor(() => expect(wrapper.find('.composer-bar').exists()).toBe(true), { timeout: 8000 })
    await new Promise((resolve) => setTimeout(resolve, 500))
    await flushPromises()

    await router.push({ path: '/workbench', query: { task: newTaskId, cwd: 'F:\\projX', t: '3' } })
    await vi.waitFor(() => expect(wrapper.find('.composer-bar').exists()).toBe(true), { timeout: 8000 })
    await new Promise((resolve) => setTimeout(resolve, 500))
    await flushPromises()

    expect(composerText(wrapper), '切回新会话草稿应保留').toBe('新会话里未发送的内容')
    wrapper.unmount()
  })

  it('按 openTasks 里的 taskId 切回（等价侧栏点那一行）复用同一 tab，草稿保留', async () => {
    localStorage.clear()
    const { wrapper, router, pinia } = await mountWorkbench()
    const settings = useOmpSettingsStore(pinia)
    settings.activeWorkspace = 'F:\\projX'
    await flushPromises()

    await router.push({ path: '/workbench', query: { task: 'new', cwd: 'F:\\projX', create: '1', t: '1' } })
    await vi.waitFor(() => expect(wrapper.find('.composer-bar').exists()).toBe(true), { timeout: 8000 })
    await new Promise((resolve) => setTimeout(resolve, 600))
    await flushPromises()

    // 侧栏点行给的是 openTasks 里的 taskId（已从 new-<ts> 迁到 omp 文件 id）
    interface OpenTaskDiag { taskId: string; tabId: string }
    const vm = wrapper.vm as unknown as { openTasks: OpenTaskDiag[] }
    const task = vm.openTasks[vm.openTasks.length - 1]
    expect(task.taskId, '应已迁移到文件 id').toMatch(/^mock-session-/)

    await wrapper.find('.composer-bar textarea').setValue('未发送的草稿')
    await flushPromises()

    await router.push({ path: '/workbench', query: { task: 'mock-task-1', cwd: 'F:\\projX', t: '2' } })
    await vi.waitFor(() => expect(wrapper.find('.composer-bar').exists()).toBe(true), { timeout: 8000 })
    await new Promise((resolve) => setTimeout(resolve, 500))
    await flushPromises()

    await router.push({ path: '/workbench', query: { task: task.taskId, cwd: 'F:\\projX', t: '3' } })
    await vi.waitFor(() => expect(wrapper.find('.composer-bar').exists()).toBe(true), { timeout: 8000 })
    await new Promise((resolve) => setTimeout(resolve, 600))
    await flushPromises()

    // 复用同一 tab：新起一个 tab 就等于草稿快照（按 tabId 存）取不回来
    expect(getTaskSession(task.taskId)?.tabId, '切回不得新建 tab').toBe(task.tabId)
    expect(composerText(wrapper), '切回草稿应保留').toBe('未发送的草稿')
    wrapper.unmount()
  })
})
