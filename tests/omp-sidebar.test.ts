/**
 * 侧栏（WorkbenchSidebar）三项行为：
 * 1. 排序规则切换：按项目 / 按时间（时间视图打平并展示所属项目名）；
 * 2. 项目拖拽排序：重排后写入持久化顺序；
 * 3. 失败红点：进程不在册时仍按持久化记录展示失败状态与原因。
 *
 * 侧栏依赖 router / pinia / MyUI，按工作台测试的同一套挂载方式。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createMemoryHistory, createRouter } from 'vue-router'
import { enableAutoUnmount, flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import ElementPlus from 'element-plus'
import { reactive } from 'vue'
import { i18n } from '@/languages'
import { setupMyUII18n } from 'myui'
import WorkbenchSidebar from '@/layouts/WorkbenchSidebar.vue'
import { useOmpProjectsStore } from '@/stores/modules/omp-projects'
import { useOmpTasksStore } from '@/stores/modules/omp-tasks'
import { markRunFailed, resetRunLogForTest } from '@/services/omp/session-run-log'
import * as sessionRegistry from '@/services/omp/session-registry'
import { createTranscriptState } from '@/services/omp/transcript'
import type { OmpSession } from '@/services/omp/rpc-client'

/**
 * 每个用例结束自动卸载组件：用例若因超时提前失败，末尾的手动 unmount 不会执行，
 * 泄漏的组件（含挂载期发起的异步 loadTasks）会继续跑并污染后续用例——
 * 表现为后续用例读到演示会话 `F:\demo` 而非自己 seed 的数据。
 */
enableAutoUnmount(afterEach)
afterEach(() => {
  sessionRegistry.disposeAllSessions()
  vi.restoreAllMocks()
})

// 侧栏会拉会话列表与做归档清理：桥接层统一给空实现，避免真实 IPC
vi.mock('@/api/omp/bridge', async () => {
  const mock = await import('@/api/omp/mock')
  return {
    isTauriRuntime: () => true,
    // 定位/刷新按钮的可见性判据：mock 里给 true 才能渲染出来（与桌面端一致）
    canInvokeCommands: () => true,
    invokeCommand: <T,>(cmd: string, args?: Record<string, unknown>) => mock.invokeMock<T>(cmd, args),
    listenChannel: (channel: string, handler: (payload: Record<string, unknown>) => void) =>
      mock.subscribeMock(channel, handler),
    parseFrame: (line: string) => {
      try {
        return JSON.parse(line) as Record<string, unknown>
      } catch {
        return null
      }
    },
  }
})

// 批量归档确认框直接放行（真实 MessageBox 在 happy-dom 里点不动；确认语义另由文案断言覆盖）
const { confirmDialogMock } = vi.hoisted(() => ({ confirmDialogMock: vi.fn<(options: unknown) => Promise<boolean>>() }))
vi.mock('@/components/MyUI', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/MyUI')>()
  return { ...actual, confirmDialog: (options: unknown) => confirmDialogMock(options) }
})

setupMyUII18n(i18n)

const emptyView = { render: () => null }

/** 每个用例共用一个 pinia：seedTasks 写入的 store 必须就是挂载组件读到的那个 */
let pinia: ReturnType<typeof createPinia>

async function mountSidebar() {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/', redirect: '/workbench' },
      { path: '/workbench', name: 'WorkbenchHome', component: emptyView },
      { path: '/settings', name: 'Settings', component: emptyView },
    ],
  })
  await router.push('/workbench')
  await router.isReady()

  const wrapper = mount(WorkbenchSidebar, {
    global: { plugins: [router, i18n, ElementPlus, pinia] },
    attachTo: document.body,
  })
  await flushPromises()
  return { wrapper, router }
}

/**
 * 直接往任务 store 里塞数据（侧栏渲染的唯一数据源）。
 * 同时把 loadedAt 置为「刚加载过」，让侧栏 onMounted 的 loadTasks 提前返回——
 * 否则 mock 桥接层会把演示会话覆盖进来，用例就测不到自己铺的数据了。
 */
function seedTasks(tasks: Array<{ id: string; title: string; cwd: string; modified: number }>) {
  const tasksStore = useOmpTasksStore()
  tasksStore.setTasks(
    tasks.map((task) => ({
      id: task.id,
      title: task.title,
      cwd: task.cwd,
      file: `${task.cwd}\\${task.id}.jsonl`,
      timestamp: '2026-09-21T10:00:00Z',
      modified: task.modified,
      size: 1024,
    })),
  )
  tasksStore.loadedAt = Date.now()
}

beforeEach(() => {
  pinia = createPinia()
  setActivePinia(pinia)
  resetRunLogForTest()
  confirmDialogMock.mockReset()
  confirmDialogMock.mockResolvedValue(true)
})

describe('侧栏排序规则', () => {
  it('默认按项目分组：每个项目一个分组头', async () => {
    seedTasks([
      { id: 'a', title: '会话 A', cwd: 'F:\\proj1', modified: 300 },
      { id: 'b', title: '会话 B', cwd: 'F:\\proj2', modified: 200 },
    ])
    const { wrapper } = await mountSidebar()

    expect(wrapper.findAll('.wb-group-title')).toHaveLength(2)
    expect(wrapper.find('.wb-timeline').exists()).toBe(false)
    wrapper.unmount()
  })

  it('切到按时间：打平成一条列表，按最近执行排序，并标出所属项目', async () => {
    seedTasks([
      { id: 'old', title: '旧会话', cwd: 'F:\\proj1', modified: 100 },
      { id: 'new', title: '新会话', cwd: 'F:\\proj2', modified: 900 },
    ])
    const { wrapper } = await mountSidebar()
    const projectsStore = useOmpProjectsStore()

    projectsStore.setSidebarView('time')
    await flushPromises()

    // 分组头消失，两条会话平铺
    expect(wrapper.findAll('.wb-group-title')).toHaveLength(0)
    const rows = wrapper.findAll('.wb-timeline .wb-task')
    expect(rows).toHaveLength(2)

    // 最近执行的排在前面
    expect(rows[0].text()).toContain('新会话')
    expect(rows[1].text()).toContain('旧会话')

    // 时间视图下每条会话标出所属项目（目录名）
    const labels = wrapper.findAll('.wb-timeline .wb-task-project').map((node) => node.text())
    expect(labels).toEqual(['proj2', 'proj1'])
    wrapper.unmount()
  })

  it('切回按项目后恢复分组展示', async () => {
    seedTasks([{ id: 'a', title: '会话 A', cwd: 'F:\\proj1', modified: 100 }])
    const { wrapper } = await mountSidebar()
    const projectsStore = useOmpProjectsStore()

    projectsStore.setSidebarView('time')
    await flushPromises()
    projectsStore.setSidebarView('project')
    await flushPromises()

    expect(wrapper.findAll('.wb-group-title')).toHaveLength(1)
    expect(wrapper.find('.wb-timeline').exists()).toBe(false)
    wrapper.unmount()
  })

  it('时间视图默认只铺前 6 条，可展开看全部（与分组视图同阈值）', async () => {
    seedTasks(
      Array.from({ length: 11 }, (_, index) => ({
        id: `t${index}`,
        title: `会话 ${index}`,
        cwd: 'F:\\proj1',
        // 序号越大越新，方便断言顺序
        modified: 1000 - index,
      })),
    )
    const { wrapper } = await mountSidebar()
    useOmpProjectsStore().setSidebarView('time')
    await flushPromises()

    expect(wrapper.findAll('.wb-timeline .wb-task')).toHaveLength(6)

    const more = wrapper.find('.wb-timeline .wb-group-more')
    expect(more.text()).toContain('11')
    await more.trigger('click')
    await flushPromises()

    expect(wrapper.findAll('.wb-timeline .wb-task')).toHaveLength(11)
    wrapper.unmount()
  })
})

describe('分组「显示更多」是临时视图', () => {
  /**
   * 用户报的现象：点过「显示更多」后，把项目收起再展开，17 条照旧铺满，
   * 看起来像阈值失效——只有重启应用才复位。折叠应结束该组的展开态。
   */
  function seedProject(count: number) {
    seedTasks(
      Array.from({ length: count }, (_, index) => ({
        id: `s${index}`,
        title: `会话 ${index}`,
        cwd: 'F:\\proj1',
        modified: 1000 - index,
      })),
    )
  }

  it('展开全部后收起项目，再展开回到预览条数', async () => {
    seedProject(17)
    const { wrapper } = await mountSidebar()

    expect(wrapper.findAll('.wb-group-panel .wb-task')).toHaveLength(6)

    await wrapper.find('.wb-group-more').trigger('click')
    await flushPromises()
    expect(wrapper.findAll('.wb-group-panel .wb-task')).toHaveLength(17)

    // 收起
    await wrapper.find('.wb-group-title').trigger('click')
    await flushPromises()
    expect(wrapper.findAll('.wb-group-panel .wb-task')).toHaveLength(0)

    // 再展开：回到 6 条，而不是记忆里的 17 条
    await wrapper.find('.wb-group-title').trigger('click')
    await flushPromises()
    expect(wrapper.findAll('.wb-group-panel .wb-task')).toHaveLength(6)
    expect(wrapper.find('.wb-group-more').text()).toContain('17')

    wrapper.unmount()
  })

  it('批量收起同样结束展开态，再批量展开回到预览条数', async () => {
    seedProject(17)
    const { wrapper } = await mountSidebar()

    await wrapper.find('.wb-group-more').trigger('click')
    await flushPromises()
    expect(wrapper.findAll('.wb-group-panel .wb-task')).toHaveLength(17)

    const foldAll = wrapper
      .findAll('.wb-view .wb-tool-btn')
      .find((node) => node.attributes('aria-label') === '全部收起')
    await foldAll!.trigger('click')
    await flushPromises()

    const unfoldAll = wrapper
      .findAll('.wb-view .wb-tool-btn')
      .find((node) => node.attributes('aria-label') === '全部展开')
    await unfoldAll!.trigger('click')
    await flushPromises()

    expect(wrapper.findAll('.wb-group-panel .wb-task')).toHaveLength(6)
    wrapper.unmount()
  })
})

describe('运行中的会话不被「显示更多」藏起来', () => {
  /**
   * 用户现场：一个项目挂 12 条会话、预览只给 6 条，第 7 个在跑的会话
   * 会被折进「显示更多」——用户以为它没在跑。预览集必须含全部运行中的会话。
   * 会话替身走真实注册表（bindTaskSession + registerSession）：isTaskAlive /
   * visibleRunState 都按 taskId → tabId 取会话，mock 导出绕不过去。
   */
  function bindRunningTask(taskId: string): void {
    const tabId = `tab-${taskId}`
    const state = reactive(createTranscriptState())
    state.status.streaming = true
    let disposed = false
    sessionRegistry.registerSession({
      tabId,
      state,
      get isDisposed() {
        return disposed
      },
      onRuntimeRelease: undefined,
      dispose: () => {
        disposed = true
      },
    } as unknown as OmpSession)
    sessionRegistry.bindTaskSession(taskId, tabId)
  }

  /** 父回合已结束（streaming=false）、只有 detached 子智能体还在跑的会话 */
  function bindDetachedTask(taskId: string): void {
    const tabId = `tab-${taskId}`
    const state = reactive(createTranscriptState())
    state.subagents.push({ id: 'sub', index: 0, agent: 'scout', status: 'running', detached: true, lastUpdate: Date.now() })
    let disposed = false
    sessionRegistry.registerSession({
      tabId,
      state,
      get isDisposed() {
        return disposed
      },
      onRuntimeRelease: undefined,
      dispose: () => {
        disposed = true
      },
    } as unknown as OmpSession)
    sessionRegistry.bindTaskSession(taskId, tabId)
  }

  function seedProject(count: number) {
    seedTasks(
      Array.from({ length: count }, (_, index) => ({
        id: `s${index}`,
        title: `会话 ${index}`,
        cwd: 'F:\\proj1',
        modified: 1000 - index,
      })),
    )
  }

  it('预览集之外的运行中会话也直接可见（前 6 条 ∪ 运行中）', async () => {
    seedProject(12)
    // s10 排在第 11 位（前 6 条之外）但在跑：必须可见
    bindRunningTask('s10')
    const { wrapper } = await mountSidebar()

    const rows = wrapper.findAll('.wb-group-panel .wb-task')
    expect(rows).toHaveLength(7)
    expect(rows.map((row) => row.text()).some((text) => text.includes('会话 10'))).toBe(true)
    // 还有藏着的行：分页入口仍在，且文案仍是总数
    expect(wrapper.find('.wb-group-more').text()).toContain('12')
    wrapper.unmount()
  })

  it('全部会话都可见时分页入口消失（不留点了没反应的「显示更多」）', async () => {
    seedProject(8)
    // 8 条全在跑：预览集 = 全部，没有可展开的剩余
    for (let index = 0; index < 8; index += 1) bindRunningTask(`s${index}`)
    const { wrapper } = await mountSidebar()

    expect(wrapper.findAll('.wb-group-panel .wb-task')).toHaveLength(8)
    expect(wrapper.find('.wb-group-more').exists()).toBe(false)
    wrapper.unmount()
  })

  it('时间视图同一口径：运行中的会话不被截断', async () => {
    seedProject(12)
    bindRunningTask('s10')
    const { wrapper } = await mountSidebar()
    useOmpProjectsStore().setSidebarView('time')
    await flushPromises()

    const rows = wrapper.findAll('.wb-timeline .wb-task')
    expect(rows).toHaveLength(7)
    expect(rows.map((row) => row.text()).some((text) => text.includes('会话 10'))).toBe(true)
    wrapper.unmount()
  })

  it('挂载后才转活跃、且只剩子智能体在跑的会话同样直接可见', async () => {
    seedProject(12)
    const { wrapper } = await mountSidebar()
    expect(wrapper.findAll('.wb-group-panel .wb-task')).toHaveLength(6)

    // s10 排在第 11 位：父回合已结束、只有 detached 子智能体还在跑。
    // 旧口径只认 streaming，把它判成「已完成」折进「显示更多」——用户以为它没在跑。
    bindDetachedTask('s10')
    await flushPromises()

    const rows = wrapper.findAll('.wb-group-panel .wb-task')
    expect(rows).toHaveLength(7)
    expect(rows.map((row) => row.text()).some((text) => text.includes('会话 10'))).toBe(true)
    // 状态点与项目头徽标同口径：这一行计入「运行中」
    expect(wrapper.find('.wb-group-state.is-running').text()).toContain('1')
    wrapper.unmount()
  })

  it('时间视图的展开态也是视图内临时的：切走再切回应回到预览条数', async () => {
    seedProject(12)
    const { wrapper } = await mountSidebar()
    const projectsStore = useOmpProjectsStore()
    projectsStore.setSidebarView('time')
    await flushPromises()
    expect(wrapper.findAll('.wb-timeline .wb-task')).toHaveLength(6)

    // 展开成全量，再切到项目视图、切回时间视图
    await wrapper.find('.wb-timeline .wb-group-more').trigger('click')
    await flushPromises()
    expect(wrapper.findAll('.wb-timeline .wb-task')).toHaveLength(12)

    projectsStore.setSidebarView('project')
    await flushPromises()
    projectsStore.setSidebarView('time')
    await flushPromises()
    // 展开态不跨视图残留：回到 6 条预览，分页入口重新出现
    expect(wrapper.findAll('.wb-timeline .wb-task')).toHaveLength(6)
    expect(wrapper.find('.wb-timeline .wb-group-more').exists()).toBe(true)
    wrapper.unmount()
  })
})

describe('项目排序持久化', () => {
  it('按持久化顺序渲染分组', async () => {
    seedTasks([
      { id: 'a', title: '会话 A', cwd: 'F:\\proj1', modified: 100 },
      { id: 'b', title: '会话 B', cwd: 'F:\\proj2', modified: 200 },
    ])
    const projectsStore = useOmpProjectsStore()
    projectsStore.setProjectOrder(['F:\\proj2', 'F:\\proj1'])

    const { wrapper } = await mountSidebar()

    const names = wrapper.findAll('.wb-group-name').map((node) => node.text())
    expect(names).toEqual(['proj2', 'proj1'])
    wrapper.unmount()
  })

  it('每个项目行渲染拖动手柄（handleProps 已展开到元素上）', async () => {
    seedTasks([{ id: 'a', title: '会话 A', cwd: 'F:\\proj1', modified: 100 }])

    const { wrapper } = await mountSidebar()

    const grip = wrapper.find('.wb-group-grip')
    expect(grip.exists()).toBe(true)
    // MyDraggableList 靠这个属性识别手柄（handle-only 模式下只有它能起拖）
    expect(grip.attributes('data-my-drag-handle')).toBeDefined()
    wrapper.unmount()
  })

  it('拖动后写入持久化顺序（可见项重排合并回完整顺序）', async () => {
    seedTasks([
      { id: 'a', title: '会话 A', cwd: 'F:\\proj1', modified: 100 },
      { id: 'b', title: '会话 B', cwd: 'F:\\proj2', modified: 200 },
    ])
    const projectsStore = useOmpProjectsStore()
    projectsStore.setProjectOrder(['F:\\proj1', 'F:\\proj2'])

    const { wrapper } = await mountSidebar()
    const list = wrapper.findComponent({ name: 'MyDraggableList' })
    expect(list.exists()).toBe(true)

    // 模拟组件拖完回传的新顺序：proj2 拖到 proj1 前面
    list.vm.$emit('update:modelValue', [
      { cwd: 'F:\\proj2' },
      { cwd: 'F:\\proj1' },
    ])
    await flushPromises()

    expect(projectsStore.projectOrder).toEqual(['F:\\proj2', 'F:\\proj1'])
    wrapper.unmount()
  })
})

describe('项目头：按会话状态分档的计数徽标', () => {
  it('只统计进程存活的会话，按绿（运行中）→ 黄（完成）→ 红（失败）排序', async () => {
    seedTasks([
      { id: 'a1', title: 'A 运行中', cwd: 'F:\\proj1', modified: 300 },
      { id: 'a2', title: 'A 已完成', cwd: 'F:\\proj1', modified: 200 },
      { id: 'a3', title: 'A 失败', cwd: 'F:\\proj1', modified: 150 },
      { id: 'a4', title: 'A 进程已退出', cwd: 'F:\\proj1', modified: 120 },
      { id: 'b1', title: 'B 失败', cwd: 'F:\\proj2', modified: 100 },
    ])
    vi.spyOn(sessionRegistry, 'isTaskAlive').mockImplementation((id: string) => id !== 'a4')
    vi.spyOn(sessionRegistry, 'visibleRunState').mockImplementation((id: string) => {
      if (id === 'a1') return 'running'
      if (id === 'a2') return 'done'
      if (id === 'a3' || id === 'b1') return 'failed'
      // a4：进程已退出——即使有失败记录也不计入项目头（口径是「在跑的会话」）
      return 'failed'
    })

    const { wrapper } = await mountSidebar()

    const groups = wrapper.findAll('.wb-group-metrics')
    // 项目一：三档齐全，顺序固定绿→黄→红
    const first = groups[0].findAll('.wb-group-state')
    expect(first.map((node) => node.text())).toEqual(['1', '1', '1'])
    expect(first.map((node) => node.classes().find((name) => name.startsWith('is-')))).toEqual([
      'is-running',
      'is-done',
      'is-failed',
    ])
    // 点已改实心：这里是 .wb-group-state-dot（旧空心环 .wb-group-running-dot 已移除）
    expect(first[0].find('.wb-group-state-dot').exists()).toBe(true)
    expect(wrapper.find('.wb-group-running-dot').exists()).toBe(false)
    // 呼吸只挂在「运行中」那档的点上（数字不闪）
    expect(first[0].find('.wb-group-state-dot').classes()).toContain('is-pulse')
    expect(first[1].find('.wb-group-state-dot').classes()).not.toContain('is-pulse')
    expect(first[1].classes()).not.toContain('is-pulse')

    // 悬停说明按档位分开
    expect(first[0].attributes('title')).toContain('该项目有 1 个会话正在运行')
    expect(first[1].attributes('title')).toContain('该项目有 1 个会话已跑完待查看')
    expect(first[2].attributes('title')).toContain('该项目有 1 个会话运行失败')

    // 项目二只有失败一档：0 的档不占位
    const second = groups[1].findAll('.wb-group-state')
    expect(second).toHaveLength(1)
    expect(second[0].classes()).toContain('is-failed')

    // 位置：三档徽标都在会话总数左边（同属右侧读数区）
    const children = groups[0].element.children
    expect(children[children.length - 1].classList.contains('wb-group-count')).toBe(true)
    expect(children[children.length - 2].classList.contains('wb-group-state')).toBe(true)
    wrapper.unmount()
  })

  it('没有存活的会话时不占位（一档徽标都不出现）', async () => {
    seedTasks([{ id: 'a1', title: 'A 空闲', cwd: 'F:\\proj1', modified: 300 }])
    vi.spyOn(sessionRegistry, 'isTaskAlive').mockReturnValue(false)

    const { wrapper } = await mountSidebar()

    expect(wrapper.findAll('.wb-group-state')).toHaveLength(0)
    // 会话总数照常展示
    expect(wrapper.find('.wb-group-count').text()).toBe('1')
    wrapper.unmount()
  })

  it('存活但从未跑过回合（stopped）的会话不进任何一档', async () => {
    seedTasks([{ id: 'a1', title: 'A 刚打开', cwd: 'F:\\proj1', modified: 300 }])
    vi.spyOn(sessionRegistry, 'isTaskAlive').mockReturnValue(true)
    vi.spyOn(sessionRegistry, 'visibleRunState').mockReturnValue('stopped')

    const { wrapper } = await mountSidebar()

    expect(wrapper.findAll('.wb-group-state')).toHaveLength(0)
    expect(wrapper.find('.wb-group-count').text()).toBe('1')
    wrapper.unmount()
  })
})

describe('失败红点（跨进程重启）', () => {
  it('进程不在册时按持久化记录展示失败状态与原因', async () => {
    seedTasks([{ id: 'task-failed', title: '失败会话', cwd: 'F:\\proj1', modified: 100 }])
    markRunFailed('task-failed', 429, 'Rate limit reached')

    const { wrapper } = await mountSidebar()

    const dot = wrapper.find('.wb-status')
    expect(dot.exists()).toBe(true)
    expect(dot.classes()).toContain('status-danger')
    expect(dot.attributes('style')).toContain('--status-color: var(--danger)')

    // 悬停说明带上原因与错误码
    const html = wrapper.html()
    expect(html).toContain('Rate limit reached')
    expect(html).toContain('429')
    wrapper.unmount()
  })

  it('没有运行记录的会话不展示状态点', async () => {
    seedTasks([{ id: 'task-clean', title: '干净会话', cwd: 'F:\\proj1', modified: 100 }])

    const { wrapper } = await mountSidebar()

    expect(wrapper.find('.wb-status').exists()).toBe(false)
    wrapper.unmount()
  })

  it('超过保留期的失败不再展示红点', async () => {
    seedTasks([{ id: 'task-old', title: '很久以前失败', cwd: 'F:\\proj1', modified: 100 }])
    markRunFailed('task-old', 500, 'boom', Date.now() - 86_400_000 * 2)

    const { wrapper } = await mountSidebar()

    expect(wrapper.find('.wb-status').exists()).toBe(false)
    wrapper.unmount()
  })

  it('用户看过之后红点消失（不再重复提醒已处理的失败）', async () => {
    seedTasks([{ id: 'task-failed', title: '失败会话', cwd: 'F:\\proj1', modified: 100 }])
    markRunFailed('task-failed', 429, 'Rate limit reached')

    const { wrapper } = await mountSidebar()
    expect(wrapper.find('.wb-status').exists()).toBe(true)

    // 用户点进会话看过（进入即打点）
    sessionRegistry.acknowledgeTaskFailure('task-failed')
    await flushPromises()

    expect(wrapper.find('.wb-status').exists()).toBe(false)
    wrapper.unmount()
  })

  it('看过之后又失败一次：红点重新亮起', async () => {
    seedTasks([{ id: 'task-failed', title: '失败会话', cwd: 'F:\\proj1', modified: 100 }])
    const first = Date.now()
    markRunFailed('task-failed', 500, 'boom', first)

    const { wrapper } = await mountSidebar()
    sessionRegistry.acknowledgeTaskFailure('task-failed')
    await flushPromises()
    expect(wrapper.find('.wb-status').exists()).toBe(false)

    // 同一会话后来又失败一次（时刻更晚）
    markRunFailed('task-failed', 500, 'boom again', first + 1000)
    await flushPromises()

    expect(wrapper.find('.wb-status').exists()).toBe(true)
    wrapper.unmount()
  })
})

describe('会话全部归档：项目保留在侧栏（归档项目是用户的显式决定）', () => {
  it('全部会话归档后分组仍在，给出空态提示与回收站入口', async () => {
    seedTasks([
      { id: 'a', title: '会话 A', cwd: 'F:\\proj1', modified: 300 },
      { id: 'b', title: '会话 B', cwd: 'F:\\proj2', modified: 200 },
    ])
    const projectsStore = useOmpProjectsStore()
    projectsStore.archiveSession({ id: 'a', title: '会话 A', cwd: 'F:\\proj1', file: 'F:\\proj1\\a.jsonl' })

    const { wrapper } = await mountSidebar()

    // proj1 的会话全归档：分组头仍在（提示 + 回收站入口），proj2 不受影响
    expect(wrapper.findAll('.wb-group-title')).toHaveLength(2)
    const empty = wrapper.find('.wb-group-empty')
    expect(empty.exists()).toBe(true)
    expect(empty.text()).toContain('全部会话已归档')
    expect(wrapper.find('.wb-group-empty-link').exists()).toBe(true)
    wrapper.unmount()
  })

  it('显式归档项目后分组才消失', async () => {
    seedTasks([{ id: 'a', title: '会话 A', cwd: 'F:\\proj1', modified: 300 }])
    const projectsStore = useOmpProjectsStore()
    // 归档项目（扫盘经桥接 mock，demo 会话的 cwd 不同不会被连坐；传入列表兜底）
    await projectsStore.archiveProject('F:\\proj1', [
      { id: 'a', title: '会话 A', cwd: 'F:\\proj1', file: 'F:\\proj1\\a.jsonl' },
    ])

    const { wrapper } = await mountSidebar()

    expect(wrapper.findAll('.wb-group-title')).toHaveLength(0)
    wrapper.unmount()
  })
})

describe('单会话归档 busy 守卫', () => {
  it('确认框期间从空闲变为 busy 时，确认后复查并放弃归档', async () => {
    seedTasks([{ id: 'task', title: '会话', cwd: 'F:\\proj1', modified: 100 }])
    const busySpy = vi
      .spyOn(sessionRegistry, 'isTaskBusy')
      .mockReturnValueOnce(false)
      .mockReturnValue(true)
    const projectsStore = useOmpProjectsStore()
    const { wrapper } = await mountSidebar()

    const dropdown = wrapper
      .findAllComponents({ name: 'MyDropdown' })
      .find((candidate) =>
        ((candidate.props('items') as Array<{ command?: string }>) ?? []).some((item) => item.command === 'archive'),
      )
    expect(dropdown).toBeDefined()
    dropdown!.vm.$emit('command', { command: 'archive', label: '归档会话' })
    await flushPromises()

    expect(confirmDialogMock).toHaveBeenCalledTimes(1)
    expect(busySpy).toHaveBeenCalledTimes(2)
    expect(projectsStore.isSessionArchived('task')).toBe(false)
  })
})

describe('批量归档：项目右键进入选择态', () => {
  /** 找到项目行的下拉（items 里有 batchArchive 命令；会话行菜单没有） */
  function findProjectDropdown(wrapper: VueWrapper) {
    return wrapper
      .findAllComponents({ name: 'MyDropdown' })
      .find((dropdown) =>
        ((dropdown.props('items') as Array<{ command?: string }>) ?? []).some((item) => item.command === 'batchArchive'),
      )
  }

  it('项目右键只保留批量归档，不再提供「归档全部会话」', async () => {
    seedTasks([{ id: 'a', title: '会话', cwd: 'F:\\proj1', modified: 100 }])
    const { wrapper } = await mountSidebar()
    const dropdown = findProjectDropdown(wrapper)
    expect(dropdown).toBeDefined()
    const commands = ((dropdown!.props('items') as Array<{ command?: string }>) ?? []).map((item) => item.command)
    expect(commands, '批量归档入口保留').toContain('batchArchive')
    expect(commands, '归档全部会话入口已移除').not.toContain('archiveSessions')
  })

  it('勾选 → 确认 → 批量归档；Esc 退出选择态', async () => {
    seedTasks([
      { id: 'a', title: '会话 A', cwd: 'F:\\proj1', modified: 300 },
      { id: 'b', title: '会话 B', cwd: 'F:\\proj1', modified: 200 },
      { id: 'c', title: '会话 C', cwd: 'F:\\proj2', modified: 100 },
    ])
    const projectsStore = useOmpProjectsStore()
    const { wrapper } = await mountSidebar()

    // 右键菜单命令「批量归档会话」（模拟 MyDropdown 的 command 事件）
    const dropdown = findProjectDropdown(wrapper)
    expect(dropdown).toBeDefined()
    dropdown!.vm.$emit('command', { command: 'batchArchive', label: '批量归档会话…' })
    await flushPromises()

    // 选择态：操作条出现，proj1 的两行带选框（proj2 不带）
    expect(wrapper.find('.wb-batch').exists()).toBe(true)
    expect(wrapper.findAll('.wb-task-check')).toHaveLength(2)

    /**
     * 自适应结构：侧栏固定 210px，「取消 + 归档所选」两个中文按钮加计数放不进一行。
     * 回归现场：操作条原先是单行 flex + 一个 flex:1 占位，「归档所选」被顶出右边框。
     * 现在两个按钮包在 .wb-batch-actions 里（靠右、不收缩），容器允许换行。
     */
    const batchBar = wrapper.find('.wb-batch')
    expect(batchBar.find('.wb-batch-actions').exists()).toBe(true)
    expect(batchBar.find('.wb-batch-flex').exists()).toBe(false)
    // 动作组必须包住「取消 / 归档所选」两个按钮，换行时整组一起落行
    const batchButtons = batchBar.findAll('.wb-batch-actions button')
    expect(batchButtons).toHaveLength(2)
    expect(batchButtons[0].text()).toBe('取消')
    expect(batchButtons[1].text()).toContain('归档所选')

    // 点行 = 勾选（不再打开会话），计数联动
    await wrapper.findAll('.wb-task')[0].trigger('click')
    await flushPromises()
    expect(wrapper.find('.wb-batch-count').text()).toContain('1')
    await wrapper.findAll('.wb-task')[1].trigger('click')
    await flushPromises()
    expect(wrapper.find('.wb-batch-count').text()).toContain('2')

    // 确认：两个会话进回收站，proj2 不受影响，选择态退出
    const confirmButton = wrapper.findAll('.wb-batch button').at(-1)
    expect(confirmButton!.text()).toContain('归档所选')
    await confirmButton!.trigger('click')
    await flushPromises()

    expect(projectsStore.isSessionArchived('a')).toBe(true)
    expect(projectsStore.isSessionArchived('b')).toBe(true)
    expect(projectsStore.isSessionArchived('c')).toBe(false)
    expect(wrapper.find('.wb-batch').exists()).toBe(false)
    wrapper.unmount()
  })

  it('时间视图复用同一选择态：置顶操作条与项目视图同构', async () => {
    seedTasks([
      { id: 'a', title: '会话 A', cwd: 'F:\\proj1', modified: 300 },
      { id: 'b', title: '会话 B', cwd: 'F:\\proj1', modified: 200 },
    ])
    const projectsStore = useOmpProjectsStore()
    const { wrapper } = await mountSidebar()

    // 选择态从项目视图进入，切到时间视图后由置顶的第二处操作条接管（两处模板必须同步改）
    findProjectDropdown(wrapper)!.vm.$emit('command', { command: 'batchArchive', label: '批量归档会话…' })
    await flushPromises()
    projectsStore.setSidebarView('time')
    await flushPromises()

    const batchBar = wrapper.find('.wb-batch--timeline')
    expect(batchBar.exists()).toBe(true)
    expect(batchBar.find('.wb-batch-actions').exists()).toBe(true)
    expect(batchBar.find('.wb-batch-flex').exists()).toBe(false)
    const batchButtons = batchBar.findAll('.wb-batch-actions button')
    expect(batchButtons).toHaveLength(2)
    expect(batchButtons[0].text()).toBe('取消')
    expect(batchButtons[1].text()).toContain('归档所选')
  })

  it('Esc 退出选择态且不归档任何会话', async () => {
    seedTasks([{ id: 'a', title: '会话 A', cwd: 'F:\\proj1', modified: 300 }])
    const projectsStore = useOmpProjectsStore()
    const { wrapper } = await mountSidebar()

    findProjectDropdown(wrapper)!.vm.$emit('command', { command: 'batchArchive', label: '批量归档会话…' })
    await flushPromises()
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
    await flushPromises()

    expect(wrapper.find('.wb-batch').exists()).toBe(false)
    expect(projectsStore.isSessionArchived('a')).toBe(false)
    wrapper.unmount()
  })
})

describe('批量归档：运行中的会话不可选', () => {
  function enterBatch(wrapper: VueWrapper) {
    wrapper
      .findAllComponents({ name: 'MyDropdown' })
      .find((dropdown) =>
        ((dropdown.props('items') as Array<{ command?: string }>) ?? []).some((item) => item.command === 'batchArchive'),
      )!
      .vm.$emit('command', { command: 'batchArchive', label: '批量归档会话…' })
    return flushPromises()
  }

  it('点运行中的会话勾不上；非运行中的照常勾选', async () => {
    seedTasks([
      { id: 'busy', title: '运行中', cwd: 'F:\\proj1', modified: 300 },
      { id: 'idle', title: '空闲', cwd: 'F:\\proj1', modified: 200 },
    ])
    vi.spyOn(sessionRegistry, 'isTaskBusy').mockImplementation((id: string) => id === 'busy')
    const { wrapper } = await mountSidebar()
    await enterBatch(wrapper)

    // 运行中的那行点不动
    await wrapper.findAll('.wb-task')[0].trigger('click')
    await flushPromises()
    expect(wrapper.find('.wb-batch-count').text()).toContain('0')

    // 空闲的照常勾上
    await wrapper.findAll('.wb-task')[1].trigger('click')
    await flushPromises()
    expect(wrapper.find('.wb-batch-count').text()).toContain('1')
    wrapper.unmount()
  })

  it('全选只选非运行中的会话，并明示被排除的数量', async () => {
    seedTasks([
      { id: 'busy1', title: '运行中 1', cwd: 'F:\\proj1', modified: 300 },
      { id: 'busy2', title: '运行中 2', cwd: 'F:\\proj1', modified: 250 },
      { id: 'idle', title: '空闲', cwd: 'F:\\proj1', modified: 200 },
    ])
    vi.spyOn(sessionRegistry, 'isTaskBusy').mockImplementation((id: string) => id.startsWith('busy'))
    const { wrapper } = await mountSidebar()
    await enterBatch(wrapper)

    // 分母是「可选数」：3 条里只有 1 条能选
    expect(wrapper.find('.wb-batch-count').text()).toContain('0 / 1')
    expect(wrapper.find('.wb-batch-running').text()).toContain('2')

    await wrapper.find('.wb-batch .my-checkbox').trigger('click')
    await flushPromises()
    expect(wrapper.find('.wb-batch-count').text()).toContain('1 / 1')
    wrapper.unmount()
  })

  it('全部会话都在运行时不给出可勾选项', async () => {
    seedTasks([
      { id: 'busy1', title: '运行中 1', cwd: 'F:\\proj1', modified: 300 },
      { id: 'busy2', title: '运行中 2', cwd: 'F:\\proj1', modified: 200 },
    ])
    vi.spyOn(sessionRegistry, 'isTaskBusy').mockReturnValue(true)
    const projectsStore = useOmpProjectsStore()
    const { wrapper } = await mountSidebar()
    await enterBatch(wrapper)

    expect(wrapper.find('.wb-batch-count').text()).toContain('0 / 0')
    const confirmButton = wrapper.findAll('.wb-batch button').at(-1)
    await confirmButton!.trigger('click')
    await flushPromises()

    expect(confirmDialogMock).not.toHaveBeenCalled()
    expect(projectsStore.isSessionArchived('busy1')).toBe(false)
    expect(projectsStore.isSessionArchived('busy2')).toBe(false)
    wrapper.unmount()
  })
})

describe('定位当前会话', () => {
  /**
   * 真实故障现场：项目下有几十个会话，分组默认只铺前 6 条（GROUP_PREVIEW），
   * 当前会话排在后面时「定位」必须做三件事——切回按项目、展开分组、展开「显示更多」，
   * 最后滚到那一行。只做前两件（或展开后没等一帧）在界面上的表现就是「点了没反应」。
   */
  it('会话被折叠在「显示更多」之后：定位要展开并滚动到该行', async () => {
    seedTasks(
      Array.from({ length: 30 }, (_, index) => ({
        id: `s${index}`,
        title: `会话 ${index}`,
        cwd: 'F:\\proj1',
        modified: 1000 - index,
      })),
    )
    const { wrapper, router } = await mountSidebar()
    await router.push({ path: '/workbench', query: { task: 's27', cwd: 'F:\\proj1' } })
    await flushPromises()

    // happy-dom 不实现布局，scrollIntoView 也不存在：记录调用目标
    const scrolled: string[] = []
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
      value: function (this: HTMLElement) {
        scrolled.push(this.id)
      },
      configurable: true,
      writable: true,
    })

    // 折叠前：第 27 条不在 DOM 里
    expect(wrapper.find('#wb-task-s27').exists()).toBe(false)

    const locate = wrapper
      .findAll('.wb-view .wb-tool-btn')
      .find((node) => node.attributes('aria-label') === '定位当前会话')
    expect(locate).toBeDefined()
    await locate!.trigger('click')
    // 定位是**异步**的：展开「显示更多」后要等 DOM 出现那一行，再等下一帧
    // 才有 scrollIntoView 的调用机会（见 WorkbenchSidebar 的 revealTaskRow：
    // 展开后 DOM 要等下一帧才出现，早一帧查元素会静默拿到 null）。
    // 轮询到条件成立而不是等固定时长：这条链路的帧数不固定。
    await vi.waitFor(
      () => {
        expect(wrapper.find('#wb-task-s27').exists()).toBe(true)
        expect(scrolled).toContain('wb-task-s27')
      },
      { timeout: 5000, interval: 20 },
    )

    wrapper.unmount()
    // 30 行实测约 17s（happy-dom 里每行挂 ElementPlus 下拉），默认 15s 必红
  }, 40000)

  it('时间视图下定位：不切换视图，展开「显示更多」后滚动', async () => {
    seedTasks(
      Array.from({ length: 20 }, (_, index) => ({
        id: `t${index}`,
        title: `会话 ${index}`,
        cwd: 'F:\\proj1',
        modified: 1000 - index,
      })),
    )
    const { wrapper, router } = await mountSidebar()
    await router.push({ path: '/workbench', query: { task: 't15' } })
    await flushPromises()
    useOmpProjectsStore().setSidebarView('time')
    await flushPromises()

    const scrolled: string[] = []
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
      value: function (this: HTMLElement) {
        scrolled.push(this.id)
      },
      configurable: true,
      writable: true,
    })

    // 时间视图同样只铺前 6 条：第 15 条要等「显示更多」才出现
    expect(wrapper.findAll('.wb-timeline .wb-task')).toHaveLength(6)

    const locate = wrapper
      .findAll('.wb-view .wb-tool-btn')
      .find((node) => node.attributes('aria-label') === '定位当前会话')
    await locate!.trigger('click')
    await flushPromises()

    // 视图不动：为了找一行把整个侧栏重排是更大的干扰
    expect(useOmpProjectsStore().sidebarView).toBe('time')
    expect(wrapper.findAll('.wb-timeline .wb-task')).toHaveLength(20)
    expect(scrolled).toContain('wb-task-t15')
    wrapper.unmount()
    // 20 行在 happy-dom 里挂载 ElementPlus 下拉的实测成本约 12s（1 行用例约 1s，
    // 线性增长）。默认 15s 只剩 3s 余量，机器稍慢就会红——这条本身断言的是
    // 「展开后滚到目标行」，不是性能，给它确定的预算。
  }, 30000)

  it('折叠的项目分组：定位要展开它再滚动', async () => {
    seedTasks([{ id: 'a', title: '会话 A', cwd: 'F:\\proj1', modified: 300 }])
    const { wrapper, router } = await mountSidebar()
    await router.push({ path: '/workbench', query: { task: 'a' } })
    await flushPromises()
    const projectsStore = useOmpProjectsStore()
    projectsStore.toggleGroupCollapsed('F:\\proj1')
    await flushPromises()
    expect(wrapper.find('#wb-task-a').exists()).toBe(false)

    const scrolled: string[] = []
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
      value: function (this: HTMLElement) {
        scrolled.push(this.id)
      },
      configurable: true,
      writable: true,
    })

    const locate = wrapper
      .findAll('.wb-view .wb-tool-btn')
      .find((node) => node.attributes('aria-label') === '定位当前会话')
    await locate!.trigger('click')
    await flushPromises()

    expect(projectsStore.isGroupCollapsed('F:\\proj1')).toBe(false)
    expect(scrolled).toContain('wb-task-a')
    wrapper.unmount()
  })
})

describe('侧栏项目分组批量折叠', () => {
  /**
   * 批量折叠按钮：按 aria-label 定位而非位置——同一行左侧还有刷新按钮，
   * 取第一个 `.wb-tool-btn` 会拿到刷新。视图切换/空列表下按钮不存在时返回 undefined。
   */
  function foldAllButton(wrapper: VueWrapper) {
    return wrapper
      .findAll('.wb-view .wb-tool-btn')
      .find((node) => ['全部收起', '全部展开'].includes(node.attributes('aria-label') ?? ''))
  }

  function sessionRows(wrapper: VueWrapper) {
    return wrapper.findAll('.wb-group-panel .wb-task')
  }

  it('一键收起全部项目分组，再按一次全部展开', async () => {
    seedTasks([
      { id: 'a', title: '会话 A', cwd: 'F:\\proj1', modified: 300 },
      { id: 'b', title: '会话 B', cwd: 'F:\\proj2', modified: 200 },
      { id: 'c', title: '会话 C', cwd: 'F:\\proj3', modified: 100 },
    ])
    const { wrapper } = await mountSidebar()
    const projectsStore = useOmpProjectsStore()

    expect(sessionRows(wrapper)).toHaveLength(3)
    const button = foldAllButton(wrapper)
    expect(button?.attributes('aria-label')).toBe('全部收起')

    await button!.trigger('click')
    await flushPromises()

    // 三个分组头都还在，会话行全部收进折叠态
    expect(wrapper.findAll('.wb-group-title')).toHaveLength(3)
    expect(sessionRows(wrapper)).toHaveLength(0)
    expect(projectsStore.isGroupCollapsed('F:\\proj1')).toBe(true)
    expect(projectsStore.isGroupCollapsed('F:\\proj2')).toBe(true)
    expect(projectsStore.isGroupCollapsed('F:\\proj3')).toBe(true)

    // 同一枚按钮自切换成「全部展开」
    expect(foldAllButton(wrapper)?.attributes('aria-label')).toBe('全部展开')
    await foldAllButton(wrapper)!.trigger('click')
    await flushPromises()

    expect(sessionRows(wrapper)).toHaveLength(3)
    expect(projectsStore.isGroupCollapsed('F:\\proj1')).toBe(false)
    wrapper.unmount()
  })

  it('部分收起时按钮仍显示「全部收起」，一次补齐所有分组', async () => {
    seedTasks([
      { id: 'a', title: '会话 A', cwd: 'F:\\proj1', modified: 300 },
      { id: 'b', title: '会话 B', cwd: 'F:\\proj2', modified: 200 },
    ])
    const projectsStore = useOmpProjectsStore()
    // 用户只手动折了 proj1
    projectsStore.toggleGroupCollapsed('F:\\proj1')
    const { wrapper } = await mountSidebar()

    expect(sessionRows(wrapper)).toHaveLength(1)
    expect(foldAllButton(wrapper)?.attributes('aria-label')).toBe('全部收起')

    await foldAllButton(wrapper)!.trigger('click')
    await flushPromises()

    expect(sessionRows(wrapper)).toHaveLength(0)
    wrapper.unmount()
  })

  it('单组折叠不影响按钮语义：全折后按钮变「全部展开」', async () => {
    seedTasks([{ id: 'a', title: '会话 A', cwd: 'F:\\proj1', modified: 300 }])
    const projectsStore = useOmpProjectsStore()
    const { wrapper } = await mountSidebar()

    await wrapper.find('.wb-group-title').trigger('click')
    await flushPromises()

    expect(sessionRows(wrapper)).toHaveLength(0)
    expect(foldAllButton(wrapper)?.attributes('aria-label')).toBe('全部展开')
    wrapper.unmount()
  })

  it('按时间视图没有分组可折，按钮不出现', async () => {
    seedTasks([
      { id: 'a', title: '会话 A', cwd: 'F:\\proj1', modified: 300 },
      { id: 'b', title: '会话 B', cwd: 'F:\\proj2', modified: 200 },
    ])
    const projectsStore = useOmpProjectsStore()
    const { wrapper } = await mountSidebar()

    expect(foldAllButton(wrapper)).toBeDefined()

    projectsStore.setSidebarView('time')
    await flushPromises()

    expect(foldAllButton(wrapper)).toBeUndefined()
    wrapper.unmount()
  })

  it('没有项目时不出现按钮（空列表的 every() 恒真会把状态说反）', async () => {
    seedTasks([])
    const { wrapper } = await mountSidebar()

    expect(foldAllButton(wrapper)).toBeUndefined()
    wrapper.unmount()
  })

  it('批量折叠后切到按时间，会话仍完整列出（折叠不参与时间视图派生）', async () => {
    seedTasks([
      { id: 'a', title: '会话 A', cwd: 'F:\\proj1', modified: 300 },
      { id: 'b', title: '会话 B', cwd: 'F:\\proj2', modified: 200 },
    ])
    const projectsStore = useOmpProjectsStore()
    const { wrapper } = await mountSidebar()

    await foldAllButton(wrapper)!.trigger('click')
    await flushPromises()
    projectsStore.setSidebarView('time')
    await flushPromises()

    expect(wrapper.findAll('.wb-timeline .wb-task')).toHaveLength(2)
    wrapper.unmount()
  })
})

describe('会话右键「保活」', () => {
  /** 找到某个会话行的下拉（按 items 里的 command 定位） */
  function findSessionDropdown(wrapper: VueWrapper, command: string) {
    return wrapper
      .findAllComponents({ name: 'MyDropdown' })
      .find((candidate) =>
        ((candidate.props('items') as Array<{ command?: string }>) ?? []).some((item) => item.command === command),
      )
  }

  it('进程没在跑时不给「保活」（没进程可保护）', async () => {
    seedTasks([{ id: 'a', title: '会话 A', cwd: 'F:\\proj1', modified: 300 }])
    vi.spyOn(sessionRegistry, 'isTaskAlive').mockReturnValue(false)
    const { wrapper } = await mountSidebar()

    expect(findSessionDropdown(wrapper, 'keepAlive')).toBeUndefined()
    wrapper.unmount()
  })

  it('进程在跑时给「保活」，点完变「取消保活」且状态点变空心环', async () => {
    seedTasks([{ id: 'a', title: '会话 A', cwd: 'F:\\proj1', modified: 300 }])
    vi.spyOn(sessionRegistry, 'isTaskAlive').mockReturnValue(true)
    vi.spyOn(sessionRegistry, 'visibleRunState').mockReturnValue('running')
    const { wrapper } = await mountSidebar()

    const dropdown = findSessionDropdown(wrapper, 'keepAlive')
    expect(dropdown).toBeDefined()
    const label = (dropdown!.props('items') as Array<{ command?: string; label?: string }>).find(
      (item) => item.command === 'keepAlive',
    )?.label
    expect(label).toBe('保活（不被自动回收）')

    // 状态点初始是实心（没保活）
    expect(wrapper.find('.wb-status').classes()).not.toContain('is-keep-alive')

    dropdown!.vm.$emit('command', { command: 'keepAlive', label: '保活（不被自动回收）' })
    await flushPromises()

    expect(sessionRegistry.isSessionKeepAlive('a')).toBe(true)
    // 菜单项与状态点都跟着变
    const after = findSessionDropdown(wrapper, 'keepAlive')!
    const afterLabel = (after.props('items') as Array<{ command?: string; label?: string }>).find(
      (item) => item.command === 'keepAlive',
    )?.label
    expect(afterLabel).toBe('取消保活')
    expect(wrapper.find('.wb-status').classes()).toContain('is-keep-alive')
    wrapper.unmount()
  })
})
