/**
 * 详情副窗口的面板开关：按需打开、多开、逐个关闭。
 *
 * 之前顶栏常驻四枚 tab（子agent / 终端 / 项目 / Git），等于「打开副窗口就都摆出来」；
 * 现在顶栏只列已打开的面板，每个标签自带 ×，「+」菜单只列还没打开的。
 * 状态模型在 session-ui-state.ts（openSidePanel / closeSidePanel），
 * 顶栏与「+」菜单在 TaskSidePanel.vue —— 前者按行为断言，后者按源码契约断言
 * （完整挂载要拉起文件树 / PTY 整条链路）。
 */
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import {
  closeSidePanel,
  openSidePanel,
  useSessionUi,
  type SessionUiState,
} from '@/views/workbench/components/session-ui-state'

const read = (file: string): string => readFileSync(file, 'utf8')
const PANEL = read('src/views/workbench/components/TaskSidePanel.vue')
const PANELS = read('src/views/workbench/components/use-workbench-panels.ts')
const FILES = read('src/views/workbench/components/use-workbench-files.ts')
const WORKBENCH = read('src/views/workbench/index.vue')

let sessionSeq = 0
/** 每个用例独立的会话键：显示状态按会话隔离，共用一份会互相污染 */
function freshUi(): SessionUiState {
  sessionSeq += 1
  return useSessionUi(() => `test-session-${sessionSeq}`).value
}

describe('副窗口面板状态', () => {
  it('面板默认一个都不打开：打开副窗口不会自带任何面板', () => {
    expect(freshUi().sideTabs).toEqual([])
    expect(freshUi().sideTab).toBe('')
  })

  it('打开已有面板只切激活，不重复入列', () => {
    const ui = freshUi()
    openSidePanel(ui, 'files')
    openSidePanel(ui, 'git')
    openSidePanel(ui, 'files')
    expect(ui.sideTabs).toEqual(['files', 'git'])
    expect(ui.sideTab).toBe('files')
  })

  it('标签顺序固定：先打开 Git 再打开子agent，标签仍按面板定义顺序排列', () => {
    const ui = freshUi()
    openSidePanel(ui, 'git')
    openSidePanel(ui, 'agents')
    expect(ui.sideTabs).toEqual(['agents', 'git'])
    expect(ui.sideTab).toBe('agents')
  })

  it('关闭当前面板后激活右邻，没有右邻取左邻', () => {
    const ui = freshUi()
    openSidePanel(ui, 'agents')
    openSidePanel(ui, 'terminal')
    openSidePanel(ui, 'git')
    ui.sideTab = 'terminal'
    expect(closeSidePanel(ui, 'terminal')).toBe(true)
    expect(ui.sideTabs).toEqual(['agents', 'git'])
    expect(ui.sideTab).toBe('git')

    closeSidePanel(ui, 'git')
    expect(ui.sideTabs).toEqual(['agents'])
    expect(ui.sideTab).toBe('agents')
  })

  it('关掉非激活面板不改变当前选中', () => {
    const ui = freshUi()
    openSidePanel(ui, 'agents')
    openSidePanel(ui, 'files')
    expect(closeSidePanel(ui, 'agents')).toBe(true)
    expect(ui.sideTabs).toEqual(['files'])
    expect(ui.sideTab).toBe('files')
  })

  it('关掉最后一个面板返回 false：宿主据此收起副窗口', () => {
    const ui = freshUi()
    openSidePanel(ui, 'git')
    expect(closeSidePanel(ui, 'git')).toBe(false)
    expect(ui.sideTabs).toEqual([])
    expect(ui.sideTab).toBe('')
  })
})

describe('副窗口顶栏契约', () => {
  it('顶栏只渲染已打开的面板，未打开的不出现在标签条里', () => {
    expect(PANEL).toContain('allowedTabs.value.filter((tab) => sessionUi.value.sideTabs.includes(tab.key))')
    expect(PANEL).toContain('v-for="tab in tabs"')
    // 常驻四枚的历史写法必须消失
    expect(PANEL).not.toMatch(/const TABS: Array/)
  })

  it('每个标签都有独立关闭按钮，且不嵌套在 button 里（HTML 不允许）', () => {
    const tabBlock = PANEL.match(/v-for="tab in tabs"[\s\S]{0,1600}?<\/div>/)?.[0] ?? ''
    expect(tabBlock).toContain('role="tab"')
    expect(tabBlock).toContain('class="side-tab-close"')
    expect(tabBlock).toContain('@click.stop="closePanel(tab.key)"')
  })

  it('「+」菜单只列尚未打开的面板，选中后走统一的打开路径', () => {
    expect(PANEL).toMatch(/addMenuItems[\s\S]{0,240}?filter\(\(tab\) => !sessionUi\.value\.sideTabs\.includes\(tab\.key\)\)/)
    expect(PANEL).toContain('<MyDropdown v-if="addMenuItems.length"')
    expect(PANEL).toContain('@command="onAddCommand"')
    expect(PANEL).toMatch(/openSidePanel\(sessionUi\.value, tab\)/)
  })

  it('关闭整个副窗口会清空面板列表（不是只清激活）', () => {
    const closeWindow = PANEL.match(/function closeWindow[\s\S]{0,400}?\n\}/)?.[0] ?? ''
    expect(closeWindow).toContain('sessionUi.value.sideTabs = []')
    expect(closeWindow).toContain("sessionUi.value.sideTab = ''")
  })

  it('所有入口都走 openSidePanel，不再直接给 sideTab 赋值', () => {
    for (const source of [PANELS, FILES]) {
      expect(source).not.toMatch(/sessionUi\.value\.sideTab = '(agents|terminal|files|git)'/)
      expect(source).not.toMatch(/ui\.sideTab = 'files'/)
    }
    expect(PANELS).toContain("openSidePanel(sessionUi.value, 'agents')")
    expect(PANELS).toContain("openSidePanel(sessionUi.value, 'terminal')")
  })

  it('副窗口显隐只看已打开列表，不看当前激活', () => {
    expect(WORKBENCH).toMatch(/v-if="sessionUi\.sideTabs\.length"/)
    expect(PANELS).toContain('const sideWindowOpen = computed(() => sessionUi.value.sideTabs.length > 0)')
  })
})
