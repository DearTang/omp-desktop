/**
 * 项目标签三块逻辑：
 * 1. 纯函数 buildTagGroups：标签做顶层、项目做第二层（多标签重复出现 / 未标签沉底 / 两级持久化顺序）；
 * 2. store：setProjectTags 的 trim 去重与空删键、allTags 并集；
 * 3. 侧栏组件：按标签视图渲染层级、项目视图标签行与编辑弹窗入口。
 *
 * 挂载方式与 omp-sidebar.test.ts 同一套（router / pinia / MyUI / mock 桥接）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createMemoryHistory, createRouter } from 'vue-router'
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import ElementPlus from 'element-plus'
import { createPinia, setActivePinia, type Pinia } from 'pinia'
import { reactive } from 'vue'
import type { Router } from 'vue-router'
import { i18n } from '@/languages'
import { setupMyUII18n } from 'myui'
import WorkbenchSidebar from '@/layouts/WorkbenchSidebar.vue'
import { useOmpProjectsStore } from '@/stores/modules/omp-projects'
import { useOmpTasksStore } from '@/stores/modules/omp-tasks'
import { buildTagGroups, UNTAGGED_KEY } from '@/services/omp/sidebar-order'
import { resetRunLogForTest } from '@/services/omp/session-run-log'
import { bindTaskSession, disposeAllSessions, registerSession } from '@/services/omp/session-registry'
import { createTranscriptState } from '@/services/omp/transcript'
import type { OmpSession } from '@/services/omp/rpc-client'

enableAutoUnmount(afterEach)
afterEach(() => {
  disposeAllSessions()
  vi.restoreAllMocks()
})

vi.mock('@/api/omp/bridge', async () => {
  const mock = await import('@/api/omp/mock')
  return {
    isTauriRuntime: () => true,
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

setupMyUII18n(i18n)

const emptyView = { render: () => null }

let pinia: Pinia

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
  })
  await flushPromises()
  return wrapper
}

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

/** 造一个「活着且在跑」的会话替身（streaming 置位 → taskRunState 为 running） */
function fakeRunningSession(tabId: string): OmpSession {
  const state = reactive(createTranscriptState())
  state.status.streaming = true
  let disposed = false
  const session = {
    tabId,
    state,
    get isDisposed() {
      return disposed
    },
    onRuntimeRelease: undefined as ((reason: string) => void) | undefined,
    dispose: () => {
      disposed = true
    },
  } as unknown as OmpSession
  return session
}

/** 把在跑的会话挂到任务上：isTaskAlive / visibleRunState 都按 taskId → tabId 绑定取会话 */
function bindRunningTask(taskId: string): void {
  const tabId = `tab-${taskId}`
  registerSession(fakeRunningSession(tabId))
  bindTaskSession(taskId, tabId)
}

beforeEach(() => {
  pinia = createPinia()
  setActivePinia(pinia)
  resetRunLogForTest()
})

describe('buildTagGroups：标签 → 项目两级分组', () => {
  interface Group {
    cwd: string
    tags?: string[]
  }

  it('多标签项目在多个标签组下重复出现，无标签项目归未标签组且沉底', () => {
    const groups: Group[] = [
      { cwd: 'a', tags: ['工作', '紧急'] },
      { cwd: 'b', tags: ['工作'] },
      { cwd: 'c' },
    ]
    const result = buildTagGroups(groups, [], {})
    // 默认按名称排：工作 → 紧急 → 未标签（沉底）
    expect(result.map((group) => group.tag)).toEqual(['工作', '紧急', UNTAGGED_KEY])
    const work = result[0]!
    expect(work.projects.map((item) => item.cwd)).toEqual(['a', 'b'])
    expect(result[1]!.projects.map((item) => item.cwd)).toEqual(['a'])
    expect(result[2]!.projects.map((item) => item.cwd)).toEqual(['c'])
  })

  it('tagOrder 有记录时按记录排，未提及的标签按名称序追加', () => {
    const groups: Group[] = [
      { cwd: 'a', tags: ['b'] },
      { cwd: 'b', tags: ['a'] },
      { cwd: 'c', tags: ['c'] },
    ]
    const result = buildTagGroups(groups, ['c', 'b'], {})
    // b 在 tagOrder 里排第二；a 未提及按名称追加在末尾
    expect(result.map((group) => group.tag)).toEqual(['c', 'b', 'a'])
  })

  it('同一项目在不同标签下的顺序独立记忆（tagProjectOrder）', () => {
    const groups: Group[] = [
      { cwd: 'a', tags: ['t1', 't2'] },
      { cwd: 'b', tags: ['t1', 't2'] },
    ]
    const result = buildTagGroups(groups, [], { t2: ['b', 'a'] })
    expect(result[0]!.projects.map((item) => item.cwd)).toEqual(['a', 'b'])
    expect(result[1]!.projects.map((item) => item.cwd)).toEqual(['b', 'a'])
  })

  it('记录之后才加入该标签的项目置顶，既有记忆顺序不变', () => {
    const groups: Group[] = [
      { cwd: 'new', tags: ['t'] },
      { cwd: 'a', tags: ['t'] },
      { cwd: 'b', tags: ['t'] },
    ]
    const result = buildTagGroups(groups, [], { t: ['b', 'a'] })
    expect(result[0]!.projects.map((item) => item.cwd)).toEqual(['new', 'b', 'a'])
  })
})

describe('store：项目标签读写', () => {
  it('setProjectTags 做 trim / 去重保序，空数组删键', () => {
    const store = useOmpProjectsStore()
    store.setProjectTags('F:\\x', [' 工作 ', '工作', '', '紧急'])
    expect(store.projectTagsOf('F:\\x')).toEqual(['工作', '紧急'])

    store.setProjectTags('F:\\x', [])
    expect(store.projectTagsOf('F:\\x')).toEqual([])
    expect(store.projects['F:\\x']!.tags).toBeUndefined()
  })

  it('allTags 是各项目标签的并集且按名称排序', () => {
    const store = useOmpProjectsStore()
    store.setProjectTags('F:\\a', ['zeta', 'alpha'])
    store.setProjectTags('F:\\b', ['mid'])
    expect(store.allTags).toEqual(['alpha', 'mid', 'zeta'])

    // 最后一个项目移除后标签自然消失（无全局注册表）
    store.setProjectTags('F:\\a', [])
    store.setProjectTags('F:\\b', [])
    expect(store.allTags).toEqual([])
  })
})

describe('侧栏：按标签视图与标签行', () => {
  it('tag 视图渲染两级结构，未标签组用本地化文案', async () => {
    seedTasks([
      { id: 'a', title: '会话 A', cwd: 'F:\\projA', modified: 300 },
      { id: 'b', title: '会话 B', cwd: 'F:\\projB', modified: 200 },
    ])
    const wrapper = await mountSidebar()
    const projectsStore = useOmpProjectsStore()
    projectsStore.setProjectTags('F:\\projA', ['工作'])
    projectsStore.setSidebarView('tag')
    await flushPromises()

    const heads = wrapper.findAll('.wb-tag-title .wb-tag-name')
    expect(heads.map((node) => node.text())).toEqual(['工作', '未打标签'])
    // 标签组下是项目子头（第二层），每个项目子头下是会话行
    expect(wrapper.findAll('.wb-tag-project-head')).toHaveLength(2)
    expect(wrapper.findAll('.wb-tagview .wb-task')).toHaveLength(2)
    wrapper.unmount()
  })

  it('项目子头点击折叠该项目下的会话，与按项目视图共用折叠状态', async () => {
    seedTasks([
      { id: 'a1', title: '会话 A1', cwd: 'F:\\projA', modified: 400 },
      { id: 'a2', title: '会话 A2', cwd: 'F:\\projA', modified: 300 },
      { id: 'b1', title: '会话 B1', cwd: 'F:\\projB', modified: 200 },
    ])
    const wrapper = await mountSidebar()
    const projectsStore = useOmpProjectsStore()
    projectsStore.setProjectTags('F:\\projA', ['工作'])
    projectsStore.setProjectTags('F:\\projB', ['工作'])
    projectsStore.setSidebarView('tag')
    await flushPromises()

    expect(wrapper.findAll('.wb-tag-project-body .wb-task')).toHaveLength(3)
    await wrapper.findAll('.wb-tag-project-title')[0]!.trigger('click')
    await flushPromises()
    // 只有第一个项目（A）的行消失，B 不受影响
    expect(wrapper.findAll('.wb-tag-project-body .wb-task')).toHaveLength(1)
    expect(projectsStore.isGroupCollapsed('F:\\projA')).toBe(true)

    await wrapper.findAll('.wb-tag-project-title')[0]!.trigger('click')
    await flushPromises()
    expect(wrapper.findAll('.wb-tag-project-body .wb-task')).toHaveLength(3)
    wrapper.unmount()
  })

  it('按标签视图的工具行「全部收起」折叠所有标签组，再点恢复', async () => {
    seedTasks([
      { id: 'a1', title: '会话 A1', cwd: 'F:\\projA', modified: 400 },
      { id: 'b1', title: '会话 B1', cwd: 'F:\\projB', modified: 200 },
    ])
    const wrapper = await mountSidebar()
    const projectsStore = useOmpProjectsStore()
    projectsStore.setProjectTags('F:\\projA', ['工作'])
    projectsStore.setProjectTags('F:\\projB', ['紧急'])
    projectsStore.setSidebarView('tag')
    await flushPromises()

    const foldAll = () =>
      wrapper
        .findAll('.wb-view .wb-tool-btn')
        .find((node) => ['全部收起', '全部展开'].includes(node.attributes('aria-label') ?? ''))
    expect(foldAll()?.attributes('aria-label')).toBe('全部收起')

    await foldAll()!.trigger('click')
    await flushPromises()
    expect(projectsStore.isTagCollapsed('工作')).toBe(true)
    expect(projectsStore.isTagCollapsed('紧急')).toBe(true)
    expect(wrapper.findAll('.wb-tagview .wb-task')).toHaveLength(0)

    await foldAll()!.trigger('click')
    await flushPromises()
    expect(wrapper.findAll('.wb-tagview .wb-task')).toHaveLength(2)
    wrapper.unmount()
  })

  it('项目视图分组头下渲染标签行，组头铅笔打开标签弹窗', async () => {
    seedTasks([{ id: 'a', title: '会话 A', cwd: 'F:\\projA', modified: 300 }])
    const wrapper = await mountSidebar()
    const projectsStore = useOmpProjectsStore()
    projectsStore.setProjectTags('F:\\projA', ['工作'])
    await flushPromises()

    // 无标签项目不渲染标签行（不留空行占高度）
    projectsStore.setProjectTags('F:\\projA', [])
    await flushPromises()
    expect(wrapper.find('.wb-group-tags').exists()).toBe(false)

    projectsStore.setProjectTags('F:\\projA', ['工作'])
    await flushPromises()
    const row = wrapper.find('.wb-group-tags')
    expect(row.exists()).toBe(true)
    expect(row.text()).toContain('工作')
    // 编辑入口在组头里，与 + 号同排，不在标签行内
    expect(row.find('.wb-group-tags-edit').exists()).toBe(false)
    expect(wrapper.find('.wb-group-head .wb-group-tags-edit').exists()).toBe(true)

    await wrapper.find('.wb-group-tags-edit').trigger('click')
    await flushPromises()
    // 弹窗按 v-if 挂载；标题走 i18n
    const dialog = document.querySelector('.el-dialog')
    expect(dialog?.textContent).toContain('项目标签')
    wrapper.unmount()
  })

  it('标签弹窗载入项目已有标签，直接保存不丢标签', async () => {
    seedTasks([{ id: 'a', title: '会话 A', cwd: 'F:\\projA', modified: 300 }])
    const wrapper = await mountSidebar()
    const projectsStore = useOmpProjectsStore()
    projectsStore.setProjectTags('F:\\projA', ['个人项目', 'OMP'])
    await flushPromises()

    await wrapper.find('.wb-group-head .wb-group-tags-edit').trigger('click')
    await flushPromises()

    // 已选区必须带上项目原有标签：弹窗是 v-if 挂载，创建时 modelValue 已是 true，
    // watcher 不加 immediate 就收不到那次变化，已选区恒为空、保存即覆盖原标签。
    const selected = document.querySelector('.pt-section .pt-tags')
    expect(selected?.textContent).toContain('个人项目')
    expect(selected?.textContent).toContain('OMP')
    // 已选的两个标签不应再出现在候选区
    const candidates = [...document.querySelectorAll('.pt-candidate')].map((node) => node.textContent ?? '')
    expect(candidates.join('|')).not.toContain('个人项目')

    const saveButton = [...document.querySelectorAll('.el-dialog button')].find(
      (node) => node.textContent?.trim() === '保存',
    )
    saveButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushPromises()
    expect(projectsStore.projectTagsOf('F:\\projA')).toEqual(['个人项目', 'OMP'])
    wrapper.unmount()
  })
})

describe('侧栏：标签视图的项目层与项目视图一致', () => {
  it('项目子头带三档状态计数、标签编辑与新建会话入口（与项目视图组头同款）', async () => {
    seedTasks([
      { id: 'a', title: '会话 A', cwd: 'F:\\projA', modified: 300 },
      { id: 'b', title: '会话 B', cwd: 'F:\\projB', modified: 200 },
    ])
    // 一条在跑的会话：running 档才有数可显
    bindRunningTask('a')
    const wrapper = await mountSidebar()
    const projectsStore = useOmpProjectsStore()
    projectsStore.setProjectTags('F:\\projA', ['工作'])
    projectsStore.setSidebarView('tag')
    await flushPromises()

    const head = wrapper.findAll('.wb-tag-project-head')[0]!
    // 三档状态计数（与项目头徽标同源：running 档有数才渲染）
    expect(head.find('.wb-group-state.is-running').text()).toContain('1')
    // 会话总数仍在行尾
    expect(head.find('.wb-group-count').text()).toBe('1')
    // 标签编辑 + 新建会话入口都挂在子头上
    expect(head.find('.wb-group-tags-edit').exists()).toBe(true)
    expect(head.find('.wb-group-add').exists()).toBe(true)

    // 铅笔打开的是同一个项目标签弹窗
    await head.find('.wb-group-tags-edit').trigger('click')
    await flushPromises()
    expect(document.querySelector('.el-dialog')?.textContent).toContain('项目标签')
    wrapper.unmount()
  })

  it('项目子头 + 号走「新建任务」同一条路（带 cwd 的欢迎态）', async () => {
    seedTasks([{ id: 'a', title: '会话 A', cwd: 'F:\\projA', modified: 300 }])
    const wrapper = await mountSidebar()
    const projectsStore = useOmpProjectsStore()
    projectsStore.setProjectTags('F:\\projA', ['工作'])
    projectsStore.setSidebarView('tag')
    await flushPromises()

    const router = wrapper.vm.$router as Router
    const pushSpy = vi.spyOn(router, 'push')
    await wrapper.find('.wb-tag-project-head .wb-group-add').trigger('click')
    await flushPromises()

    expect(pushSpy).toHaveBeenCalledWith(
      expect.objectContaining({ query: expect.objectContaining({ task: 'new', cwd: 'F:\\projA' }) }),
    )
    wrapper.unmount()
  })

  it('会话默认收起为预览条数；「显示更多」是视图内临时态，切视图不带走', async () => {
    seedTasks(
      Array.from({ length: 12 }, (_, index) => ({
        id: `s${index}`,
        title: `会话 ${index}`,
        cwd: 'F:\\projA',
        modified: 1000 - index,
      })),
    )
    const wrapper = await mountSidebar()
    const projectsStore = useOmpProjectsStore()
    projectsStore.setProjectTags('F:\\projA', ['工作'])
    projectsStore.setSidebarView('tag')
    await flushPromises()

    // 切到标签视图：默认收起（前 6 条 + 显示更多），与项目视图同语义
    const rows = () => wrapper.findAll('.wb-tag-project-body .wb-task')
    expect(rows()).toHaveLength(6)
    const more = wrapper.find('.wb-tag-project-body .wb-group-more')
    expect(more.text()).toContain('12')

    await more.trigger('click')
    await flushPromises()
    expect(rows()).toHaveLength(12)
    expect(wrapper.find('.wb-tag-project-body .wb-group-more').text()).toContain('收起')

    // 展开态不跨视图：切回项目视图，同项目从预览条数重新开始
    projectsStore.setSidebarView('project')
    await flushPromises()
    expect(wrapper.findAll('.wb-group-panel .wb-task')).toHaveLength(6)
    wrapper.unmount()
  })

  it('批量归档操作条出现在目标项目子头下，不再挂标签视图顶部', async () => {
    seedTasks([
      { id: 'a', title: '会话 A', cwd: 'F:\\projA', modified: 300 },
      { id: 'b', title: '会话 B', cwd: 'F:\\projB', modified: 200 },
    ])
    const wrapper = await mountSidebar()
    const projectsStore = useOmpProjectsStore()
    projectsStore.setProjectTags('F:\\projA', ['工作'])
    projectsStore.setProjectTags('F:\\projB', ['工作'])
    projectsStore.setSidebarView('tag')
    await flushPromises()

    // 从标签视图的项目子头右键菜单进入批量归档（与项目视图同一命令）
    const dropdown = wrapper
      .findAllComponents({ name: 'MyDropdown' })
      .find((item) =>
        ((item.props('items') as Array<{ command?: string }>) ?? []).some(
          (entry) => entry.command === 'batchArchive',
        ),
      )
    expect(dropdown).toBeDefined()
    dropdown!.vm.$emit('command', { command: 'batchArchive', label: '批量归档会话…' })
    await flushPromises()

    // 顶部条不复存在；操作条在目标项目子头下，且只有该项目的行带选框
    expect(wrapper.find('.wb-tagview > .wb-batch').exists()).toBe(false)
    expect(wrapper.find('.wb-tag-project-body .wb-batch').exists()).toBe(true)
    expect(wrapper.findAll('.wb-task-check')).toHaveLength(1)
    wrapper.unmount()
  })
})
