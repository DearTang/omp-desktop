/**
 * 人格稀释提醒的判定逻辑（ContextPanel 的 showPersonaDilution）：
 * 阈值、有人格/无人格两种前提、以及边界值。
 *
 * 判定式从组件里原样复刻是不行的（会随组件漂移），所以这里挂载组件本身，
 * 用 props 驱动三种组合，断言提示块的出现与否。
 */
import { afterEach, describe, expect, it } from 'vitest'
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import ElementPlus from 'element-plus'
import { setupMyUII18n } from 'myui'
import { createPinia } from 'pinia'
import { i18n } from '@/languages'
import ContextPanel from '@/views/workbench/components/ContextPanel.vue'
import type { AgentStatus } from '@/services/omp/transcript'

setupMyUII18n(i18n)
enableAutoUnmount(afterEach)

function statusWith(percent: number): AgentStatus {
  // contextPercent 是 omp 上报口径，组件优先用它；breakdown 六项与 contextWindow
  // 都必须给全——组件的分类网格逐项读 breakdown，窗口为 0 时 capacityPercent
  // 直接判 0（阈值提醒也就永远不出现）
  const breakdown = { messages: 0, systemTools: 0, mcpTools: 0, skills: 0, systemPrompt: 0, other: 0 }
  return { contextPercent: percent, contextTokens: percent, contextWindow: 100, contextBreakdown: breakdown } as unknown as AgentStatus
}

function mountPanel(status: AgentStatus, persona?: string) {
  return mount(ContextPanel, {
    props: { status, persona },
    global: { plugins: [createPinia(), i18n, ElementPlus] },
  })
}

describe('人格稀释提醒', () => {
  it('有人格且占用过阈值时出现，并带上人格名与交接入口', async () => {
    const wrapper = mountPanel(statusWith(72), '资深数据工程师')
    await flushPromises()
    const notice = wrapper.find('.panel-notice')
    expect(notice.exists()).toBe(true)
    expect(notice.text()).toContain('资深数据工程师')
    // 出路是交接摘要：按钮文案走 actionHandoff 词条
    const handoff = wrapper.findAll('.panel-notice button, .panel-actions button').find((btn) => /交接|Handoff/i.test(btn.text()))
    expect(handoff).toBeTruthy()
  })

  it('没人格的会话不出现（阈值再高也不提示）', async () => {
    const wrapper = mountPanel(statusWith(95))
    await flushPromises()
    expect(wrapper.find('.panel-notice').exists()).toBe(false)
  })

  it('占用未到阈值时不出现（60% 是下限）', async () => {
    const wrapper = mountPanel(statusWith(45), '资深数据工程师')
    await flushPromises()
    expect(wrapper.find('.panel-notice').exists()).toBe(false)
  })

  it('恰好等于阈值时出现（>= 判定）', async () => {
    const wrapper = mountPanel(statusWith(60), '资深数据工程师')
    await flushPromises()
    expect(wrapper.find('.panel-notice').exists()).toBe(true)
  })
})
