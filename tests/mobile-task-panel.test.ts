/**
 * 手机端任务面板：三块（进程 / 终端 / 智能体）与桌面 TaskHudPanel 同源聚合。
 *
 * 钉的是手机侧的接线：state.todos / messages[].tools / subagents 三路数据
 * 经过 task-hud.ts 的共享聚合后要真的渲染出来——任何一路字段对不上都表现为
 * 「面板空了一块」，不报错，只能靠断言钉住。
 */
import { describe, expect, it } from 'vitest'
import { mount } from '@vue/test-utils'
import { reactive } from 'vue'
import TaskPanel from '@/mobile/views/TaskPanel.vue'
import { remote } from '@/mobile/store'
import { createTranscriptState } from '@/services/omp/transcript'
import type { ChatMessage, SubagentView, TodoPhaseView } from '@/services/omp/transcript'

function buildState() {
  const state = reactive(createTranscriptState())
  state.todos = [
    {
      name: '阶段一',
      tasks: [
        { content: '任务a', status: 'completed', blocker: '' },
        { content: '任务b', status: 'in_progress', blocker: '' },
      ],
    },
  ] as unknown as TodoPhaseView[]
  const message = {
    id: 'm1',
    role: 'assistant',
    text: '',
    thinking: '',
    tools: [
      { id: 't1', name: 'bash', argsText: '{"command":"npm test"}', status: 'success', output: '' },
      { id: 't2', name: 'task', argsText: '{"agent":"scout","description":"查资料"}', status: 'running', output: '' },
    ],
    images: [],
    streaming: false,
    timestamp: 1,
  } as unknown as ChatMessage
  state.messages = [message]
  state.subagents = [{ id: 't2', index: 0, agent: 'scout', status: 'running' }] as unknown as SubagentView[]
  return state
}

describe('手机端任务面板', () => {
  it('三块各自渲染：进程清单 / 终端命令 / 子智能体（含运行态）', () => {
    remote.sessions.set('tab-1', buildState())
    const wrapper = mount(TaskPanel, { props: { tab: 'tab-1' } })
    const text = wrapper.text()
    expect(text).toContain('进程')
    expect(text).toContain('任务a')
    expect(text).toContain('终端')
    expect(text).toContain('npm test')
    expect(text).toContain('智能体')
    // agentLabel 优先 agent 字段：标签是 scout，description 进详情
    expect(text).toContain('scout')
    // 前台派发工具还在跑：面板显示运行中（idle 近似不许把它判成已中断）
    expect(text).toContain('运行中')
    wrapper.unmount()
    remote.sessions.delete('tab-1')
  })

  it('空状态不渲染任何块（没有数据不占手机纵向空间）', () => {
    remote.sessions.set('tab-empty', reactive(createTranscriptState()))
    const wrapper = mount(TaskPanel, { props: { tab: 'tab-empty' } })
    expect(wrapper.find('.block').exists()).toBe(false)
    wrapper.unmount()
    remote.sessions.delete('tab-empty')
  })
})
