/**
 * 多终端状态：tab 归属、运行记账、关面板保留、关会话回收。
 *
 * 三个必须守住的契约：
 * 1. 每个 tab 一个独立 PTY，账本键 = tabId（`${ownerKey}#${seq}`，全局唯一），
 *    两个会话不会把彼此的终端算重复；
 * 2. 关面板（close）只收起——tabs 与 runningTabs 全部保留，重开原样恢复；
 * 3. 关会话（terminateOwner）整批回收该归属名下的终端，别处的不动。
 */
import { beforeEach, describe, expect, it } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { useOmpTerminalStore } from '@/stores/modules/omp-terminal'

const OWNER_A = 'task-a'
const OWNER_B = 'task-b'
const WELCOME = 'welcome:F:/proj'

beforeEach(() => {
  setActivePinia(createPinia())
})

describe('多终端 tab 管理', () => {
  it('toggle 打开时名下没有终端就新建一个；再点只收起不销毁', () => {
    const store = useOmpTerminalStore()
    store.toggle(OWNER_A, 'F:/proj-a')
    expect(store.open).toBe(true)
    expect(store.tabs).toHaveLength(1)
    expect(store.tabs[0]).toMatchObject({ cwd: 'F:/proj-a', ownerKey: OWNER_A })
    const firstTab = store.tabs[0].id

    store.toggle(OWNER_A, 'F:/proj-a')
    expect(store.open).toBe(false)
    expect(store.tabs).toHaveLength(1)
    expect(store.tabs[0].id).toBe(firstTab)

    // 重开：不新建第二个 tab（名下已有），PTY 账本原样
    store.toggle(OWNER_A, 'F:/proj-a')
    expect(store.open).toBe(true)
    expect(store.tabs).toHaveLength(1)
  })

  it('addTab 每次都是新 tab，各自定格自己的 cwd', () => {
    const store = useOmpTerminalStore()
    const t1 = store.addTab(OWNER_A, 'F:/proj-a')
    const t2 = store.addTab(OWNER_A, 'F:/other')
    expect(t1).not.toBe(t2)
    expect(store.tabs).toHaveLength(2)
    expect(store.tabs.map((tab) => tab.cwd)).toEqual(['F:/proj-a', 'F:/other'])
    // 活动 tab 指向最后新建的那个
    expect(store.activeTabOfOwner(OWNER_A)).toBe(t2)
  })

  it('closeTab 只关目标 tab；关掉活动 tab 时活动位落到同名下第一个', () => {
    const store = useOmpTerminalStore()
    const t1 = store.addTab(OWNER_A, 'F:/proj-a')
    const t2 = store.addTab(OWNER_A, 'F:/proj-a')
    store.markRunning(t2, 'F:/proj-a', OWNER_A)

    store.closeTab(t2)
    expect(store.tabs).toHaveLength(1)
    expect(store.activeTabOfOwner(OWNER_A)).toBe(t1)
    // 账本同步销账：顶栏绿点不能留着
    expect(store.runningTabs[t2]).toBeUndefined()
    expect(store.runningCount).toBe(0)
  })

  it('关掉当前归属最后一个 tab 时立即收起面板，不因别处还有隐藏 tab 而留空白壳', () => {
    const store = useOmpTerminalStore()
    store.toggle(OWNER_A, 'F:/proj-a')
    const bTab = store.addTab(OWNER_B, 'F:/proj-b')
    store.closeTab(store.tabs[0].id)
    expect(store.open).toBe(false)
    // 别处 tab 仍在后台保留
    expect(store.tabs.map((tab) => tab.id)).toEqual([bTab])
  })

  it('面板在其他归属展开时切到无终端归属再点 toggle，直接为新归属建 tab 而不是空收起', () => {
    const store = useOmpTerminalStore()
    store.toggle(OWNER_A, 'F:/proj-a')
    expect(store.open).toBe(true)

    store.toggle(OWNER_B, 'F:/proj-b')
    expect(store.open).toBe(true)
    expect(store.tabsOfOwner(OWNER_B)).toHaveLength(1)
  })
})

describe('运行记账（跨会话不重复）', () => {
  it('同一 tab 重复 markRunning 只记一笔；markExited 幂等', () => {
    const store = useOmpTerminalStore()
    const id = store.addTab(OWNER_A, 'F:/proj-a')
    store.markRunning(id, 'F:/proj-a', OWNER_A)
    store.markRunning(id, 'F:/proj-a', OWNER_A)
    expect(store.runningCount).toBe(1)
    store.markExited(id)
    store.markExited(id)
    expect(store.runningCount).toBe(0)
  })

  it('不同会话的同名目录各自计数，互不串账', () => {
    const store = useOmpTerminalStore()
    const a = store.addTab(OWNER_A, 'F:/same')
    const b = store.addTab(OWNER_B, 'F:/same')
    store.markRunning(a, 'F:/same', OWNER_A)
    store.markRunning(b, 'F:/same', OWNER_B)

    expect(store.runningCount).toBe(2)
    expect(store.runningCountOfOwner(OWNER_A)).toBe(1)
    expect(store.runningCountOfOwner(OWNER_B)).toBe(1)
    expect(store.runningCountOfOwner('task-c')).toBe(0)
  })

  it('欢迎态与项目会话分开记账（welcome: 前缀即归属）', () => {
    const store = useOmpTerminalStore()
    const w = store.addTab(WELCOME, 'F:/proj')
    const s = store.addTab('task-a', 'F:/proj')
    store.markRunning(w, 'F:/proj', WELCOME)
    store.markRunning(s, 'F:/proj', 'task-a')
    expect(store.runningCount).toBe(2)
    expect(store.runningCountOfOwner(WELCOME)).toBe(1)
    expect(store.runningCountOfOwner('task-a')).toBe(1)
  })
})

describe('关会话回收', () => {
  it('terminateOwner 只删该归属的 tab，返回被关的 tabId，别处不动', () => {
    const store = useOmpTerminalStore()
    store.toggle(OWNER_A, 'F:/proj-a')
    const a1 = store.tabs[0].id
    const a2 = store.addTab(OWNER_A, 'F:/proj-a')
    const b = store.addTab(OWNER_B, 'F:/proj-b')
    store.markRunning(a1, 'F:/proj-a', OWNER_A)
    store.markRunning(b, 'F:/proj-b', OWNER_B)

    const closed = store.terminateOwner(OWNER_A)
    expect(closed).toEqual([a1, a2])
    expect(store.tabs.map((tab) => tab.id)).toEqual([b])
    expect(store.runningCountOfOwner(OWNER_A)).toBe(0)
    expect(store.runningCountOfOwner(OWNER_B)).toBe(1)
    // B 名下还有 tab：面板保持展开，切回 B 原样看到
    expect(store.open).toBe(true)
  })

  it('空归属 terminateOwner 是空操作', () => {
    const store = useOmpTerminalStore()
    store.addTab(OWNER_A, 'F:/proj-a')
    expect(store.terminateOwner('task-zzz')).toEqual([])
    expect(store.tabs).toHaveLength(1)
  })
})

describe('引导命令（设置页「在终端执行」）', () => {
  it('面板关着时 openWith 打开面板并建首个 tab', () => {
    const store = useOmpTerminalStore()
    store.openWith('omp config list', WELCOME, 'F:/proj')
    expect(store.open).toBe(true)
    expect(store.pendingCommand).toBe('omp config list')
    expect(store.tabs).toHaveLength(1)
    expect(store.tabs[0].ownerKey).toBe(WELCOME)
  })

  it('面板开着且名下已有 tab 时不新建，命令留给活动 tab', () => {
    const store = useOmpTerminalStore()
    store.toggle(WELCOME, 'F:/proj')
    store.openWith('omp config list', WELCOME, 'F:/proj')
    expect(store.tabs).toHaveLength(1)
    expect(store.pendingCommand).toBe('omp config list')
  })

  it('面板开着但该归属名下没有 tab 时，openWith 同样新建（命令必须有去处）', () => {
    const store = useOmpTerminalStore()
    // 面板开着，可 tab 都在别的归属名下
    store.toggle(OWNER_A, 'F:/proj-a')
    store.openWith('omp config list', WELCOME, 'F:/proj')
    expect(store.tabsOfOwner(WELCOME)).toHaveLength(1)
    expect(store.pendingCommand).toBe('omp config list')
  })

  it('consumeCommand 取一次即清空，重复挂载不重复执行', () => {
    const store = useOmpTerminalStore()
    store.openWith('omp config list', WELCOME, 'F:/proj')
    expect(store.consumeCommand()).toBe('omp config list')
    expect(store.consumeCommand()).toBe('')
  })
})
