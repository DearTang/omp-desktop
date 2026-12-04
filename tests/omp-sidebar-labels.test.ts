/**
 * 侧栏颜色标注与置顶：
 * 1. 数据层 sidebar-labels：白名单校验、令牌投影；
 * 2. store：读写语义（null 删键）、脏值不渲染、删除会话 / 项目时清残差；
 * 3. 侧栏组件：会话行 has-label 类与 --label-color、项目置顶分段排序、Top 图标。
 *
 * 挂载方式与 omp-sidebar-tags.test.ts 同一套（router / pinia / MyUI / mock 桥接）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createMemoryHistory, createRouter } from 'vue-router'
import { enableAutoUnmount, flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import ElementPlus from 'element-plus'
import { createPinia, setActivePinia, type Pinia } from 'pinia'
import { i18n } from '@/languages'
import { setupMyUII18n } from 'myui'
import type { MyDropdownItem } from '@/components/MyUI'
import type * as MyUIModule from '@/components/MyUI'
import WorkbenchSidebar from '@/layouts/WorkbenchSidebar.vue'
import { useOmpProjectsStore } from '@/stores/modules/omp-projects'
import { useOmpTasksStore } from '@/stores/modules/omp-tasks'
import { LABEL_COLORS, isLabelColor, labelColorVar } from '@/services/omp/sidebar-labels'
import { resetRunLogForTest } from '@/services/omp/session-run-log'
import { disposeAllSessions } from '@/services/omp/session-registry'

enableAutoUnmount(afterEach)
afterEach(() => {
  // 语言是全局单例：有用例会切成 en 验缓存重建，不还原会串到后面的用例
  i18n.global.locale.value = 'zh-CN'
  disposeAllSessions()
  vi.restoreAllMocks()
})

const confirmDialogMock = vi.hoisted(() => vi.fn<(options: unknown) => Promise<boolean>>())

// confirmDialog 是 re-export 的绑定，spyOn 拿不到可替换的槽位，必须整模块 mock；
// 只换弹窗，组件保持真身（挂载整条侧栏需要它们）。
vi.mock('@/components/MyUI', async (importOriginal) => {
  const actual = await importOriginal<typeof MyUIModule>()
  return { ...actual, confirmDialog: (options: unknown) => confirmDialogMock(options) }
})

vi.mock('@/api/omp/bridge', async () => {
  const mock = await import('@/api/omp/mock')
  return {
    isTauriRuntime: () => true,
    canInvokeCommands: () => true,
    getTauriWindowLabel: () => 'main',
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

/**
 * 打开下拉：MyDropdown 的 #item 插槽只在菜单内容挂载后渲染（v1.17 起关闭即卸载内容体），
 * 仅 $emit('visible-change') 不会挂载内容，二级色板因此找不到。走 expose 的 open()。
 */
async function openDropdown(instance: { vm: unknown }): Promise<void> {
  ;(instance.vm as { open?: () => void }).open?.()
  await flushPromises()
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
  // 默认拒绝：多数用例只关心标注本身，不该被置顶联动的确认框拖走状态
  confirmDialogMock.mockReset()
  confirmDialogMock.mockResolvedValue(false)
})

describe('sidebar-labels 数据层', () => {
  it('调色板 8 色固定且顺序确定（菜单与令牌都按它渲染）', () => {
    expect([...LABEL_COLORS]).toEqual(['red', 'orange', 'amber', 'green', 'teal', 'blue', 'violet', 'pink'])
  })

  it('白名单校验：合法 id 通过，其余（含空串 / 大小写变体）一律拒绝', () => {
    expect(isLabelColor('red')).toBe(true)
    expect(isLabelColor('pink')).toBe(true)
    expect(isLabelColor('Red')).toBe(false)
    expect(isLabelColor('')).toBe(false)
    expect(isLabelColor('#ff0000')).toBe(false)
    expect(isLabelColor(undefined)).toBe(false)
    expect(isLabelColor(1)).toBe(false)
  })

  it('令牌投影：色值只经 var(--label-<id>) 取，不落地 hex', () => {
    expect(labelColorVar('violet')).toBe('var(--label-violet)')
    expect(labelColorVar('teal')).toBe('var(--label-teal)')
  })
})

describe('侧栏：标注菜单契约', () => {
  /**
   * 侧栏每行渲染都要构造一次右键菜单。标注菜单现构造在 30 行时会把
   * 「定位当前会话」的渲染预算顶穿（实测 39s → 95s），故按「当前色 + 语言」
   * 缓存（见 WorkbenchSidebar 的 labelMenuCache）。性能结果由
   * tests/omp-sidebar.test.ts 的定位用例守着，这里只验缓存的两个不变量：
   * 换色后色点要跟着走、切语言后文案要跟着走——两者都是缓存键的组成。
   *
   * 8 个色项不在主菜单里：它们会撑爆矮窗口的菜单（用户 2026-11-20 反馈
   * 「菜单过长超出应用界面」），已收进二级色板 SidebarLabelSubmenu，
   * 派发链路由下面的「点色项写 store」用例守着。
   */
  it('标注菜单：换色与切语言后都重新构造（不会停在旧态）', async () => {
    seedTasks([{ id: 'a', title: '会话 A', cwd: 'F:\\proj1', modified: 300 }])
    const wrapper = await mountSidebar()
    const store = useOmpProjectsStore()

    // 会话行的下拉挂在分组面板内（项目菜单在组头，同样含标注一级项）
    const itemsOf = () => {
      const dropdown = wrapper
        .findAllComponents({ name: 'MyDropdown' })
        .find((item) => {
          const items = (item.props('items') as MyDropdownItem[]) ?? []
          return items.some((entry) => entry.command === 'pin') && Boolean(item.element.closest('.wb-group-panel'))
        })
      return (dropdown!.props('items') as MyDropdownItem[]) ?? []
    }

    // 主菜单里只剩一级哨兵项：8 个色名全在二级面板里
    const labelEntries = () => itemsOf().filter((item) => item.command === 'labelGroup')
    expect(labelEntries()).toHaveLength(1)
    expect(labelEntries()[0].label).toBe('颜色标注')
    // 一级项不再挂 Postcard 图标（颜色信息由侧栏行自身承担，见用户 2026-11-20 反馈）
    expect(labelEntries()[0].name).toBeUndefined()

    store.setSessionLabel('a', 'red')
    await flushPromises()
    // 一级项本身仍只有一条：当前色由二级色板的 selected 与色点表达
    expect(labelEntries()).toHaveLength(1)
    // 有标注时才追加「取消颜色标注」（清除入口只在主菜单，二级色板里不再放）
    expect(itemsOf().filter((item) => item.command === 'clearLabel')).toHaveLength(1)
    expect(itemsOf().filter((item) => item.command === 'clearLabel')[0].label).toBe('取消颜色标注')

    // 切语言：label 是文案，缓存键带语言码，必须重建
    const zhLabel = labelEntries()[0].label
    i18n.global.locale.value = 'en'
    await flushPromises()
    expect(labelEntries()[0].label).not.toBe(zhLabel)
    expect(itemsOf().filter((item) => item.command === 'clearLabel')[0].label).toBe('Clear color label')
    wrapper.unmount()
  })

  /**
   * 未标注时不给「取消颜色标注」：没有东西可取消，点了也是空操作。
   * 这条与上面的「有标注才出现」互补，守着条件渲染的两侧。
   */
  it('未标注时主菜单没有取消颜色标注项', async () => {
    seedTasks([{ id: 'a', title: '会话 A', cwd: 'F:\\proj1', modified: 300 }])
    const wrapper = await mountSidebar()
    const store = useOmpProjectsStore()

    const itemsOf = () => {
      const dropdown = wrapper
        .findAllComponents({ name: 'MyDropdown' })
        .find((item) => {
          const items = (item.props('items') as Array<{ command?: unknown }>) ?? []
          return items.some((entry) => entry.command === 'pin') && Boolean(item.element.closest('.wb-group-panel'))
        })
      return (dropdown!.props('items') as Array<{ command?: unknown }>) ?? []
    }
    expect(itemsOf().some((item) => item.command === 'clearLabel')).toBe(false)

    store.setSessionLabel('a', 'blue')
    await flushPromises()
    expect(itemsOf().some((item) => item.command === 'clearLabel')).toBe(true)
    wrapper.unmount()
  })

  /**
   * 主菜单「取消颜色标注」的派发链路：此前二级色板里的清除行走的是
   * SidebarLabelSubmenu 自派发，主菜单侧没有清除入口，这条补上
   * 「点一级菜单项就删键」的覆盖（两个 switch 都要走到）。
   */
  it('主菜单取消颜色标注：会话与项目都写 null（删键）', async () => {
    seedTasks([{ id: 'a', title: '会话 A', cwd: 'F:\\proj1', modified: 300 }])
    const wrapper = await mountSidebar()
    const store = useOmpProjectsStore()
    store.setSessionLabel('a', 'red')
    store.setProjectLabel('F:\\proj1', 'amber')
    await flushPromises()

    // 同上：按菜单内容区分会话行（含 copyId）与项目组头
    const sessionDropdown = wrapper
      .findAllComponents({ name: 'MyDropdown' })
      .find((item) => {
        const items = (item.props('items') as Array<{ command?: unknown }>) ?? []
        return items.some((entry) => entry.command === 'copyId')
      })!
    sessionDropdown.vm.$emit('command', { command: 'clearLabel', label: '取消颜色标注' })
    await flushPromises()
    expect(store.sessionLabelOf('a')).toBeUndefined()

    const projectDropdown = wrapper.findAllComponents({ name: 'MyDropdown' })[0]!
    projectDropdown.vm.$emit('command', { command: 'clearLabel', label: '取消颜色标注' })
    await flushPromises()
    expect(store.projectLabelOf('F:\\proj1')).toBeUndefined()
    wrapper.unmount()
  })

  /**
   * 回归用例：此前「点色项没反应」的根因是主菜单 switch 写 `case 'label'`
   * 而 command 是对象 `{ kind:'label', color }`，永远不相等（派发链路无测试覆盖）。
   * 现在二级色板直接派发，这条守着「点下去真的写进 store」。
   *
   * 二级面板只有 8 个色项（无清除行）：清除入口在主菜单「取消颜色标注」，
   * 由上面的派发用例守着。每行是「色点 + 色名」：色点负责扫视归类，
   * 色名负责确认（只凭颜色分不出相邻的琥珀/橙、青碧/绿）。
   */
  it('二级色板点色项写进 store（此前点任何颜色都不生效）', async () => {
    seedTasks([{ id: 'a', title: '会话 A', cwd: 'F:\\proj1', modified: 300 }])
    const wrapper = await mountSidebar()
    const store = useOmpProjectsStore()

    // 色板只在菜单展开时挂载（30 行各挂一份嵌套下拉会把侧栏渲染顶穿，
    // 见 WorkbenchSidebar 的 openMenuKey）。展开会话行那一份：
    // MyDropdown 根是 Fragment（trigger + Teleport），element 会回落到父容器，
    // 靠 closest('.wb-group-panel') 分不开项目组头与会话行两份。按菜单内容区分：
    // 会话行含 rename/copyId，项目组头含 edit/projectPrompts。
    const sessionDropdown = () =>
      wrapper.findAllComponents({ name: 'MyDropdown' }).find((item) => {
        const items = (item.props('items') as Array<{ command?: unknown }>) ?? []
        return items.some((entry) => entry.command === 'copyId')
      })
    openDropdown(sessionDropdown()!)
    await flushPromises()

    // 会话行那一份（同页面还有项目组头的一份，靠 scope prop 区分：
    // 二级色板 teleport 进 .el-popper 后已离开侧栏 DOM 子树，closest 定位不到）
    const submenu = () => {
      const found = wrapper
        .findAllComponents({ name: 'SidebarLabelSubmenu' })
        .find((item) => item.props('scope') === 'session')
      expect(found, '会话行应挂一份二级色板').toBeDefined()
      return found!
    }

    const subItems = () =>
      (submenu().findComponent({ name: 'MyDropdown' }).props('items') as Array<{
        command: string | { kind: string; color: string | null }
        label: string
        selected?: boolean
        disabled?: boolean
      }>) ?? []

    // 未标注时二级面板只有 8 个色项，清除入口随当前标注出现
    expect(subItems()).toHaveLength(8)
    // 断言 command 载荷而不是文案：语言是全局单例，前一条用例切到 en 后不会自动
    // 还原，文案断言会跟着串。
    const hasColor = (
      command: string | { kind: string; color: string | null },
    ): command is { kind: string; color: string | null } => typeof command !== 'string'
    expect(subItems().map((item) => hasColor(item.command) ? item.command.color : item.command)).toEqual([
      'red',
      'orange',
      'amber',
      'green',
      'teal',
      'blue',
      'violet',
      'pink',
    ])
    expect(subItems().some((item) => hasColor(item.command) && item.command.color === null)).toBe(false)

    // 点「绿色」：经 emit 落到 applyLabel → setSessionLabel
    const green = subItems().find((item) => hasColor(item.command) && item.command.color === 'green')!
    submenu()!.vm.$emit('command', { command: green.command, label: green.label })
    await flushPromises()
    expect(store.sessionLabelOf('a')).toBe('green')
    wrapper.unmount()
  })

  /**
   * 已标注态（勾选 + 末尾「取消颜色标注」）与清除派发单独挂载验证：
   * 选色后菜单会随确认框一起收起，真实用户是再次右键展开，而不是在
   * 已卸载的旧色板实例上继续点。
   */
  it('已标注：色板勾选当前色，取消项删键', async () => {
    seedTasks([{ id: 'a', title: '会话 A', cwd: 'F:\\proj1', modified: 300 }])
    const store = useOmpProjectsStore()
    store.setSessionLabel('a', 'green')
    const wrapper = await mountSidebar()

    const sessionDropdown = wrapper
      .findAllComponents({ name: 'MyDropdown' })
      .find((item) => {
        const items = (item.props('items') as Array<{ command?: unknown }>) ?? []
        return items.some((entry) => entry.command === 'copyId')
      })!
    openDropdown(sessionDropdown)
    await flushPromises()

    const submenu = wrapper
      .findAllComponents({ name: 'SidebarLabelSubmenu' })
      .find((item) => item.props('scope') === 'session')!
    const items = submenu.findComponent({ name: 'MyDropdown' }).props('items') as Array<{
      command: unknown
      label: string
      selected?: boolean
    }>
    const green = items.find((item) => {
      const command = item.command
      return typeof command === 'object' && command !== null && 'color' in command && command.color === 'green'
    })
    expect(green?.selected).toBe(true)
    // 已标注时二级菜单末尾追加取消项，不再只依赖主菜单
    expect(items).toHaveLength(9)
    expect(items[8]).toMatchObject({ command: 'clearLabel', label: '取消颜色标注', divided: true })

    submenu.vm.$emit('command', items[8])
    await flushPromises()
    expect(store.sessionLabelOf('a')).toBeUndefined()
    wrapper.unmount()
  })

  /**
   * 二级色板必须 teleport：它嵌在主菜单的 li 里，而主菜单 popper 内部裹了一层
   * `overflow:auto` 的 el-scrollbar__wrap。不 teleport 时右侧 143px 被这层裁掉，
   * 用户 2026-11-20 反馈「二级在右侧需要滚动才能看到」。myui 的
   * useContainedTeleport 默认把 popper 内的组件判为「不 teleport」，
   * 所以这里显式传 true（myui 允许显式值覆盖，见 popper-container.d.ts）。
   */
  it('二级色板显式 teleported（否则被主菜单的滚动层裁掉右侧）', async () => {
    seedTasks([{ id: 'a', title: '会话 A', cwd: 'F:\\proj1', modified: 300 }])
    const wrapper = await mountSidebar()

    // 同上：按菜单内容区分会话行（含 copyId）与项目组头
    const sessionDropdown = wrapper
      .findAllComponents({ name: 'MyDropdown' })
      .find((item) => {
        const items = (item.props('items') as Array<{ command?: unknown }>) ?? []
        return items.some((entry) => entry.command === 'copyId')
      })!
    openDropdown(sessionDropdown)
    await flushPromises()

    const submenu = wrapper
      .findAllComponents({ name: 'SidebarLabelSubmenu' })
      .find((item) => item.props('scope') === 'session')!
    // myui v1.47.6 起 teleported 是 MyDropdown 的显式 prop（此前只能经 $attrs 传、类型面不可见）。
    // 为什么守着它：MyDropdown 的 containment 自适应会因为它「已在主菜单弹层内」而判为
    // 不 teleport，二级面板随之挂进主菜单的滚动层（overflow:auto）被裁掉右侧。
    // 真实页面上的裁剪效果由人工验收（浏览器里 hover 一级项）。
    expect(submenu.findComponent({ name: 'MyDropdown' }).props('teleported')).toBe(true)
    wrapper.unmount()
  })

  /**
   * 一级「颜色标注」行的 hover 区铺满整行，靠的是全局样式里以 .wb-label-submenu
   * 为钩子的规则（契约见 omp-sidebar-label-hover.test.ts）。那些规则成立的前提是：
   * `<MyDropdown class="wb-label-submenu">` 的 class 落在嵌套下拉的**触发器**上，
   * 且触发器就在主菜单这一行里。源码断言看不出 class 实际落在哪，这里在 DOM 上守。
   */
  it('「颜色标注」行：wb-label-submenu 落在行内的触发器上（全局铺满规则的钩子）', async () => {
    seedTasks([{ id: 'a', title: '会话 A', cwd: 'F:\\proj1', modified: 300 }])
    const wrapper = await mountSidebar()

    const sessionDropdown = wrapper
      .findAllComponents({ name: 'MyDropdown' })
      .find((item) => {
        const items = (item.props('items') as Array<{ command?: unknown }>) ?? []
        return items.some((entry) => entry.command === 'copyId')
      })!
    openDropdown(sessionDropdown)
    await flushPromises()

    const trigger = document.querySelector('.my-dropdown__trigger.wb-label-submenu')
    expect(trigger, '主菜单展开后应渲染出带钩子类的触发器').toBeTruthy()
    // 钩子在主菜单这一行内部，:has(.wb-label-submenu) 才成立
    expect(trigger!.closest('.my-dropdown__item'), '触发器应在主菜单的菜单行里').toBeTruthy()
    // myui 1.48.8 起单元素插槽走 as-child：触发器直接就是那枚 button
    // （class="my-dropdown__trigger wb-label-submenu-trigger"），不再多包一层。
    // 全局铺满规则挂在这个类上，所以它必须仍在触发器自身。
    expect(trigger!.classList.contains('wb-label-submenu-trigger'), '色板按钮应就是触发器本身').toBe(true)
    wrapper.unmount()
  })

  /**
   * 项目标注走同一条二级色板（组头与标签视图子头都挂哨兵项）：
   * 点色项要写 projectLabels 而不是 sessionLabels。
   */
  it('项目标注：二级色板点色项写进 projectLabels，取消项清除项目标注', async () => {
    seedTasks([{ id: 'a', title: '会话 A', cwd: 'F:\\proj1', modified: 300 }])
    const wrapper = await mountSidebar()
    const store = useOmpProjectsStore()

    // 展开项目组头那一份菜单（色板只挂展开中的行，同上）
    const projectDropdown = wrapper.findAllComponents({ name: 'MyDropdown' })[0]!
    openDropdown(projectDropdown)
    await flushPromises()

    const submenu = wrapper
      .findAllComponents({ name: 'SidebarLabelSubmenu' })
      .find((item) => item.props('scope') === 'project')!
    const subItems = submenu.findComponent({ name: 'MyDropdown' }).props('items') as Array<{
      command: string | { kind: string; color: string | null }
      label: string
    }>
    submenu.vm.$emit('command', { command: subItems[2].command, label: subItems[2].label })
    await flushPromises()
    expect(store.projectLabelOf('F:\\proj1')).toBe('amber')
    wrapper.unmount()
  })

  it('项目已标注：色板取消项清除项目标注', async () => {
    seedTasks([{ id: 'a', title: '会话 A', cwd: 'F:\\proj1', modified: 300 }])
    const store = useOmpProjectsStore()
    store.setProjectLabel('F:\\proj1', 'amber')
    const wrapper = await mountSidebar()

    const projectDropdown = wrapper.findAllComponents({ name: 'MyDropdown' })[0]!
    openDropdown(projectDropdown)
    await flushPromises()
    const submenu = wrapper
      .findAllComponents({ name: 'SidebarLabelSubmenu' })
      .find((item) => item.props('scope') === 'project')!
    const clear = (submenu.findComponent({ name: 'MyDropdown' }).props('items') as Array<{ command: unknown }>).find(
      (item) => item.command === 'clearLabel',
    )!
    expect(clear).toBeDefined()
    submenu.vm.$emit('command', { command: clear.command, label: '取消颜色标注' })
    await flushPromises()
    expect(store.projectLabelOf('F:\\proj1')).toBeUndefined()
    wrapper.unmount()
  })

  /**
   * 色板只挂「展开中的那一行」：这是 30 行会话各挂一份嵌套下拉的兜底
   * （实测无此限制时侧栏用例 182s → 480s，11 个超时）。关掉菜单后
   * 组件应卸载，DOM 里不留残留。
   */
  it('收起菜单后二级色板卸载（不常驻 30 份嵌套下拉）', async () => {
    seedTasks([{ id: 'a', title: '会话 A', cwd: 'F:\\proj1', modified: 300 }])
    const wrapper = await mountSidebar()

    const countSubmenus = () => wrapper.findAllComponents({ name: 'SidebarLabelSubmenu' }).length
    expect(countSubmenus()).toBe(0)

    // MyDropdown 根是 Fragment（trigger + Teleport），element 会回落到父容器，
    // 靠 closest('.wb-group-panel') 分不开项目组头与会话行两份。按菜单内容区分：
    // 会话行含 rename/copyId，项目组头含 edit/projectPrompts。
    const sessionDropdown = () =>
      wrapper.findAllComponents({ name: 'MyDropdown' }).find((item) => {
        const items = (item.props('items') as Array<{ command?: unknown }>) ?? []
        return items.some((entry) => entry.command === 'copyId')
      })
    openDropdown(sessionDropdown()!)
    await flushPromises()
    expect(countSubmenus()).toBe(1)

    sessionDropdown()!.vm.$emit('visible-change', false)
    await flushPromises()
    expect(countSubmenus()).toBe(0)
    wrapper.unmount()
  })
})

describe('store：标注读写', () => {
  it('设色 / 换色 / 传 null 取消（删键而非留空值）', () => {
    const store = useOmpProjectsStore()

    expect(store.sessionLabelOf('s1')).toBeUndefined()

    store.setSessionLabel('s1', 'violet')
    expect(store.sessionLabelOf('s1')).toBe('violet')

    store.setSessionLabel('s1', 'red')
    expect(store.sessionLabelOf('s1')).toBe('red')

    store.setSessionLabel('s1', null)
    expect(store.sessionLabelOf('s1')).toBeUndefined()
    // 取消 = 键消失，不是变成空串：否则持久化里会攒一堆空条目
    expect('s1' in store.sessionLabels).toBe(false)
  })

  it('项目标注同样可读写（键 = cwd）', () => {
    const store = useOmpProjectsStore()
    store.setProjectLabel('F:/proj', 'teal')
    expect(store.projectLabelOf('F:/proj')).toBe('teal')
    store.setProjectLabel('F:/proj', null)
    expect(store.projectLabelOf('F:/proj')).toBeUndefined()
  })

  /**
   * localStorage 是任何脚本都能碰的：用户报「颜色莫名变了」时首先要排除
   * 脏值把整行渲染搞坏。读取侧必须逐条夹，脏值按「无标注」消化。
   */
  it('持久化脏值不渲染也不抛错', () => {
    const store = useOmpProjectsStore()
    store.sessionLabels['s1'] = 'rainbow' as never
    store.projectLabels['F:/proj'] = '#ff0000' as never

    expect(store.sessionLabelOf('s1')).toBeUndefined()
    expect(store.projectLabelOf('F:/proj')).toBeUndefined()
  })

  it('彻底删除会话时清掉它的标注（不留残差）', async () => {
    const store = useOmpProjectsStore()
    store.setSessionLabel('gone', 'blue')
    store.archiveSession({ id: 'gone', title: '要删的', cwd: 'F:/proj', file: 'F:/proj/gone.jsonl' })

    // 回收站开着时归档不删文件，标注应保留到「彻底删除」那一刻
    expect(store.sessionLabelOf('gone')).toBe('blue')

    await store.deleteSessionForever('gone')
    expect(store.sessionLabelOf('gone')).toBeUndefined()
  })

  it('项目路径过户时标注与置顶跟着改键', () => {
    const store = useOmpProjectsStore()
    store.setProjectLabel('F:/old', 'pink')
    store.toggleProjectPin('F:/old')

    store.rekeyProject('F:/old', 'F:/new')

    expect(store.projectLabelOf('F:/new')).toBe('pink')
    expect(store.projectLabelOf('F:/old')).toBeUndefined()
    expect(store.isProjectPinned('F:/new')).toBe(true)
    expect(store.isProjectPinned('F:/old')).toBe(false)
  })

  /**
   * 项目被彻底删除后，标注与置顶都得清——同路径新建项目会继承旧记录，
   * 置顶尤其显眼（一个已不存在的项目排在侧栏最前）。
   * 两处删除路径（立即删除 / 回收站到期清理）共用 clearProjectViewState。
   */
  it('项目被彻底删除后不留标注与置顶残差', () => {
    const store = useOmpProjectsStore()
    store.setProjectLabel('F:/gone', 'amber')
    store.toggleProjectPin('F:/gone')
    expect(store.projectLabelOf('F:/gone')).toBe('amber')
    expect(store.isProjectPinned('F:/gone')).toBe(true)

    store.clearProjectViewState('F:/gone')

    expect(store.projectLabelOf('F:/gone')).toBeUndefined()
    expect(store.isProjectPinned('F:/gone')).toBe(false)
    // 键要从持久化里消失，不能留空值条目
    expect('F:/gone' in store.pinnedProjects).toBe(false)
  })
})

describe('侧栏：会话行标注', () => {
  it('有标注的行挂 has-label 类并带上 --label-color 变量', async () => {
    seedTasks([{ id: 'a', title: '会话 A', cwd: 'F:\\proj1', modified: 300 }])
    useOmpProjectsStore().setSessionLabel('a', 'violet')
    const wrapper = await mountSidebar()

    const row = wrapper.find('.wb-task')
    expect(row.classes()).toContain('has-label')
    // 色值经内联变量进样式，样式只读 var(--label-color)（不写 hex）
    expect(row.attributes('style')).toContain('--label-color: var(--label-violet)')
    wrapper.unmount()
  })

  it('无标注的行既无类也无变量（不铺底色）', async () => {
    seedTasks([{ id: 'a', title: '会话 A', cwd: 'F:\\proj1', modified: 300 }])
    const wrapper = await mountSidebar()

    const row = wrapper.find('.wb-task')
    expect(row.classes()).not.toContain('has-label')
    expect(row.attributes('style') ?? '').not.toContain('--label-color')
    wrapper.unmount()
  })
})

describe('侧栏：项目置顶', () => {
  it('置顶项目排到最前，段内仍按拖出来的顺序', async () => {
    seedTasks([
      { id: 'a', title: '会话 A', cwd: 'F:\\proj1', modified: 300 },
      { id: 'b', title: '会话 B', cwd: 'F:\\proj2', modified: 200 },
      { id: 'c', title: '会话 C', cwd: 'F:\\proj3', modified: 100 },
    ])
    const store = useOmpProjectsStore()
    // 拖出的顺序：proj2 → proj3 → proj1
    store.setProjectOrder(['F:\\proj2', 'F:\\proj3', 'F:\\proj1'])

    const wrapper = await mountSidebar()
    expect(namesOf(wrapper)).toEqual(['proj2', 'proj3', 'proj1'])

    store.toggleProjectPin('F:\\proj1')
    await flushPromises()
    // 置顶的 proj1 整体前移，其余保持相对顺序（不是按置顶先后重排）
    expect(namesOf(wrapper)).toEqual(['proj1', 'proj2', 'proj3'])

    store.toggleProjectPin('F:\\proj3')
    await flushPromises()
    // 两个置顶项目之间仍按 projectOrder：proj3 在 proj1 之前
    expect(namesOf(wrapper)).toEqual(['proj3', 'proj1', 'proj2'])

    store.toggleProjectPin('F:\\proj1')
    await flushPromises()
    expect(namesOf(wrapper)).toEqual(['proj3', 'proj2', 'proj1'])
    wrapper.unmount()
  })

  it.each(['project', 'tag'] as const)('%s 视图置顶标记用 Top 图标且紧跟类型标签', async (view) => {
    seedTasks([{ id: 'a', title: '会话 A', cwd: 'F:\\proj1', modified: 300 }])
    const store = useOmpProjectsStore()
    store.toggleProjectPin('F:\\proj1')
    store.setProjectTags('F:\\proj1', ['测试'])
    store.setSidebarView(view)
    const wrapper = await mountSidebar()

    const marks = wrapper.findAll('.wb-group-top')
    expect(marks).toHaveLength(1)
    // MyIcon 落到 DOM 是一个带 role=img 的 span（aria-hidden 走 title 透出）
    expect(marks[0].find('svg').exists()).toBe(true)
    expect(marks[0].element.previousElementSibling?.classList.contains('type-badge')).toBe(true)
    expect(marks[0].element.nextElementSibling?.classList.contains(view === 'project' ? 'wb-group-name' : 'wb-tag-project-name')).toBe(true)
    wrapper.unmount()
  })
})

describe('侧栏：项目颜色标注', () => {
  it.each(['project', 'tag'] as const)('%s 视图组头铺标注底色并带 --label-color', async (view) => {
    seedTasks([{ id: 'a', title: '会话 A', cwd: 'F:\\proj1', modified: 300 }])
    const store = useOmpProjectsStore()
    store.setProjectLabel('F:\\proj1', 'green')
    store.setProjectTags('F:\\proj1', ['测试'])
    store.setSidebarView(view)
    const wrapper = await mountSidebar()

    const head = wrapper.find(view === 'project' ? '.wb-group-head' : '.wb-tag-project-head')
    expect(head.classes()).toContain('has-label')
    expect(head.attributes('style')).toContain('--label-color: var(--label-green)')
    expect(head.find('.wb-group-label-bar').exists()).toBe(false)
    wrapper.unmount()
  })

  it('无标注的组头不铺底色', async () => {
    seedTasks([{ id: 'a', title: '会话 A', cwd: 'F:\\proj1', modified: 300 }])
    const wrapper = await mountSidebar()

    expect(wrapper.find('.wb-group-head').classes()).not.toContain('has-label')
    expect(wrapper.find('.wb-group-head').attributes('style') ?? '').not.toContain('--label-color')
    wrapper.unmount()
  })
})

/** 项目视图下各组头的展示名（按 DOM 顺序） */
function namesOf(wrapper: VueWrapper): string[] {
  return wrapper.findAll('.wb-group-name').map((node) => node.text())
}

describe('侧栏：标注与置顶联动', () => {
  /** 会话行下拉（按菜单含 copyId 识别，同上文几个用例） */
  function sessionDropdown(wrapper: VueWrapper) {
    return wrapper.findAllComponents({ name: 'MyDropdown' }).find((item) => {
      const items = (item.props('items') as Array<{ command?: unknown }>) ?? []
      return items.some((entry) => entry.command === 'copyId')
    })!
  }

  async function openSessionSubmenu(wrapper: VueWrapper): Promise<VueWrapper> {
    openDropdown(sessionDropdown(wrapper))
    await flushPromises()
    return wrapper
      .findAllComponents({ name: 'SidebarLabelSubmenu' })
      .find((item) => item.props('scope') === 'session')!
  }

  const submenuItems = (submenu: VueWrapper): MyDropdownItem[] =>
    submenu.findComponent({ name: 'MyDropdown' }).props('items') as MyDropdownItem[]

  /**
   * 用户 2026-12-04 需求：打色时提示是否置顶，取消标注且有置顶时提示是否取消置顶。
   * 只在动作会改变置顶状态时问：已置顶再打色不弹，未置顶的取消标注不弹。
   */
  it('会话打色：未置顶时问，拒绝则只留标注', async () => {
    seedTasks([{ id: 'a', title: '会话 A', cwd: 'F:\\proj1', modified: 300 }])
    const wrapper = await mountSidebar()
    const store = useOmpProjectsStore()
    const submenu = await openSessionSubmenu(wrapper)

    // 拒绝：标注照样落库，置顶不变
    confirmDialogMock.mockResolvedValueOnce(false)
    submenu.vm.$emit('command', submenuItems(submenu)[0])
    await flushPromises()
    expect(store.sessionLabelOf('a')).toBe('red')
    expect(store.isSessionPinned('a')).toBe(false)
    expect(confirmDialogMock).toHaveBeenCalledTimes(1)
    // 提示里带会话名，用户能确认问的是哪一条
    expect(confirmDialogMock.mock.calls[0][0]).toMatchObject({ message: expect.stringContaining('会话 A') })
    wrapper.unmount()
  })

  it('会话打色：同意则顺带置顶', async () => {
    seedTasks([{ id: 'a', title: '会话 A', cwd: 'F:\\proj1', modified: 300 }])
    const wrapper = await mountSidebar()
    const store = useOmpProjectsStore()
    const submenu = await openSessionSubmenu(wrapper)

    confirmDialogMock.mockResolvedValueOnce(true)
    submenu.vm.$emit('command', submenuItems(submenu)[0])
    await flushPromises()
    expect(store.sessionLabelOf('a')).toBe('red')
    expect(store.isSessionPinned('a')).toBe(true)
    expect(confirmDialogMock).toHaveBeenCalledTimes(1)
    wrapper.unmount()
  })

  it('会话已置顶时打色/换色不再询问', async () => {
    seedTasks([{ id: 'a', title: '会话 A', cwd: 'F:\\proj1', modified: 300 }])
    const store = useOmpProjectsStore()
    store.toggleSessionPin('a')
    const wrapper = await mountSidebar()
    const submenu = await openSessionSubmenu(wrapper)

    submenu.vm.$emit('command', submenuItems(submenu)[1])
    await flushPromises()
    expect(store.sessionLabelOf('a')).toBe('orange')
    expect(store.isSessionPinned('a')).toBe(true)
    expect(confirmDialogMock).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it('会话取消标注：已置顶才问，拒绝保留置顶，同意一并取消', async () => {
    seedTasks([{ id: 'a', title: '会话 A', cwd: 'F:\\proj1', modified: 300 }])
    const wrapper = await mountSidebar()
    const store = useOmpProjectsStore()
    const dropdown = sessionDropdown(wrapper)
    store.setSessionLabel('a', 'red')
    store.toggleSessionPin('a')
    await flushPromises()

    // 主菜单入口（switch 分支）：拒绝 → 只清标注
    confirmDialogMock.mockResolvedValueOnce(false)
    dropdown.vm.$emit('command', { command: 'clearLabel', label: '取消颜色标注' })
    await flushPromises()
    expect(store.sessionLabelOf('a')).toBeUndefined()
    expect(store.isSessionPinned('a')).toBe(true)
    expect(confirmDialogMock).toHaveBeenCalledTimes(1)

    // 重新标注后同意 → 标注与置顶一起清
    store.setSessionLabel('a', 'blue')
    confirmDialogMock.mockResolvedValueOnce(true)
    dropdown.vm.$emit('command', { command: 'clearLabel', label: '取消颜色标注' })
    await flushPromises()
    expect(store.sessionLabelOf('a')).toBeUndefined()
    expect(store.isSessionPinned('a')).toBe(false)
    expect(confirmDialogMock).toHaveBeenCalledTimes(2)
    wrapper.unmount()
  })

  it('项目：打色问置顶，取消标注（已置顶）问取消置顶', async () => {
    seedTasks([{ id: 'a', title: '会话 A', cwd: 'F:\\proj1', modified: 300 }])
    const wrapper = await mountSidebar()
    const store = useOmpProjectsStore()
    const dropdown = wrapper.findAllComponents({ name: 'MyDropdown' })[0]!
    openDropdown(dropdown)
    await flushPromises()
    const submenu = wrapper
      .findAllComponents({ name: 'SidebarLabelSubmenu' })
      .find((item) => item.props('scope') === 'project')!

    confirmDialogMock.mockResolvedValueOnce(true)
    submenu.vm.$emit('command', submenuItems(submenu)[0])
    await flushPromises()
    expect(store.projectLabelOf('F:\\proj1')).toBe('red')
    expect(store.isProjectPinned('F:\\proj1')).toBe(true)
    expect(confirmDialogMock.mock.calls[0][0]).toMatchObject({ message: expect.stringContaining('proj1') })

    confirmDialogMock.mockResolvedValueOnce(true)
    dropdown.vm.$emit('command', { command: 'clearLabel', label: '取消颜色标注' })
    await flushPromises()
    expect(store.projectLabelOf('F:\\proj1')).toBeUndefined()
    expect(store.isProjectPinned('F:\\proj1')).toBe(false)
    expect(confirmDialogMock).toHaveBeenCalledTimes(2)
    wrapper.unmount()
  })
})
