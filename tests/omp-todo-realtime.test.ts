/**
 * 任务面板实时性回归（todoPhases 跟着开发过程走）：
 *
 * 实锤的根因（对照 omp RPC 契约 + 18.2.11 会话文件）：
 * 1) `tool_execution_end` 的工具名字段是 `toolName`（toolCallId/toolName/result/isError），
 *    旧代码读 `frame.name` → 白名单永不命中，todo 工具收尾从不触发 get_state 补拉；
 * 2) 「等本回合清单变化才恢复展示」的闸门（todosAwaitingTurn）会在 AI 本轮不再调
 *    todo 时把面板藏整轮，跨回合的连续开发全程空面板，重启才现。
 *
 * 本文件锁：RPC 键名触发、turn_end 触发、非 todo 工具不触发、prompt 不清空计划，
 * 以及 tool_execution_* 按契约键名正确挂到工具卡（名字/增量/结果/状态）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { OmpSession } from '@/services/omp/rpc-client'
import { createTranscriptState, applyFrame } from '@/services/omp/transcript'
import type { RawFrame } from '@/api/omp/types'

const REFRESH_DELAY_MS = 400

/** 只用帧驱动逻辑的会话替身：标记 ready，send/refreshState 换成 spy */
function makeSession() {
  const session = new OmpSession('tab-todo')
  const internals = session as unknown as { started: boolean; markReady: () => void }
  internals.started = true
  internals.markReady()
  const refreshState = vi.fn(async () => undefined)
  const send = vi.fn(async () => ({}))
  ;(session as unknown as { send: unknown }).send = send
  ;(session as unknown as { refreshState: unknown }).refreshState = refreshState
  const onFrame = (frame: RawFrame) =>
    (session as unknown as { onFrame: (frame: RawFrame) => void }).onFrame(frame)
  return { session, refreshState, send, onFrame }
}

function frame(type: string, rest: Record<string, unknown> = {}): RawFrame {
  return { type, ...rest }
}

describe('任务面板实时刷新（RPC 契约键名）', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    localStorage.clear()
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('todo 工具收尾帧（toolName=todo）触发 get_state 补拉', () => {
    const { refreshState, onFrame } = makeSession()
    // 契约键名：toolCallId/toolName/result/isError
    onFrame(frame('tool_execution_end', { toolCallId: 'tc-1', toolName: 'todo', result: { content: [] }, isError: false }))
    expect(refreshState).not.toHaveBeenCalled()
    vi.advanceTimersByTime(REFRESH_DELAY_MS)
    expect(refreshState).toHaveBeenCalledTimes(1)
  })

  it('老键名（name=todo）同样命中（SDK 事件流兼容）', () => {
    const { refreshState, onFrame } = makeSession()
    onFrame(frame('tool_execution_end', { id: 'tc-1', name: 'todo' }))
    vi.advanceTimersByTime(REFRESH_DELAY_MS)
    expect(refreshState).toHaveBeenCalledTimes(1)
  })

  it('todo 变体名（todos / todo_write）命中；非 todo 工具不触发', () => {
    const a = makeSession()
    a.onFrame(frame('tool_execution_end', { toolName: 'todos' }))
    a.onFrame(frame('tool_execution_end', { toolName: 'todo_write' }))
    a.onFrame(frame('tool_execution_end', { toolName: 'bash' }))
    a.onFrame(frame('tool_execution_end', { toolName: 'read' }))
    vi.advanceTimersByTime(REFRESH_DELAY_MS)
    // 防抖合并：只应为两个 todo 变体各排一次补拉（bash/read 不排）
    expect(a.refreshState).toHaveBeenCalledTimes(1)
  })

  it('turn_end / agent_start / agent_end 都触发补拉（兜底粒度）', () => {
    const { refreshState, onFrame } = makeSession()
    onFrame(frame('turn_end', { message: {}, toolResults: [] }))
    vi.advanceTimersByTime(REFRESH_DELAY_MS)
    expect(refreshState).toHaveBeenCalledTimes(1)

    onFrame(frame('agent_start'))
    vi.advanceTimersByTime(REFRESH_DELAY_MS)
    expect(refreshState).toHaveBeenCalledTimes(2)

    onFrame(frame('agent_end', { isTerminal: true }))
    vi.advanceTimersByTime(REFRESH_DELAY_MS)
    expect(refreshState).toHaveBeenCalledTimes(3)
  })

  it('prompt() 不再清空计划：跨回合常驻（会话级计划，与 omp TUI 一致）', async () => {
    const { session, send, onFrame } = makeSession()
    // 先有一份计划
    onFrame(frame('message_end', { message: { role: 'assistant', content: [] } }))
    session.state.todos = [{ name: '验证', tasks: [{ content: '跑页面', status: 'in_progress' }] }]

    await session.prompt('继续')
    expect(send).toHaveBeenCalled()
    expect(session.state.todos, '新问题不能把会话计划清空').toHaveLength(1)
    expect(session.state.todos[0]?.tasks[0]?.content).toBe('跑页面')
  })

  it('todo_reminder 不再弹提示（已隐藏，桌面端不消费该帧）', () => {
    const { onFrame } = makeSession()
    expect(() => onFrame(frame('todo_reminder', { attempt: 1, maxAttempts: 3, todos: [{ content: 'a' }] }))).not.toThrow()
  })
})

describe('工具帧按 RPC 契约键名挂载（toolCallId/toolName/result/isError）', () => {
  it('start/update/end 全链路落到同一张工具卡', () => {
    const state = createTranscriptState()
    applyFrame(state, frame('message_start', { messageId: 'a1', message: { role: 'assistant', content: [] } }))
    applyFrame(
      state,
      frame('tool_execution_start', {
        toolCallId: 'tc-9',
        toolName: 'bash',
        args: { command: 'echo hi' },
        messageId: 'a1',
      }),
    )
    const tool = state.messages[0]?.tools[0]
    expect(tool?.id).toBe('tc-9')
    expect(tool?.name).toBe('bash')
    expect(tool?.argsText).toContain('echo hi')
    expect(tool?.status).toBe('running')

    applyFrame(
      state,
      frame('tool_execution_update', {
        toolCallId: 'tc-9',
        toolName: 'bash',
        partialResult: { content: [{ type: 'text', text: 'hi' }] },
      }),
    )
    expect(state.messages[0]?.tools[0]?.output).toBe('hi')

    applyFrame(
      state,
      frame('tool_execution_end', {
        toolCallId: 'tc-9',
        toolName: 'bash',
        result: { content: [{ type: 'text', text: 'hi\n' }] },
        isError: false,
        durationMs: 42,
      }),
    )
    const done = state.messages[0]?.tools[0]
    expect(done?.status).toBe('success')
    expect(done?.output).toContain('hi')
    expect(done?.durationMs).toBe(42)
    // 同一张卡：没有多出 id='' 的幽灵行
    expect(state.messages[0]?.tools).toHaveLength(1)
  })

  it('isError=true → 工具卡标红（错误态取反）', () => {
    const state = createTranscriptState()
    applyFrame(state, frame('message_start', { messageId: 'a1', message: { role: 'assistant', content: [] } }))
    applyFrame(state, frame('tool_execution_start', { toolCallId: 'tc-e', toolName: 'bash', messageId: 'a1' }))
    applyFrame(
      state,
      frame('tool_execution_end', {
        toolCallId: 'tc-e',
        toolName: 'bash',
        result: { content: [{ type: 'text', text: 'boom' }] },
        isError: true,
      }),
    )
    expect(state.messages[0]?.tools[0]?.status).toBe('error')
  })

  it('老键名帧（id/name/partialOutput/success）继续可用', () => {
    const state = createTranscriptState()
    applyFrame(state, frame('message_start', { messageId: 'a1', message: { role: 'assistant', content: [] } }))
    applyFrame(state, frame('tool_execution_start', { id: 'tc-l', name: 'read', args: { path: 'a.ts' }, messageId: 'a1' }))
    applyFrame(state, frame('tool_execution_update', { id: 'tc-l', partialOutput: 'x' }))
    applyFrame(state, frame('tool_execution_end', { id: 'tc-l', output: 'xy', success: true }))
    const tool = state.messages[0]?.tools[0]
    expect(tool?.name).toBe('read')
    expect(tool?.output).toBe('xy')
    expect(tool?.status).toBe('success')
  })
})

describe('契约帧补接（todo_updated / todo_auto_clear / prompt_result / subagent_progress）', () => {
  it('todo_updated（19.8.7+）：帧内完整 phases 直写面板，未知状态归一为 pending，空数组清空', () => {
    const state = createTranscriptState()
    applyFrame(
      state,
      frame('todo_updated', {
        phases: [
          { name: '实现', tasks: [{ content: '写代码', status: 'in_progress' }] },
          { name: '验证', tasks: [{ content: '跑页面', status: 'completed' }, { content: '未知态', status: 'weird' }] },
        ],
      }),
    )
    expect(state.todos).toHaveLength(2)
    expect(state.todos[0]?.name).toBe('实现')
    expect(state.todos[0]?.tasks[0]?.status).toBe('in_progress')
    expect(state.todos[1]?.tasks[1]?.status).toBe('pending')

    applyFrame(state, frame('todo_updated', { phases: [] }))
    expect(state.todos).toHaveLength(0)
  })

  it('todo_auto_clear：面板计划立即清空，不留作废残影', () => {
    const state = createTranscriptState()
    state.todos = [{ name: '验证', tasks: [{ content: '跑页面', status: 'pending' }] }]
    applyFrame(state, frame('todo_auto_clear'))
    expect(state.todos).toHaveLength(0)
  })

  it('prompt_result：本地斜杠命令后「思考中」占位收起', () => {
    const state = createTranscriptState()
    state.status.awaitingResponse = true
    applyFrame(state, frame('prompt_result', { id: 'p1', agentInvoked: false }))
    expect(state.status.awaitingResponse).toBe(false)
  })

  it('command_output：非流式时收起占位（老版本 omp 无 prompt_result 的兜底）', () => {
    const state = createTranscriptState()
    state.status.awaitingResponse = true
    applyFrame(state, frame('command_output', { text: '已切换模型' }))
    expect(state.status.awaitingResponse).toBe(false)
  })

  it('command_output：流式中不误收占位（后台命令输出与回合并存）', () => {
    const state = createTranscriptState()
    state.status.streaming = true
    state.status.awaitingResponse = true
    applyFrame(state, frame('command_output', { text: '后台输出' }))
    expect(state.status.awaitingResponse).toBe(true)
  })

  it('subagent_progress（无 id 只有 index）：按 index 补任务描述且不覆状态', () => {
    const state = createTranscriptState()
    applyFrame(
      state,
      frame('subagent_lifecycle', {
        payload: { id: 'sub-1', index: 0, agent: 'scout', status: 'started', description: '侦察' },
      }),
    )
    expect(state.subagents[0]?.status).toBe('running')

    applyFrame(
      state,
      frame('subagent_progress', {
        payload: { index: 0, agent: 'scout', task: '扫描依赖漏洞', assignment: 'dep-scan' },
      }),
    )
    expect(state.subagents).toHaveLength(1)
    expect(state.subagents[0]?.task).toBe('扫描依赖漏洞')
    expect(state.subagents[0]?.assignment).toBe('dep-scan')
    // progress 不带 status：真实状态不能被空值覆成 unknown
    expect(state.subagents[0]?.status).toBe('running')

    applyFrame(
      state,
      frame('subagent_lifecycle', { payload: { id: 'sub-1', index: 0, agent: 'scout', status: 'completed' } }),
    )
    expect(state.subagents[0]?.status).toBe('completed')
  })
})
