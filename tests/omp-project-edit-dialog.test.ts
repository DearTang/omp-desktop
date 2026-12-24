/**
 * 项目右键「修改项目」弹窗（WorkbenchSidebar）的契约。
 *
 * 原来「改类型 / 改名称 / 改路径」是三个菜单项、各开一次弹窗，现在合成一个入口。
 * 这里锁住四件事：
 * 1. 菜单只有一个「修改项目」项（旧的三项不再存在）；
 * 2. 弹窗预填类型 / 名称 / 主目录 / 附加目录，保存写回 store；
 * 3. 附加目录不可访问时保存被拦（omp 起会话会硬校验 is_dir），且该行标破坏态；
 * 4. 「打开目录」走 open_in_app(explorer)，与顶部栏「打开方式」同一条通道。
 *
 * 挂载方式与 omp-sidebar.test.ts 同一套（router / pinia / MyUI / mock 桥接）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createMemoryHistory, createRouter } from 'vue-router'
import { enableAutoUnmount, flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import ElementPlus from 'element-plus'
import { createPinia, setActivePinia, type Pinia } from 'pinia'
import { i18n } from '@/languages'
import { setupMyUII18n, type ConfirmDialogOptions } from 'myui'
import WorkbenchSidebar from '@/layouts/WorkbenchSidebar.vue'
import { useOmpProjectsStore } from '@/stores/modules/omp-projects'
import { useOmpTasksStore } from '@/stores/modules/omp-tasks'
import { resetRunLogForTest } from '@/services/omp/session-run-log'

const { openInAppMock, listProjectDirMock, pickFolderMock, confirmDialogMock } = vi.hoisted(() => ({
  openInAppMock: vi.fn<(target: string, path: string) => Promise<void>>(),
  // null = 「这次没拿到」（目录不存在 / 无权限 / 命令被拒），与空数组语义不同
  listProjectDirMock: vi.fn<(cwd: string, dir: string) => Promise<unknown>>(),
  pickFolderMock: vi.fn<() => Promise<string | null>>(),
  confirmDialogMock: vi.fn<(options: ConfirmDialogOptions) => Promise<boolean>>(),
}))

// 只替换两个命令：其余（列表/归档等）继续走 mock 桥接层，避免真实 IPC
vi.mock('@/api/omp/commands', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/api/omp/commands')>()
  return {
    ...actual,
    openInApp: (target: string, path: string) => openInAppMock(target, path),
    pickFolder: () => pickFolderMock(),
  }
})

// 附加目录增删前的提示框走 confirmDialog，单独替换以断言提示文案与取消分支
vi.mock('@/components/MyUI', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/MyUI')>()
  return {
    ...actual,
    confirmDialog: (options: ConfirmDialogOptions) => confirmDialogMock(options),
  }
})

vi.mock('@/services/omp/file-tree', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/omp/file-tree')>()
  return { ...actual, listProjectDir: (cwd: string, dir: string) => listProjectDirMock(cwd, dir) }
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
const MAIN = 'F:\\proj1'

/** 每个用例共用一个 pinia：seedTasks / store 写入的必须就是挂载组件读到的那个 */
let pinia: Pinia

async function mountSidebar(): Promise<VueWrapper> {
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

/** 项目组头那一份右键菜单（挂在 .wb-group-head 内，会话行那一份在分组面板里） */
function projectMenuOf(wrapper: VueWrapper) {
  return wrapper
    .findAllComponents({ name: 'MyDropdown' })
    .find((item) =>
      ((item.props('items') as Array<{ command?: string }>) ?? []).some((entry) => entry.command === 'edit'),
    )
}

/** 打开「修改项目」弹窗 */
async function openDialog(wrapper: VueWrapper): Promise<void> {
  projectMenuOf(wrapper)!.vm.$emit('command', { command: 'edit', label: i18n.global.t('omp.menuProjectSettings') })
  await flushPromises()
}

const saveButton = () =>
  [...document.querySelectorAll('.my-dialog button')].find((node) => node.textContent?.trim() === '保存')

enableAutoUnmount(afterEach)

beforeEach(() => {
  pinia = createPinia()
  setActivePinia(pinia)
  // 项目 store 走 localStorage 持久化：不清就带着上一个用例写入的 extraDirs
  localStorage.clear()
  resetRunLogForTest()
  openInAppMock.mockReset()
  openInAppMock.mockResolvedValue(undefined)
  // 默认所有目录都可达
  listProjectDirMock.mockReset()
  listProjectDirMock.mockResolvedValue([])
  pickFolderMock.mockReset()
  pickFolderMock.mockResolvedValue(null)
  confirmDialogMock.mockReset()
  confirmDialogMock.mockResolvedValue(true)
})

describe('项目右键菜单：三个入口合成一个', () => {
  it('只有「修改项目」一项，旧的改类型 / 改名称 / 改路径都不在了', async () => {
    seedTasks([{ id: 'a', title: '会话 A', cwd: MAIN, modified: 300 }])
    const wrapper = await mountSidebar()

    const commands = (projectMenuOf(wrapper)!.props('items') as Array<{ command?: string }>).map(
      (item) => item.command,
    )
    expect(commands).toContain('edit')
    expect(commands).not.toContain('setType')
    expect(commands).not.toContain('rename')
    expect(commands).not.toContain('repath')
    // 文案与语言包一致（改名后不再叫「项目设置」）
    const label = (projectMenuOf(wrapper)!.props('items') as Array<{ command?: string; label?: string }>).find(
      (item) => item.command === 'edit',
    )?.label
    expect(label).toBe(i18n.global.t('omp.menuProjectSettings'))
    expect(label).toBe('修改项目')
    wrapper.unmount()
  })

  it('按标签视图的项目子头共用同一个命令（两个视图只换归并方式）', async () => {
    seedTasks([{ id: 'a', title: '会话 A', cwd: MAIN, modified: 300 }])
    const wrapper = await mountSidebar()
    useOmpProjectsStore().setSidebarView('tag')
    await flushPromises()

    const tagMenus = wrapper
      .findAllComponents({ name: 'MyDropdown' })
      .filter((item) =>
        ((item.props('items') as Array<{ command?: string }>) ?? []).some((entry) => entry.command === 'edit'),
      )
    expect(tagMenus).toHaveLength(1)
    wrapper.unmount()
  })
})

describe('「修改项目」弹窗', () => {
  it('预填类型 / 名称 / 主目录 / 附加目录', async () => {
    const store = useOmpProjectsStore()
    store.setProjectType(MAIN, 'design')
    store.renameProject(MAIN, '我的项目')
    store.setProjectExtraDirs(MAIN, ['F:\\proj1\\docs'])
    seedTasks([{ id: 'a', title: '会话 A', cwd: MAIN, modified: 300 }])
    const wrapper = await mountSidebar()

    await openDialog(wrapper)

    const dialog = document.querySelector('.my-dialog')!
    expect(dialog.textContent).toContain('修改项目')
    expect(dialog.textContent).toContain(MAIN)
    // 名称填在输入框里（v-model 写 value，不在 textContent）
    const nameInput = dialog.querySelector('.pd-main input') as HTMLInputElement
    expect(nameInput.value).toBe('我的项目')
    // 已选类型高亮：design 那一项带 active
    const active = [...dialog.querySelectorAll('.pd-type')].filter((node) => node.classList.contains('active'))
    expect(active).toHaveLength(1)
    expect(active[0]!.textContent).toContain('设计')
    // 附加目录行同时显示 basename 与完整路径
    expect(dialog.querySelectorAll('.pd-dir-row')).toHaveLength(1)
    expect(dialog.querySelector('.pd-dir-row')!.textContent).toContain('docs')
    expect(dialog.querySelector('.pd-dir-row')!.textContent).toContain('F:\\proj1\\docs')
    wrapper.unmount()
  })

  it('保存把类型 / 名称 / 附加目录一次性写回 store', async () => {
    seedTasks([{ id: 'a', title: '会话 A', cwd: MAIN, modified: 300 }])
    const wrapper = await mountSidebar()

    await openDialog(wrapper)
    saveButton()?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushPromises()

    const store = useOmpProjectsStore()
    expect(store.projectTypeOf(MAIN)).toBe('dev')
    // 未填名称 = 用目录名（renameProject 删键）
    expect(store.projectNameOf(MAIN)).toBe('proj1')
    expect(store.projectExtraDirsOf(MAIN)).toEqual([])
    // 保存即关窗（DOM 的移除要等 EP 关闭动画，这里断言弹窗已被收起）
    expect(wrapper.findComponent({ name: 'MyDialog' }).props('modelValue')).toBe(false)
    wrapper.unmount()
  })

  it('附加目录不可访问时保存被禁用，该行标破坏态并给出说明', async () => {
    const store = useOmpProjectsStore()
    store.setProjectExtraDirs(MAIN, ['F:\\gone\\docs'])
    seedTasks([{ id: 'a', title: '会话 A', cwd: MAIN, modified: 300 }])
    // 主目录可达、附加目录不存在
    listProjectDirMock.mockImplementation(async (cwd: string) => (cwd === MAIN ? [] : null))
    const wrapper = await mountSidebar()

    await openDialog(wrapper)

    const row = document.querySelector('.pd-dir-row')!
    expect(row.classList.contains('is-bad')).toBe(true)
    expect(document.querySelector('.pd-warn')!.textContent).toContain('无法访问')
    // 保存按钮被禁用：omp 起会话时对 --add-dir 目录硬校验 is_dir
    expect(saveButton()!.hasAttribute('disabled')).toBe(true)
    // 主目录可达：不出警示，且「打开目录」仍可点
    const mainWarns = [...document.querySelectorAll('.pd-field')].filter((field) =>
      field.textContent?.includes('主目录'),
    )
    expect(mainWarns[0]!.querySelector('.pd-warn')).toBeNull()
    expect(
      [...mainWarns[0]!.querySelectorAll('button')].find((node) => node.textContent?.trim() === '打开目录')!.hasAttribute(
        'disabled',
      ),
    ).toBe(false)
    wrapper.unmount()
  })

  it('主目录不可访问时只警示不禁用保存（出路是「修改地址」）', async () => {
    seedTasks([{ id: 'a', title: '会话 A', cwd: MAIN, modified: 300 }])
    listProjectDirMock.mockResolvedValue(null)
    const wrapper = await mountSidebar()

    await openDialog(wrapper)

    expect(document.body.textContent).toContain('该目录当前无法访问')
    expect(saveButton()!.hasAttribute('disabled')).toBe(false)
    wrapper.unmount()
  })

  it('项目名与现存项目重名时只警示，保存仍可用', async () => {
    const store = useOmpProjectsStore()
    store.renameProject('F:\\other', '共用名')
    seedTasks([
      { id: 'a', title: '会话 A', cwd: MAIN, modified: 300 },
      { id: 'b', title: '会话 B', cwd: 'F:\\other', modified: 200 },
    ])
    const wrapper = await mountSidebar()

    await openDialog(wrapper)
    // 弹窗里的名称输入框（.pd-main 内第一个 input）
    const input = document.querySelector('.pd-main input') as HTMLInputElement
    input.value = '共用名'
    input.dispatchEvent(new Event('input', { bubbles: true }))
    await flushPromises()

    expect(document.body.textContent).toContain('已有同名项目')
    expect(saveButton()!.hasAttribute('disabled')).toBe(false)
    wrapper.unmount()
  })

  it('「打开目录」走 open_in_app(explorer)，与顶部栏打开方式同一条通道', async () => {
    const store = useOmpProjectsStore()
    store.setProjectExtraDirs(MAIN, ['F:\\proj1\\docs'])
    seedTasks([{ id: 'a', title: '会话 A', cwd: MAIN, modified: 300 }])
    const wrapper = await mountSidebar()

    await openDialog(wrapper)

    const openButtons = [...document.querySelectorAll('.pd-dir-row button')].filter(
      (node) => node.textContent?.trim() === '打开目录',
    )
    expect(openButtons).toHaveLength(1)
    openButtons[0]!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushPromises()
    expect(openInAppMock).toHaveBeenCalledWith('explorer', 'F:\\proj1\\docs')

    // 主目录也有一个入口
    const mainOpen = [...document.querySelectorAll('.pd-actions button')].find(
      (node) => node.textContent?.trim() === '打开目录',
    )
    mainOpen!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushPromises()
    expect(openInAppMock).toHaveBeenLastCalledWith('explorer', MAIN)
    wrapper.unmount()
  })

  it('标签区与项目字段同窗：预填已选、可直接新建并随保存落库', async () => {
    const store = useOmpProjectsStore()
    store.setProjectTags(MAIN, ['工作', '紧急'])
    seedTasks([{ id: 'a', title: '会话 A', cwd: MAIN, modified: 300 }])
    const wrapper = await mountSidebar()

    await openDialog(wrapper)
    const dialog = document.querySelector('.my-dialog')!
    // 已选标签预填（打开时从 store 拷草稿）
    const selected = dialog.querySelector('.pd-tag-list')!
    expect(selected.textContent).toContain('工作')
    expect(selected.textContent).toContain('紧急')
    // 已选的标签不再出现在候选区
    const candidates = [...dialog.querySelectorAll('.pd-tag-candidate')].map((node) => node.textContent ?? '')
    expect(candidates.join('|')).not.toContain('工作')

    // 搜索框输入全新名称 → 出现「新建」，点它加入已选
    const input = dialog.querySelector('.pd-tags input') as HTMLInputElement
    input.value = '验收标签'
    input.dispatchEvent(new Event('input', { bubbles: true }))
    await flushPromises()
    const create = [...dialog.querySelectorAll('.pd-tags button')].find((node) =>
      node.textContent?.includes('验收标签'),
    )
    expect(create).toBeDefined()
    create!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushPromises()
    expect(dialog.querySelector('.pd-tag-list')!.textContent).toContain('验收标签')

    // 保存一次性写回（与类型 / 名称 / 附加目录同一动作）
    saveButton()?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushPromises()
    expect(useOmpProjectsStore().projectTagsOf(MAIN)).toEqual(['工作', '紧急', '验收标签'])
    wrapper.unmount()
  })

  it('移除已选标签后保存即删掉该标签', async () => {
    const store = useOmpProjectsStore()
    store.setProjectTags(MAIN, ['工作', '紧急'])
    seedTasks([{ id: 'a', title: '会话 A', cwd: MAIN, modified: 300 }])
    const wrapper = await mountSidebar()

    await openDialog(wrapper)
    const closeBtn = document.querySelector('.pd-tag-list .my-tag__close') as HTMLElement | null
    expect(closeBtn).not.toBeNull()
    closeBtn!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushPromises()
    saveButton()?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushPromises()
    expect(useOmpProjectsStore().projectTagsOf(MAIN)).toEqual(['紧急'])
    wrapper.unmount()
  })

  it('移除附加目录后保存写空数组（删键）', async () => {
    const store = useOmpProjectsStore()
    store.setProjectExtraDirs(MAIN, ['F:\\proj1\\docs'])
    seedTasks([{ id: 'a', title: '会话 A', cwd: MAIN, modified: 300 }])
    const wrapper = await mountSidebar()

    await openDialog(wrapper)
    const remove = [...document.querySelectorAll('.pd-dir-row button')].find(
      (node) => node.textContent?.trim() === '移除',
    )
    remove!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushPromises()
    expect(confirmDialogMock).toHaveBeenCalledTimes(1)
    expect(confirmDialogMock.mock.calls[0]![0].message).toContain('F:\\proj1\\docs')
    expect(document.querySelector('.pd-dir-row')).toBeNull()

    saveButton()?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushPromises()
    expect(useOmpProjectsStore().projectExtraDirsOf(MAIN)).toEqual([])
    wrapper.unmount()
  })

  it('移除附加目录时弹窗提示需重开会话生效，取消则保留', async () => {
    const store = useOmpProjectsStore()
    store.setProjectExtraDirs(MAIN, ['F:\\proj1\\docs'])
    seedTasks([{ id: 'a', title: '会话 A', cwd: MAIN, modified: 300 }])
    confirmDialogMock.mockResolvedValueOnce(false)
    const wrapper = await mountSidebar()

    await openDialog(wrapper)
    const remove = [...document.querySelectorAll('.pd-dir-row button')].find(
      (node) => node.textContent?.trim() === '移除',
    )
    remove!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushPromises()
    expect(confirmDialogMock).toHaveBeenCalledTimes(1)
    expect(confirmDialogMock.mock.calls[0]![0].message).toContain('重开会话')
    expect(document.querySelector('.pd-dir-row')).not.toBeNull()
    wrapper.unmount()
  })

  it('添加附加目录前弹窗提示，确认后才加入草稿、取消则不加', async () => {
    seedTasks([{ id: 'a', title: '会话 A', cwd: MAIN, modified: 300 }])
    pickFolderMock.mockResolvedValue('F:\\proj1\\extra')
    confirmDialogMock.mockResolvedValueOnce(false)
    const wrapper = await mountSidebar()

    await openDialog(wrapper)
    const add = [...document.querySelectorAll('.pd-dirs button')].find(
      (node) => node.textContent?.trim() === '添加目录',
    )
    add!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushPromises()
    expect(confirmDialogMock).toHaveBeenCalledTimes(1)
    expect(confirmDialogMock.mock.calls[0]![0].message).toContain('F:\\proj1\\extra')
    expect(confirmDialogMock.mock.calls[0]![0].message).toContain('重开会话')
    expect(document.querySelectorAll('.pd-dir-row')).toHaveLength(0)

    confirmDialogMock.mockResolvedValueOnce(true)
    add!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushPromises()
    expect(document.querySelectorAll('.pd-dir-row')).toHaveLength(1)
    expect(document.querySelector('.pd-dir-row')!.textContent).toContain('extra')
    wrapper.unmount()
  })
})
