/**
 * 会话输出升级的回归：读类工具相邻分组、思考摘要、净屏开关。
 *
 * 实测痛点（对照 omp ReadToolGroup / opencode exploration 组）：调查轮连发
 * 十几个 read/grep，逐卡排列把转录撑成几十屏。分组断言必须覆盖：
 * 相邻 ≥2 收组、落单不组、非读类打断分组、净屏整段不渲染。
 */
import { afterEach, describe, expect, it } from 'vitest'
import { enableAutoUnmount, mount } from '@vue/test-utils'
import ElementPlus from 'element-plus'
import { i18n } from '@/languages'
import { setupMyUII18n } from 'myui'
import MessageRow from '@/views/workbench/components/MessageRow.vue'
import ToolGroupRow from '@/views/workbench/components/ToolGroupRow.vue'
import { toolCategoryOf } from '@/services/omp/tool-category'
import type { ChatMessage, ToolCallView } from '@/services/omp/transcript'
import ToolCard from '@/views/workbench/components/ToolCard.vue'


setupMyUII18n(i18n)
enableAutoUnmount(afterEach)

function tool(id: string, name: string, args: Record<string, unknown> = { path: 'src/a.ts' }): ToolCallView {
  return { id, name, argsText: JSON.stringify(args), output: '', status: 'success' }
}

function assistantMessage(tools: ToolCallView[], extra: Partial<ChatMessage> = {}): ChatMessage {
  return {
    id: 'm1',
    role: 'assistant',
    text: '',
    thinking: '',
    tools,
    images: [],
    streaming: false,
    timestamp: 1,
    ...extra,
  }
}

function mountRow(message: ChatMessage, extraProps: Record<string, unknown> = {}) {
  return mount(MessageRow, {
    props: { message, summary: null, busy: false, pendingPlanId: null, forceExpanded: null, ...extraProps },
    global: { plugins: [i18n, ElementPlus] },
  })
}

describe('工具分类（共享判定）', () => {
  it('读取 / 搜索 / 编辑 / 终端 / 子代理各归其类', () => {
    expect(toolCategoryOf('read')).toBe('read')
    expect(toolCategoryOf('Grep')).toBe('search')
    expect(toolCategoryOf('str_replace')).toBe('edit')
    expect(toolCategoryOf('bash')).toBe('terminal')
    expect(toolCategoryOf('task')).toBe('agent')
    expect(toolCategoryOf('mcp__x__y')).toBe('other')
  })
})

describe('相邻读类工具分组', () => {
  it('相邻 ≥2 个读取/搜索收成组行，组内卡片默认不渲染', () => {
    const wrapper = mountRow(
      assistantMessage([tool('t1', 'read'), tool('t2', 'grep', { pattern: 'foo' }), tool('t3', 'read')]),
    )
    const group = wrapper.findComponent(ToolGroupRow)
    expect(group.exists()).toBe(true)
    expect(group.props('tools')).toHaveLength(3)
    // 组收起态：不渲染组内 ToolCard（转录密度就是分组的全部意义）
    expect(wrapper.findAll('.tool-row')).toHaveLength(0)
  })

  it('组行展开后渲染组内各卡', async () => {
    const wrapper = mountRow(assistantMessage([tool('t1', 'read'), tool('t2', 'grep', { pattern: 'foo' })]))
    await wrapper.find('.tool-group-head').trigger('click')
    expect(wrapper.findAll('.tool-row')).toHaveLength(2)
  })

  it('落单读类与非读类不进组，非读类打断分组', () => {
    const wrapper = mountRow(
      assistantMessage([
        tool('t1', 'read'),
        tool('t2', 'bash', { command: 'ls' }),
        tool('t3', 'grep', { pattern: 'x' }),
      ]),
    )
    expect(wrapper.findComponent(ToolGroupRow).exists()).toBe(false)
    expect(wrapper.findAll('.tool-row')).toHaveLength(3)
  })

  it('净屏（hideTools）下工具列表与组行整段不渲染', () => {
    const wrapper = mountRow(
      assistantMessage([tool('t1', 'read'), tool('t2', 'read')]),
      { hideTools: true },
    )
    expect(wrapper.find('.tool-list').exists()).toBe(false)
    expect(wrapper.findComponent(ToolGroupRow).exists()).toBe(false)
  })
})

describe('思考行摘要', () => {
  it('收起态显示首个有内容行的摘要，展开态不显示', async () => {
    const wrapper = mountRow(
      assistantMessage([], { thinking: '先分析日志\n再定位根因\n## 结论' }),
    )
    expect(wrapper.find('.thinking-summary').text()).toBe('先分析日志')

    await wrapper.find('.thinking-block').trigger('click')
    expect(wrapper.find('.thinking-summary').exists()).toBe(false)
    expect(wrapper.find('.thinking-body').text()).toContain('再定位根因')
  })

  it('流式首 token 未到时摘要让位给「正在思考」', () => {
    const wrapper = mountRow(
      assistantMessage([], { thinking: '正在想', streaming: true }),
    )
    expect(wrapper.find('.thinking-summary').exists()).toBe(false)
    expect(wrapper.find('.thinking-live').exists()).toBe(true)
  })
})

describe('ask 工具问答回显', () => {
  it('问题与用户答案成对渲染，取代参数/输出 JSON', () => {
    const wrapper = mountRow(
      assistantMessage([
        {
          id: 'a1',
          name: 'ask',
          argsText: JSON.stringify({
            questions: [
              { id: 'q1', question: '用哪种存储？', options: [{ label: 'SQLite' }, { label: 'Postgres' }] },
              { id: 'q2', question: '要迁移旧数据吗？', options: [{ label: '要' }, { label: '不要' }], multi: false },
            ],
          }),
          output: JSON.stringify({
            answers: [
              { id: 'q1', selectedOptions: ['SQLite'], customInput: '' },
              { id: 'q2', selectedOptions: [], customInput: '先不迁移，观察一周' },
            ],
          }),
          status: 'success',
        },
      ]),
    )
    // 工具卡默认展开（最新一轮口径），问答体应直接可见
    const cardComp = wrapper.findComponent(ToolCard)
    expect(cardComp.props('defaultExpanded')).toBe(true)
    const qa = wrapper.findAll('.ask-qa-item')
    expect(qa).toHaveLength(2)
    expect(qa[0].find('.ask-qa-question').text()).toBe('用哪种存储？')
    expect(qa[0].find('.ask-qa-answer').text()).toBe('SQLite')
    expect(qa[1].find('.ask-qa-answer').text()).toBe('先不迁移，观察一周')
    // JSON 原文块不再出现
    expect(wrapper.find('.raw-output').exists()).toBe(false)
  })

  it('无答案（取消/超时）时标明未作答', () => {
    const wrapper = mount(ToolCard, {
      props: {
        tool: {
          id: 'a2',
          name: 'ask',
          argsText: JSON.stringify({ question: '继续吗？', options: [{ label: '是' }] }),
          output: '',
          status: 'success',
        },
        defaultExpanded: true,
      },
      global: { plugins: [i18n, ElementPlus] },
    })
    expect(wrapper.find('.ask-qa').exists()).toBe(true)
    expect(wrapper.find('.ask-qa-answer').text()).toContain('未作答')
  })
})
