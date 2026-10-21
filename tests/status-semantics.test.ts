import { describe, expect, it } from 'vitest'
import {
  AGENT_RUN_STATE_SEMANTICS,
  SUBAGENT_STATUS_SEMANTICS,
  TASK_RUN_STATE_SEMANTICS,
  TODO_STATUS_SEMANTICS,
  TOOL_STATUS_SEMANTICS,
  agentRunStateSemantics,
  projectTypeClass,
  statusCssStyle,
  subagentStatusSemantics,
  taskRunStateSemantics,
  todoStatusSemantics,
  toolStatusSemantics,
  type StatusSemantics,
} from '@/services/omp/status-semantics'

function matrix(entries: Readonly<Record<string, StatusSemantics>>) {
  return Object.fromEntries(
    Object.entries(entries).map(([state, semantic]) => [
      state,
      [semantic.tone, semantic.className, semantic.icon, semantic.cssVariable],
    ]),
  )
}

describe('统一状态语义矩阵', () => {
  it('会话运行态使用 success / warning / danger / neutral，且 running 图标保持静态', () => {
    // 绿=在替你干活、黄=跑完还没看、红=失败。原先是 accent/info/danger，
    // 蓝色「已完成」和链接、次要信息同色，扫列表时看不出哪条还没看。
    expect(matrix(TASK_RUN_STATE_SEMANTICS)).toEqual({
      running: ['success', 'status-success', 'RefreshRight', '--success'],
      done: ['warning', 'status-warning', 'CircleCheck', '--warning'],
      failed: ['danger', 'status-danger', 'CircleClose', '--danger'],
      stopped: ['neutral', 'status-neutral', 'VideoPause', '--text-tertiary'],
    })
  })

  it('todo 五态使用中性、强调、成功、警告和中性，不以失败色表示放弃', () => {
    expect(matrix(TODO_STATUS_SEMANTICS)).toEqual({
      pending: ['neutral', 'status-neutral', 'Clock', '--text-tertiary'],
      in_progress: ['accent', 'status-accent', 'RefreshRight', '--accent'],
      completed: ['success', 'status-success', 'CircleCheck', '--success'],
      blocked: ['warning', 'status-warning', 'Warning', '--warning'],
      abandoned: ['neutral', 'status-neutral', 'CircleClose', '--text-tertiary'],
    })
  })

  it('工具四态与子智能体五态共享同一 tone 口径', () => {
    expect(matrix(TOOL_STATUS_SEMANTICS)).toEqual({
      running: ['accent', 'status-accent', 'RefreshRight', '--accent'],
      success: ['success', 'status-success', 'CircleCheck', '--success'],
      error: ['danger', 'status-danger', 'CircleClose', '--danger'],
      unknown: ['neutral', 'status-neutral', 'Clock', '--text-tertiary'],
    })
    expect(matrix(SUBAGENT_STATUS_SEMANTICS)).toEqual({
      running: ['accent', 'status-accent', 'RefreshRight', '--accent'],
      completed: ['success', 'status-success', 'CircleCheck', '--success'],
      failed: ['danger', 'status-danger', 'CircleClose', '--danger'],
      aborted: ['warning', 'status-warning', 'VideoPause', '--warning'],
      unknown: ['neutral', 'status-neutral', 'Clock', '--text-tertiary'],
    })
  })

  it('六态智能体投影把取消/中断区分为 warning，unknown 保持中性', () => {
    expect(matrix(AGENT_RUN_STATE_SEMANTICS)).toEqual({
      running: ['accent', 'status-accent', 'RefreshRight', '--accent'],
      success: ['success', 'status-success', 'CircleCheck', '--success'],
      failed: ['danger', 'status-danger', 'CircleClose', '--danger'],
      cancelled: ['warning', 'status-warning', 'VideoPause', '--warning'],
      interrupted: ['warning', 'status-warning', 'Warning', '--warning'],
      unknown: ['neutral', 'status-neutral', 'Clock', '--text-tertiary'],
    })
  })

  it('查询函数返回 canonical map 中的同一对象，避免组件复制映射', () => {
    expect(taskRunStateSemantics('failed')).toBe(TASK_RUN_STATE_SEMANTICS.failed)
    expect(todoStatusSemantics('blocked')).toBe(TODO_STATUS_SEMANTICS.blocked)
    expect(toolStatusSemantics('running')).toBe(TOOL_STATUS_SEMANTICS.running)
    expect(subagentStatusSemantics('aborted')).toBe(SUBAGENT_STATUS_SEMANTICS.aborted)
    expect(agentRunStateSemantics('interrupted')).toBe(AGENT_RUN_STATE_SEMANTICS.interrupted)
  })

  it('CSS 变量只引用现有设计 token，不返回主题色字面量', () => {
    // 会话运行态按「需要你做什么」分级：绿=在替你干活、黄=跑完还没看、红=失败。
    // 用蓝色表示「已完成」会和链接、次要信息混在一起，扫不出「这条还没看」。
    expect(statusCssStyle(TASK_RUN_STATE_SEMANTICS.running)).toEqual({
      '--status-color': 'var(--success)',
    })
    expect(statusCssStyle(TASK_RUN_STATE_SEMANTICS.done)).toEqual({
      '--status-color': 'var(--warning)',
    })
    expect(statusCssStyle(TASK_RUN_STATE_SEMANTICS.failed)).toEqual({
      '--status-color': 'var(--danger)',
    })
    expect(statusCssStyle(SUBAGENT_STATUS_SEMANTICS.aborted)).toEqual({
      '--status-color': 'var(--warning)',
    })
  })
})

describe('项目类型语义类', () => {
  it('已知类型使用白名单类，自定义类型回退 neutral', () => {
    expect(projectTypeClass('dev')).toBe('project-type-dev')
    expect(projectTypeClass('design')).toBe('project-type-design')
    expect(projectTypeClass('daily')).toBe('project-type-daily')
    expect(projectTypeClass('research')).toBe('project-type-neutral')
    expect(projectTypeClass('')).toBe('project-type-neutral')
  })
})
