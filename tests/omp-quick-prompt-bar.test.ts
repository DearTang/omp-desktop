/**
 * 快捷提示词条：chip 只出文字，不再带图标。
 *
 * 提示词管理面板早已不展示/不维护图标，但输入区上沿的 chip 仍在渲染
 * `<MyIcon :name="item.icon" />`，于是会话态与新建任务态都会看到一排图标
 * （内置提示词还各自带一个，写死在 ompPrompts.ts 里，用户也无从更改）。
 * 这里锁住「chip 内不得出现任何图标节点」，同时确认 chip 本身仍正常渲染
 * （只断言没有图标会因为空 bar 而假通过）。
 *
 * 注意断言范围是 `.qp-chip` 而不是整棵树：行首的「新增 / 提示词管理」按钮
 * （`.qp-action`）与临时 chip 上的删除 x 都是**有意的图标控件**，
 * 守卫的是「提示词 chip 不带图标」这一条，不是「这一排不许出现图标」。
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mount } from '@vue/test-utils'
import type { VueWrapper } from '@vue/test-utils'
import ElementPlus from 'element-plus'
import { createPinia, setActivePinia } from 'pinia'
import { setupMyUII18n } from 'myui'
import QuickPromptBar from '@/views/workbench/components/QuickPromptBar.vue'
import { i18n } from '@/languages'

setupMyUII18n(i18n)

function mountBar(props: Record<string, unknown> = {}): VueWrapper {
  return mount(QuickPromptBar, {
    props: { cwd: '/tmp/demo-project', mode: 'session', ...props },
    attachTo: document.body,
    global: { plugins: [createPinia(), i18n, ElementPlus] },
  })
}

/** 项目提示词 chip：行首固定组（.qp-prefix）里的临时 chip 与按钮不计入 */
const PROJECT_CHIP = '.quick-prompt-bar > .qp-chip'

describe('快捷提示词条：图标已移除', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    localStorage.clear()
    sessionStorage.clear()
    document.body.innerHTML = ''
  })

  afterEach(() => {
    document.body.innerHTML = ''
  })

  it('会话态：chip 渲染出文字，但一个图标节点都没有', async () => {
    const wrapper = mountBar()
    await wrapper.vm.$nextTick()

    const chips = wrapper.findAll(PROJECT_CHIP)
    expect(chips.length).toBeGreaterThan(0)
    // 图标既可能是 myui 的 .my-icon，也可能退化成裸 svg，两种都堵住
    expect(chips[0].findAll('.my-icon')).toHaveLength(0)
    expect(chips[0].findAll('svg')).toHaveLength(0)
    // chip 内只剩标签文字
    expect(chips[0].text()).toBe(chips[0].find('span').text())
    expect((chips[0].text() ?? '').trim().length).toBeGreaterThan(0)
  })

  it('新建任务态（welcome）同样不出图标', async () => {
    const wrapper = mountBar({ mode: 'welcome' })
    await wrapper.vm.$nextTick()

    const chips = wrapper.findAll(PROJECT_CHIP)
    expect(chips.length).toBeGreaterThan(0)
    for (const chip of chips) {
      expect(chip.findAll('.my-icon')).toHaveLength(0)
      expect(chip.findAll('svg')).toHaveLength(0)
    }
  })

  it('测量行（算 chip 宽度的隐藏副本）也不带图标，否则测量宽度与实际不符', async () => {
    const wrapper = mountBar()
    await wrapper.vm.$nextTick()

    const measure = wrapper.find('.qp-measure')
    expect(measure.exists()).toBe(true)
    // 只查 chip 副本：行首固定组副本里「新增 / 管理」按钮的图标是有意保留的
    //（它必须和真实行的按钮同宽，否则预留宽度算不准）。
    for (const chip of measure.findAll('.qp-chip')) {
      expect(chip.findAll('.my-icon')).toHaveLength(0)
      expect(chip.findAll('svg')).toHaveLength(0)
    }
    // 固定组副本与真实行同构（同一 class、同样的子节点结构）
    expect(measure.find('.qp-prefix').exists()).toBe(true)
  })

  it('放不下时「更多」渲染在真实行，可见 chip 数量随之减少', async () => {
    // 宽度用打桩给：happy-dom 没有布局引擎，offsetWidth/clientWidth 恒为 0，
    // 而溢出算法正是靠这两者判断「放不放得下」（宽度为 0 时算法直接放弃）。
    const widths: Record<string, number> = { 'qp-prefix': 26, 'qp-chip': 60, 'qp-more': 40 }
    const proto = HTMLElement.prototype as unknown as Record<string, unknown>
    const originalOffset = Object.getOwnPropertyDescriptor(proto, 'offsetWidth')
    const originalClient = Object.getOwnPropertyDescriptor(proto, 'clientWidth')
    const classOf = (el: Element) => (typeof el.className === 'string' ? el.className : '')
    Object.defineProperty(proto, 'offsetWidth', {
      configurable: true,
      get(this: HTMLElement) {
        for (const [token, width] of Object.entries(widths)) {
          if (classOf(this).split(' ').includes(token)) return width
        }
        return 0
      },
    })
    Object.defineProperty(proto, 'clientWidth', {
      configurable: true,
      get(this: HTMLElement) {
        return classOf(this).includes('quick-prompt-bar') ? 300 : 0
      },
    })

    try {
      const wrapper = mountBar()
      await wrapper.vm.$nextTick()
      await wrapper.vm.$nextTick()

      const bar = wrapper.find('.quick-prompt-bar')
      // 真实行的「更多」是能点的那个（MyPopover 的触发器，包在 .my-popover__trigger
      // 锚点里），不是测量行里的副本。v1.47.7 起 MyPopover 根是锚点 span，触发器
      // 是它的子元素，所以不能再断言「bar 的直接子级」。
      expect(bar.findAll('.my-popover__trigger .qp-more').length).toBe(1)
      // 放不下的 chip 收进「更多」，行内只留放得下的那几个
      const visible = bar.findAll(':scope > .qp-chip').length
      const all = wrapper.findAll('.qp-measure .qp-chip').length
      expect(visible).toBeGreaterThan(0)
      expect(visible).toBeLessThan(all)
    } finally {
      if (originalOffset) Object.defineProperty(proto, 'offsetWidth', originalOffset)
      if (originalClient) Object.defineProperty(proto, 'clientWidth', originalClient)
    }
  })
})
