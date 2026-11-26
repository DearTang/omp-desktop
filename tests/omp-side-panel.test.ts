import { describe, expect, it } from 'vitest'
import { mount } from '@vue/test-utils'
import ElementPlus from 'element-plus'
import { setupMyUII18n } from 'myui'
import { i18n } from '@/languages'
import TaskSidePanel from '@/views/workbench/components/TaskSidePanel.vue'
import type { AgentRun, TerminalRun } from '@/views/workbench/components/task-hud'
import type { SubagentView } from '@/services/omp/transcript'

setupMyUII18n(i18n)

/**
 * 右侧详情窗口（TaskSidePanel）的行为守护。
 *
 * 用户报的问题：任务面板里的终端条目「点了没反应、看不到内容」，子智能体详情
 * 只能挤在右上角浮层里。这一层守三件事：三 tab 能切、分组计数对、点条目能换详情。
 */

function agent(id: string, state: AgentRun['state'], label = id): AgentRun {
  return { id, label, status: 'success', state, prompt: `任务 ${id}`, output: `输出 ${id}`, background: false }
}

function run(id: string, state: TerminalRun['state']): TerminalRun {
  return { id, command: `cmd ${id}`, commandFull: `cmd ${id}`, status: 'success', state, output: `输出 ${id}`, background: false }
}

function subagent(id: string, status: string): SubagentView {
  return { id, index: 0, agent: 'scout', status: status as SubagentView['status'], description: `后台 ${id}`, lastUpdate: 0 }
}

let seq = 0
/** 每个用例独立 tabId：session-ui-state 按 tabId 持久化，共用会串选中态 */
function mountPanel(agents: AgentRun[] = [], runs: TerminalRun[] = [], detached: SubagentView[] = []) {
  return mount(TaskSidePanel, {
    props: { tabId: `tab-${(seq += 1)}`, agents, runs, detached },
    global: { plugins: [i18n, ElementPlus] },
  })
}

describe('右侧详情窗口', () => {
  it('四个 tab 都在（侧问已改为独立对话框，Git 由弹窗迁入副窗口），初始都不选中', () => {
    const wrapper = mountPanel()
    const tabs = wrapper.findAll('.side-tab')
    expect(tabs).toHaveLength(4)
    expect(tabs.map((tab) => tab.text())).toEqual(['子智能体目录', '终端输出', '项目文件', 'Git'])
    expect(wrapper.find('.side-tab.is-active').exists()).toBe(false)
    // 侧问不在这里：它是往会话发消息的写操作，已改为居中对话框
    expect(wrapper.text()).not.toContain('侧问')
    wrapper.unmount()
  })

  it('project-only（无会话宿主）：只保留项目文件与 Git 两个 tab', () => {
    const wrapper = mount(TaskSidePanel, {
      props: { projectOnly: true, agents: [], runs: [], detached: [] },
      global: { plugins: [i18n, ElementPlus] },
    })
    expect(wrapper.findAll('.side-tab').map((tab) => tab.text())).toEqual(['项目文件', 'Git'])
    wrapper.unmount()
  })

  it('项目文件 tab：无工作区时给提示而不是空树', async () => {
    const wrapper = mountPanel()
    await wrapper.findAll('.side-tab')[2]!.trigger('click')
    expect(wrapper.find('.side-files').exists()).toBe(true)
    // 树不渲染（没有根可列），空态文案说明原因
    expect(wrapper.find('.file-tree').exists()).toBe(false)
    expect(wrapper.text()).toContain('当前会话没有工作区')
    wrapper.unmount()
  })

  it('tab 角标：终端条数只挂终端 tab，项目文件 tab 不显示条数', async () => {
    // 审查发现：tabCount 只特判 agents，files tab 落进默认分支、
    // 把终端调用条数显示到项目文件 tab 上
    const wrapper = mountPanel([], [run('r1', 'success'), run('r2', 'success')])
    const tabs = wrapper.findAll('.side-tab')
    expect(tabs[1]!.find('.side-tab-n').exists(), '终端 tab 应显示条数角标').toBe(true)
    expect(tabs[2]!.find('.side-tab-n').exists(), '项目文件 tab 不应有终端条数角标').toBe(false)
    wrapper.unmount()
  })

  it('项目文件 tab：有工作区时渲染文件树', async () => {
    const wrapper = mountPanel()
    // 树自己懒加载根目录；命令层在 node 下不可用（canInvokeCommands 为假），
    // 这里只验证「有工作区就挂树、不再显示无工作区提示」
    await wrapper.setProps({ workspace: 'F:/demo' })
    await wrapper.findAll('.side-tab')[2]!.trigger('click')
    expect(wrapper.find('.file-tree').exists()).toBe(true)
    expect(wrapper.text()).not.toContain('当前会话没有工作区')
    wrapper.unmount()
  })

  it('点 tab 切到对应内容，再点一次收起（两个都收起即恢复全宽对话）', async () => {
    const wrapper = mountPanel([agent('a1', 'success')], [run('r1', 'success')])

    await wrapper.findAll('.side-tab')[0]!.trigger('click')
    expect(wrapper.find('.side-tab.is-active').text()).toContain('子智能体目录')
    expect(wrapper.find('.side-group').exists()).toBe(true)

    await wrapper.findAll('.side-tab')[1]!.trigger('click')
    expect(wrapper.find('.side-tab.is-active').text()).toContain('终端输出')

    // 再点一次同一枚：收起到「无选中」，宿主据此不渲染本组件
    await wrapper.findAll('.side-tab')[1]!.trigger('click')
    expect(wrapper.find('.side-tab.is-active').exists()).toBe(false)
    expect(wrapper.find('.side-pane').exists()).toBe(false)
    wrapper.unmount()
  })

  it('子智能体按「正在运行 / 已结束」分组，点条目换成详情', async () => {
    const wrapper = mountPanel([
      agent('a1', 'running', '在跑的'),
      agent('a2', 'success', '跑完的'),
      agent('a3', 'failed', '失败的'),
    ])
    await wrapper.findAll('.side-tab')[0]!.trigger('click')

    const titles = wrapper.findAll('.side-group-title').map((h) => h.text())
    expect(titles[0]).toContain('正在运行')
    expect(titles[0]).toContain('1')
    expect(titles[1]).toContain('已结束')
    expect(titles[1]).toContain('2')

    // 清单态：3 条目录项
    expect(wrapper.findAll('.side-item')).toHaveLength(3)

    // 点一条 → 换成详情（AgentDetailPanel：头部是智能体名 + 输出块）
    await wrapper.findAll('.side-item')[0]!.trigger('click')
    expect(wrapper.find('.agent-panel').exists()).toBe(true)
    expect(wrapper.text()).toContain('任务 a1')
    expect(wrapper.text()).toContain('输出 a1')
    // 详情态下不再并列清单
    expect(wrapper.find('.side-item').exists()).toBe(false)
    wrapper.unmount()
  })

  it('终端条目点开显示命令输出（此前点不动、也没有 output 可显示）', async () => {
    const wrapper = mountPanel([], [run('r1', 'success'), run('r2', 'running')])
    await wrapper.findAll('.side-tab')[1]!.trigger('click')

    // 运行中的排在前（与子智能体同分组顺序），点第 0 条 = r2
    expect(wrapper.findAll('.side-item')).toHaveLength(2)
    await wrapper.findAll('.side-item')[0]!.trigger('click')

    expect(wrapper.find('.run-panel').exists()).toBe(true)
    expect(wrapper.text()).toContain('cmd r2')
    expect(wrapper.text()).toContain('输出 r2')
    wrapper.unmount()
  })

  it('终端详情给出命令全文与开始/结束/耗时（此前只有 60 字摘要与一个输出块）', async () => {
    const startedAt = new Date('2026-10-19T09:30:00').getTime()
    const endedAt = new Date('2026-10-19T09:30:08').getTime()
    const wrapper = mountPanel([], [
      { ...run('r1', 'success'), command: 'npm run bu…', commandFull: 'npm run build:release -- --out dist', startedAt, endedAt, durationMs: 8000 },
    ])
    await wrapper.findAll('.side-tab')[1]!.trigger('click')
    await wrapper.findAll('.side-item')[0]!.trigger('click')

    // 命令全文单列一块：清单里的摘要被截断了，详情里必须能看到完整的
    expect(wrapper.find('.run-cmd').text()).toBe('npm run build:release -- --out dist')
    const cells = wrapper.findAll('.run-time')
    expect(cells).toHaveLength(3)
    expect(cells[0]!.text()).toContain('开始')
    expect(cells[1]!.text()).toContain('结束')
    expect(cells[2]!.text()).toContain('8秒')
    wrapper.unmount()
  })

  it('detached 后台子智能体单独成组（它们不在工具调用清单里）', async () => {
    const wrapper = mountPanel([agent('a1', 'success')], [], [subagent('bg1', 'running')])
    await wrapper.findAll('.side-tab')[0]!.trigger('click')

    const titles = wrapper.findAll('.side-group-title').map((h) => h.text())
    expect(titles.some((title) => title.includes('后台任务'))).toBe(true)
    expect(wrapper.text()).toContain('后台 bg1')
    wrapper.unmount()
  })

  it('两侧都空时给出空态文案（而不是一片空白）', async () => {
    const wrapper = mountPanel()
    await wrapper.findAll('.side-tab')[0]!.trigger('click')
    expect(wrapper.find('.side-empty').exists()).toBe(true)
    wrapper.unmount()
  })

  it('关闭按钮把 tab 清空（宿主据此恢复全宽）', async () => {
    const wrapper = mountPanel([agent('a1', 'success')])
    await wrapper.findAll('.side-tab')[0]!.trigger('click')
    expect(wrapper.find('.side-tab.is-active').exists()).toBe(true)

    await wrapper.find('.side-tab-btn').trigger('click')
    expect(wrapper.find('.side-tab.is-active').exists()).toBe(false)
    wrapper.unmount()
  })
})
