import { beforeEach, describe, expect, it } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { useOmpTerminalStore } from '@/stores/modules/omp-terminal'
import { DEFAULT_OPEN_TARGET, OMP_OPEN_TARGETS } from '@/config/ompOpen'

describe('工作台底部终端面板状态', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  it('toggle 开关面板，且每次打开都换新会话', () => {
    const store = useOmpTerminalStore()
    expect(store.open).toBe(false)

    store.toggle()
    expect(store.open).toBe(true)
    expect(store.sessionKey).toBe(1)

    store.toggle()
    expect(store.open).toBe(false)

    store.toggle()
    expect(store.sessionKey).toBe(2)
  })

  it('openWith 写入引导命令，且只被消费一次', () => {
    const store = useOmpTerminalStore()
    store.openWith('omp update --self')

    expect(store.open).toBe(true)
    expect(store.consumeCommand()).toBe('omp update --self')
    // 项目切换重建终端时不能重复执行同一条命令
    expect(store.consumeCommand()).toBe('')
  })

  it('close 关闭面板并清空待执行命令', () => {
    const store = useOmpTerminalStore()
    store.openWith('bun update -g @oh-my-pi/pi-coding-agent')
    store.close()

    expect(store.open).toBe(false)
    expect(store.pendingCommand).toBe('')
    expect(store.consumeCommand()).toBe('')
  })
})

describe('终端运行态（顶栏按钮的「运行中」）', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  it('PTY 起来后计数加一，退出后归零', () => {
    const store = useOmpTerminalStore()
    expect(store.runningCount).toBe(0)

    store.markRunning('tab-1')
    expect(store.runningCount).toBe(1)

    store.markExited('tab-1')
    expect(store.runningCount).toBe(0)
  })

  it('旧会话的 pty-exit 晚到，不会把新会话的运行态清掉', () => {
    const store = useOmpTerminalStore()
    // sessionKey 递增换 tabId：旧会话的退出事件可能晚于新会话的 startPty
    store.markRunning('tab-1')
    store.markRunning('tab-2')

    store.markExited('tab-1')

    expect(store.runningCount).toBe(1)
    expect(store.runningTabs['tab-2']).toBe(true)
  })

  it('重复登记与重复销账都幂等', () => {
    const store = useOmpTerminalStore()
    store.markRunning('tab-1')
    store.markRunning('tab-1')
    expect(store.runningCount).toBe(1)

    store.markExited('tab-1')
    store.markExited('tab-1')
    expect(store.runningCount).toBe(0)
  })

  it('空 tabId 不登记（PTY 还没拿到 tabId 时不该把状态点亮）', () => {
    const store = useOmpTerminalStore()
    store.markRunning('')
    expect(store.runningCount).toBe(0)
  })

  it('写入新对象而不是原地改：一次改动一轮通知', () => {
    const store = useOmpTerminalStore()
    const before = store.runningTabs

    store.markRunning('tab-1')

    expect(store.runningTabs).not.toBe(before)
  })

  it('面板关闭不隐式清运行态：PTY 可能还在，退出由 pty-exit 事件说话', () => {
    const store = useOmpTerminalStore()
    store.markRunning('tab-1')
    store.close()

    expect(store.runningCount).toBe(1)
  })
})

describe('项目打开方式', () => {
  it('提供资源管理器与 VS Code 两项，默认资源管理器', () => {
    expect(OMP_OPEN_TARGETS).toEqual(['explorer', 'vscode'])
    expect(DEFAULT_OPEN_TARGET).toBe('explorer')
  })
})
