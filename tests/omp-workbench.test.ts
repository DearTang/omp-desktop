/**
 * 工作台页面级冒烟：欢迎态 / 会话态（模拟 Tauri 运行时走 mock RPC）输入 `/` 唤起补全，
 * 且全过程不产生未处理异常（回归 v0.14 的 / 唤起失效 + reactivity flags 报错）。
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
import QuestionHistoryPanel from '@/views/workbench/components/QuestionHistoryPanel.vue'
import SubagentPanel from '@/views/workbench/components/SubagentPanel.vue'
import { OmpSession } from '@/services/omp/rpc-client'
import type { ChatMessage, SessionTreeView } from '@/services/omp/transcript'
import { useOmpProjectsStore } from '@/stores/modules/omp-projects'
import { useOmpSettingsStore } from '@/stores/modules/omp-settings'
import { disposeAllSessions, getSession, getTaskSession, killSessionByTabId, killTaskSession } from '@/services/omp/session-registry'
import { getRunRecord, isFailureHandled, markRunFailed } from '@/services/omp/session-run-log'

// 桌面运行时（非预览态）才会创建会话：这里让桥接层走 mock 的 RPC 行为
vi.mock('@/api/omp/bridge', async () => {
  const mock = await import('@/api/omp/mock')
  return {
    isTauriRuntime: () => true,
    canInvokeCommands: () => true,
    getTauriWindowLabel: () => 'main',
    invokeCommand: <T,>(cmd: string, args?: Record<string, unknown>) => mock.invokeMock<T>(cmd, args),
    listenChannel: (channel: string, handler: (payload: Record<string, unknown>) => void) => mock.subscribeMock(channel, handler),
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

async function settle(ms = 400) {
  await flushPromises()
  await new Promise((resolve) => setTimeout(resolve, ms))
  await flushPromises()
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function treeView(text: string): SessionTreeView {
  return {
    nodes: [],
    allNodes: [{ id: 'u1', parentId: null, role: 'user', text, children: [], active: true, branchCount: 0 }],
    leafId: 'u1',
    activePath: new Set(['u1']),
  }
}

function fakeTreeSession(getSessionTree: () => Promise<SessionTreeView>): OmpSession {
  return {
    state: { status: { streaming: false, awaitingResponse: false, exited: false }, messages: [] },
    getSessionTree,
    branchAt: vi.fn(),
    reloadTranscript: vi.fn(async () => undefined),
  } as unknown as OmpSession
}

function subagentMessage(id: string, text: string): ChatMessage {
  return { id, role: 'assistant', text, thinking: '', tools: [], streaming: false }
}

afterEach(() => {
  disposeAllSessions()
})

// 本文件 6 处挂载都 attachTo document.body，且原先只在用例末尾手动 unmount。
// 用例一旦超时中止，末尾那行根本执行不到，DOM 会留给后续用例——
// 表现为本文件后半段的 querySelectorAll 元素数凭空多出、body 文本多出残留字符，
// 是超时引发的连坐失败，不是那些用例自身的回归。统一交给自动卸载兜底。
enableAutoUnmount(afterEach)

async function assertReleasedTaskReopens(release: (taskId: string, tabId: string) => void) {
  const { wrapper, router } = await mountWorkbench()
  await router.push({ path: '/workbench', query: { task: 'mock-task-1', cwd: 'F:\\demo' } })
  await settle(600)

  const taskId = String(router.currentRoute.value.query.task)
  const firstTabId = getTaskSession(taskId)?.tabId
  expect(firstTabId).toBeTruthy()
  expect(wrapper.find('.composer-bar').exists()).toBe(true)

  release(taskId, firstTabId!)
  await flushPromises()
  expect(getTaskSession(taskId)).toBeUndefined()
  expect(wrapper.find('.composer-bar').exists()).toBe(false)
  expect(wrapper.find('.welcome-input').exists()).toBe(true)

  // 与侧栏再次点击同一会话一致：task/cwd 不变，仅用 t 重新触发打开意图。
  await router.push({ path: '/workbench', query: { task: taskId, cwd: 'F:\\demo', t: 'reopen' } })
  await settle(600)

  const secondTabId = getTaskSession(taskId)?.tabId
  expect(secondTabId).toBeTruthy()
  expect(secondTabId).not.toBe(firstTabId)
  expect(wrapper.find('.composer-bar').exists()).toBe(true)
  wrapper.unmount()
}

// 这两条要挂载整棵工作台树并等两轮 600ms 的会话回收/重开，实测单跑 13~17s、
// 全量并行时 22s+，20s 上限在负载高峰会误判超时（同一提交时过时不过）。
describe('释放后的会话重新打开', () => {
  it('手动停止后再次点击同一会话会重新 resume', { timeout: 60_000 }, async () => {
    await assertReleasedTaskReopens((taskId) => killTaskSession(taskId))
  })

  it('空闲自动释放后再次点击同一会话会重新 resume', { timeout: 60_000 }, async () => {
    await assertReleasedTaskReopens((_taskId, tabId) => killSessionByTabId(tabId))
  })
})

describe('工作台路由意图', () => {
  it('已归档 task 在创建会话前被拒绝', async () => {
    const { wrapper, router, pinia } = await mountWorkbench()
    const projects = useOmpProjectsStore(pinia)
    projects.archiveSession({ id: 'archived-task', title: '归档任务', cwd: 'F:\\demo' })

    await router.push({ path: '/workbench', query: { task: 'archived-task', cwd: 'F:\\demo', t: 'archived' } })
    await settle(600)

    expect(getTaskSession('archived-task')).toBeUndefined()
    expect(wrapper.find('.composer-bar').exists()).toBe(false)
    expect(wrapper.find('.welcome-input').exists()).toBe(true)
    wrapper.unmount()
  })
})

describe('历史问题面板（并入会话树）/ 子代理面板请求保护', () => {
  it('历史问题面板初始打开立即加载，切换 session 后丢弃旧树响应', async () => {
    const oldRequest = deferred<SessionTreeView>()
    const firstGetTree = vi.fn(() => oldRequest.promise)
    const first = fakeTreeSession(firstGetTree)
    const second = fakeTreeSession(async () => treeView('新树'))
    const wrapper = mount(QuestionHistoryPanel, {
      props: { session: first, modelValue: true },
      global: { plugins: [i18n, ElementPlus] },
      attachTo: document.body,
    })

    expect(firstGetTree).toHaveBeenCalledTimes(1)
    await wrapper.setProps({ session: second })
    await flushPromises()
    oldRequest.resolve(treeView('旧树'))
    await flushPromises()

    expect(document.body.textContent).toContain('新树')
    expect(document.body.textContent).not.toContain('旧树')
    wrapper.unmount()
  })

  it('子代理面板按 pull/subagent 序号丢旧页，并按消息 id 去重', async () => {
    const firstPage = deferred<Record<string, unknown>>()
    const secondPage = deferred<Record<string, unknown>>()
    const subagents = [
      { id: 'a', index: 0, agent: 'a', status: 'completed' as const, lastUpdate: 0, sessionFile: 'a.jsonl' },
      { id: 'b', index: 1, agent: 'b', status: 'completed' as const, lastUpdate: 0, sessionFile: 'b.jsonl' },
    ]
    const subagentMessages = vi.fn((selector: { subagentId?: string }) =>
      selector.subagentId === 'a' ? firstPage.promise : secondPage.promise,
    )
    const session = {
      state: { subagents },
      refreshSubagents: vi.fn(async () => undefined),
      subagentMessages,
    } as unknown as OmpSession
    const wrapper = mount(SubagentPanel, {
      props: { session, modelValue: true },
      global: { plugins: [i18n, ElementPlus] },
      attachTo: document.body,
    })
    await flushPromises()

    const items = [...document.querySelectorAll<HTMLButtonElement>('.subagent-item')]
    expect(items).toHaveLength(2)
    items[0].click()
    items[1].click()
    await flushPromises()
    secondPage.resolve({
      sessionFile: 'b.jsonl',
      fromByte: 0,
      nextByte: 1,
      reset: true,
      messages: [subagentMessage('same', 'B'), subagentMessage('same', 'B')],
    })
    await flushPromises()
    firstPage.resolve({
      sessionFile: 'a.jsonl',
      fromByte: 0,
      nextByte: 1,
      reset: true,
      messages: [subagentMessage('old', 'A')],
    })
    await flushPromises()

    expect(subagentMessages).toHaveBeenCalledTimes(2)
    await vi.waitFor(() => expect(document.body.textContent).toContain('B'), { timeout: 2000, interval: 20 })
    expect(document.body.textContent).not.toContain('A')
    expect(document.querySelectorAll('.transcript-row')).toHaveLength(1)
    wrapper.unmount()
  })

  it('子代理面板保留并展示 completed / failed / aborted 终态', async () => {
    const subagents = [
      { id: 'done', index: 0, agent: 'done-agent', status: 'completed' as const, lastUpdate: 0 },
      { id: 'failed', index: 1, agent: 'failed-agent', status: 'failed' as const, lastUpdate: 0 },
      { id: 'aborted', index: 2, agent: 'aborted-agent', status: 'aborted' as const, lastUpdate: 0 },
    ]
    const session = {
      state: { subagents },
      refreshSubagents: vi.fn(async () => undefined),
      subagentMessages: vi.fn(),
    } as unknown as OmpSession
    const wrapper = mount(SubagentPanel, {
      props: { session, modelValue: true },
      global: { plugins: [i18n, ElementPlus] },
      attachTo: document.body,
    })
    await flushPromises()

    expect(document.querySelectorAll('.subagent-item')).toHaveLength(3)
    expect(document.body.textContent).toContain(i18n.global.t('omp.subagentStatusCompleted'))
    expect(document.body.textContent).toContain(i18n.global.t('omp.subagentStatusFailed'))
    expect(document.body.textContent).toContain(i18n.global.t('omp.subagentStatusAborted'))
    wrapper.unmount()
  })

  it('子代理面板切换 session 后丢弃旧 session 的响应', async () => {
    const oldPage = deferred<Record<string, unknown>>()
    const oldSession = {
      state: {
        subagents: [{ id: 'a', index: 0, agent: 'a', status: 'completed' as const, lastUpdate: 0, sessionFile: 'a.jsonl' }],
      },
      refreshSubagents: vi.fn(async () => undefined),
      subagentMessages: vi.fn(() => oldPage.promise),
    } as unknown as OmpSession
    const nextSession = {
      state: {
        subagents: [{ id: 'a', index: 0, agent: 'a', status: 'completed' as const, lastUpdate: 0, sessionFile: 'a2.jsonl' }],
      },
      refreshSubagents: vi.fn(async () => undefined),
      subagentMessages: vi.fn(async () => ({
        sessionFile: 'a2.jsonl',
        fromByte: 0,
        nextByte: 1,
        reset: true,
        messages: [subagentMessage('new', 'NEW')],
      })),
    } as unknown as OmpSession
    const wrapper = mount(SubagentPanel, {
      props: { session: oldSession, modelValue: true },
      global: { plugins: [i18n, ElementPlus] },
      attachTo: document.body,
    })
    await flushPromises()
    const oldItem = document.querySelector<HTMLButtonElement>('.subagent-item')
    expect(oldItem).toBeTruthy()
    oldItem?.click()
    await flushPromises()
    await wrapper.setProps({ session: nextSession })
    oldPage.resolve({
      sessionFile: 'a.jsonl',
      fromByte: 0,
      nextByte: 1,
      reset: true,
      messages: [subagentMessage('old', 'OLD')],
    })
    await flushPromises()

    expect(document.body.textContent).not.toContain('OLD')
    wrapper.unmount()
  })
})

describe('工作台输入 / 唤起斜杠命令', () => {
  it('欢迎态：输入 / 弹出补全', async () => {
    const { wrapper } = await mountWorkbench()
    const textarea = wrapper.find('textarea[aria-label]')
    expect(textarea.exists()).toBe(true)

    await textarea.setValue('/')
    await flushPromises()

    expect(wrapper.find('.slash-menu').exists()).toBe(true)
    expect(wrapper.findAll('.slash-item').length).toBeGreaterThan(0)
    wrapper.unmount()
  })

  it('欢迎态：Enter 接受补全后回填 /命令 ', async () => {
    const { wrapper } = await mountWorkbench()
    const textarea = wrapper.find('textarea[aria-label]')
    await textarea.setValue('/')
    await flushPromises()
    await textarea.trigger('keydown', { key: 'Enter' })
    await flushPromises()

    expect((textarea.element as HTMLTextAreaElement).value.startsWith('/')).toBe(true)
    expect((textarea.element as HTMLTextAreaElement).value.endsWith(' ')).toBe(true)
    wrapper.unmount()
  })

  // 挂载（约 1.7s）+ 两次 600ms settle 已近 5s，负载高时会突破默认 5s 上限，放宽到 20s
  it('会话态：打开会话并输入 / 弹出补全，全程无未处理异常', { timeout: 20_000 }, async () => {
    const problems: string[] = []
    const onRejection = (reason: unknown) => problems.push(reason instanceof Error ? `${reason.message}\n${reason.stack}` : String(reason))
    process.on('unhandledRejection', onRejection)
    const errorSpy = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      problems.push(args.map((item) => (item instanceof Error ? `${item.message}\n${item.stack}` : String(item))).join(' '))
    })

    const { wrapper, router } = await mountWorkbench()
    await router.push({ path: '/workbench', query: { task: 'mock-task-1', cwd: 'F:\\demo' } })
    await settle(600)

    const textarea = wrapper.find('.composer-bar textarea')
    expect(textarea.exists()).toBe(true)

    await textarea.setValue('/')
    await flushPromises()
    expect(wrapper.find('.slash-menu').exists()).toBe(true)

    await textarea.trigger('keydown', { key: 'Enter' })
    await flushPromises()
    expect((textarea.element as HTMLTextAreaElement).value.endsWith(' ')).toBe(true)

    await settle(600)
    expect(problems).toEqual([])

    errorSpy.mockRestore()
    process.off('unhandledRejection', onRejection)
    wrapper.unmount()
  })

  it('会话初始加载期间仍可编辑，ComposerBar 标记为忙碌', { timeout: 20_000 }, async () => {
    const history = deferred<void>()
    const loadHistory = vi.spyOn(OmpSession.prototype, 'loadHistory').mockReturnValue(history.promise)
    try {
      const { wrapper, router } = await mountWorkbench()
      await router.push({ path: '/workbench', query: { task: 'loading-task', cwd: 'F:\\demo' } })
      await vi.waitFor(() => expect(wrapper.find('.composer-bar').exists()).toBe(true), { timeout: 4000 })

      const textarea = wrapper.find('.composer-bar textarea')
      expect(textarea.exists()).toBe(true)
      expect((textarea.element as HTMLTextAreaElement).disabled).toBe(false)
      expect(wrapper.find('.composer-bar').attributes('aria-busy')).toBe('true')

      history.resolve()
      // 等状态真正翻转，而不是固定等 100ms：这组用例挂整棵组件树，与其它文件并行时
      // CPU 争抢会把固定延时拖穿（同一提交时过时不过），等条件才稳定
      await vi.waitFor(() => expect(wrapper.find('.composer-bar').attributes('aria-busy')).toBe('false'), {
        timeout: 4000,
      })
      wrapper.unmount()
    } finally {
      loadHistory.mockRestore()
    }
  })
})

/* ---------- 智能计划 ↔ 对话模式联动 ----------
 *
 * 行为契约（用户 2026-10-17 拍板）：
 * - 模型出「## 实施计划」停下等确认 → 自动切计划模式（只读档）；
 * - 点「按计划执行」→ 恢复**进入前**的档位继续执行；
 * - 本来就是计划模式（用户手选）→ 批准后去**自动编辑**（plan 只读执行不了，
 *   但批准计划不等于给全部权限，见 index.vue 的 prev 计算注释）；
 * - 待确认期间手动切过档位 → 批准后停在手选档（用户掌舵优先，不自动恢复）。
 *
 * 会话经路由 query 真实创建（走 mock RPC），计划消息直接塞进 reactive 的
 * transcript state 驱动 watch——这正是浏览器里帧到达后的同一条路径。 */
describe('智能计划 ↔ 对话模式联动', () => {
  /** 建一个会话并等到 composer 挂载（会话态就绪） */
  async function mountSession(taskId: string) {
    const ctx = await mountWorkbench()
    await ctx.router.push({ path: '/workbench', query: { task: taskId, cwd: 'F:\\demo' } })
    // 等条件而非固定延时（本文件惯例）：会话建立走 mock RPC，负载高时 600ms 不够
    await vi.waitFor(() => expect(getTaskSession(taskId), `会话 ${taskId} 应被路由 watcher 建立`).toBeTruthy(), { timeout: 8000 })
    const session = getSession(getTaskSession(taskId)!.tabId)
    expect(session).toBeTruthy()
    return { ...ctx, session: session! }
  }

  /** 塞一条待确认计划消息（末条计划后无新 user 消息 = findPendingPlanId 命中） */
  function pushPlan(target: OmpSession, id: string) {
    target.state.messages.push({
      id, role: 'assistant', text: '## 实施计划\n\n- 步骤：验证联动', thinking: '', tools: [], streaming: false,
    } satisfies ChatMessage)
  }

  /** 点消息流里的「按计划执行」按钮（恢复动作在 prompt 下发之前同步完成） */
  function clickRun(wrapper: VueWrapper) {
    const label = i18n.global.t('omp.planRun')
    const btn = Array.from((wrapper.element as HTMLElement).querySelectorAll('button')).find((b) => (b.textContent || '').trim() === label)
    expect(btn, '应渲染「按计划执行」按钮').toBeTruthy()
    ;(btn as HTMLButtonElement | undefined)?.click()
  }

  it('full 进入：出计划自动切 plan，批准恢复 full', { timeout: 30_000 }, async () => {
    const { wrapper, session } = await mountSession('plan-link-full')
    session.chatMode = 'full'
    pushPlan(session, 'plan-full-1')
    await flushPromises()
    expect(session.chatMode, '出计划应自动切到计划模式').toBe('plan')
    clickRun(wrapper)
    // 恢复在任何 await 之前同步完成；之后 mock 剧本会再回一份新计划把模式切回 plan
    expect(session.chatMode, '批准后应恢复进入前的完全访问').toBe('full')
    await flushPromises()
    wrapper.unmount()
  })

  it('手动选的计划模式：批准后去自动编辑（写自动、exec 仍问），不静默升到完全访问', { timeout: 30_000 }, async () => {
    const { wrapper, session } = await mountSession('plan-link-manual-plan')
    session.chatMode = 'plan'
    await flushPromises()
    pushPlan(session, 'plan-manual-1')
    await flushPromises()
    expect(session.chatMode).toBe('plan')
    const tier = vi.spyOn(session, 'switchApprovalTier')
    clickRun(wrapper)
    // 恢复档位在任何 await 之前同步完成；此后再等，mock 剧本会回一份新计划把
    // 模式正确切回 plan——那是另一条联动，不能当成批准结果
    expect(session.chatMode, '手选 plan 时批准应去自动编辑').toBe('edit')
    expect(tier).toHaveBeenCalledWith('write')
    await flushPromises()
    wrapper.unmount()
  })

  it('待确认期间手动切档：批准后停在手选档，不自动恢复', { timeout: 30_000 }, async () => {
    const { wrapper, session } = await mountSession('plan-link-manual-edit')
    session.chatMode = 'edit'
    pushPlan(session, 'plan-manual-edit-1')
    await flushPromises()
    expect(session.chatMode).toBe('plan')
    session.chatMode = 'confirm' // 用户掌舵：切到变更前确认
    await flushPromises()
    clickRun(wrapper)
    // 无进入前档位记录 → 批准不恢复（同步）；之后 mock 的新计划会切回 plan，与本用例无关
    expect(session.chatMode, '批准后应停在用户手选的档位').toBe('confirm')
    await flushPromises()
    wrapper.unmount()
  })

  it('失败重试续写：待确认卡片挂在轮末成功消息，不挂在含标题的失败半截消息上', { timeout: 30_000 }, async () => {
    const { wrapper, session } = await mountSession('plan-retry-resume')
    // 流中断：失败半截消息已带计划标题，此时不能出现待确认按钮
    session.state.messages.push({
      id: 'm-fail', role: 'assistant', text: '## 实施计划\n\n1. 第一步', thinking: '', tools: [], streaming: false, stopReason: 'error',
    } satisfies ChatMessage)
    await flushPromises()
    expect(wrapper.find('.plan-card').exists(), '失败半截消息不应挂计划卡片').toBe(false)

    // 重试续写成功：新消息不再重复标题，卡片必须挂到这条轮末消息末尾
    session.state.messages.push({
      id: 'm-ok', role: 'assistant', text: '2. 第二步', thinking: '', tools: [], streaming: false, stopReason: 'stop',
    } satisfies ChatMessage)
    await flushPromises()
    const cards = wrapper.findAll('.plan-card')
    expect(cards).toHaveLength(1)
    const hostRow = cards[0].element.closest('.assistant-row')
    expect(hostRow?.textContent ?? '').toContain('第二步')
    expect(hostRow?.textContent ?? '').not.toContain('第一步')
    expect(cards[0].findAll('button')).toHaveLength(2)
    wrapper.unmount()
  })
})

/* ---------- 欢迎页草稿持久化 ----------
 * 契约（回归 2026-10-17「新建会话输入内容丢失」）：
 * - 欢迎态输入即按当前工作区写 localStorage（omp.welcome-draft:<cwd>）；
 * - 欢迎页切换工作区 → 恢复该项目的草稿，旧项目草稿不被写进新项目键（不串项目）；
 * - 清空输入 → 键删除（下次进入不再复活已发送/已删除的内容）。 */
describe('欢迎页草稿持久化', () => {
  it('远程欢迎稿按主机与后端隔离，不写本机项目键', { timeout: 15_000 }, async () => {
    localStorage.clear()
    const { wrapper, router, pinia } = await mountWorkbench()
    const settings = useOmpSettingsStore(pinia)
    settings.activeWorkspace = 'F:\\local-project'
    const input = () => wrapper.find('.welcome-input textarea')

    await router.push({ path: '/workbench', query: { task: 'new', remoteHostId: 'host-a', cwd: '/srv/app' } })
    await flushPromises()
    await input().setValue('服务器 A 草稿')
    await flushPromises()
    expect(localStorage.getItem('omp.welcome-draft:remote:host-a:omp:/srv/app')).toBe('服务器 A 草稿')
    expect(localStorage.getItem('omp.welcome-draft:F:\\local-project')).toBeNull()

    await router.push({ path: '/workbench', query: { task: 'new', remoteHostId: 'host-b', cwd: '/srv/app' } })
    await flushPromises()
    expect((input().element as HTMLTextAreaElement).value).toBe('')
    await input().setValue('服务器 B 草稿')
    await flushPromises()
    expect(localStorage.getItem('omp.welcome-draft:remote:host-b:omp:/srv/app')).toBe('服务器 B 草稿')
    expect(localStorage.getItem('omp.welcome-draft:remote:host-a:omp:/srv/app')).toBe('服务器 A 草稿')
    wrapper.unmount()
  })

  it('输入按工作区落盘、切项目换稿不串、清空即清键', { timeout: 15_000 }, async () => {
    localStorage.clear()
    const { wrapper, pinia } = await mountWorkbench()
    const settings = useOmpSettingsStore(pinia)
    const draftOf = (cwd: string) => localStorage.getItem(`omp.welcome-draft:${cwd}`)
    const input = () => wrapper.find('.welcome-input textarea')

    settings.activeWorkspace = 'F:\\projA'
    await flushPromises()
    expect(input().exists(), '欢迎态应渲染输入框').toBe(true)
    await input().setValue('A项目草稿')
    await flushPromises()
    expect(draftOf('F:\\projA'), '输入应按工作区写 localStorage').toBe('A项目草稿')

    settings.activeWorkspace = 'F:\\projB'
    await flushPromises()
    expect((input().element as HTMLTextAreaElement).value, '切项目应恢复该项目（空）草稿').toBe('')
    expect(draftOf('F:\\projA'), '旧项目草稿不应被切项目动作改写').toBe('A项目草稿')
    expect(draftOf('F:\\projB'), '新项目键不应被旧项目草稿污染').toBe(null)

    settings.activeWorkspace = 'F:\\projA'
    await flushPromises()
    expect((input().element as HTMLTextAreaElement).value, '切回应恢复原草稿').toBe('A项目草稿')

    await input().setValue('')
    await flushPromises()
    expect(draftOf('F:\\projA'), '清空输入应删除存档键').toBe(null)
    wrapper.unmount()
  })
})

describe('关闭会话即撤销失败红点', () => {
  it('关闭标签先打点再关闭：失败被记为已查看', { timeout: 30_000 }, async () => {
    const { wrapper, router } = await mountWorkbench()
    await router.push({ path: '/workbench', query: { task: 'mock-task-1', cwd: 'F:\\demo' } })
    await settle(600)

    const taskId = String(router.currentRoute.value.query.task)
    expect(getTaskSession(taskId), '会话应已建立').toBeTruthy()

    // 制造一次失败记录（进程在册时红点由它供给）
    markRunFailed(taskId, 500, 'boom')
    expect(getRunRecord(taskId)?.status).toBe('failed')

    // 触发用户关闭标签：TranscriptPane 的 @close
    const pane = wrapper.findComponent({ name: 'TranscriptPane' })
    pane.vm.$emit('close')
    await settle(300)

    // 会话被关闭
    expect(getTaskSession(taskId)).toBeUndefined()
    // 失败已记为已查看：侧栏红点判据（isFailureHandled）为真
    const record = getRunRecord(taskId)
    expect(record?.status, '失败记录本身保留（供「继续上次中断的工作」）').toBe('failed')
    expect(isFailureHandled(taskId, record!.at), '关闭后该失败应视为已查看').toBe(true)
    wrapper.unmount()
  })
})
