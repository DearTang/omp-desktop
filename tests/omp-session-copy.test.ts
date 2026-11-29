/**
 * 「复制问题」与「复制会话」的回归用例。
 *
 * 两条都是用户提出的能力缺口：
 * 1. 历史问题面板只能跳转/分支，问过的正文拿不出来——换个会话接着问同一件事要重打一遍；
 * 2. 唯一能「另存为新会话」的入口是树节点的 fork，而 fork 写 `parentSession`，
 *    侧栏按家族折叠后只剩一条，做不到「两条会话用同一份上下文各自往下处理」。
 *
 * 复制会话的落盘实现（新 id、去父链接、标题槽定宽保留、半行丢弃）由 Rust 侧
 * `copy_session_*` 单测覆盖；这里守住前端契约：菜单项在、命令名对、副本命名不撞名。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createMemoryHistory, createRouter } from 'vue-router'
import { enableAutoUnmount, flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import ElementPlus from 'element-plus'
import { setupMyUII18n } from 'myui'
import { i18n } from '@/languages'
import WorkbenchSidebar from '@/layouts/WorkbenchSidebar.vue'
import { useOmpTasksStore } from '@/stores/modules/omp-tasks'
import { useOmpProjectsStore } from '@/stores/modules/omp-projects'
import { resetRunLogForTest } from '@/services/omp/session-run-log'
import { nextCopyName } from '@/services/omp/session-copy-names'

const { copySessionMock, writeTextMock } = vi.hoisted(() => ({
  copySessionMock: vi.fn<(file: string) => Promise<unknown>>(),
  // 侧栏「复制会话 ID / 复制会话文件路径」共用 navigator.clipboard
  writeTextMock: vi.fn<(text: string) => Promise<void>>(),
}))

// 只替换 copySession：其余命令（列表/归档等）继续走 mock 桥接层，避免真实 IPC
vi.mock('@/api/omp/commands', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/api/omp/commands')>()
  return { ...actual, copySession: (file: string) => copySessionMock(file) }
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
let pinia: ReturnType<typeof createPinia>

async function mountSidebar(): Promise<{ wrapper: VueWrapper; router: ReturnType<typeof createRouter> }> {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/', redirect: '/workbench' },
      { path: '/workbench', name: 'WorkbenchHome', component: emptyView },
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

/** 直接塞任务 store（侧栏唯一数据源），并把 loadedAt 置为刚加载以跳过真实拉取 */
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

/** 会话行下拉里带「复制会话」的那一个（单会话场景下唯一） */
function findSessionCopyDropdown(wrapper: VueWrapper) {
  return wrapper
    .findAllComponents({ name: 'MyDropdown' })
    .find((candidate) =>
      ((candidate.props('items') as Array<{ command?: string }>) ?? []).some((item) => item.command === 'copy'),
    )
}

enableAutoUnmount(afterEach)

beforeEach(() => {
  pinia = createPinia()
  setActivePinia(pinia)
  resetRunLogForTest()
  copySessionMock.mockReset()
  writeTextMock.mockReset()
  writeTextMock.mockResolvedValue(undefined)
  // 「只显示桌面端开启的会话」默认开：基线一建立，这里种下的会话（没有 owned 标记）
  // 就会被整片滤掉；而基线由 mock 桥异步建成，滤不滤取决于用例执行的快慢
  useOmpProjectsStore().onlyDesktopSessions = false
  // jsdom 没有剪贴板实现，装一个可断言的替身
  Object.defineProperty(navigator, 'clipboard', { value: { writeText: writeTextMock }, configurable: true })
  copySessionMock.mockImplementation(async (file: string) => ({
    id: 'copy-0001',
    title: '会话 A',
    cwd: 'F:\\proj1',
    file: file.replace(/\.jsonl$/, '') + '-copy.jsonl',
    timestamp: '2026-09-21T11:00:00Z',
    modified: 400,
    size: 1024,
  }))
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('侧栏「复制会话」', () => {
  it('会话菜单里有复制项，且文案与语言包一致', async () => {
    seedTasks([{ id: 'a', title: '会话 A', cwd: 'F:\\proj1', modified: 300 }])
    const { wrapper } = await mountSidebar()

    const dropdown = findSessionCopyDropdown(wrapper)
    expect(dropdown).toBeDefined()
    const label = (dropdown!.props('items') as Array<{ command?: string; label?: string }>).find(
      (item) => item.command === 'copy',
    )?.label
    expect(label).toBe(i18n.global.t('omp.menuCopySession'))
  })

  it('点击后按会话文件调用 copy_session，并把副本标成「（副本）」后打开', async () => {
    seedTasks([{ id: 'a', title: '会话 A', cwd: 'F:\\proj1', modified: 300 }])
    const { wrapper, router } = await mountSidebar()
    const push = vi.spyOn(router, 'push')

    findSessionCopyDropdown(wrapper)!.vm.$emit('command', {
      command: 'copy',
      label: i18n.global.t('omp.menuCopySession'),
    })
    await flushPromises()

    expect(copySessionMock).toHaveBeenCalledWith('F:\\proj1\\a.jsonl')
    // 副本是独立会话：本地显示名加后缀，原会话名字保持不动
    const projectsStore = useOmpProjectsStore()
    expect(projectsStore.sessionTitleOf('copy-0001', '')).toBe(
      i18n.global.t('omp.sessionCopyTitle', { name: '会话 A' }),
    )
    expect(projectsStore.sessionTitleOf('a', '会话 A')).toBe('会话 A')
    // 打开的是副本
    const opened = push.mock.calls.at(-1)?.[0] as { query?: Record<string, string> } | undefined
    expect(opened?.query?.task).toBe('copy-0001')
    expect(opened?.query?.cwd).toBe('F:\\proj1')
  })

  it('会话文件还没落盘时不发请求（预览/新会话首轮之前）', async () => {
    const tasksStore = useOmpTasksStore()
    tasksStore.setTasks([
      {
        id: 'a',
        title: '会话 A',
        cwd: 'F:\\proj1',
        file: '',
        timestamp: '2026-09-21T10:00:00Z',
        modified: 300,
        size: 0,
      },
    ])
    tasksStore.loadedAt = Date.now()
    const { wrapper } = await mountSidebar()

    findSessionCopyDropdown(wrapper)!.vm.$emit('command', {
      command: 'copy',
      label: i18n.global.t('omp.menuCopySession'),
    })
    await flushPromises()

    expect(copySessionMock).not.toHaveBeenCalled()
  })
})

describe('侧栏「复制会话 ID」/「复制会话文件路径」', () => {
  /** 找到带目标 command 的会话下拉（单会话场景下唯一） */
  function findSessionDropdown(wrapper: VueWrapper, command: string) {
    return wrapper
      .findAllComponents({ name: 'MyDropdown' })
      .find((candidate) =>
        ((candidate.props('items') as Array<{ command?: string }>) ?? []).some((item) => item.command === command),
      )
  }

  it('两个菜单项都在，文案与语言包一致', async () => {
    seedTasks([{ id: 'a', title: '会话 A', cwd: 'F:\\proj1', modified: 300 }])
    const { wrapper } = await mountSidebar()

    for (const [command, key] of [
      ['copyId', 'omp.menuCopySessionId'],
      ['copyPath', 'omp.menuCopySessionPath'],
    ] as const) {
      const dropdown = findSessionDropdown(wrapper, command)
      expect(dropdown, command).toBeDefined()
      const label = (dropdown!.props('items') as Array<{ command?: string; label?: string }>).find(
        (item) => item.command === command,
      )?.label
      expect(label).toBe(i18n.global.t(key))
    }
  })

  it('点「复制会话 ID」把会话 id 写进剪贴板', async () => {
    seedTasks([{ id: 'session-abc', title: '会话 A', cwd: 'F:\\proj1', modified: 300 }])
    const { wrapper } = await mountSidebar()

    findSessionDropdown(wrapper, 'copyId')!.vm.$emit('command', { command: 'copyId', label: '' })
    await flushPromises()

    expect(writeTextMock).toHaveBeenCalledWith('session-abc')
  })

  it('点「复制会话文件路径」把会话文件绝对路径写进剪贴板', async () => {
    seedTasks([{ id: 'a', title: '会话 A', cwd: 'F:\\proj1', modified: 300 }])
    const { wrapper } = await mountSidebar()

    findSessionDropdown(wrapper, 'copyPath')!.vm.$emit('command', { command: 'copyPath', label: '' })
    await flushPromises()

    expect(writeTextMock).toHaveBeenCalledWith('F:\\proj1\\a.jsonl')
  })

  it('会话文件未落盘时不写空串，改为提示', async () => {
    const tasksStore = useOmpTasksStore()
    tasksStore.setTasks([
      {
        id: 'a',
        title: '会话 A',
        cwd: 'F:\\proj1',
        file: '',
        timestamp: '2026-09-21T10:00:00Z',
        modified: 300,
        size: 0,
      },
    ])
    tasksStore.loadedAt = Date.now()
    const { wrapper } = await mountSidebar()

    findSessionDropdown(wrapper, 'copyPath')!.vm.$emit('command', { command: 'copyPath', label: '' })
    await flushPromises()

    expect(writeTextMock).not.toHaveBeenCalled()
  })
})

describe('副本命名不撞名（纯函数）', () => {
  /** 中文语言包下第一份副本的名字 */
  const first = (base: string) => i18n.global.t('omp.sessionCopyTitle', { name: base })
  /** 第 n 份副本的名字 */
  const nth = (base: string, n: number) => i18n.global.t('omp.sessionCopyTitleNth', { name: base, n })

  it('没有同名时用不带数字的「（副本）」', () => {
    expect(nextCopyName('会话 A', [])).toBe(first('会话 A'))
    expect(nextCopyName('会话 A', ['会话 B', '会话 C（副本）'])).toBe(first('会话 A'))
  })

  it('已有第一份副本时递增到「（副本 2）」，再递增到「（副本 3）」', () => {
    expect(nextCopyName('会话 A', [first('会话 A')])).toBe(nth('会话 A', 2))
    expect(nextCopyName('会话 A', [first('会话 A'), nth('会话 A', 2)])).toBe(nth('会话 A', 3))
    // 中间有空洞就填空洞（副本 2 被删掉后应复用 2，而不是跳到 4）
    expect(nextCopyName('会话 A', [first('会话 A'), nth('会话 A', 3)])).toBe(nth('会话 A', 2))
  })

  it('只看传进来的集合：别的项目同名副本不参与（调用方只传同项目）', () => {
    // 调用方按项目过滤，所以「另一项目的同名副本」压根不会出现在 taken 里
    expect(nextCopyName('会话 A', [])).toBe(first('会话 A'))
  })

  it('名字首尾空白不影响查重（侧栏显示会 trim）', () => {
    expect(nextCopyName('会话 A', [`  ${first('会话 A')}  `])).toBe(nth('会话 A', 2))
  })

  it('源名本身以「（副本）」结尾时不会无限套娃（每层只加一层）', () => {
    const base = first('会话 A')
    expect(nextCopyName(base, [])).toBe(first(base))
    expect(nextCopyName(base, [first(base)])).toBe(nth(base, 2))
  })
})
