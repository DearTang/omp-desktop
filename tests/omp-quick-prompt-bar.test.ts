/**
 * 快捷提示词条：chip 只出文字，不再带图标。
 *
 * 提示词管理面板早已不展示/不维护图标，但输入区上沿的 chip 仍在渲染
 * `<MyIcon :name="item.icon" />`，于是会话态与新建任务态都会看到一排图标
 * （内置提示词还各自带一个，写死在 ompPrompts.ts 里，用户也无从更改）。
 * 这里锁住「chip 内不得出现任何图标节点」，同时确认 chip 本身仍正常渲染
 * （只断言没有图标会因为空 bar 而假通过）。
 */
import { beforeEach, describe, expect, it } from 'vitest'
import { mount } from '@vue/test-utils'
import ElementPlus from 'element-plus'
import { createPinia, setActivePinia } from 'pinia'
import { setupMyUII18n } from 'myui'
import QuickPromptBar from '@/views/workbench/components/QuickPromptBar.vue'
import { i18n } from '@/languages'

setupMyUII18n(i18n)

function mountBar(props: Record<string, unknown> = {}) {
  return mount(QuickPromptBar, {
    props: { cwd: '/tmp/demo-project', mode: 'session', ...props },
    attachTo: document.body,
    global: { plugins: [createPinia(), i18n, ElementPlus] },
  })
}

describe('快捷提示词条：图标已移除', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    localStorage.clear()
  })

  it('会话态：chip 渲染出文字，但一个图标节点都没有', async () => {
    const wrapper = mountBar()
    await wrapper.vm.$nextTick()

    const chips = wrapper.findAll('.qp-chip')
    expect(chips.length).toBeGreaterThan(0)
    // 图标既可能是 myui 的 .my-icon，也可能退化成裸 svg，两种都堵住
    expect(wrapper.findAll('.my-icon')).toHaveLength(0)
    expect(wrapper.findAll('svg')).toHaveLength(0)
    // chip 内只剩标签文字
    expect(chips[0].text()).toBe(chips[0].find('span').text())
    expect((chips[0].text() ?? '').trim().length).toBeGreaterThan(0)
  })

  it('新建任务态（welcome）同样不出图标', async () => {
    const wrapper = mountBar({ mode: 'welcome' })
    await wrapper.vm.$nextTick()

    expect(wrapper.findAll('.qp-chip').length).toBeGreaterThan(0)
    expect(wrapper.findAll('.my-icon')).toHaveLength(0)
    expect(wrapper.findAll('svg')).toHaveLength(0)
  })

  it('测量行（算 chip 宽度的隐藏副本）也不带图标，否则测量宽度与实际不符', async () => {
    const wrapper = mountBar()
    await wrapper.vm.$nextTick()

    const measure = wrapper.find('.qp-measure')
    expect(measure.exists()).toBe(true)
    expect(measure.findAll('.my-icon')).toHaveLength(0)
    expect(measure.findAll('svg')).toHaveLength(0)
  })
})
