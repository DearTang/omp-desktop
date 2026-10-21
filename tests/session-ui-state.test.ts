import { computed } from 'vue'
import { describe, expect, it } from 'vitest'
import { discardSessionUi, useSessionUi } from '@/views/workbench/components/session-ui-state'

/**
 * 会话显示态隔离：工作台是单组件实例 + 切换 activeSession，
 * 组件级 ref 天然跨会话共享（会话 A 展开任务面板后切到 B 仍停着）。
 * 这里验证按 tabId 隔离、默认值、关闭清理三个契约。
 */
describe('会话显示状态隔离', () => {
  it('同一 tabId 读写同一份，不同 tabId 互不串', () => {
    const a = computed(() => useSessionUi(() => 'tab-a').value)
    const b = computed(() => useSessionUi(() => 'tab-b').value)

    a.value.btwOpen = true
    a.value.hudCollapsed = true
    expect(b.value.btwOpen).toBe(false)
    expect(b.value.hudCollapsed).toBe(false)

    b.value.historyOpen = true
    expect(a.value.historyOpen).toBe(false)
    expect(a.value.btwOpen).toBe(true)
  })

  it('默认值与 TaskHudPanel 原默认一致：进程/智能体展开、终端收起', () => {
    const ui = computed(() => useSessionUi(() => 'tab-defaults').value)
    expect(ui.value.hudProcOpen).toBe(true)
    expect(ui.value.hudAgentsOpen).toBe(true)
    expect(ui.value.hudTerminalOpen).toBe(false)
    expect(ui.value.hudCollapsed).toBe(false)
    expect(ui.value.historyViewMode).toBe('list')
  })

  it('空 tabId（欢迎态）走占位对象，不与任何真实会话共享', () => {
    const orphan = computed(() => useSessionUi(() => '').value)
    const real = computed(() => useSessionUi(() => 'tab-real').value)

    orphan.value.memoriesOpen = true
    expect(real.value.memoriesOpen).toBe(false)

    // 欢迎态占位不进取缔表：real 关闭后再次取到的是全新默认值
    discardSessionUi('tab-real')
    real.value.memoriesOpen = true
    discardSessionUi('tab-real')
    expect(computed(() => useSessionUi(() => 'tab-real').value).value.memoriesOpen).toBe(false)
  })
})
