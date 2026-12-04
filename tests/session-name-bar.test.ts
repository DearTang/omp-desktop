/**
 * 顶栏会话名称框 + 信息栏展开/收起。
 *
 * 背景（用户 2026-10-29 提）：会话信息栏（消息流顶部状态条）位置有限，窄窗口下
 * 它的次级读数会被逐级收纳（statusHideLevel），而会话名是最占宽度的一项——
 * 读数反而被挤掉。改造：名称搬到工作台顶栏（项目栏）居中的名称框，信息栏只放
 * 读数；点名称框展开/收起信息栏，默认展开态可在设置里选。
 *
 * 这里钉住四件事：
 *  1. 名称框的交互契约：单击 toggle、双击 open-details、箭头方向跟随展开态；
 *  2. 名称只出现在顶栏名称框里，信息栏模板/样式都不再持有它；
 *  3. 展开态解析：单会话临时态（sessionUi.infoBarExpanded）优先，
 *     null 时跟随设置默认值（settings.sessionInfoBarExpanded）；
 *  4. 设置页开关与词条双语齐备（漏 en 词条 = 英文界面裸 key）。
 */
import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest'
import { nextTick } from 'vue'
import { mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import ElementPlus from 'element-plus'
import { i18n } from '@/languages'
import { setupMyUII18n } from 'myui'
import SessionNameBar from '@/views/workbench/components/SessionNameBar.vue'
import TranscriptPane from '@/views/workbench/components/TranscriptPane.vue'
import { createTranscriptState } from '@/services/omp/transcript'
import { useSessionUi, discardSessionUi } from '@/views/workbench/components/session-ui-state'
import { useOmpSettingsStore } from '@/stores/modules/omp-settings'
import type { OmpSession } from '@/services/omp/rpc-client'

setupMyUII18n(i18n)

const ROOT = process.cwd()
const read = (file: string) => readFileSync(resolve(ROOT, file), 'utf8')

/** happy-dom 的 ResizeObserver 是空实现；TranscriptPane 挂载即 new 一个 */
vi.stubGlobal(
  'ResizeObserver',
  class {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  },
)

function makeSession(name = '重构会话信息栏') {
  const state = createTranscriptState()
  state.status.sessionName = name
  state.status.sessionId = 'sess-1'
  return {
    tabId: 'tab-name-bar',
    cwd: 'F:/demo',
    isReady: true,
    state,
    historyProgress: { value: { loading: false, loaded: 0, total: 0, retained: 0, truncated: false, error: '' } },
    loadFullHistory: async () => undefined,
    refreshState: async () => undefined,
    refreshSessionStats: async () => undefined,
    renameSession: async () => undefined,
  }
}

function mountPane(session: ReturnType<typeof makeSession>) {
  return mount(TranscriptPane, {
    props: { session: session as unknown as OmpSession },
    global: { plugins: [ElementPlus, i18n] },
    attachTo: document.body,
  })
}

describe('会话名称框（SessionNameBar）', () => {
  const mountBar = (props: { title: string; expanded: boolean }) =>
    mount(SessionNameBar, { props, global: { plugins: [i18n] } })

  it('展示会话名，箭头方向跟随信息栏展开态', () => {
    const expanded = mountBar({ title: '会话甲', expanded: true })
    expect(expanded.text()).toContain('会话甲')
    expect(expanded.find('.session-name-box').attributes('aria-expanded')).toBe('true')
    expect(expanded.find('.session-name-box').classes()).not.toContain('is-collapsed')

    const collapsed = mountBar({ title: '会话甲', expanded: false })
    expect(collapsed.find('.session-name-box').attributes('aria-expanded')).toBe('false')
    expect(collapsed.find('.session-name-box').classes()).toContain('is-collapsed')
    expanded.unmount()
    collapsed.unmount()
  })

  it('单击请求展开/收起，双击请求打开会话详情', async () => {
    const wrapper = mountBar({ title: '会话甲', expanded: true })
    await wrapper.find('.session-name-box').trigger('click')
    expect(wrapper.emitted('toggle')).toHaveLength(1)
    expect(wrapper.emitted('open-details')).toBeUndefined()

    await wrapper.find('.session-name-box').trigger('dblclick')
    expect(wrapper.emitted('open-details')).toHaveLength(1)
    // 双击不额外触发 toggle（trigger 只派发那一个事件，不合成前置 click）
    expect(wrapper.emitted('toggle')).toHaveLength(1)
    wrapper.unmount()
  })

  it('根元素就是药丸本体（顶栏行内项，不再自带整行包裹）', () => {
    const wrapper = mountBar({ title: '会话甲', expanded: true })
    expect(wrapper.element.tagName).toBe('BUTTON')
    expect(wrapper.classes()).toContain('session-name-box')
    wrapper.unmount()
  })
})

describe('信息栏展开态与详情面板（TranscriptPane 侧）', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    localStorage.clear()
    document.body.innerHTML = ''
  })

  afterEach(() => {
    discardSessionUi('tab-name-bar')
  })

  it('默认展开（设置默认值 true）：信息栏可见，且模板/样式里都没有会话名', async () => {
    const wrapper = mountPane(makeSession())
    await nextTick()

    expect(wrapper.find('.status-bar').isVisible()).toBe(true)
    // 名称已不在信息栏里（最占宽度的一项搬去顶栏，读数才有地方站）
    expect(wrapper.find('.status-bar').text()).not.toContain('重构会话信息栏')
    expect(read('src/views/workbench/components/TranscriptPane.vue')).not.toContain('status-title')
    // 名称框不再挂在消息流里（根元素的第一个子节点就是状态条）
    expect(wrapper.find('.transcript-pane .session-name-box').exists()).toBe(false)
    wrapper.unmount()
  })

  it('收起态由 sessionUi.infoBarExpanded 驱动，v-show 折叠', async () => {
    const wrapper = mountPane(makeSession())
    await nextTick()
    expect(wrapper.find('.status-bar').isVisible()).toBe(true)

    useSessionUi(() => 'tab-name-bar').value.infoBarExpanded = false
    await nextTick()
    expect(wrapper.find('.status-bar').isVisible()).toBe(false)
    expect(wrapper.find('.transcript-pane').classes()).toContain('info-collapsed')
    wrapper.unmount()
  })

  it('设置里选默认隐藏时，新会话的信息栏起步就是收起的', async () => {
    useOmpSettingsStore().sessionInfoBarExpanded = false
    const wrapper = mountPane(makeSession())
    await nextTick()
    expect(wrapper.find('.status-bar').isVisible()).toBe(false)
    wrapper.unmount()
  })

  it('详情面板由 sessionUi.infoOpen 驱动（入口在顶栏名称框的双击）', async () => {
    const wrapper = mountPane(makeSession())
    await nextTick()
    expect(wrapper.find('.session-info-panel').exists()).toBe(false)

    useSessionUi(() => 'tab-name-bar').value.infoOpen = true
    await nextTick()
    const panel = wrapper.find('.session-info-panel')
    expect(panel.exists()).toBe(true)
    // 面板里仍保留改名 / 复制 ID / 导出 / 关闭等动作
    expect(panel.text()).toContain('重构会话信息栏')

    // 关闭按钮写回同一个开关
    await panel.find('.info-close').trigger('click')
    await nextTick()
    expect(wrapper.find('.session-info-panel').exists()).toBe(false)
    wrapper.unmount()
  })

  it('信息栏收起时任务面板与「加载更早」贴到消息区最顶上', () => {
    const pane = read('src/views/workbench/components/TranscriptPane.vue')
    // 「加载更早」用负边距抵消 message-list 上内边距，与右上角任务面板同一条顶线
    expect(pane).toMatch(/\.transcript-pane\.info-collapsed \.load-earlier \{[\s\S]{0,120}?margin-top: -\$space-4;/)
    // 任务面板（HUD）的收起档在宿主里：顶到 0，不留缝
    const workbench = read('src/views/workbench/index.vue')
    expect(workbench).toMatch(/\.session-pane\.info-collapsed \.session-hud-rail \{[\s\S]{0,120}?top: 0;/)
  })
})

describe('接线与词条', () => {
  it('名称框挂在工作台顶栏（项目栏）居中，只欢迎态之外渲染', () => {
    const page = read('src/views/workbench/index.vue')
    // 顶栏模板：两个 project-flex 之间夹着名称框（居中）
    const at = page.indexOf('<SessionNameBar')
    expect(at).toBeGreaterThan(0)
    const around = page.slice(Math.max(0, at - 900), at + 900)
    // 统计入口是纯图标按钮（原位置让给新建任务的位置，文字标签已删）
    expect(page).toContain('@click="statsOpen = true"')
    expect(page).toContain(':aria-label="t(\'omp.sessionStatsTitle\')"')
    const statsAt = page.indexOf('@click="statsOpen = true"')
    const statsBlock = page.slice(statsAt, page.indexOf('</button>', statsAt))
    expect(statsBlock).not.toContain('<span>')
    // 前后各一个弹性占位：两个等分 spacer 把名称框顶到顶栏中线
    expect(around.match(/<span class="project-flex" \/>/g)?.length).toBe(2)
    // 只在会话态渲染（欢迎态没有会话可命名）
    expect(page).toMatch(/<SessionNameBar\s+v-if="activeTask && activeSession"/)
    // 两个出口：单击切展开态、双击开详情（详情开关经 openSessionInfo 写 sessionUi）
    expect(page).toContain('@toggle="toggleInfoBar"')
    expect(page).toContain('@open-details="openSessionInfo"')
    // 展示状态与动作已迁到面板 composable；入口只负责接线
    const panels = read('src/views/workbench/components/use-workbench-panels.ts')
    expect(panels).toContain('sessionUi.value.infoOpen = true')
    expect(panels).toContain('sessionUi.value.infoBarExpanded ?? settings.sessionInfoBarExpanded')
    expect(panels).toContain('activeSession.value?.state.status.sessionName')
  })

  it('设置页提供默认展开开关，store 默认 true', () => {
    const store = read('src/stores/modules/omp-settings.ts')
    expect(store).toContain('sessionInfoBarExpanded: true')

    const page = read('src/views/settings/index.vue')
    expect(page).toContain('settings.sessionInfoBarExpanded')
    expect(page).toContain("t('omp.sessionInfoBarLabel')")
    expect(page).toContain("t('omp.sessionInfoBarHint')")
  })

  it('会话显示状态：infoBarExpanded 默认 null（跟随设置），infoOpen 默认关', () => {
    const state = read('src/views/workbench/components/session-ui-state.ts')
    expect(state).toContain('infoBarExpanded: null')
    expect(state).toContain('infoOpen: false')
  })

  it('中英文词条齐备，旧的会话名提示词已移除', () => {
    for (const file of ['src/languages/modules/zh.ts', 'src/languages/modules/en.ts']) {
      const text = read(file)
      expect(text).toMatch(/sessionNameBarTip: '[^']+'/)
      expect(text).toMatch(/sessionInfoBarLabel: '[^']+'/)
      expect(text).toMatch(/sessionInfoBarHint: '[^']+'/)
      // 旧键删干净：信息栏里再也不会有「单击查看会话 ID」那个入口
      expect(text).not.toContain('sessionInfoTip')
    }
  })
})
