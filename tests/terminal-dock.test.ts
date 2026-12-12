/**
 * 底部终端面板（TerminalDock）的三条契约。
 *
 * 1. 引导命令投递：设置页「在终端执行」的命令经 store.pendingCommand 送到
 *    Dock，再以 props 交给目标 tab 的 TerminalView（它读 props.autoRun /
 *    autoRunToken 起定时器）。这里用桩组件记录「TerminalView 渲染时实际
 *    读到的 props」——命令只要没走到这一步，omp 安装 / 更新引导就是点了没反应。
 * 2. tab 可键盘操作：role="tab" 的节点必须能聚焦，回车 / 空格能切换。
 * 3. 同名 tab 的序号按同名内的次序编，而不是按整列的位置。
 */
import { beforeEach, describe, expect, it } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { defineComponent, h } from 'vue'
import { flushPromises, mount } from '@vue/test-utils'
import { i18n } from '@/languages'
import { resolveTerminalTheme } from '@/config/terminalThemes'
import { useOmpTerminalStore } from '@/stores/modules/omp-terminal'
import TerminalDock from '@/views/workbench/components/TerminalDock.vue'

/** 渲染中的 TerminalView 桩按 tabId 记下最近一次渲染读到的 props */
const seen = new Map<string, { autoRun?: string; autoRunToken?: number; active?: boolean }>()

const TerminalViewStub = defineComponent({
  props: { tabId: String, cwd: String, ownerKey: String, active: Boolean, autoRun: String, autoRunToken: Number },
  setup(props) {
    return () => {
      seen.set(props.tabId ?? '', { autoRun: props.autoRun, autoRunToken: props.autoRunToken, active: props.active })
      return h('div', { class: 'terminal-stub', 'data-tab': props.tabId })
    }
  },
})

/** MyTooltip 只负责悬浮提示：原样渲染默认插槽，按钮才在 DOM 里 */
const Passthrough = defineComponent({
  props: ['content', 'placement'],
  setup(_, { slots }) {
    return () => slots.default?.()
  },
})

const OWNER = 'welcome:F:/proj'

function mountDock() {
  return mount(TerminalDock, {
    props: { cwd: 'F:/proj', ownerKey: OWNER },
    attachTo: document.body,
    global: {
      plugins: [i18n],
      stubs: { TerminalView: TerminalViewStub, MyTooltip: Passthrough, MyIcon: true },
    },
  })
}

describe('底部终端面板 · 引导命令投递', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    seen.clear()
  })

  it('引导命令打开面板：新建的终端收到命令，而不是空串', async () => {
    const store = useOmpTerminalStore()
    store.openWith('omp config list', OWNER, 'F:/proj')
    const wrapper = mountDock()
    await flushPromises()

    const tab = store.tabs[0]!
    expect(seen.get(tab.id)).toMatchObject({ autoRun: 'omp config list', autoRunToken: 1 })
    wrapper.unmount()
  })

  it('面板开着时再次下发同一条命令：已挂载的终端靠新序号再收到一次', async () => {
    const store = useOmpTerminalStore()
    store.openWith('omp config list', OWNER, 'F:/proj')
    const wrapper = mountDock()
    await flushPromises()
    const tab = store.tabs[0]!

    store.openWith('omp config list', OWNER, 'F:/proj')
    await flushPromises()

    expect(seen.get(tab.id)).toMatchObject({ autoRun: 'omp config list', autoRunToken: 2 })
    wrapper.unmount()
  })

  it('切到别的归属后命令不再挂着（切回来也不会重放）', async () => {
    const store = useOmpTerminalStore()
    store.openWith('omp config list', OWNER, 'F:/proj')
    const wrapper = mountDock()
    await flushPromises()
    const tab = store.tabs[0]!

    await wrapper.setProps({ ownerKey: 'task-b' })
    await flushPromises()
    expect(seen.get(tab.id)).toMatchObject({ autoRun: '', autoRunToken: 0 })

    await wrapper.setProps({ ownerKey: OWNER })
    await flushPromises()
    expect(seen.get(tab.id)).toMatchObject({ autoRun: '', autoRunToken: 0 })
    wrapper.unmount()
  })
})

describe('底部终端面板 · tab 栏', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    seen.clear()
  })

  it('tab 能聚焦，回车与空格都能切换活动终端', async () => {
    const store = useOmpTerminalStore()
    // toggle 打开面板并建首个 tab：active prop 只在面板开着时为真
    store.toggle(OWNER, 'F:/proj')
    const first = store.tabs[0]!.id
    const second = store.addTab(OWNER, 'F:/proj')
    const wrapper = mountDock()
    await flushPromises()

    const tabs = wrapper.findAll('.dock-tab')
    expect(tabs.map((tab) => tab.attributes('tabindex'))).toEqual(['0', '0'])

    await tabs[1]!.trigger('keydown', { key: 'Enter' })
    await flushPromises()
    expect(tabs[1]!.attributes('aria-selected')).toBe('true')
    expect(seen.get(second)?.active).toBe(true)

    await tabs[0]!.trigger('keydown', { key: ' ' })
    await flushPromises()
    expect(seen.get(first)?.active).toBe(true)
    expect(seen.get(second)?.active).toBe(false)
    wrapper.unmount()
  })

  it('同名 tab 的序号按同名内的次序编，不跟着整列位置漂移', async () => {
    const store = useOmpTerminalStore()
    store.addTab(OWNER, 'F:/c/other')
    store.addTab(OWNER, 'F:/a/app')
    store.addTab(OWNER, 'F:/b/app')
    const wrapper = mountDock()
    await flushPromises()

    expect(wrapper.findAll('.dock-tab-label').map((label) => label.text())).toEqual(['other', 'app 1', 'app 2'])
    wrapper.unmount()
  })

  it('头部运行中徽标按当前归属统计，不被其他归属的后台终端点亮', async () => {
    const store = useOmpTerminalStore()
    const otherTab = store.addTab('task-other', 'F:/other')
    store.markRunning(otherTab, 'F:/other', 'task-other')
    const ownTab = store.addTab(OWNER, 'F:/proj')
    const wrapper = mountDock()
    await flushPromises()

    // 只有别处在跑：当前归属头部不应显示「运行中」
    expect(wrapper.find('.dock-running').exists()).toBe(false)

    // 当前归属跑起来才显示
    store.markRunning(ownTab, 'F:/proj', OWNER)
    await flushPromises()
    expect(wrapper.find('.dock-running').exists()).toBe(true)
    wrapper.unmount()
  })
})

describe('终端毛玻璃背景主题解析', () => {
  const emptyStyles = { getPropertyValue: () => '' } as unknown as CSSStyleDeclaration

  it('auto 与同明暗预设返回全透明背景，由外层容器呈现毛玻璃效果', () => {
    expect(resolveTerminalTheme('auto', true, emptyStyles).background).toBe('rgba(0, 0, 0, 0)')
    expect(resolveTerminalTheme('auto', false, emptyStyles).background).toBe('rgba(0, 0, 0, 0)')
    expect(resolveTerminalTheme('solarized-dark', true, emptyStyles).background).toBe('rgba(0, 0, 0, 0)')
    expect(resolveTerminalTheme('light', false, emptyStyles).background).toBe('rgba(0, 0, 0, 0)')
  })

  it('跨明暗预设保留半透明底色以保证文字可读性', () => {
    const lightInDark = resolveTerminalTheme('light', true, emptyStyles, 1)
    expect(lightInDark.background).toBe('rgba(255, 255, 255, 0.85)')
    const darkInLight = resolveTerminalTheme('solarized-dark', false, emptyStyles, 1)
    expect(darkInLight.background).toBe('rgba(0, 43, 54, 0.85)')
  })
})
