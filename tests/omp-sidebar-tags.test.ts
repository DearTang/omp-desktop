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
import { i18n } from '@/languages'
import { setupMyUII18n } from 'myui'
import WorkbenchSidebar from '@/layouts/WorkbenchSidebar.vue'
import { useOmpProjectsStore } from '@/stores/modules/omp-projects'
import { useOmpTasksStore } from '@/stores/modules/omp-tasks'
import { buildTagGroups, UNTAGGED_KEY } from '@/services/omp/sidebar-order'
import { resetRunLogForTest } from '@/services/omp/session-run-log'

enableAutoUnmount(afterEach)
afterEach(() => vi.restoreAllMocks())

vi.mock('@/api/omp/bridge', async () => {
  const mock = await import('@/api/omp/mock')
  return {
    isTauriRuntime: () => true,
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
