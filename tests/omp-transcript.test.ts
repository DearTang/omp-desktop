import { afterEach, describe, expect, it, vi } from 'vitest'
import * as logger from '@/services/logger'
import * as commands from '@/api/omp/commands'

import {
  applyCommands,
  applyFrame,
  applyModels,
  applySessionStats,
  applySnapshot,
  applySubagents,
  clampToolText,
  createTranscriptState,
  estimateTokens,
  groupMcpTools,
  mergeHistoryPage,
  parseSessionTree,
  parseSubagent,
  responseOutcome,
  setTranscriptNoticeHandler,
  subagentTranscriptToMessages,
  summarizeHistoryTurns,
  transcriptTextChars,
  trimOldestTurns,
} from '@/services/omp/transcript'
import type { ChatMessage } from '@/services/omp/transcript'
import type { ToolCallView } from '@/services/omp/transcript'
import { OmpSession, RpcChunkReassembler, parseLoginProviders } from '@/services/omp/rpc-client'
import type { RawFrame } from '@/api/omp/types'
import type { RawSessionTreeNode } from '@/services/omp/transcript'

function frame(type: string, payload: Record<string, unknown> = {}): RawFrame {
  return { type, ...payload }
}

/** 暴露受保护入口，直接验证 RPC 宿主的错误日志，不启动引擎/监听器。 */
class TestSession extends OmpSession {
  feed(value: RawFrame): void {
    this.onFrame(value)
  }

  request(type: string, payload: Record<string, unknown> = {}, timeoutMs?: number): Promise<Record<string, unknown>> {
    return this.send(type, payload, timeoutMs)
  }

  ready(): void {
    this.started = true
    this.markReady()
  }

  rejectPending(id: string): void {
    this.resolvePending(id, { type: 'response', id, ok: false, error: 'bad request', code: 'session_busy' })
  }
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
})

/** get_tree 原始节点构造器（omp SessionTreeNode：entry + children + label?） */
function treeNode(
  id: string,
  parentId: string | null,
  message: { role: string; content: unknown } | null,
  children: RawSessionTreeNode[] = [],
  extra: { type?: string; label?: string } = {},
): RawSessionTreeNode {
  return {
    entry: {
      type: extra.type ?? (message ? 'message' : 'compaction'),
      id,
      parentId,
      timestamp: '2026-09-23T10:00:00Z',
      ...(message ? { message } : { summary: '...' }),
    },
    children,
    ...(extra.label ? { label: extra.label } : {}),
  }
}

describe('RPC 错误日志', () => {
  it('事件错误带会话/工具身份，重放同一终态不重复记录', () => {
    const logged = vi.spyOn(logger, 'logError').mockImplementation(() => undefined)
    const warned = vi.spyOn(logger, 'logWarn').mockImplementation(() => undefined)
    const session = new TestSession('tab-rpc-log')
    session.state.status.sessionId = 'session-1'
    const tool = frame('tool_execution_end', {
      isError: true, toolCallId: 'call-1', toolName: 'bash', errorMessage: 'exit 1',
    })
    session.feed(tool)
    session.feed(tool)
    session.feed(frame('extension_error', { eventId: 'ext-1', error: { message: 'extension failed' } }))
    session.feed(frame('prompt_result', { turnId: 'turn-1', status: 'error', error: { message: 'provider failed', code: 'rate_limit' } }))

    // 工具非零退出属会话内预期事件，记 warn；provider / 扩展错误才是应用故障
    expect(warned).toHaveBeenCalledTimes(1)
    expect(warned).toHaveBeenNthCalledWith(1, 'session', '会话事件错误', {
      tabId: 'tab-rpc-log', sessionId: 'session-1', toolCallId: 'call-1', toolName: 'bash',
      requestType: 'tool_execution_end', code: 'tool_execution_end', message: 'exit 1',
    })
    expect(logged).toHaveBeenCalledTimes(2)
    expect(logged).toHaveBeenNthCalledWith(2, 'session', '会话事件错误', expect.objectContaining({
      tabId: 'tab-rpc-log', sessionId: 'session-1', requestType: 'prompt_result',
      code: 'rate_limit', message: 'provider failed',
    }))
  })

  it('工具终态三种失败信号都记录，无身份错误不按摘要吞并', () => {
    const logged = vi.spyOn(logger, 'logError').mockImplementation(() => undefined)
    const warned = vi.spyOn(logger, 'logWarn').mockImplementation(() => undefined)
    const session = new TestSession('tab-rpc-log')
    for (const failure of [{ success: false }, { isError: true }, { status: 'error' }]) {
      session.feed(frame('tool_execution_end', { toolCallId: `call-${JSON.stringify(failure)}`, ...failure }))
    }
    session.feed(frame('tool_execution_end', { success: false }))
    session.feed(frame('extension_error', { error: 'same failure' }))
    session.feed(frame('extension_error', { error: 'same failure' }))

    // 四个工具终态都记 warn（含无 identity 的那条，按序号生成身份不吞并）
    expect(warned).toHaveBeenCalledTimes(4)
    // 同一摘要的两条扩展错误各记一条 error：去重只认事件身份，不认错误摘要
    expect(logged.mock.calls.filter(([, , extra]) => (
      typeof extra === 'object' && extra !== null && 'message' in extra && extra.message === 'same failure'
    ))).toHaveLength(2)
  })

  it('UI 应答是单向下发：不建 pending、不落超时', async () => {
    vi.useFakeTimers()
    const logged = vi.spyOn(logger, 'logError').mockImplementation(() => undefined)
    const sent = vi.spyOn(commands, 'sendAgentInput').mockResolvedValue(undefined)
    const session = new TestSession('tab-ui-ack')
    session.ready()

    await session.respondUi('ui-ask-1', { confirmed: true })
    expect(sent).toHaveBeenCalledWith('tab-ui-ack', JSON.stringify({
      id: 'ui-ask-1', type: 'extension_ui_response', confirmed: true,
    }))

    // omp 从不回这一帧；若建了 pending，这里会冒出一条 8 秒超时的 ERROR
    await vi.advanceTimersByTimeAsync(10_000)
    expect(logged).not.toHaveBeenCalledWith('session', 'RPC 请求超时', expect.anything())
  })

  it('stdin 失败立即记录请求身份，并清理定时器', async () => {
    vi.useFakeTimers()
    const logged = vi.spyOn(logger, 'logError').mockImplementation(() => undefined)
    vi.spyOn(commands, 'sendAgentInput').mockRejectedValueOnce(new Error('pipe closed'))
    const session = new TestSession('tab-rpc-stdin')
    session.ready()
    const pending = session.request('get_state', {}, 1000)
    await expect(pending).rejects.toThrow('pipe closed')
    expect(logged).toHaveBeenCalledWith('session', 'RPC stdin 写入失败', {
      operation: 'get_state', tabId: 'tab-rpc-stdin', requestType: 'get_state', requestId: 'ui-0',
      code: 'stdin_failed', message: 'pipe closed',
    })
    await vi.advanceTimersByTimeAsync(1000)
    expect(logged).toHaveBeenCalledTimes(1)
  })

  it('响应失败与超时记录请求身份和错误码', async () => {
    vi.useFakeTimers()
    const logged = vi.spyOn(logger, 'logError').mockImplementation(() => undefined)
    vi.spyOn(commands, 'sendAgentInput').mockResolvedValue(undefined)
    const session = new TestSession('tab-rpc-timeout')
    session.ready()

    const rejected = session.request('get_messages_page', {}, 1000)
    const rejectedAssertion = expect(rejected).rejects.toThrow('bad request')
    await Promise.resolve()
    session.rejectPending('ui-0')
    await rejectedAssertion

    const timedOut = session.request('get_state', {}, 1000)
    const timedOutAssertion = expect(timedOut).rejects.toThrow('命令 get_state 超时')
    await vi.advanceTimersByTimeAsync(1000)
    await timedOutAssertion

    expect(logged).toHaveBeenCalledWith('session', 'RPC 响应失败', {
      operation: 'get_messages_page', tabId: 'tab-rpc-timeout', requestType: 'get_messages_page', requestId: 'ui-0',
      code: 'session_busy', message: 'bad request',
    })
    expect(logged).toHaveBeenCalledWith('session', 'RPC 请求超时', expect.objectContaining({
      tabId: 'tab-rpc-timeout', requestType: 'get_state', requestId: 'ui-1', code: 'timeout',
    }))
  })
})

describe('会话文件变更账本', () => {
  it('实时编辑终态入账，且不保留完整工具输出', () => {
    const state = createTranscriptState()
    applyFrame(state, frame('tool_execution_start', { toolCallId: 'w1', toolName: 'write', args: { path: 'a.ts' }, messageId: 'a1' }))
    expect(state.fileChanges).toEqual([])
    applyFrame(state, frame('tool_execution_end', { toolCallId: 'w1', toolName: 'write', isError: false, result: { content: [{ type: 'text', text: 'very large output' }] } }))
    expect(state.fileChanges).toHaveLength(1)
    expect(state.fileChanges[0]).toMatchObject({ id: 'w1', name: 'write', status: 'success', output: '' })
    expect(state.fileChanges[0]!.argsText).toContain('a.ts')
  })

  it('历史工具结果回挂后更新同一条账本，消息裁剪不丢清单', () => {
    const state = createTranscriptState()
    mergeHistoryPage(state, [{
      role: 'assistant', timestamp: 100,
      content: [{ type: 'toolCall', id: 'e1', name: 'edit', arguments: { path: 'a.ts' } }],
    }])
    mergeHistoryPage(state, [{ role: 'toolResult', toolCallId: 'e1', timestamp: 200, content: 'done' }])
    expect(state.fileChanges).toHaveLength(1)
    expect(state.fileChanges[0]).toMatchObject({ id: 'e1', status: 'success', endedAt: 200_000 })
    state.messages = []
    expect(state.fileChanges).toHaveLength(1)
  })
})

describe('omp transcript 归并', () => {
  it('文本增量在 message_end 收口并结束流式状态', () => {
    const state = createTranscriptState()
    applyFrame(state, frame('agent_start'))
    expect(state.status.streaming).toBe(true)

    applyFrame(state, frame('message_start', { message: { id: 'a1', role: 'assistant' } }))
    applyFrame(state, frame('message_update', { message: { id: 'a1', role: 'assistant' }, data: { type: 'text_delta', delta: '你好' } }))
    applyFrame(state, frame('message_update', { message: { id: 'a1', role: 'assistant' }, data: { type: 'text_delta', delta: '，世界' } }))
    applyFrame(state, frame('message_end', { message: { id: 'a1', role: 'assistant', content: [{ type: 'text', text: '你好，世界。' }], stopReason: 'stop' } }))
    applyFrame(state, frame('agent_end', { isTerminal: true }))

    expect(state.messages).toHaveLength(1)
    const message = state.messages[0]
    expect(message.text).toBe('你好，世界。')
    expect(message.streaming).toBe(false)
    expect(message.stopReason).toBe('stop')
    expect(state.status.streaming).toBe(false)
  })

  it('session_settled 收掉等待态，但不会清掉已进入 streaming 的新一轮', () => {
    const settled = createTranscriptState()
    settled.status.awaitingResponse = true
    applyFrame(settled, frame('session_settled'))
    expect(settled.status.awaitingResponse).toBe(false)

    const active = createTranscriptState()
    applyFrame(active, frame('agent_start'))
    active.status.awaitingResponse = true
    applyFrame(active, frame('session_settled'))
    expect(active.status.awaitingResponse).toBe(true)
  })

  it('思考增量进入 thinking 字段', () => {
    const state = createTranscriptState()
    applyFrame(state, frame('message_start', { message: { id: 'a1', role: 'assistant' } }))
    applyFrame(state, frame('message_update', { message: { id: 'a1' }, data: { type: 'thinking_delta', delta: '先分析' } }))
    applyFrame(state, frame('message_update', { message: { id: 'a1' }, data: { type: 'thinking_delta', delta: '再执行' } }))
    expect(state.messages[0].thinking).toBe('先分析再执行')
  })

  it('工具调用覆盖 start/update/end 全生命周期', () => {
    const state = createTranscriptState()
    applyFrame(state, frame('message_start', { message: { id: 'a1', role: 'assistant' } }))
    applyFrame(state, frame('tool_execution_start', { id: 't1', name: 'read', args: { path: 'a.ts' }, messageId: 'a1' }))
    applyFrame(state, frame('tool_execution_update', { id: 't1', partialOutput: 'const a' }))
    applyFrame(state, frame('tool_execution_end', { id: 't1', status: 'success', durationMs: 42 }))

    const tool = state.messages[0].tools[0]
    expect(tool.name).toBe('read')
    expect(tool.argsText).toContain('a.ts')
    expect(tool.output).toBe('const a')
    expect(tool.status).toBe('success')
    expect(tool.durationMs).toBe(42)
    // 工具结束时刻（轮计时证据）：结束帧到达即记录
    expect(tool.endedAt).toBeGreaterThan(0)
  })

  // toolTerminalStatus 的优先级契约：success（老键）> isError（RPC 契约）> status 文本
  it('工具终态按 success > isError > status 优先级判定', () => {
    const state = createTranscriptState()
    applyFrame(state, frame('message_start', { message: { id: 'a1', role: 'assistant' } }))
    applyFrame(state, frame('tool_execution_start', { id: 't1', name: 'read', args: {}, messageId: 'a1' }))
    applyFrame(state, frame('tool_execution_end', { id: 't1', success: false, isError: false, status: 'success' }))
    expect(state.messages[0].tools[0].status).toBe('error')

    applyFrame(state, frame('tool_execution_start', { id: 't2', name: 'read', args: {}, messageId: 'a1' }))
    applyFrame(state, frame('tool_execution_end', { id: 't2', isError: true, status: 'success' }))
    expect(state.messages[0].tools[1].status).toBe('error')

    applyFrame(state, frame('tool_execution_start', { id: 't3', name: 'read', args: {}, messageId: 'a1' }))
    applyFrame(state, frame('tool_execution_end', { id: 't3' }))
    expect(state.messages[0].tools[2].status).toBe('unknown')
  })

  // 实测 v18 会话文件（2026-10-16T15-07-51…jsonl）：工具结果是独立 message 帧，
  // role=toolResult + toolCallId + content=[{type:'text'}]（单条实测 11253 字符）。
  // 此前 role 归一化把它并进 assistant → 工具输出整段摊进会话正文（与工具卡重复）。
  it('toolResult 消息帧挂回工具卡，不进 assistant 正文', () => {
    const state = createTranscriptState()
    applyFrame(state, frame('message_start', { message: { id: 'a1', role: 'assistant' } }))
    applyFrame(state, frame('tool_execution_start', { toolCallId: 'call_grep', toolName: 'grep', args: { path: 'src' }, messageId: 'a1' }))
    applyFrame(
      state,
      frame('message_end', {
        message: {
          role: 'toolResult',
          toolCallId: 'call_grep',
          toolName: 'grep',
          isError: false,
          timestamp: 1792163323107,
          content: [{ type: 'text', text: '# src/\n## api/omp/\nmock.ts\n 283|  // 注释' }],
        },
      }),
    )

    expect(state.messages, '不得新增正文消息').toHaveLength(1)
    expect(state.messages[0].text, 'assistant 正文不得吃进工具输出').toBe('')
    const tool = state.messages[0].tools[0]
    expect(tool.output).toContain('283|')
    expect(tool.status).toBe('success')
    expect(tool.endedAt).toBe(1792163323107)
  })

  it('toolResult 的 toolCallId 对不上时兜底挂最近 running 工具', () => {
    const state = createTranscriptState()
    applyFrame(state, frame('message_start', { message: { id: 'a1', role: 'assistant' } }))
    applyFrame(state, frame('tool_execution_start', { toolCallId: 'call_read', toolName: 'read', args: { path: 'a.ts' }, messageId: 'a1' }))
    applyFrame(
      state,
      frame('message_update', {
        message: { role: 'toolResult', toolCallId: 'call_不存在', content: [{ type: 'text', text: '文件内容' }] },
      }),
    )

    expect(state.messages).toHaveLength(1)
    expect(state.messages[0].text).toBe('')
    expect(state.messages[0].tools[0].output).toBe('文件内容')
  })

  it('toolResult 找不到任何工具卡时丢弃，绝不进正文', () => {
    const state = createTranscriptState()
    applyFrame(
      state,
      frame('message_end', {
        message: { role: 'toolResult', toolCallId: 'call_x', content: [{ type: 'text', text: '孤儿输出' }] },
      }),
    )
    expect(state.messages).toHaveLength(0)
  })

  // 审计 2026-10-17：并行多工具在跑时，"最近一张 running" 会把 B 的结果错挂到
  // A 卡并把它提前置终态（hasRunningTool 随即不再计它，卡永远停在假终态）。
  // 与 tool_execution_end 路径同口径：多张 running 时不猜，宁可丢一条输出。
  it('toolResult 在多张 running 卡时丢弃，不错挂也不误置终态', () => {
    const state = createTranscriptState()
    applyFrame(state, frame('message_start', { message: { id: 'a1', role: 'assistant' } }))
    applyFrame(state, frame('tool_execution_start', { toolCallId: 'call_a', toolName: 'read', args: {}, messageId: 'a1' }))
    applyFrame(state, frame('tool_execution_start', { toolCallId: 'call_b', toolName: 'read', args: {}, messageId: 'a1' }))
    applyFrame(
      state,
      frame('message_end', {
        message: { role: 'toolResult', toolCallId: 'call_不存在', content: [{ type: 'text', text: 'B 的结果' }] },
      }),
    )

    const tools = state.messages[0].tools
    expect(tools.map((tool) => tool.status), '两张卡都应仍在跑').toEqual(['running', 'running'])
    expect(tools.every((tool) => tool.output === ''), '输出应被丢弃而非错挂').toBe(true)
  })

  // isError 缺键不等于成功：此前 bool() 缺键返回 undefined 直判成 success，
  // 且分支在 applyMessageEvent 顶部、start/update/end 三相都跑 → 流式首帧就把卡钉死。
  it('toolResult 缺 isError 时不落终态（键真实存在或有 end 相位才判）', () => {
    const streaming = createTranscriptState()
    applyFrame(streaming, frame('message_start', { message: { id: 'a1', role: 'assistant' } }))
    applyFrame(streaming, frame('tool_execution_start', { toolCallId: 'call_s', toolName: 'read', args: {}, messageId: 'a1' }))
    applyFrame(
      streaming,
      frame('message_update', {
        message: { role: 'toolResult', toolCallId: 'call_s', content: [{ type: 'text', text: '半截输出' }] },
      }),
    )
    // 流式相位只累积输出，状态不动
    expect(streaming.messages[0].tools[0].status).toBe('running')
    expect(streaming.messages[0].tools[0].output).toBe('半截输出')

    // end 相位是终态的权威来源：缺 isError 也照 success 收口
    const ended = createTranscriptState()
    applyFrame(ended, frame('message_start', { message: { id: 'a1', role: 'assistant' } }))
    applyFrame(ended, frame('tool_execution_start', { toolCallId: 'call_e', toolName: 'read', args: {}, messageId: 'a1' }))
    applyFrame(
      ended,
      frame('message_end', {
        message: { role: 'toolResult', toolCallId: 'call_e', content: [{ type: 'text', text: '结果' }] },
      }),
    )
    expect(ended.messages[0].tools[0].status).toBe('success')

    // 键真实存在时（error）则即时判失败，不等 end
    const errored = createTranscriptState()
    applyFrame(errored, frame('message_start', { message: { id: 'a1', role: 'assistant' } }))
    applyFrame(errored, frame('tool_execution_start', { toolCallId: 'call_f', toolName: 'read', args: {}, messageId: 'a1' }))
    applyFrame(
      errored,
      frame('message_update', {
        message: { role: 'toolResult', toolCallId: 'call_f', isError: true, content: [{ type: 'text', text: 'boom' }] },
      }),
    )
    expect(errored.messages[0].tools[0].status).toBe('error')
  })

  it('system 消息帧落系统行，不冒充 assistant 正文', () => {
    const state = createTranscriptState()
    applyFrame(
      state,
      frame('message_end', {
        message: { role: 'system', content: [{ type: 'text', text: '引擎提示' }] },
      }),
    )
    expect(state.messages).toHaveLength(1)
    expect(state.messages[0].role).toBe('system')
    expect(state.messages[0].text).toBe('引擎提示')
  })

  it('会话信息与模型/思考等级事件更新状态条', () => {
    const state = createTranscriptState()
    applyFrame(state, frame('session_info_update', { sessionId: 's1', sessionName: '重构', sessionFile: 'x.jsonl' }))
    applyFrame(state, frame('model_changed', { model: { id: 'glm-5.3' } }))
    applyFrame(state, frame('thinking_level_changed', { thinkingLevel: 'high' }))
    applyFrame(state, frame('fast_mode_changed', { enabled: true }))

    expect(state.status.sessionId).toBe('s1')
    expect(state.status.sessionName).toBe('重构')
    expect(state.status.model).toBe('glm-5.3')
    expect(state.status.thinkingLevel).toBe('high')
    expect(state.status.fastMode).toBe(true)
  })

  it('extension_ui_request 解析为待应答请求', () => {
    const state = createTranscriptState()
    applyFrame(state, frame('extension_ui_request', {
      id: 'u1',
      kind: 'select',
      title: '选择方案',
      message: '选择执行方式',
      options: [
        { label: '直接改', value: 'direct', description: '立即写入' },
        '先看diff',
      ],
    }))

    expect(state.uiRequests).toHaveLength(1)
    const request = state.uiRequests[0]
    expect(request.kind).toBe('select')
    expect(request.options).toEqual([
      { label: '直接改', value: 'direct', description: '立即写入' },
      { label: '先看diff', value: '先看diff' },
    ])
  })

  it('input 请求的 secret 掩码标记被透传（其余类型忽略）', () => {
    const state = createTranscriptState()
    applyFrame(state, frame('extension_ui_request', { id: 'u-secret', method: 'input', title: '令牌', secret: true }))
    applyFrame(state, frame('extension_ui_request', { id: 'u-plain', method: 'input', title: '名字' }))
    // secret 只对 input 有意义：editor 上即便误带也不该点亮掩码
    applyFrame(state, frame('extension_ui_request', { id: 'u-editor', method: 'editor', title: '正文', secret: true }))

    expect(state.uiRequests.find((item) => item.id === 'u-secret')?.secret).toBe(true)
    expect(state.uiRequests.find((item) => item.id === 'u-plain')?.secret).toBeUndefined()
    expect(state.uiRequests.find((item) => item.id === 'u-editor')?.secret).toBeUndefined()
  })

  it('form 帧解析为分区字段模型（omp 19.1.0+ 的 ask 工具）', () => {
    const state = createTranscriptState()
    applyFrame(state, frame('extension_ui_request', {
      id: 'u-form',
      method: 'form',
      html: `<form>
  <fieldset>
    <legend>打开项目选分支的落地语义</legend>
    <p>新建会话选定目录后如何对待分支。</p>
    <label><input type="radio" name="branchOnOpen" value="worktree" checked> worktree 隔离（推荐）</label>
    <label><input type="radio" name="branchOnOpen" value="checkout"> 直接 checkout 主工作区</label>
  </fieldset>
  <fieldset>
    <legend>Git 管理界面的归宿</legend>
    <label><input type="radio" name="gitHome" value="sideTab" checked> 迁入副窗口</label>
    <input type="text" name="note" placeholder="补充说明" value="先看 P1">
    <textarea name="extra">多行文本</textarea>
    <input type="checkbox" name="tags" value="a" checked> A
    <input type="checkbox" name="tags" value="b"> B
  </fieldset>
</form>`,
    }))

    const request = state.uiRequests[0]
    expect(request?.kind, 'method:form 必须归为 form 而不是 unknown').toBe('form')
    const sections = request?.form?.sections ?? []
    expect(sections.map((section) => section.title)).toEqual(['打开项目选分支的落地语义', 'Git 管理界面的归宿'])

    const branch = sections[0]?.fields[0]
    expect(branch?.name).toBe('branchOnOpen')
    expect(branch?.kind).toBe('choice')
    expect(branch?.multi, 'radio 组是单选').toBe(false)
    expect(branch?.options.map((option) => option.value)).toEqual(['worktree', 'checkout'])
    // checked 即模型预选的推荐答案：提交前的初值
    expect(branch?.options.find((option) => option.checked)?.value).toBe('worktree')

    const second = sections[1]?.fields ?? []
    const note = second.find((field) => field.name === 'note')
    expect(note?.kind).toBe('text')
    expect(note?.placeholder).toBe('补充说明')
    expect(note?.value, 'value 属性即初值').toBe('先看 P1')

    const extra = second.find((field) => field.name === 'extra')
    expect(extra?.multiline).toBe(true)
    expect(extra?.value).toBe('多行文本')

    // 同组 checkbox 合并成一个多选字段（与 omp 的同组合并一致）
    const tags = second.find((field) => field.name === 'tags')
    expect(tags?.multi).toBe(true)
    expect(tags?.options.map((option) => option.value)).toEqual(['a', 'b'])
    expect(tags?.options.filter((option) => option.checked).map((option) => option.value)).toEqual(['a'])
  })

  it('form 帧的 html 原文保留；空 html / 缺 html 时不产生字段也不炸', () => {
    const state = createTranscriptState()
    applyFrame(state, frame('extension_ui_request', { id: 'u-form-raw', method: 'form', html: '<form></form>' }))
    expect(state.uiRequests[0]?.kind).toBe('form')
    expect(state.uiRequests[0]?.formHtml).toBe('<form></form>')
    expect(state.uiRequests[0]?.form?.sections).toEqual([])
    // 缺 html：kind 仍是 form，降级文案由 UI 承担
    applyFrame(state, frame('extension_ui_request', { id: 'u-form-empty', method: 'form' }))
    expect(state.uiRequests[1]?.kind).toBe('form')
    expect(state.uiRequests[1]?.form?.sections).toEqual([])
  })

  it('select 未标 selected 时预选第一个可用项（omp 同款默认）', () => {
    const state = createTranscriptState()
    applyFrame(state, frame('extension_ui_request', {
      id: 'u-form-select',
      method: 'form',
      html: '<form><select name="mode"><option value="a">A</option><option value="b">B</option></select></form>',
    }))
    const field = state.uiRequests[0]?.form?.sections[0]?.fields[0]
    expect(field?.kind).toBe('choice')
    expect(field?.options.find((option) => option.checked)?.value).toBe('a')
  })

  it('optionDetails 与 initialIndex 补齐 select 帧的完整契约（18.20.0+）', () => {
    const state = createTranscriptState()
    // omp 只在「至少一项有描述」时才发 optionDetails，且它与 options **位置对齐**
    // （rpc.md：hosts that do not render descriptions can continue using options alone）
    applyFrame(state, frame('extension_ui_request', {
      id: 'u-details',
      method: 'select',
      title: '方案',
      options: ['直接改', '先看diff'],
      optionDetails: [{ description: '立即写入文件' }, {}],
      initialIndex: 1,
    }))
    // 老版本不带这两个字段：解析结果必须原样缺省，不造默认值
    applyFrame(state, frame('extension_ui_request', {
      id: 'u-legacy',
      method: 'select',
      title: '方案',
      options: ['甲', '乙'],
    }))

    const detailed = state.uiRequests.find((item) => item.id === 'u-details')
    expect(detailed?.options).toEqual([
      { label: '直接改', value: '直接改', description: '立即写入文件' },
      { label: '先看diff', value: '先看diff', description: undefined },
    ])
    expect(detailed?.initialIndex).toBe(1)

    const legacy = state.uiRequests.find((item) => item.id === 'u-legacy')
    expect(legacy?.options).toEqual([
      { label: '甲', value: '甲', description: undefined },
      { label: '乙', value: '乙', description: undefined },
    ])
    expect(legacy?.initialIndex).toBeUndefined()
  })

  it('optionDetails 不覆盖 options 自带的 description，非法 initialIndex 被丢弃', () => {
    const state = createTranscriptState()
    applyFrame(state, frame('extension_ui_request', {
      id: 'u-both',
      method: 'select',
      title: '方案',
      // 对象形态自带 description 时以它为准：与 label 同源，不会错位
      options: [{ label: '直接改', value: 'direct', description: '对象自带' }],
      optionDetails: [{ description: '对齐补齐' }],
    }))
    // 越界下标由消费端（UiRequestDialog 的 watch）按选项数收敛，解析层只做
    // 形态校验——它拿不到选项数，夹位反而会把无效焦点伪装成正常值
    applyFrame(state, frame('extension_ui_request', {
      id: 'u-oob',
      method: 'select',
      title: '方案',
      options: ['甲', '乙'],
      initialIndex: 9,
    }))
    // 负数与非整数不是有效焦点，解析层直接丢
    applyFrame(state, frame('extension_ui_request', {
      id: 'u-neg',
      method: 'select',
      title: '方案',
      options: ['甲'],
      initialIndex: -1,
    }))
    applyFrame(state, frame('extension_ui_request', {
      id: 'u-frac',
      method: 'select',
      title: '方案',
      options: ['甲'],
      initialIndex: 1.5,
    }))

    expect(state.uiRequests.find((item) => item.id === 'u-both')?.options[0].description).toBe('对象自带')
    expect(state.uiRequests.find((item) => item.id === 'u-oob')?.initialIndex).toBe(9)
    expect(state.uiRequests.find((item) => item.id === 'u-neg')?.initialIndex).toBeUndefined()
    expect(state.uiRequests.find((item) => item.id === 'u-frac')?.initialIndex).toBeUndefined()
  })

  it('agent_end 的 awaitingAsyncWork 覆盖后台在途位（18.21.0+；字段缺失保持现值）', () => {
    const state = createTranscriptState()
    // 上一轮留下「后台还有活」：这一帧不带 awaitingAsyncWork 时不能把它抹掉
    applyFrame(state, frame('session_settled', { hasPendingAsyncWork: true }))
    expect(state.status.hasPendingAsyncWork).toBe(true)

    // 老版本 omp 的 agent_end 只有 isTerminal：缺失即沿用现值
    applyFrame(state, frame('agent_end', { isTerminal: true }))
    expect(state.status.hasPendingAsyncWork).toBe(true)

    // 新版本显式报「只有外部工作能唤醒」：以它为准
    applyFrame(state, frame('agent_end', { isTerminal: false, yielded: true, awaitingAsyncWork: true }))
    expect(state.status.hasPendingAsyncWork).toBe(true)
    // 显式报「没有外部工作」：同样以它为准（此时才允许撤掉等待提示）
    applyFrame(state, frame('agent_end', { isTerminal: false, yielded: true, awaitingAsyncWork: false }))
    expect(state.status.hasPendingAsyncWork).toBe(false)
  })

  it('get_state 快照写入上下文占用', () => {
    const state = createTranscriptState()
    applySnapshot(state, {
      model: 'glm-5.3',
      thinkingLevel: 'medium',
      isStreaming: false,
      contextUsage: { tokens: 12000, contextWindow: 200000, percent: 6 },
      tokensPerSecond: 90,
    })
    expect(state.status.model).toBe('glm-5.3')
    expect(state.status.contextTokens).toBe(12000)
    expect(state.status.contextPercent).toBe(6)
    expect(state.status.tokensPerSecond).toBe(90)
  })

  it('历史分页按 id 去重合并并回填工具输出', () => {
    const state = createTranscriptState()
    mergeHistoryPage(state, [
      {
        id: 'm1',
        role: 'user',
        content: [{ type: 'text', text: '帮我读文件' }],
      },
      {
        id: 'm2',
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: '用 read 工具' },
          { type: 'toolCall', id: 't9', name: 'read', arguments: { path: 'a.ts' } },
          { type: 'toolResult', id: 't9', content: 'file body', status: 'success' },
          { type: 'text', text: '内容如下' },
        ],
      },
    ])
    // 重复页不再追加
    mergeHistoryPage(state, [{ id: 'm1', role: 'user', content: [{ type: 'text', text: '帮我读文件' }] }])

    expect(state.messages).toHaveLength(2)
    expect(state.messages[0].text).toBe('帮我读文件')
    const assistant = state.messages[1]
    expect(assistant.thinking).toBe('用 read 工具')
    expect(assistant.tools).toHaveLength(1)
    expect(assistant.tools[0].output).toBe('file body')
    expect(assistant.text).toBe('内容如下')
  })

  it('历史分页抽出 user 消息里的 image 部件（v18 实测形态：blob:sha256 引用 + mimeType）', () => {
    const state = createTranscriptState()
    mergeHistoryPage(state, [
      {
        id: 'm1',
        role: 'user',
        content: [
          { type: 'text', text: '看看这张截图' },
          { type: 'image', mimeType: 'image/png', data: 'blob:sha256:59249ff7' },
        ],
      },
      { id: 'm2', role: 'assistant', content: [{ type: 'text', text: '收到了' }] },
    ])

    const user = state.messages[0]
    expect(user.text).toBe('看看这张截图')
    expect(user.images).toHaveLength(1)
    expect(user.images?.[0]).toEqual({ mimeType: 'image/png', data: 'blob:sha256:59249ff7' })
    // 无图消息不产生图片条目（构造点显式给空数组，消费侧按 ?? [] 处理）
    expect(state.messages[1].images ?? []).toHaveLength(0)
  })

  it('assistant 流式权威重建把 images 一并重置：带图 content 逐帧更新不重复追加', () => {
    const state = createTranscriptState()
    applyFrame(state, frame('agent_start'))
    const content = [
      { type: 'text', text: '看图' },
      { type: 'image', mimeType: 'image/png', data: 'blob:sha256:abc' },
    ]
    // 每帧 message.content 是完整累积内容（权威重建）：image 部件是 push 非幂等，
    // 重建不重置 images 的话，每个 message_update 帧都会多追加一张
    applyFrame(state, frame('message_update', { message: { id: 'a1', role: 'assistant' }, content }))
    applyFrame(state, frame('message_update', { message: { id: 'a1', role: 'assistant' }, content }))
    applyFrame(state, frame('message_end', { message: { id: 'a1', role: 'assistant', content } }))

    const assistant = state.messages.find((message) => message.role === 'assistant')
    expect(assistant?.text).toBe('看图')
    expect(assistant?.images ?? []).toHaveLength(1)
    expect(assistant?.images?.[0]?.data).toBe('blob:sha256:abc')
  })

  it('历史分页（v18 实测形态：无 id、数字时间戳、独立 toolResult 消息）合成稳定 id 并带出计时证据', () => {
    const state = createTranscriptState()
    mergeHistoryPage(state, [
      { role: 'user', content: [{ type: 'text', text: '帮我读文件' }], timestamp: 1790129195058 },
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: '用 read 工具' },
          { type: 'toolCall', id: 'call-1', name: 'read', arguments: { path: 'a.ts' } },
        ],
        timestamp: 1790129195180,
        completedAt: 1790129218908,
        stopReason: 'toolUse',
        usage: { input: 10, output: 110 },
      },
      {
        role: 'toolResult',
        toolCallId: 'call-1',
        toolName: 'read',
        content: [{ type: 'text', text: '原文第一行\r\n第二行 🚀' }],
        isError: false,
        timestamp: 1790129220766,
      },
    ])
    // 同一页重复到达：无 id 的消息按「角色 + 时间戳」签名去重
    mergeHistoryPage(state, [
      { role: 'user', content: [{ type: 'text', text: '帮我读文件' }], timestamp: 1790129195058 },
      { role: 'assistant', content: [{ type: 'text', text: '重复' }], timestamp: 1790129195180, completedAt: 1790129218908 },
    ])

    expect(state.messages).toHaveLength(2)
    // 合成 id 唯一且非空（此前全部是空串：Vue key 冲突、轮小结锚点串位）
    const ids = state.messages.map((message) => message.id)
    expect(ids.every((id) => id.length > 0)).toBe(true)
    expect(new Set(ids).size).toBe(2)
    expect(state.messages[0].timestamp).toBe(1790129195058)

    const assistant = state.messages[1]
    expect(assistant.completedAt).toBe(1790129218908)
    expect(assistant.usage).toBe(120)
    // toolResult 消息：结束时刻挂回发起调用的工具卡（被打断轮的计时证据）
    expect(assistant.tools[0].endedAt).toBe(1790129220766)
    expect(assistant.tools[0].status).toBe('success')
    expect(assistant.tools[0].output).toBe('原文第一行\r\n第二行 🚀')
  })

  it('历史分页遵守 totalMessages 与 cursor 环校验', async () => {
    const session = new OmpSession('tab-history')
    const send = vi
      .fn()
      .mockResolvedValueOnce({ messages: [{ id: 'h1', role: 'user', content: '一' }], totalMessages: 2, nextCursor: 'c1' })
      .mockResolvedValueOnce({ messages: [{ id: 'h2', role: 'assistant', content: '二' }], totalMessages: 2 })
    ;(session as unknown as { send: typeof send }).send = send

    await session.loadHistory()
    expect(send).toHaveBeenNthCalledWith(1, 'get_messages_page', { limit: 256 })
    expect(send).toHaveBeenNthCalledWith(2, 'get_messages_page', { cursor: 'c1', limit: 256 })
    expect(session.state.messages.map((message) => message.id)).toEqual(['h1', 'h2'])

    const repeated = new OmpSession('tab-history-ring')
    const repeatedSend = vi
      .fn()
      .mockResolvedValueOnce({ messages: [{ id: 'r1', role: 'user', content: '一' }], totalMessages: 2, nextCursor: 'c1' })
      .mockResolvedValueOnce({ messages: [{ id: 'r2', role: 'assistant', content: '二' }], totalMessages: 2, nextCursor: 'c1' })
    ;(repeated as unknown as { send: typeof repeatedSend }).send = repeatedSend
    await expect(repeated.loadHistory()).rejects.toThrow('repeated a cursor')

    const inconsistent = new OmpSession('tab-history-total')
    const inconsistentSend = vi
      .fn()
      .mockResolvedValueOnce({ messages: [{ id: 'i1', role: 'user', content: '一' }], totalMessages: 2, nextCursor: 'c1' })
      .mockResolvedValueOnce({ messages: [{ id: 'i2', role: 'assistant', content: '二' }], totalMessages: 3 })
    ;(inconsistent as unknown as { send: typeof inconsistentSend }).send = inconsistentSend
    await expect(inconsistent.loadHistory()).rejects.toThrow('inconsistent total')
  })

  it('历史分页在 nextCursor 缺失但未达到 totalMessages 时失败', async () => {
    const session = new OmpSession('tab-history-short')
    const send = vi.fn().mockResolvedValue({ messages: [{ id: 's1', role: 'user', content: '一' }], totalMessages: 2 })
    ;(session as unknown as { send: typeof send }).send = send
    await expect(session.loadHistory()).rejects.toThrow('ended before the advertised total')
  })

  it('超过 20 页的历史也能翻完（旧实现有 20 页硬上限，长会话的尾部被静默丢弃）', async () => {
    const session = new OmpSession('tab-history-long')
    const PAGES = 30
    const PER_PAGE = 5
    const total = PAGES * PER_PAGE
    const send = vi.fn().mockImplementation(async (_type: string, payload: Record<string, unknown>) => {
      const page = typeof payload.cursor === 'string' ? Number(payload.cursor.replace('c', '')) : 0
      const messages = Array.from({ length: PER_PAGE }, (_, i) => ({
        id: `m${page * PER_PAGE + i}`,
        role: (page * PER_PAGE + i) % 2 === 0 ? 'user' : 'assistant',
        content: String(page * PER_PAGE + i),
      }))
      return {
        messages,
        totalMessages: total,
        ...(page + 1 < PAGES ? { nextCursor: `c${page + 1}` } : {}),
      }
    })
    ;(session as unknown as { send: typeof send }).send = send

    await session.loadHistory({ retainAll: true })

    expect(send).toHaveBeenCalledTimes(PAGES)
    expect(session.state.messages).toHaveLength(total)
    expect(session.historyProgress.value).toMatchObject({ loading: false, loaded: total, total, truncated: false })
  })

  /**
   * 回归：翻页期间不得把消息写进 state。
   *
   * 分页从最老一页开始，逐页 merge 会让渲染窗口「贴旧追新」——打开历史会话先
   * 看到最老的一页，视口再被每页新内容一路推到最新。攒页 + 一次性提交后，
   * 每页到达时 messages 仍为空（UI 停在「正在加载历史」占位），翻完一次渲染。
   */
  it('翻页中途不落消息：攒页到最后一并提交，打开会话直接停在最新内容', async () => {
    const session = new OmpSession('tab-history-defer')
    const PAGES = 3
    const seenLengths: number[] = []
    const send = vi.fn().mockImplementation(async (_type: string, payload: Record<string, unknown>) => {
      const page = typeof payload.cursor === 'string' ? Number(payload.cursor.replace('c', '')) : 0
      // 每次响应到达时（合并前）都不该已有消息
      seenLengths.push(session.state.messages.length)
      return {
        messages: [{ id: `m${page}`, role: 'user', content: `第 ${page} 页` }],
        totalMessages: PAGES,
        ...(page + 1 < PAGES ? { nextCursor: `c${page + 1}` } : {}),
      }
    })
    ;(session as unknown as { send: typeof send }).send = send

    await session.loadHistory()

    expect(seenLengths).toEqual([0, 0, 0])
    expect(session.state.messages.map((message) => message.id)).toEqual(['m0', 'm1', 'm2'])
    // 提交后进度才补齐 retained/truncated；加载态随 finally 收尾
    expect(session.historyProgress.value).toMatchObject({ loading: false, loaded: PAGES, total: PAGES, truncated: false })
  })

  it('默认只保留最近若干条，并在进度里如实标出丢了多少', async () => {
    const session = new OmpSession('tab-history-retain')
    const TOTAL = 900
    const PER_PAGE = 100
    const send = vi.fn().mockImplementation(async (_type: string, payload: Record<string, unknown>) => {
      const page = typeof payload.cursor === 'string' ? Number(payload.cursor.replace('c', '')) : 0
      const messages = Array.from({ length: PER_PAGE }, (_, i) => {
        const n = page * PER_PAGE + i
        // 每条都是 user + assistant 一对，user 落在偶数位，便于验证切在 user 边界上
        return { id: `m${n}`, role: n % 2 === 0 ? 'user' : 'assistant', content: String(n) }
      })
      return {
        messages,
        totalMessages: TOTAL,
        ...((page + 1) * PER_PAGE < TOTAL ? { nextCursor: `c${page + 1}` } : {}),
      }
    })
    ;(session as unknown as { send: typeof send }).send = send

    await session.loadHistory()

    const kept = session.state.messages
    expect(kept.length).toBeLessThanOrEqual(400)
    expect(kept.length).toBeGreaterThan(300)
    // 切点必须落在 user 上：保留区第一条是提问，工具结果才不会被孤立
    expect(kept[0].role).toBe('user')
    // 最新的那条一定在（这正是原缺陷：丢的是尾部）
    expect(kept[kept.length - 1].id).toBe(`m${TOTAL - 1}`)
    expect(session.historyProgress.value).toMatchObject({ loaded: TOTAL, total: TOTAL, truncated: true })
    // 被裁掉的轮次折叠成骨架登记：条数对得上，且内容本体不在保留区里
    const trimmed = session.state.historyTurns.reduce((total, turn) => total + turn.messageCount, 0)
    expect(trimmed).toBe(TOTAL - kept.length)
    expect(session.state.historyTurns[0].question).toBe('0')
    expect(session.state.historyTurns.every((turn) => turn.toolCount === 0)).toBe(true)
  })

  it('超大文本历史逐页加载：翻页期间不落消息，最终受 8MB 文本预算约束', async () => {
    const session = new OmpSession('tab-history-budget')
    // 单条正文有 256KB 上限：40 轮 × 256KB = 10MB，才会触发 8MB 文本预算
    const PAGES = 40
    const big = 'x'.repeat(1024 * 1024)
    const send = vi.fn().mockImplementation(async (_type: string, payload: Record<string, unknown>) => {
      const page = typeof payload.cursor === 'string' ? Number(payload.cursor.replace('c', '')) : 0
      // 翻页中途 state.messages 必须保持为空：离屏累积，不允许把整段历史驻留在响应式列表
      expect(session.state.messages).toHaveLength(0)
      return {
        messages: [
          { id: `u${page}`, role: 'user', content: `问 ${page}` },
          { id: `a${page}`, role: 'assistant', content: big },
        ],
        totalMessages: PAGES * 2,
        ...(page + 1 < PAGES ? { nextCursor: `c${page + 1}` } : {}),
      }
    })
    ;(session as unknown as { send: typeof send }).send = send

    await session.loadHistory()

    expect(send).toHaveBeenCalledTimes(PAGES)
    expect(transcriptTextChars(session.state)).toBeLessThanOrEqual(8 * 1024 * 1024)
    expect(session.state.messages.length).toBeLessThan(2 * PAGES)
    expect(session.state.messages[session.state.messages.length - 1].id).toBe(`a${PAGES - 1}`)
    expect(session.state.historyTurns.length).toBeGreaterThan(0)
    expect(session.historyProgress.value).toMatchObject({
      loaded: PAGES * 2,
      total: PAGES * 2,
      truncated: true,
    })
  })

  it('逐页合并：下一页到达的 toolResult 仍挂回上一页 assistant 的工具卡', async () => {
    const session = new OmpSession('tab-history-cross-page-tool')
    const send = vi
      .fn()
      .mockResolvedValueOnce({
        messages: [
          { id: 'u1', role: 'user', content: '读文件' },
          {
            id: 'a1',
            role: 'assistant',
            content: [{ type: 'toolCall', id: 'call-1', name: 'read', arguments: { path: 'a.ts' } }],
            timestamp: 1790129195180,
            completedAt: 1790129218908,
          },
        ],
        totalMessages: 3,
        nextCursor: 'c1',
      })
      .mockResolvedValueOnce({
        messages: [
          {
            id: 't1',
            role: 'toolResult',
            toolCallId: 'call-1',
            toolName: 'read',
            content: [{ type: 'text', text: '文件内容' }],
            isError: false,
            timestamp: 1790129220766,
          },
        ],
        totalMessages: 3,
      })
    ;(session as unknown as { send: typeof send }).send = send

    await session.loadHistory()

    expect(session.state.messages).toHaveLength(2)
    const assistant = session.state.messages.find((message) => message.role === 'assistant')!
    expect(assistant.tools[0].output).toBe('文件内容')
    expect(assistant.tools[0].status).toBe('success')
  })

  /**
   * 回归：渲染条数与引擎条数口径不同，truncated 不能按 retained < loaded 判。
   *
   * 实测该仓会话：omp 通告 623 条原始消息，其中 toolResult 有 302 条被并入所属
   * 工具卡，真正渲染出来的只有 308 条。旧的 `retained < loadedMessages` 恒为真
   * （308 < 623），于是每次都谎报「未完整加载」、永远挂着「查看完整会话」，
   * 点完还是 308/623，看着像卡在半路。
   */
  it('toolResult 并入工具卡后 retained 天然小于 loaded，但内容没裁掉就不算截断', async () => {
    const session = new OmpSession('tab-history-toolresult-mix')
    // 每轮 1 user + 1 assistant + 1 toolResult：引擎计 3 条，实际只渲染 2 条
    const raw = [
      { id: 'u0', role: 'user', content: '第一问' },
      { id: 'a0', role: 'assistant', content: '第一答' },
      { id: 't0', role: 'toolResult', toolCallId: 'call-0', content: '工具输出' },
    ]
    const send = vi.fn().mockResolvedValue({ messages: raw, totalMessages: 3 })
    ;(session as unknown as { send: typeof send }).send = send

    await session.loadHistory()

    // toolResult 不单独成条：渲染条数必然小于引擎通告的 3
    expect(session.state.messages).toHaveLength(2)
    expect(session.historyProgress.value).toMatchObject({
      loaded: 3,
      total: 3,
      retained: 2,
      // 3 条全在内存里（远不到 400 的保留窗口），没有任何轮次被裁掉
      truncated: false,
    })
    // 兜底：骨架索引为空 = 没裁掉内容（truncated 的判据真源）
    expect(session.state.historyTurns).toEqual([])
  })

  /**
   * 回归的另一半：真裁掉内容时 truncated 必须为 true，且骨架索引非空。
   * 上一条钉住「不谎报」，这一条钉住「不漏报」——修一处不能把另一处弄坏。
   */
  it('内容确实被保留窗口裁掉时 truncated 为 true', async () => {
    const session = new OmpSession('tab-history-toolresult-trim')
    // 每轮 1 user + 1 assistant + 2 toolResult：原始 4 条，渲染 2 条
    const TURNS = 400
    const messages: Array<Record<string, unknown>> = []
    for (let i = 0; i < TURNS; i += 1) {
      messages.push({ id: `u${i}`, role: 'user', content: `问 ${i}` })
      messages.push({ id: `a${i}`, role: 'assistant', content: `答 ${i}` })
      messages.push({ id: `t${i}a`, role: 'toolResult', toolCallId: `call-${i}-a`, content: 'x' })
      messages.push({ id: `t${i}b`, role: 'toolResult', toolCallId: `call-${i}-b`, content: 'x' })
    }
    const send = vi.fn().mockResolvedValue({ messages, totalMessages: messages.length })
    ;(session as unknown as { send: typeof send }).send = send

    await session.loadHistory()

    // 原始 1600 条被裁到 400 条渲染消息：这次该报截断
    expect(session.historyProgress.value).toMatchObject({
      loaded: 1600,
      total: 1600,
      truncated: true,
    })
    expect(session.state.historyTurns.length).toBeGreaterThan(0)
    expect(session.state.messages.length).toBeLessThanOrEqual(400)
  })

  it('summarizeHistoryTurns：按轮折叠，工具计数、耗时取轮末完成证据、段首无提问归为空问轮', () => {
    const mk = (role: 'user' | 'assistant', id: string, extra: Partial<ChatMessage> = {}): ChatMessage => ({
      id,
      role,
      text: `${id} 正文`,
      thinking: '',
      tools: [],
      streaming: false,
      ...extra,
    })
    const leading = [
      mk('assistant', 'orphan', { timestamp: 1000, completedAt: 1500 }), // 压缩后的残段：无提问
      mk('user', 'u1', { text: '【完全访问】\n\n帮我\n看下日志', timestamp: 2000 }),
      mk('assistant', 'a1', { timestamp: 2100, completedAt: 2600, tools: [{ id: 't1', name: 'read', argsText: '', output: '', status: 'success' }] }),
      mk('assistant', 'a2', { timestamp: 2700, completedAt: 3200 }),
      mk('user', 'u2', { text: '继续', timestamp: 4000 }),
      mk('assistant', 'a3', { timestamp: 4100 }), // 无 completedAt：轮耗时缺证据
    ]

    const turns = summarizeHistoryTurns(leading)

    expect(turns).toHaveLength(3)
    // 残段归为无提问轮，不丢弃
    expect(turns[0]).toMatchObject({ question: '', timestamp: 1000, messageCount: 1, toolCount: 0, durationMs: 500 })
    // 模式指令被剥离、多行压成单行（换行折叠为空格）；耗时取轮内最晚 completedAt − 轮起点；工具数累计
    expect(turns[1]).toMatchObject({
      question: '帮我 看下日志',
      timestamp: 2000,
      messageCount: 3,
      toolCount: 1,
      durationMs: 1200,
    })
    // 末轮 assistant 无 completedAt：durationMs 缺席而不是猜一个
    expect(turns[2]).toMatchObject({ question: '继续', messageCount: 2 })
    expect(turns[2].durationMs).toBeUndefined()
    expect(summarizeHistoryTurns([])).toEqual([])
  })

  it('exportHtml 携带显式 outputPath 并返回落盘路径', async () => {
    const session = new OmpSession('tab-export')
    const send = vi.fn().mockResolvedValue({ path: 'C:/sessions/abc.html' })
    ;(session as unknown as { send: typeof send }).send = send

    await expect(session.exportHtml('C:/sessions/abc.html')).resolves.toBe('C:/sessions/abc.html')
    expect(send).toHaveBeenCalledWith('export_html', { outputPath: 'C:/sessions/abc.html' })
  })

  it('loadFullHistory 清空后完整重载，不再受保留窗口限制', async () => {
    const session = new OmpSession('tab-history-full')
    const send = vi.fn().mockResolvedValue({
      messages: Array.from({ length: 600 }, (_, i) => ({
        id: `f${i}`,
        role: i % 2 === 0 ? 'user' : 'assistant',
        content: String(i),
      })),
      totalMessages: 600,
    })
    ;(session as unknown as { send: typeof send }).send = send

    // 先走默认保留窗口：600 > 400，被裁的轮次折叠成骨架
    await session.loadHistory()
    expect(session.state.messages.length).toBeLessThanOrEqual(400)
    expect(session.state.historyTurns.length).toBeGreaterThan(0)

    await session.loadFullHistory()

    expect(session.state.messages).toHaveLength(600)
    expect(session.historyProgress.value.truncated).toBe(false)
    // 全量加载没有裁剪，骨架索引随之清空（「看全部」与「看骨架」互斥）
    expect(session.state.historyTurns).toEqual([])
  })

  it('session_busy / stale_cursor 是瞬时错误，退避后重试而不是整次失败', async () => {
    const session = new OmpSession('tab-history-retry')
    const send = vi
      .fn()
      .mockRejectedValueOnce(new Error('Cannot page messages while the session is changing (session_busy)'))
      .mockRejectedValueOnce(new Error('RPC message cursor is stale (stale_cursor)'))
      .mockResolvedValueOnce({ messages: [{ id: 'k1', role: 'user', content: '一' }], totalMessages: 1 })
    ;(session as unknown as { send: typeof send }).send = send

    await session.loadHistory()

    expect(send).toHaveBeenCalledTimes(3)
    expect(session.state.messages).toHaveLength(1)
  })

  it('重试耗尽后如实抛错，绝不静默返回半截历史', async () => {
    const session = new OmpSession('tab-history-retry-exhausted')
    const send = vi.fn().mockRejectedValue(new Error('session_busy'))
    ;(session as unknown as { send: typeof send }).send = send

    await expect(session.loadHistory()).rejects.toThrow('session_busy')
    expect(session.historyProgress.value.loading).toBe(false)
  })

  /**
   * 实测 omp 18.4 的忙态错误只回文本 "Cannot page messages while the session is
   * changing"（code 在帧里但客户端此前丢弃），旧的子串匹配认不出 → 点「查看完整会话」
   * 直接红条报错、还把已加载的消息清空了。omp 自家 SDK 把这文本当可重试瞬时错误。
   */
  it('omp 忙态错误文本与 code 帧都是瞬时错误，退避后重试而不是整次失败', async () => {
    const session = new OmpSession('tab-history-busy-text')
    const send = vi
      .fn()
      .mockRejectedValueOnce(new Error('Cannot page messages while the session is changing'))
      .mockRejectedValueOnce(Object.assign(new Error('busy by code'), { code: 'session_busy' }))
      .mockResolvedValueOnce({ messages: [{ id: 'b1', role: 'user', content: '一' }], totalMessages: 1 })
    ;(session as unknown as { send: typeof send }).send = send

    await session.loadHistory()

    expect(send).toHaveBeenCalledTimes(3)
    expect(session.state.messages).toHaveLength(1)
  })

  it('忙态重试耗尽：progress.error 给可行动文案，loadFullHistory 回滚不清空消息', async () => {
    const session = new OmpSession('tab-history-busy-exhausted')
    // 先成功加载一轮，模拟「已加载最近 N 条」的保留窗口
    const okSend = vi.fn().mockResolvedValue({ messages: [{ id: 'p1', role: 'user', content: '一' }], totalMessages: 1 })
    ;(session as unknown as { send: typeof okSend }).send = okSend
    await session.loadHistory()
    expect(session.state.messages).toHaveLength(1)

    // 「查看完整会话」一直撞忙态：清空动作必须被回滚，失败文案落到会话状态
    const busySend = vi.fn().mockRejectedValue(new Error('Cannot page messages while the session is changing'))
    ;(session as unknown as { send: typeof busySend }).send = busySend
    await expect(session.loadFullHistory()).rejects.toThrow('Cannot page messages')
    expect(session.historyProgress.value.loading).toBe(false)
    expect(session.historyProgress.value.error).toContain('重试')
    expect(session.state.messages.map((message) => message.id)).toEqual(['p1'])
  })

  it('trimOldestTurns 只切在 user 边界，长轮次不被腰斩', () => {
    const state = createTranscriptState()
    const mk = (role: 'user' | 'assistant', id: string) => ({ id, role, text: '', thinking: '', tools: [], streaming: false })
    // 3 轮，每轮 user + 2 个 assistant
    state.messages = []
    for (let turn = 0; turn < 3; turn += 1) {
      state.messages.push(mk('user', `u${turn}`))
      state.messages.push(mk('assistant', `a${turn}-1`))
      state.messages.push(mk('assistant', `a${turn}-2`))
    }

    const kept = trimOldestTurns(state, 5)
    // 保留最近两轮（user + 2 assistant = 6 > 5 时退到最近一个 user 边界）
    expect(kept).toBe(state.messages.length)
    expect(state.messages[0].role).toBe('user')
    expect(state.messages.some((message) => message.id === 'u0')).toBe(false)
    expect(state.messages.some((message) => message.id === 'u2')).toBe(true)

    // 切不出边界时原样保留：单轮就超了窗口，不能从中间腰斩
    const longTurn = createTranscriptState()
    longTurn.messages = [mk('user', 'only')]
    for (let i = 0; i < 20; i += 1) longTurn.messages.push(mk('assistant', `x${i}`))
    const keptLong = trimOldestTurns(longTurn, 5)
    expect(keptLong).toBe(21)
    expect(longTurn.messages).toHaveLength(21)
  })

  it('message_end 记录完成时刻：帧内 completedAt 优先，缺失退回本地时钟', () => {
    const state = createTranscriptState()
    applyFrame(state, frame('message_start', { message: { role: 'assistant' } }))
    applyFrame(
      state,
      frame('message_end', {
        message: { role: 'assistant', content: [{ type: 'text', text: '好' }], completedAt: 1790133303780 },
      }),
    )
    expect(state.messages[0].completedAt).toBe(1790133303780)

    const fallback = createTranscriptState()
    applyFrame(fallback, frame('message_start', { message: { role: 'assistant' } }))
    applyFrame(fallback, frame('message_end', { message: { role: 'assistant', content: [{ type: 'text', text: '好' }] } }))
    expect(typeof fallback.messages[0].completedAt).toBe('number')
  })

  it('模型列表写入默认模型', () => {
    const state = createTranscriptState()
    applyModels(
      state,
      [
        { id: 'glm-5.3', provider: 'zhipu-coding-plan', name: 'GLM', contextWindow: 200000, reasoning: true },
        'broken-entry',
      ],
      'glm-5.3',
    )
    expect(state.models).toHaveLength(1)
    expect(state.models[0].id).toBe('glm-5.3')
    expect(state.defaultModelId).toBe('glm-5.3')
  })

  it('模型列表保留线协议与身份归一类（极速模式判定依据）', () => {
    const state = createTranscriptState()
    applyModels(
      state,
      [{ id: 'claude-sonnet-4-6', provider: 'anthropic', api: 'anthropic-messages', identity: { class: 'anthropic' } }],
      '',
    )
    expect(state.models[0].api).toBe('anthropic-messages')
    expect(state.models[0].identityClass).toBe('anthropic')
  })

  it('notice 与自动压缩进入系统提示', () => {
    const state = createTranscriptState()
    applyFrame(state, frame('notice', { content: '小模型下载中' }))
    applyFrame(state, frame('auto_compaction_start'))
    expect(state.messages.filter((message) => message.role === 'system')).toHaveLength(2)
  })

  it('会话文件被占用的引擎提示译成中文（三种 reason 句式）', () => {
    // 通知出口由宿主注入：transcript 是纯解析层，不直接依赖 UI 组件库
    // （否则间接引入它的模块要把整个组件库拖进依赖图）。
    const notifyMock = vi.fn<(payload: { title: string; message: string }) => void>()
    setTranscriptNoticeHandler(notifyMock)
    const cases = [
      [
        'Session ~/.omp/sessions/a.jsonl is open for writing in another omp process, so this session now saves to ~/.omp/sessions/b.jsonl instead of mixing its entries into that file.',
        '~/.omp/sessions/a.jsonl',
        '~/.omp/sessions/b.jsonl',
      ],
      [
        'Session ~/.omp/sessions/a.jsonl changed on disk and no longer reads as this session; it is left untouched and this session now saves to ~/.omp/sessions/b.jsonl.',
        '~/.omp/sessions/a.jsonl',
        '~/.omp/sessions/b.jsonl',
      ],
      [
        'Another program kept writing to session ~/.omp/sessions/a.jsonl; it is left to that writer and this session now saves to ~/.omp/sessions/b.jsonl.',
        '~/.omp/sessions/a.jsonl',
        '~/.omp/sessions/b.jsonl',
      ],
    ]
    for (const [raw, from, to] of cases) {
      const state = createTranscriptState()
      applyFrame(state, frame('notice', { source: 'session-persistence', message: raw }))
      const system = state.messages.filter((message) => message.role === 'system')
      expect(system, `应产出中文系统行：${raw}`).toHaveLength(1)
      // 中文化后不再含英文原句定位词，但仍带上两个路径，便于用户对账
      expect(system[0].text).toContain(from)
      expect(system[0].text).toContain(to)
      expect(system[0].text).not.toMatch(/another omp process|changed on disk|kept writing/)
    }
    // 会话改存是用户必须知道的事：另外弹一条右上角通知
    expect(notifyMock).toHaveBeenCalledTimes(cases.length)
    expect(notifyMock.mock.calls[0][0]).toMatchObject({ title: expect.any(String), message: expect.any(String) })
    setTranscriptNoticeHandler(null)
  })

  it('动态设备挂载公告不进对话流，其余 notice 照常', () => {
    const state = createTranscriptState()
    applyFrame(state, frame('notice', { level: 'info', source: 'xdev', message: 'xd://: mounted mcp__mem0_recall, mcp__mem0_remember' }))
    applyFrame(state, frame('notice', { level: 'info', source: 'xdev', message: 'xd://: unmounted mcp__a' }))
    // 无 source 时按正文兜住（老版本 / 裁剪过的帧）
    applyFrame(state, frame('notice', { content: 'xd://: mounted mcp__chrome_devtools_click' }))
    // omp 19.x 换了公告措辞（不再带 xdev source，正文是 Tool commands: …）
    applyFrame(state, frame('notice', { level: 'info', content: 'Tool commands: added mcp__chrome_devtools_click, mcp__chrome_devtools_close_page' }))
    applyFrame(state, frame('notice', { level: 'info', content: 'Tool commands: removed mcp__a' }))
    expect(state.messages).toHaveLength(0)
    // 同一通道的其它 notice 不能被误吞
    applyFrame(state, frame('notice', { source: 'priority', message: 'The current model has no service-tier control' }))
    expect(state.messages).toHaveLength(1)
    expect(state.messages[0].text).toContain('service-tier')
  })

  it('租约守护进程暂时断连的 notice 译为中文进会话流，但不弹右上角通知', () => {
    const notifyMock = vi.fn<(payload: { title: string; message: string }) => void>()
    setTranscriptNoticeHandler(notifyMock)
    const state = createTranscriptState()
    applyFrame(state, frame('notice', {
      source: 'session-persistence',
      message: 'Session persistence failed: Session lease daemon connection was lost. Writes are retried; unsaved entries stay in memory until the store accepts them again.',
    }))
    expect(state.messages).toHaveLength(1)
    expect(state.messages[0].role).toBe('system')
    expect(state.messages[0].text).toContain('租约守护进程')
    expect(notifyMock).not.toHaveBeenCalled()
    setTranscriptNoticeHandler(null)
  })

  it('未识别的 notice 原文透传，不被吞掉', () => {
    const notifyMock = vi.fn<(payload: { title: string; message: string }) => void>()
    setTranscriptNoticeHandler(notifyMock)
    const state = createTranscriptState()
    applyFrame(state, frame('notice', { source: 'session-persistence', message: 'Session x blew up in a brand new way.' }))
    expect(state.messages[0].text).toBe('Session x blew up in a brand new way.')
    expect(notifyMock).not.toHaveBeenCalled()
    setTranscriptNoticeHandler(null)
  })

  it('omp 折叠工具调用后的孤立历史 toolResult 静默跳过，非折叠场景仍告警', () => {
    // 必须 spy 模块导出而不是 console.warn：transcript 的 logWarn 走 logger 内部扒下的
    // 原生 console 快照，后打的 console 补丁抓不到，断言会永远为 false（假绿灯）。
    const warned = vi.spyOn(logger, 'logWarn').mockImplementation(() => undefined)
    try {
      const collapsed = createTranscriptState()
      mergeHistoryPage(collapsed, [
        { role: 'assistant', content: [{ type: 'text', text: '先查资料\n[collapsed 2 tool calls (read×2) — recover: local://10.log]' }] },
        { role: 'toolResult', toolCallId: 'call_collapsed_1', content: [{ type: 'text', text: 'ok' }] },
        { role: 'toolResult', toolCallId: 'call_collapsed_2', content: [{ type: 'text', text: 'ok' }] },
      ])
      expect(warned, '折叠会话的孤立 toolResult 属正常形态，不该刷告警').not.toHaveBeenCalled()

      // 没有折叠标记的历史里孤立结果仍要留痕（排查真实丢卡时不能一并静默）
      const orphan = createTranscriptState()
      mergeHistoryPage(orphan, [{ role: 'toolResult', toolCallId: 'call_orphan', content: [{ type: 'text', text: 'ok' }] }])
      expect(warned).toHaveBeenCalledWith('transcript', '历史 toolResult 挂靠失败（找不到对应工具卡）', { toolCallId: 'call_orphan' })

      // 折叠块之后若又出现真正的孤立结果（新一轮 assistant 未折叠），仍要告警
      const warnedAgain = warned.mockClear()
      const trailing = createTranscriptState()
      mergeHistoryPage(trailing, [
        { role: 'assistant', content: [{ type: 'text', text: '[collapsed 1 tool call (read) — recover: local://9.log]' }] },
        { role: 'toolResult', toolCallId: 'call_in_collapsed', content: [{ type: 'text', text: 'ok' }] },
        { role: 'assistant', content: [{ type: 'text', text: '普通回复，没有折叠' }] },
        { role: 'toolResult', toolCallId: 'call_after_collapsed', content: [{ type: 'text', text: 'ok' }] },
      ])
      expect(warnedAgain.mock.calls.map((call) => call[2])).toEqual([{ toolCallId: 'call_after_collapsed' }])
    } finally {
      warned.mockRestore()
    }
  })

  it('实测 v18 帧形态：无 id 消息 + assistantMessageEvent 增量', () => {
    const state = createTranscriptState()
    applyFrame(state, frame('message_start', { message: { role: 'user', content: [{ type: 'text', text: '你好' }], attribution: 'user' } }))
    applyFrame(state, frame('message_end', { message: { role: 'user', content: [{ type: 'text', text: '你好' }], attribution: 'user' } }))
    applyFrame(state, frame('agent_start'))
    applyFrame(state, frame('message_update', {
      message: { role: 'assistant', content: [{ type: 'text', text: '收到' }], model: { id: 'glm-5.3-flash' } },
      assistantMessageEvent: { type: 'text_delta', delta: '收到' },
    }))
    applyFrame(state, frame('message_end', { message: { role: 'assistant', content: [{ type: 'text', text: '收到' }], stopReason: 'stop' } }))
    applyFrame(state, frame('agent_end', { isTerminal: true }))

    // start+end 去重后用户消息只有一条
    expect(state.messages).toHaveLength(2)
    expect(state.messages[0].role).toBe('user')
    expect(state.messages[0].text).toBe('你好')
    expect(state.messages[1].text).toBe('收到')
    expect(state.messages[1].streaming).toBe(false)
    expect(state.status.model).toBe('glm-5.3-flash')
    expect(state.status.streaming).toBe(false)
  })

  it('响应帧兼容 success+data 字段（实测 v18 形态）', () => {
    const legacy = responseOutcome({ type: 'response', id: 'a', ok: true, payload: { models: [] } })
    expect(legacy.ok).toBe(true)
    expect(legacy.payload.models).toEqual([])

    const actual = responseOutcome({ type: 'response', id: 'b', command: 'get_state', success: true, data: { model: 'glm-5.3' } })
    expect(actual.ok).toBe(true)
    expect(actual.payload.model).toBe('glm-5.3')

    const failure = responseOutcome({ type: 'response', id: 'c', success: false, data: null, error: 'x' })
    expect(failure.ok).toBe(false)
  })

  it('method 型 UI 请求（setWidget）进入静默队列而非对话框', () => {
    const state = createTranscriptState()
    applyFrame(state, frame('extension_ui_request', { id: 'w1', method: 'setWidget', widgetKey: 'autoresearch' }))
    expect(state.uiRequests).toHaveLength(0)
    expect(state.silentRequests).toEqual([{ id: 'w1', method: 'setWidget' }])
  })

  it('method 字段携带交互类型时正常进对话框', () => {
    const state = createTranscriptState()
    applyFrame(state, frame('extension_ui_request', {
      id: 'c1',
      method: 'confirm',
      message: '允许写入文件？',
    }))
    expect(state.uiRequests).toHaveLength(1)
    expect(state.uiRequests[0].kind).toBe('confirm')
    expect(state.silentRequests).toHaveLength(0)
  })

  it('get_state 快照兼容 fastModeEnabled（实测字段名）', () => {
    const state = createTranscriptState()
    applySnapshot(state, { model: 'glm-5.3', fastModeEnabled: true, isStreaming: false })
    expect(state.status.fastMode).toBe(true)
    expect(state.status.model).toBe('glm-5.3')
  })

  it('get_state 能力字段：fastModeSupported / dictationAvailable 只在引擎上报布尔值时写入', () => {
    const state = createTranscriptState()
    // 老版本 omp 不上报：保持 undefined，界面回落启发式 / 引导启用
    applySnapshot(state, { model: 'glm-5.3' })
    expect(state.status.fastModeSupported).toBeUndefined()
    expect(state.status.dictationAvailable).toBeUndefined()

    applySnapshot(state, { fastModeSupported: false, dictationAvailable: true })
    expect(state.status.fastModeSupported).toBe(false)
    expect(state.status.dictationAvailable).toBe(true)
  })

  it('get_state 的 systemPrompt/dumpTools 估算上下文明细（消息取差额）', () => {
    const state = createTranscriptState()
    applySnapshot(state, {
      contextUsage: { tokens: 1000, contextWindow: 10000, percent: 10 },
      systemPrompt: [
        '<skills>\n- demo: 演示技能\n</skills>\n基础系统提示词',
        '项目上下文',
      ],
      dumpTools: [
        { name: 'read', description: '读取文件', parameters: { type: 'object' } },
        { name: 'mcp__srv_tool', description: 'MCP 工具', parameters: { type: 'object' } },
      ],
    })

    const breakdown = state.status.contextBreakdown
    expect(breakdown.skills).toBeGreaterThan(0)
    expect(breakdown.systemPrompt).toBeGreaterThan(0)
    expect(breakdown.other).toBeGreaterThan(0)
    // 系统工具与 MCP 工具按 mcp__ 前缀拆分
    expect(breakdown.systemTools).toBeGreaterThan(0)
    expect(breakdown.mcpTools).toBeGreaterThan(0)
    // 六类合计恒等于已用 token
    const sum = Object.values(breakdown).reduce((total, value) => total + value, 0)
    expect(sum).toBe(1000)
  })

  it('get_state.dumpTools 提取非 MCP 运行时工具，缺字段保留、空数组清空', () => {
    const state = createTranscriptState()
    applySnapshot(state, {
      dumpTools: [
        { name: 'browser', description: '浏览器' },
        { name: 'mcp__srv_tool', description: 'MCP' },
        { name: 'memory_edit', description: '记忆' },
      ],
    })
    expect(state.status.runtimeTools).toEqual([
      { name: 'browser', description: '浏览器' },
      { name: 'memory_edit', description: '记忆' },
    ])

    applySnapshot(state, { model: 'glm-5.3' })
    expect(state.status.runtimeTools).toHaveLength(2)

    applySnapshot(state, { dumpTools: [] })
    expect(state.status.runtimeTools).toEqual([])
  })

  it('普通 RPC 会话的 MCP 工具只在提示词设备路由里（dumpTools 没有）', () => {
    // 实测 omp 18.x --mode rpc：hasUI=false 时 MCP 工具被降级成 xd:// 设备，
    // dumpTools 只有 11 个内置工具，MCP 挂载面全在 systemPrompt 的路由清单里。
    const state = createTranscriptState()
    state.status.sessionId = 's1'
    applySnapshot(state, {
      contextUsage: { tokens: 2000, contextWindow: 100000, percent: 2 },
      systemPrompt: [
        '# Tool Inventory\n- Read: `read`\n\n## MCP Tool Routes\n- "click" → `xd://mcp__chrome_devtools_click` — 点击\n- "search" → `xd://mcp__obsidian_search_vault` — 搜索\n',
      ],
      dumpTools: [{ name: 'read', description: '读取文件', parameters: { type: 'object' } }],
    })

    expect(state.status.mcpMounted.map((entry) => entry.name)).toEqual([
      'mcp__chrome_devtools_click',
      'mcp__obsidian_search_vault',
    ])
    // 路由文本已整段计入 systemPrompt 分类，不能再算进 MCP 分类（否则六类之和超额）
    expect(state.status.contextBreakdown.mcpTools).toBe(0)
    const sum = Object.values(state.status.contextBreakdown).reduce((total, value) => total + value, 0)
    expect(sum).toBe(2000)
  })

  it('omp 19.x 的 MCP 命令清单（反引号名）也算已挂载', () => {
    // 实测 omp 19.2.1 --mode rpc：`## MCP Tool Routes` 与 `xd://` 前缀都取消了，MCP 工具
    // 变成 `## MCP Tool Commands` / `## More commands` 下的命令清单项（名字包反引号）。
    // 只扫 xd:// 时 mcpMounted 恒为空，能力面板会对着 4 台正常连着的服务器报
    // 「一个工具都没挂上」。
    const state = createTranscriptState()
    applySnapshot(state, {
      contextUsage: { tokens: 3000, contextWindow: 100000, percent: 3 },
      systemPrompt: [
        [
          '## Tool Inventory',
          '- read',
          '',
          '## MCP Tool Commands',
          '',
          'Run each as a command with the bash tool.',
          '- "click" → `mcp__chrome_devtools_click` — Clicks on the provided element',
          '- "search" → `mcp__obsidian_search_vault` — Search filenames',
          '',
          'Additional mounted MCP tools omitted: prompt bounded. Further tools are mounted under their `mcp__<server>__<tool>` command names.',
          '',
          '## More commands (help on demand)',
          '- `ast_edit` — AST-aware edits',
          '- `mcp__myshell_ssh_exec` — Run a shell command',
        ].join('\n'),
      ],
      dumpTools: [{ name: 'read', description: '读取文件', parameters: { type: 'object' } }],
    })

    // 占位符 `mcp__<server>__<tool>` 不能被当成一台服务器
    expect(state.status.mcpMounted.map((entry) => entry.name)).toEqual([
      'mcp__chrome_devtools_click',
      'mcp__obsidian_search_vault',
      'mcp__myshell_ssh_exec',
    ])
    // 这些字符已计入 systemPrompt 分类，MCP 分类仍记 0，六类之和不变
    expect(state.status.contextBreakdown.mcpTools).toBe(0)
    const sum = Object.values(state.status.contextBreakdown).reduce((total, value) => total + value, 0)
    expect(sum).toBe(3000)
  })

  it('按配置原名把工具归到正确的服务器（清洗后的名字可能含下划线）', () => {
    const groups = groupMcpTools(
      [
        { name: 'mcp__chrome_devtools_click', tokens: 0 },
        { name: 'mcp__obsidian_search_vault', tokens: 0 },
      ],
      ['chrome-devtools', 'obsidian'],
    )
    // 按首个下划线猜会把 chrome-devtools 拆成 chrome
    expect(groups.map((group) => group.server)).toEqual(['chrome-devtools', 'obsidian'])
    expect(groups[0].tools).toHaveLength(1)
  })

  /**
   * 回归：`chrome` 与 `chrome-devtools` 同时配置时，长前缀必须优先。
   * 短的在前会把 `mcp__chrome_devtools_click` 抢进 `chrome` 组（两组工具数都不对）。
   */
  it('短名与长名同在时按最长前缀归属', () => {
    const groups = groupMcpTools(
      [
        { name: 'mcp__chrome_devtools_click', tokens: 10 },
        { name: 'mcp__chrome_devtools_navigate', tokens: 20 },
        { name: 'mcp__chrome_screenshot', tokens: 30 },
      ],
      ['chrome', 'chrome-devtools'],
    )
    const byServer = new Map(groups.map((group) => [group.server, group]))
    expect([...byServer.keys()].sort()).toEqual(['chrome', 'chrome-devtools'])
    // 前两条归 chrome-devtools，最后一条才归 chrome
    expect(byServer.get('chrome-devtools')?.tools).toEqual([
      'mcp__chrome_devtools_click',
      'mcp__chrome_devtools_navigate',
    ])
    expect(byServer.get('chrome-devtools')?.tokens).toBe(30)
    expect(byServer.get('chrome')?.tools).toEqual(['mcp__chrome_screenshot'])
    expect(byServer.get('chrome')?.tokens).toBe(30)
  })

  it('缺省 systemPrompt/dumpTools 时保留既有明细', () => {
    const state = createTranscriptState()
    applySnapshot(state, { contextUsage: { tokens: 800, contextWindow: 10000, percent: 8 } })
    expect(state.status.contextBreakdown.messages).toBe(800)
  })

  it('get_session_stats 写入本会话用量与缓存命中率', () => {
    const state = createTranscriptState()
    applySessionStats(state, {
      tokens: { input: 1000, output: 200, reasoning: 50, cacheRead: 3000, cacheWrite: 100, total: 4200 },
      toolCalls: 7,
      cost: 0.12,
      contextUsage: { tokens: 5000, contextWindow: 200000, percent: 2.5 },
    })

    expect(state.status.sessionTokens.total).toBe(4200)
    expect(state.status.sessionTokens.cacheRead).toBe(3000)
    expect(state.status.sessionToolCalls).toBe(7)
    expect(state.status.sessionStatsReady).toBe(true)
    // 3000 / (3000 + 1000)
    expect(state.status.cacheHitRate).toBeCloseTo(75, 5)
    expect(state.status.contextTokens).toBe(5000)
  })

  it('token 粗估算：CJK 按字、其余按 4 字符', () => {
    expect(estimateTokens('你好世界')).toBe(4)
    expect(estimateTokens('abcd')).toBe(1)
    expect(estimateTokens('')).toBe(0)
  })

  it('available_commands_update 解析命令名/别名/参数提示/子命令/来源', () => {
    const state = createTranscriptState()
    applyFrame(state, frame('available_commands_update', {
      commands: [
        { name: 'model', aliases: ['models'], description: 'Show current model selection', source: 'builtin' },
        { name: 'session', input: { hint: 'info|delete' }, subcommands: [{ name: 'info' }, 'delete'], source: 'builtin' },
        'broken-entry',
      ],
    }))

    expect(state.commands).toHaveLength(2)
    expect(state.commands[0]).toMatchObject({ name: 'model', aliases: ['models'], source: 'builtin' })
    expect(state.commands[1].hint).toBe('info|delete')
    expect(state.commands[1].subcommands).toEqual(['info', 'delete'])
  })

  it('get_available_commands 响应写入同一份命令清单', () => {
    const state = createTranscriptState()
    applyCommands(state, [{ name: 'usage', description: 'Show token usage', source: 'builtin' }])
    expect(state.commands.map((command) => command.name)).toEqual(['usage'])
    // 非数组忽略，不清空既有清单
    applyCommands(state, null)
    expect(state.commands).toHaveLength(1)
  })

  it('command_output 落成命令输出块，并用最近下发的斜杠命令标注', () => {
    const state = createTranscriptState()
    state.lastPrompt = '/session info'
    applyFrame(state, frame('command_output', { text: 'Session: 01a0\nCWD: F:\\demo' }))

    expect(state.messages).toHaveLength(1)
    expect(state.messages[0].role).toBe('command')
    expect(state.messages[0].text).toContain('Session: 01a0')
    expect(state.messages[0].command).toBe('/session info')
  })

  it('普通提示词触发的 command_output 不带命令标注', () => {
    const state = createTranscriptState()
    state.lastPrompt = '帮我看看这个项目'
    applyFrame(state, frame('command_output', { text: '输出' }))
    expect(state.messages[0].role).toBe('command')
    expect(state.messages[0].command).toBeUndefined()
  })
})

/**
 * 失败回合必须「看得见」：此前只把错误写进 state.lastError，既不推系统行也没人弹提示，
 * 表现为「这一轮什么都没输出、也没有任何报错」——切模型后请求被拒时尤其明显。
 */
describe('失败回合的错误可见性', () => {
  it('stopReason=error 时把失败原因写进会话流（带 HTTP 状态码）', () => {
    const state = createTranscriptState()
    applyFrame(state, frame('agent_start'))
    // 用未识别的报文验「原文透传 + 带状态码」这条底线；已知错误改由下方用例覆盖归类
    applyFrame(state, frame('message_end', {
      message: {
        id: 'a1',
        role: 'assistant',
        stopReason: 'error',
        errorStatus: 400,
        errorMessage: 'tool call rejected by policy',
      },
    }))

    expect(state.status.lastRunFailed).toBe(true)
    expect(state.status.lastErrorStatus).toBe(400)
    expect(state.lastError).toBe('tool call rejected by policy')
    // 关键：错误必须落在会话流里，而不只是状态字段
    const system = state.messages.filter((message) => message.role === 'system')
    expect(system).toHaveLength(1)
    expect(system[0].text).toContain('400')
    expect(system[0].text).toContain('tool call rejected by policy')
  })

  it('已知失败原因出可读说明而不是英文原文（会话流与 lastError 同源）', () => {
    const state = createTranscriptState()
    applyFrame(state, frame('agent_start'))
    // 实锤：会话 01a13e70 引擎压缩后每轮 404，纯文本模型读不了压成图片的历史
    applyFrame(state, frame('message_end', {
      message: {
        id: 'a4',
        role: 'assistant',
        stopReason: 'error',
        errorStatus: 404,
        errorMessage: 'No endpoints found that support image input',
      },
    }))

    expect(state.lastError).toContain('不支持图像输入')
    expect(state.lastError).not.toContain('No endpoints found')
    // 系统行与 lastError 必须是同一句：弹窗说人话、会话流甩英文是两处口径漂移
    const system = state.messages.filter((message) => message.role === 'system')
    expect(system.at(-1)?.text).toBe(state.lastError)
  })

  it('只有 stopReason 没有错误原文时也给出可读的失败行', () => {
    const state = createTranscriptState()
    applyFrame(state, frame('agent_start'))
    applyFrame(state, frame('message_end', { message: { id: 'a2', role: 'assistant', stopReason: 'failed' } }))

    const system = state.messages.filter((message) => message.role === 'system')
    expect(system).toHaveLength(1)
    expect(system[0].text).toContain('failed')
  })

  it('用户主动打断（aborted）不算失败，不写错误行', () => {
    const state = createTranscriptState()
    applyFrame(state, frame('agent_start'))
    applyFrame(state, frame('message_end', { message: { id: 'a3', role: 'assistant', stopReason: 'aborted' } }))

    expect(state.status.lastRunFailed).toBe(false)
    expect(state.messages.filter((message) => message.role === 'system')).toHaveLength(0)
  })

  it('正常收尾不产生错误行', () => {
    const state = createTranscriptState()
    applyFrame(state, frame('agent_start'))
    applyFrame(state, frame('message_end', {
      message: { id: 'a4', role: 'assistant', content: [{ type: 'text', text: '好了' }], stopReason: 'stop' },
    }))

    expect(state.status.lastRunFailed).toBe(false)
    expect(state.messages.filter((message) => message.role === 'system')).toHaveLength(0)
  })
})

describe('omp 会话树解析（get_tree）', () => {
  it('分叉路径：活动链高亮、分叉点 branchCount=2、非消息条目上提', () => {
    // 结构：u1 → a1 → [u2(分支A), u3(分支B)]；a1 与 u2 之间夹一个 compaction 条目
    const tree: RawSessionTreeNode[] = [
      treeNode('u1', null, { role: 'user', content: '第一个问题' }, [
        treeNode('a1', 'u1', { role: 'assistant', content: [{ type: 'text', text: '第一个回答' }] }, [
          // 非消息条目（压缩记录）：不产生节点，children 上提挂到 a1
          treeNode('c1', 'a1', null, [
            treeNode('u2', 'c1', { role: 'user', content: '分支A的问题' }, [
              treeNode('a2', 'u2', { role: 'assistant', content: [{ type: 'text', text: '分支A的回答' }] }),
            ]),
            treeNode('u3', 'c1', { role: 'user', content: '分支B的问题' }),
          ]),
        ]),
      ]),
    ]

    const view = parseSessionTree(tree, 'a2')

    // 扁平清单含全部消息节点（非消息条目被折叠）；根列表只保留顶级条目
    expect(view.allNodes).toHaveLength(5)
    expect(view.nodes).toHaveLength(1)
    expect(view.nodes[0].id).toBe('u1')
    // 活动路径：a2 → u2 → c1 → a1 → u1（含非消息条目 c1）
    expect(view.activePath.has('a2')).toBe(true)
    expect(view.activePath.has('u2')).toBe(true)
    expect(view.activePath.has('c1')).toBe(true)
    expect(view.activePath.has('u1')).toBe(true)
    expect(view.activePath.has('u3')).toBe(false)

    const byId = new Map(view.allNodes.map((node) => [node.id, node]))
    // 活动标记：u1/a1/u2/a2 活动，u3 非活动
    expect(byId.get('u1')?.active).toBe(true)
    expect(byId.get('u2')?.active).toBe(true)
    expect(byId.get('u3')?.active).toBe(false)
    // compaction 折叠后其 children 直接挂到 a1：分叉点 branchCount=2
    expect(byId.get('a1')?.children.map((child) => child.id)).toEqual(['u2', 'u3'])
    expect(byId.get('a1')?.branchCount).toBe(2)
    // 文本预览：user 原文 / assistant 正文拼接
    expect(byId.get('u1')?.text).toBe('第一个问题')
    expect(byId.get('a1')?.text).toBe('第一个回答')
  })

  it('空树与未知 leaf：返回空节点、空路径', () => {
    const view = parseSessionTree([], null)
    expect(view.allNodes).toHaveLength(0)
    expect(view.nodes).toHaveLength(0)
    expect(view.leafId).toBeNull()
    expect(view.activePath.size).toBe(0)
  })

  it('容错：非对象节点与缺 id 的消息条目被跳过', () => {
    const tree = [
      'junk',
      treeNode('u1', null, { role: 'user', content: 'ok' }),
      { entry: { type: 'message', id: '', parentId: null, timestamp: '', message: { role: 'user', content: 'no-id' } } },
    ]
    const view = parseSessionTree(tree, 'u1')
    expect(view.allNodes).toHaveLength(1)
    expect(view.allNodes[0].text).toBe('ok')
  })

  it('parentId 成环不会死循环：活动路径按已访问集合截断', () => {
    // 畸形树：a→b→a 成环，leaf 在环内——环路防护必须让回溯终止
    const cyclic: RawSessionTreeNode[] = [
      treeNode('a', 'b', { role: 'user', content: 'a' }, [
        treeNode('leaf', 'a', { role: 'assistant', content: 'ok' }),
      ]),
      treeNode('b', 'a', { role: 'user', content: 'b' }),
    ]
    const view = parseSessionTree(cyclic, 'leaf')
    expect(view.activePath.has('leaf')).toBe(true)
    expect(view.activePath.has('a')).toBe(true)
    expect(view.activePath.has('b')).toBe(true)
    expect(view.allNodes.length).toBeGreaterThanOrEqual(3)
  })
})

/**
 * 回归现场（会话 01a143d8，2026-10-16 的 tmp 排查会话，121 条 bash 调用）：
 * 任务面板的终端区块里好几条命令永远转圈，而引擎侧全部正常——会话文件里
 * 121 条 start 配 121 条 toolResult，`details.timeoutSeconds` 全是 300，
 * 真实墙钟多在 5 秒内，只有 GUI 的实时投影卡住。
 *
 * 根因：omp RPC 的 `ToolExecutionEndEvent`（`modes/rpc/wire/events.ts:65`）
 * **没有 `messageId` 字段**，`targetMessage` 于是回落到「最后一条 assistant」。
 * 模型在工具执行期间就可能开出下一条 assistant 消息，`find` 在那条新消息的
 * tools 里落空 → 终态帧被静默丢弃 → 条目永久 running。已改走跨消息按 id 找。
 */
describe('工具帧跨消息定位（end/update 无 messageId 时不能丢终态）', () => {
  it('工具执行期间插入了新 assistant 消息，end 帧仍要落到原工具卡上', () => {
    const state = createTranscriptState()
    applyFrame(state, frame('message_start', { messageId: 'a1', message: { role: 'assistant', content: [] } }))
    applyFrame(state, frame('tool_execution_start', { toolCallId: 'tc-1', toolName: 'bash', args: { command: 'echo hi' }, messageId: 'a1' }))
    // 模型在工具还在跑时就开了下一条回复 —— 这正是 targetMessage 回落会找错消息的瞬间
    applyFrame(state, frame('message_start', { messageId: 'a2', message: { role: 'assistant', content: [] } }))
    // RPC 契约：end 帧只有 toolCallId/toolName/result/isError，没有 messageId
    applyFrame(state, frame('tool_execution_end', {
      toolCallId: 'tc-1',
      toolName: 'bash',
      result: { content: [{ type: 'text', text: 'hi' }] },
      isError: false,
    }))

    const tool = state.messages.flatMap((message) => message.tools).find((item) => item.id === 'tc-1')
    expect(tool?.status, '终态丢失 → 任务面板该条目永远转圈').toBe('success')
    expect(tool?.output).toBe('hi')
  })

  it('update 帧同样要跨消息找到原工具卡（流式输出不能丢）', () => {
    const state = createTranscriptState()
    applyFrame(state, frame('message_start', { messageId: 'b1', message: { role: 'assistant', content: [] } }))
    applyFrame(state, frame('tool_execution_start', { toolCallId: 'tc-2', toolName: 'bash', args: {}, messageId: 'b1' }))
    applyFrame(state, frame('message_start', { messageId: 'b2', message: { role: 'assistant', content: [] } }))
    applyFrame(state, frame('tool_execution_update', {
      toolCallId: 'tc-2',
      toolName: 'bash',
      partialResult: { content: [{ type: 'text', text: 'partial' }] },
    }))

    const tool = state.messages.flatMap((message) => message.tools).find((item) => item.id === 'tc-2')
    expect(tool?.output).toBe('partial')
  })

  it('空白结果包封不落 JSON：background 任务的空文本 update 不带 details.trace 进输出', () => {
    const state = createTranscriptState()
    applyFrame(state, frame('agent_start'))
    applyFrame(state, frame('tool_execution_start', { toolCallId: 'bg-1', toolName: 'bash', args: { command: 'sleep 1' } }))
    applyFrame(state, frame('tool_execution_update', {
      toolCallId: 'bg-1',
      toolName: 'bash',
      partialResult: { content: [{ type: 'text', text: 'Backgrounded as job bg_1' }] },
    }))
    // 实测背景任务后续 update：文本块是空串，details 里带 shell trace
    applyFrame(state, frame('tool_execution_update', {
      toolCallId: 'bg-1',
      toolName: 'bash',
      partialResult: { content: [{ type: 'text', text: '' }], details: { trace: { rootVpid: 1 } } },
    }))

    const tool = state.messages.flatMap((message) => message.tools).find((item) => item.id === 'bg-1')
    expect(tool?.output).toBe('Backgrounded as job bg_1')
    expect(tool?.output).not.toContain('rootVpid')
  })

  it('帧带 messageId 时仍优先按该消息定位（不改变既有行为）', () => {
    const state = createTranscriptState()
    applyFrame(state, frame('message_start', { messageId: 'c1', message: { role: 'assistant', content: [] } }))
    applyFrame(state, frame('tool_execution_start', { toolCallId: 'tc-3', toolName: 'bash', args: {}, messageId: 'c1' }))
    applyFrame(state, frame('message_start', { messageId: 'c2', message: { role: 'assistant', content: [] } }))
    applyFrame(state, frame('tool_execution_end', { toolCallId: 'tc-3', toolName: 'bash', result: { content: [{ type: 'text', text: 'ok' }] }, isError: false, messageId: 'c1' }))

    const tool = state.messages.flatMap((message) => message.tools).find((item) => item.id === 'tc-3')
    expect(tool?.status).toBe('success')
  })

  it('id 完全对不上时照旧什么都不做（帧乱序的正常失败，不凭空造工具卡）', () => {
    const state = createTranscriptState()
    applyFrame(state, frame('tool_execution_start', { toolCallId: 'tc-4', toolName: 'bash', args: {} }))
    applyFrame(state, frame('tool_execution_end', { toolCallId: 'no-such-call', toolName: 'bash', result: {} }))

    const keep = state.messages.flatMap((message) => message.tools).find((item) => item.id === 'tc-4')
    expect(keep?.status, '无关 end 帧不能误伤别的工具卡').toBe('running')
    const ghost = state.messages.flatMap((message) => message.tools).find((item) => item.id === 'no-such-call')
    expect(ghost).toBeUndefined()
  })
})

/**
 * 工具输出裁剪说明（omp 18.16 Unreleased 起在 `result.details.meta` 下给出）。
 *
 * 实测形态（omp 18.16.0，RPC bash 打真实引擎取证）：
 * - 中间省略：`details.meta.truncation = {direction:"middle", truncatedBy:"middle",
 *   totalLines:8709, outputLines:1001, elidedLines:7709, elidedBytes:45841}`
 * - 列宽超限：`details.meta.limits.columnTruncated = {maxColumn:768, unit:"bytes"}`
 *   （涉及行数在同级 `details.columnTruncatedLines`）
 *
 * 没有这些字段时（老版本 omp）必须不渲染提示，否则每张工具卡都挂一个假徽标。
 */
describe('工具输出裁剪说明（details.meta.truncation）', () => {
  function runBash(details: unknown): ToolCallView | undefined {
    const state = createTranscriptState()
    applyFrame(state, frame('message_start', { messageId: 'm1', message: { role: 'assistant', content: [] } }))
    applyFrame(state, frame('tool_execution_start', { toolCallId: 'tc-1', toolName: 'bash', args: {}, messageId: 'm1' }))
    applyFrame(state, frame('tool_execution_end', {
      toolCallId: 'tc-1',
      toolName: 'bash',
      result: { content: [{ type: 'text', text: 'x' }], details },
      isError: false,
    }))
    return state.messages.flatMap((message) => message.tools).find((item) => item.id === 'tc-1')
  }

  it('中间省略：行数与字节都落到卡上', () => {
    const tool = runBash({
      wallTimeMs: 1,
      meta: {
        truncation: {
          direction: 'middle',
          truncatedBy: 'middle',
          totalLines: 8709,
          outputLines: 1001,
          elidedLines: 7709,
          elidedBytes: 45841,
        },
      },
    })
    expect(tool?.truncation?.elidedLines).toBe(7709)
    expect(tool?.truncation?.elidedBytes).toBe(45841)
    expect(tool?.truncation?.totalLines).toBe(8709)
    expect(tool?.truncation?.outputLines).toBe(1001)
  })

  it('列宽超限：maxColumn 与涉及行数分别取 limits 与 details', () => {
    const tool = runBash({
      meta: { limits: { columnTruncated: { maxColumn: 768, unit: 'bytes', lines: { first: 3, last: 5 } } } },
      columnTruncatedLines: 2,
    })
    expect(tool?.truncation?.columnMax).toBe(768)
    expect(tool?.truncation?.columnTruncatedLines).toBe(2)
    expect(tool?.truncation?.columnTruncatedRange).toEqual({ first: 3, last: 5 })
  })

  it('meta 里没有 truncation 也没有 limits 时不当成裁剪', () => {
    // 老版本 omp 只发 wallTimeMs 之类，没有任何裁剪摘要
    const tool = runBash({ wallTimeMs: 1, timeoutSeconds: 300 })
    expect(tool?.truncation).toBeUndefined()
  })

  it('上一条的裁剪标记不能残留到下一条（delete 语义）', () => {
    const state = createTranscriptState()
    applyFrame(state, frame('message_start', { messageId: 'm1', message: { role: 'assistant', content: [] } }))
    applyFrame(state, frame('tool_execution_start', { toolCallId: 'tc-1', toolName: 'bash', args: {}, messageId: 'm1' }))
    applyFrame(state, frame('tool_execution_end', {
      toolCallId: 'tc-1',
      toolName: 'bash',
      result: { content: [{ type: 'text', text: 'x' }], details: { meta: { truncation: { truncated: true, elidedLines: 5 } } } },
    }))
    expect(state.messages[0].tools[0].truncation?.elidedLines).toBe(5)
    // 同一张卡再次终态且无裁剪信息：标记必须消失
    applyFrame(state, frame('tool_execution_end', { toolCallId: 'tc-1', toolName: 'bash', result: { content: [{ type: 'text', text: 'y' }] } }))
    expect(state.messages[0].tools[0].truncation).toBeUndefined()
  })
})

describe('omp 子智能体帧归并', () => {
  it('lifecycle/progress 帧按 id upsert，started 归一为 running', () => {
    const state = createTranscriptState()
    applyFrame(state, frame('subagent_lifecycle', {
      payload: { id: 'sa1', index: 1, agent: 'scout', status: 'started', sessionFile: 'C:/x.jsonl', lastUpdate: 1000 },
    }))
    expect(state.subagents).toHaveLength(1)
    expect(state.subagents[0].status).toBe('running')
    expect(state.subagents[0].agent).toBe('scout')

    // 进度帧更新同 id，sessionFile 不回丢
    applyFrame(state, frame('subagent_progress', {
      payload: { id: 'sa1', index: 1, agent: 'scout', status: 'active', lastUpdate: 2000 },
    }))
    expect(state.subagents).toHaveLength(1)
    expect(state.subagents[0].status).toBe('running')
    expect(state.subagents[0].sessionFile).toBe('C:/x.jsonl')

    // 终态
    applyFrame(state, frame('subagent_lifecycle', {
      payload: { id: 'sa1', status: 'completed', lastUpdate: 3000 },
    }))
    expect(state.subagents[0].status).toBe('completed')
    expect(state.subagents[0].index).toBe(1)
    expect(state.subagents[0].agent).toBe('scout')
  })

  it('SubagentView 宽容解析关联、detached、结构化结果与错误字段', () => {
    const view = parseSubagent({
      id: 'sa-meta',
      parentToolCallID: 'call-parent',
      actorId: 77,
      turnId: 'turn-1',
      jobId: 'job-1',
      detached: true,
      structured: { answer: 42 },
      error: { message: 'boom' },
    })

    expect(view).toMatchObject({
      id: 'sa-meta',
      parentToolCallId: 'call-parent',
      actorId: '77',
      turnId: 'turn-1',
      jobId: 'job-1',
      detached: true,
      structured: { answer: 42 },
      structuredResult: { answer: 42 },
      error: 'boom',
      message: 'boom',
    })

    const aliases = parseSubagent({
      id: 'sa-aliases',
      parentToolCallId: 'call-parent',
      detached: false,
      structuredResult: ['ok'],
      message: 'done',
    })
    expect(aliases).toMatchObject({
      parentToolCallId: 'call-parent',
      detached: false,
      structured: ['ok'],
      structuredResult: ['ok'],
      error: 'done',
      message: 'done',
    })
  })

  it('progress 明细（当前工具/意图/输出尾窗）随帧归并，尾窗翻成时间正序', () => {
    const state = createTranscriptState()
    applyFrame(state, frame('subagent_lifecycle', {
      payload: { id: 'sa-live', index: 0, agent: 'scout', status: 'started', parentToolCallId: 'call-1' },
    }))

    // omp 的原生形态：recentOutput 是**倒序**（最新在数组头，见 executor 的 slice(-8).reverse()）
    applyFrame(state, frame('subagent_progress', {
      payload: {
        index: 0,
        agent: 'scout',
        task: '调查布局',
        parentToolCallId: 'call-1',
        progress: {
          status: 'running',
          currentTool: 'grep',
          currentToolArgs: '{pattern:"splitPane"}',
          lastIntent: '定位宽度来源',
          recentOutput: ['最新一行', '较早一行', '最早一行'],
        },
      },
    }))
    // 计量字段本帧未带 → 值为 undefined（toEqual 区分「键不存在」与「键值为 undefined」，
    // 所以这里显式写出，与解析结果逐键对齐）
    expect(state.subagents[0].progress).toEqual({
      currentTool: 'grep',
      currentToolArgs: '{pattern:"splitPane"}',
      lastIntent: '定位宽度来源',
      // 渲染要从上到下读，数组必须是旧 → 新
      recentOutput: ['最早一行', '较早一行', '最新一行'],
      modelRole: undefined,
      resolvedModelRoute: undefined,
      requests: undefined,
      tokens: undefined,
      cost: undefined,
      toolCount: undefined,
      durationMs: undefined,
      recentTools: undefined,
    })

    // 下一帧不带 currentTool（工具跑完了）：整对象替换，旧工具名不能残留
    applyFrame(state, frame('subagent_progress', {
      payload: { index: 0, agent: 'scout', parentToolCallId: 'call-1', progress: { status: 'running', recentOutput: ['收尾'] } },
    }))
    expect(state.subagents[0].progress).toEqual({
      recentOutput: ['收尾'],
      lastIntent: undefined,
      currentTool: undefined,
      currentToolArgs: undefined,
      modelRole: undefined,
      resolvedModelRoute: undefined,
      requests: undefined,
      tokens: undefined,
      cost: undefined,
      toolCount: undefined,
      durationMs: undefined,
      recentTools: undefined,
    })
  })

  it('get_subagents 快照里的 progress 同样解析（不只在帧路径上）', () => {
    const state = createTranscriptState()
    applySubagents(state, [
      {
        id: 'sub-a',
        index: 0,
        agent: 'scout',
        status: 'running',
        lastUpdate: 1,
        progress: { status: 'running', currentTool: 'read', recentOutput: ['后一行', '前一行'] },
      },
    ])
    expect(state.subagents[0].progress?.currentTool).toBe('read')
    expect(state.subagents[0].progress?.recentOutput).toEqual(['前一行', '后一行'])
  })

  it('progress 缺 recentOutput / 非字符串项时容忍（老协议与脏帧不炸）', () => {
    const view = parseSubagent({
      id: 'sa-x',
      progress: { status: 'running', recentOutput: ['ok', 42, null, ''] },
    })
    expect(view?.progress?.recentOutput).toEqual(['ok'])
    expect(view?.progress?.currentTool).toBeUndefined()
  })

  it('AgentProgress 的计量字段进入视图（成本口径取引擎实测值，不做界面估算）', () => {
    const view = parseSubagent({
      id: 'sa-cost',
      progress: {
        status: 'running',
        modelRole: '@slow',
        resolvedModelRoute: 'zhipu-coding-plan/glm-5.3',
        requests: 7,
        tokens: 184320,
        cost: 0.4231,
        toolCount: 12,
        durationMs: 184000,
        recentTools: [
          { tool: 'grep', args: '{pattern:"x"}', intent: '定位定义', isError: false },
          { tool: 'read', args: 'src/a.ts', intent: '读上下文', isError: false },
        ],
      },
    })
    expect(view?.progress?.modelRole).toBe('@slow')
    expect(view?.progress?.resolvedModelRoute).toBe('zhipu-coding-plan/glm-5.3')
    expect(view?.progress?.requests).toBe(7)
    expect(view?.progress?.tokens).toBe(184320)
    expect(view?.progress?.cost).toBe(0.4231)
    expect(view?.progress?.toolCount).toBe(12)
    expect(view?.progress?.durationMs).toBe(184000)
    // recentTools 在 omp 侧 unshift 到头部（最新在数组头）：渲染顺序要翻成正序
    expect(view?.progress?.recentTools?.map((item) => item.name)).toEqual(['read', 'grep'])
    expect(view?.progress?.recentTools?.[1]).toEqual({
      name: 'grep',
      args: '{pattern:"x"}',
      intent: '定位定义',
      isError: false,
    })
  })

  it('计量字段缺失时是 undefined 而不是 0（老版 omp 不带这些键）', () => {
    const view = parseSubagent({ id: 'sa-legacy', progress: { status: 'running', recentOutput: [] } })
    expect(view?.progress?.tokens).toBeUndefined()
    expect(view?.progress?.cost).toBeUndefined()
    expect(view?.progress?.recentTools).toBeUndefined()
  })

  it('get_subagents 覆盖服务端快照，但保留快照外的本地终态', () => {
    const state = createTranscriptState()
    applySubagents(state, [
      { id: 'live', index: 0, agent: 'old-agent', status: 'completed', lastUpdate: 1 },
      { id: 'stale-running', index: 1, agent: 'worker', status: 'running', lastUpdate: 2 },
    ])
    // 模拟 lifecycle 已记录终态，但服务端 get_subagents 在 terminal 时删除该项
    applyFrame(state, frame('subagent_lifecycle', {
      payload: { id: 'retained', index: 2, agent: 'reviewer', status: 'aborted', lastUpdate: 3 },
    }))

    applySubagents(state, [
      { id: 'live', index: 0, agent: 'reviewer', status: 'running', sessionFile: 'live.jsonl', lastUpdate: 10 },
      { id: 'failed-now', index: 3, agent: 'worker', status: 'failed', error: 'failed', lastUpdate: 11 },
      { agent: 'no-id' },
    ])

    expect(state.subagents.map((item) => item.id)).toEqual(['live', 'failed-now', 'retained'])
    // 同 id 的旧终态不能压过服务端明确的 running 快照
    expect(state.subagents[0]).toMatchObject({ status: 'running', agent: 'reviewer', sessionFile: 'live.jsonl' })
    expect(state.subagents[1]).toMatchObject({ status: 'failed', error: 'failed' })
    expect(state.subagents[2].status).toBe('aborted')
    expect(state.subagents.some((item) => item.id === 'stale-running')).toBe(false)
  })
})

describe('omp 子智能体转录转换', () => {
  it('user/assistant 行 + toolResult 挂回工具卡', () => {
    const messages = subagentTranscriptToMessages([
      { role: 'user', content: '查一下依赖' },
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: '先搜索' },
          { type: 'toolCall', id: 'tc1', name: 'grep', arguments: { q: 'dep' } },
          { type: 'text', text: '找到了' },
        ],
      },
      {
        role: 'toolResult',
        toolCallId: 'tc1',
        content: [{ type: 'text', text: '3 处引用\r\n原文 🚀' }],
        isError: false,
      },
    ])
    expect(messages).toHaveLength(2)
    expect(messages[0].role).toBe('user')
    expect(messages[0].text).toBe('查一下依赖')
    expect(messages[1].tools).toHaveLength(1)
    expect(messages[1].tools[0].name).toBe('grep')
    expect(messages[1].tools[0].output).toBe('3 处引用\r\n原文 🚀')
    expect(messages[1].tools[0].status).toBe('success')
    // thinking 不进正文
    expect(messages[1].text).toBe('找到了')
  })

  it('工具失败结果标记 error；结构性角色收成系统行，其余未知角色跳过', () => {
    const messages = subagentTranscriptToMessages([
      { role: 'assistant', content: [{ type: 'toolCall', id: 't1', name: 'bash' }] },
      { role: 'toolResult', toolCallId: 't1', content: 'boom', isError: true },
      { role: 'custom', content: '压缩前的要点' },
      // 未纳入结构性角色的类型仍应跳过（fileMention 会重复渲染引用正文）
      { role: 'fileMention', content: 'src/a.ts' },
    ])
    // assistant + custom 系统行（toolResult 挂回工具卡不算独立消息）
    expect(messages).toHaveLength(2)
    expect(messages[0].tools[0].status).toBe('error')
    // custom 不再冒充模型正文：落成系统行，文本仍在
    expect(messages[1].role).toBe('system')
    expect(messages[1].text).toContain('压缩前的要点')
    expect(messages.every((message) => message.text !== 'src/a.ts')).toBe(true)
  })

  it('跨页用 fromByte 生成唯一 id，并把后页 toolResult 合并到前页工具卡', () => {
    const firstPage = subagentTranscriptToMessages(
      [{ role: 'assistant', content: [{ type: 'toolCall', id: 'cross-1', name: 'read' }] }],
      100,
    )
    const secondPage = subagentTranscriptToMessages(
      [{ role: 'toolResult', toolCallId: 'cross-1', content: '跨页结果', isError: false }],
      256,
      firstPage,
    )

    expect(firstPage[0].id).toBe('sub-100-0')
    expect(secondPage).toHaveLength(0)
    expect(firstPage[0].tools[0].output).toBe('跨页结果')
    expect(firstPage[0].tools[0].status).toBe('success')
    const laterPage = subagentTranscriptToMessages([{ role: 'assistant', content: '后续' }], 512, firstPage)
    expect(laterPage[0].id).toBe('sub-512-0')
    expect(new Set([...firstPage, ...laterPage].map((message) => message.id)).size).toBe(2)
  })

  it('OmpSession.subagentMessages 透传 fromByte/已有消息并保留 nextByte=0', async () => {
    const session = new OmpSession('tab-subagent')
    const existing = subagentTranscriptToMessages(
      [{ role: 'assistant', content: [{ type: 'toolCall', id: 'call-1', name: 'read' }] }],
      0,
    )
    const send = vi.fn().mockResolvedValue({
      sessionFile: 'C:/subagent.jsonl',
      fromByte: 0,
      nextByte: 0,
      reset: false,
      messages: [{ role: 'toolResult', toolCallId: 'call-1', content: 'done' }],
    })
    ;(session as unknown as { send: typeof send }).send = send

    const result = await session.subagentMessages({ subagentId: 'sa-1', fromByte: 0, existingMessages: existing })
    expect(send).toHaveBeenCalledWith('get_subagent_messages', { subagentId: 'sa-1', fromByte: 0 })
    expect(result.fromByte).toBe(0)
    expect(result.nextByte).toBe(0)
    expect(result.messages).toHaveLength(0)
    expect(existing[0].tools[0].output).toBe('done')
  })

})

describe('omp 登录通道解析', () => {
  it('合法条目解析、缺 id 丢弃、name 缺省回退 id', () => {
    const providers = parseLoginProviders([
      { id: 'anthropic', name: 'Anthropic', available: true, authenticated: false },
      { id: 'kimi-code' },
      { name: 'no-id' },
      'junk',
    ])
    expect(providers).toEqual([
      { id: 'anthropic', name: 'Anthropic', available: true, authenticated: false },
      { id: 'kimi-code', name: 'kimi-code', available: false, authenticated: false },
    ])
  })

  it('非数组输入返回空清单', () => {
    expect(parseLoginProviders(undefined)).toEqual([])
    expect(parseLoginProviders({})).toEqual([])
  })
})

describe('omp rpc_chunk 分片重组（协议 v2）', () => {
  const RPC_MIN_CHUNK_BYTES = 1024 * 1024
  const RPC_CHUNK_SIZE = 256 * 1024

  /** 把 JSON 文本补到 v2 最小逻辑帧，再按 chunkSize 字节切成 rpc_chunk 序列 */
  function chunkFrames(json: string, chunkSize: number): RawFrame[] {
    let text = json
    let bytes = new TextEncoder().encode(text)
    if (bytes.byteLength < RPC_MIN_CHUNK_BYTES) {
      text += ' '.repeat(RPC_MIN_CHUNK_BYTES - bytes.byteLength)
      bytes = new TextEncoder().encode(text)
    }
    const count = Math.ceil(bytes.byteLength / chunkSize)
    const frames: RawFrame[] = []
    for (let index = 0; index < count; index += 1) {
      const slice = bytes.subarray(index * chunkSize, (index + 1) * chunkSize)
      let binary = ''
      for (const byte of slice) binary += String.fromCharCode(byte)
      frames.push({
        type: 'rpc_chunk',
        chunkId: 'rpc-1',
        index,
        count,
        byteLength: bytes.byteLength,
        data: btoa(binary),
      })
    }
    return frames
  }

  it('分片收齐后还原逻辑帧（含中文，切点可落在多字节中间）', () => {
    const payload = {
      type: 'response',
      command: 'get_tree',
      success: true,
      data: {
        // 把多字节字符放到第一片边界附近，验证 UTF-8 重组而非按片解码。
        tree: [{ entry: { message: { content: `${'x'.repeat(RPC_CHUNK_SIZE - 128)}会话树包含中文内容与 emoji 🌲` } } }],
      },
    }
    const json = JSON.stringify(payload)
    const reassembler = new RpcChunkReassembler()
    const frames = chunkFrames(json, RPC_CHUNK_SIZE)
    let logical: RawFrame | null = null
    for (const frame of frames) {
      const result = reassembler.push(frame)
      if (result) logical = result
    }
    expect(logical).toEqual(payload)
  })

  it('普通帧在无分片时原样透传', () => {
    const reassembler = new RpcChunkReassembler()
    const frame: RawFrame = { type: 'notice', content: 'ok' }
    expect(reassembler.push(frame)).toEqual(frame)
  })

  it('普通帧插入分片序列：残片丢弃、普通帧仍透传，后续完整序列可恢复', () => {
    const json = JSON.stringify({ type: 'response', command: 'get_tree', success: true, data: { big: 'x'.repeat(64) } })
    const reassembler = new RpcChunkReassembler()
    const frames = chunkFrames(json, RPC_CHUNK_SIZE)
    // 吞掉前半，插入普通帧 → 序列作废
    reassembler.push(frames[0])
    const plain: RawFrame = { type: 'notice', content: 'interrupt' }
    expect(reassembler.push(plain)).toEqual(plain)
    // 后半分片不完整：全部返回 null
    for (const frame of frames.slice(1, -1)) expect(reassembler.push(frame)).toBeNull()
    // 新的完整序列可正常重组（chunkId 重新从 0 开始）
    const retry = chunkFrames(json, RPC_CHUNK_SIZE).map((frame) => ({ ...frame, chunkId: 'rpc-2' }))
    let logical: RawFrame | null = null
    for (const frame of retry) {
      const result = reassembler.push(frame)
      if (result) logical = result
    }
    expect(logical).toEqual(JSON.parse(json))
  })

  it('乱序分片丢弃序列', () => {
    const json = JSON.stringify({ type: 'notice', content: 'y'.repeat(48) })
    const reassembler = new RpcChunkReassembler()
    const frames = chunkFrames(json, RPC_CHUNK_SIZE)
    expect(reassembler.push(frames[0])).toBeNull()
    // 直接给 index=2（跳过 1）：序列不连续
    expect(reassembler.push(frames[2])).toBeNull()
    // 序列已坏：补 index=1 也无法恢复
    expect(reassembler.push(frames[1])).toBeNull()
    expect(reassembler.push(frames[2])).toBeNull()
  })

  it('遵守 64MiB/256KiB/count/safe-integer/声明长度与累计上限', () => {
    const reassembler = new RpcChunkReassembler()
    const oversizedData = btoa('x'.repeat(RPC_CHUNK_SIZE + 1))
    expect(reassembler.push({ type: 'rpc_chunk', chunkId: 'a', index: 0, count: 257, byteLength: RPC_MIN_CHUNK_BYTES, data: 'AAAA' })).toBeNull()
    expect(reassembler.push({ type: 'rpc_chunk', chunkId: 'a', index: 0, count: 2, byteLength: 64 * 1024 * 1024 + 1, data: 'AAAA' })).toBeNull()
    expect(reassembler.push({ type: 'rpc_chunk', chunkId: 'a', index: 0.5, count: 2, byteLength: RPC_MIN_CHUNK_BYTES, data: 'AAAA' })).toBeNull()
    expect(reassembler.push({ type: 'rpc_chunk', chunkId: 'a', index: 0, count: 2, byteLength: RPC_MIN_CHUNK_BYTES, data: oversizedData })).toBeNull()

    const fullChunk = btoa('x'.repeat(RPC_CHUNK_SIZE))
    const tooMuch = Array.from({ length: 5 }, (_, index) => ({
      type: 'rpc_chunk',
      chunkId: 'too-much',
      index,
      count: 5,
      byteLength: RPC_MIN_CHUNK_BYTES,
      data: fullChunk,
    })) satisfies RawFrame[]
    for (const frame of tooMuch) expect(reassembler.push(frame)).toBeNull()
  })

  it('新 index=0 序列会重启，不被旧残片吞掉', () => {
    const reassembler = new RpcChunkReassembler()
    const oldFrames = chunkFrames(JSON.stringify({ type: 'notice', content: 'old' }), RPC_CHUNK_SIZE)
    expect(reassembler.push(oldFrames[0])).toBeNull()
    const next = { type: 'notice', content: 'new' }
    const newFrames = chunkFrames(JSON.stringify(next), RPC_CHUNK_SIZE).map((frame) => ({ ...frame, chunkId: 'rpc-new' }))
    let logical: RawFrame | null = null
    for (const frame of newFrames) {
      const result = reassembler.push(frame)
      if (result) logical = result
    }
    expect(logical).toEqual(next)
  })

  it('非法 base64 与元数据不合法直接丢弃', () => {
    const reassembler = new RpcChunkReassembler()
    expect(reassembler.push({ type: 'rpc_chunk', chunkId: 'a', index: 0, count: 2, byteLength: RPC_MIN_CHUNK_BYTES, data: 'not@base64!' })).toBeNull()
    expect(reassembler.push({ type: 'rpc_chunk', chunkId: 'a', index: 0, count: 1, byteLength: RPC_MIN_CHUNK_BYTES, data: 'AAAAAAAA' })).toBeNull()
    expect(reassembler.push({ type: 'rpc_chunk', chunkId: '', index: 0, count: 2, byteLength: RPC_MIN_CHUNK_BYTES, data: 'AAAAAAAA' })).toBeNull()
  })
})

/**
 * 引擎结构性条目（压缩摘要 / 分支摘要 / custom 卡片）。
 *
 * 回归原因：这些角色此前在历史分页里被 `role !== 'user' && role !== 'assistant'` 丢弃、
 * 在实时流里被归一成 assistant 正文——压缩过的长会话恢复后看不到压缩点，
 * advisor 的审查笔记也混进模型发言。
 */
describe('omp 结构性条目渲染（compactionSummary / branchSummary / custom）', () => {
  it('历史分页把 compactionSummary 落成系统行并保留摘要文本', () => {
    const state = createTranscriptState()
    mergeHistoryPage(state, [
      { id: 'e1', role: 'user', content: '开始重构' },
      { id: 'e2', role: 'compactionSummary', summary: '把三个 provider 的请求层合并为一个适配器', tokensBefore: 180000 },
      { id: 'e3', role: 'assistant', content: '继续' },
    ])

    const roles = state.messages.map((message) => message.role)
    expect(roles).toEqual(['user', 'system', 'assistant'])
    expect(state.messages[1].text).toContain('把三个 provider 的请求层合并为一个适配器')
    // 沿用条目 id：同一批历史重复加载时按 id 去重，不会叠出两行
    expect(state.messages[1].id).toBe('e2')

    mergeHistoryPage(state, [{ id: 'e2', role: 'compactionSummary', summary: '把三个 provider 的请求层合并为一个适配器' }])
    expect(state.messages).toHaveLength(3)
  })

  it('历史分页的 custom 卡片不冒充模型正文', () => {
    const state = createTranscriptState()
    mergeHistoryPage(state, [
      { id: 'a1', role: 'assistant', content: '模型发言' },
      { id: 'c1', role: 'custom', customType: 'advisor', content: '这次改动绕过了认证检查' },
    ])

    const custom = state.messages[1]
    expect(custom.role).toBe('system')
    expect(state.messages.filter((message) => message.role === 'assistant')).toHaveLength(1)
    expect(custom.text).toContain('这次改动绕过了认证检查')
  })

  it('未纳入结构性角色的类型仍然跳过（fileMention 不重复渲染引用正文）', () => {
    const state = createTranscriptState()
    mergeHistoryPage(state, [
      { role: 'user', content: '看下这个文件' },
      { role: 'fileMention', files: [{ path: 'src/a.ts', content: 'export const a = 1' }] },
    ])
    expect(state.messages).toHaveLength(1)
  })

  it('实时流：custom 消息在 message_end 落一行系统行，start/update 相位不重复入列', () => {
    const state = createTranscriptState()
    const message = { id: 'c-live', role: 'custom', customType: 'advisor', content: '阻塞项：缺少回归测试' }
    applyFrame(state, { type: 'message_start', message } as never)
    expect(state.messages).toHaveLength(0)
    applyFrame(state, { type: 'message_update', message } as never)
    expect(state.messages).toHaveLength(0)
    applyFrame(state, { type: 'message_end', message } as never)

    expect(state.messages).toHaveLength(1)
    expect(state.messages[0].role).toBe('system')
    expect(state.messages[0].text).toContain('阻塞项：缺少回归测试')
    // 绝不能变成 assistant 正文：那会让用户误以为是模型自己的结论
    expect(state.messages.some((item) => item.role === 'assistant')).toBe(false)
  })

  it('实时流：结构性消息不占用 assistant 流式占位（不把 awaitingResponse 提前清掉）', () => {
    const state = createTranscriptState()
    state.status.awaitingResponse = true
    applyFrame(state, {
      type: 'message_end',
      message: { id: 'c2', role: 'branchSummary', summary: '从第 3 轮分叉' },
    } as never)
    expect(state.status.awaitingResponse).toBe(true)
  })

  // display:false 是 omp 自己的可见性约定（只进模型上下文、不进转录）。
  // eval-state-context 这类内部 system-reminder 全是这一类，漏判就会整段漏进对话。
  it('custom 的 display:false 不落行（实时与历史分页同口径）', () => {
    const state = createTranscriptState()
    const hidden = {
      id: 'ctx-1',
      role: 'custom',
      customType: 'eval-state-context',
      display: false,
      content: '<system-reminder>Eval runtime state is host-retained</system-reminder>',
    }
    applyFrame(state, { type: 'message_end', message: hidden } as never)
    mergeHistoryPage(state, [hidden])
    expect(state.messages).toHaveLength(0)
  })

  it('custom 的 display 缺省或为 true 时照常落行', () => {
    const state = createTranscriptState()
    mergeHistoryPage(state, [
      { id: 'c-1', role: 'custom', customType: 'advisor', content: '阻塞项：缺少回归测试' },
      { id: 'c-2', role: 'custom', customType: 'advisor', display: true, content: '轻微：命名可读性' },
    ])
    expect(state.messages).toHaveLength(2)
    expect(state.messages[1].text).toContain('轻微：命名可读性')
  })

  it('子代理转录同样过滤 display:false 的 custom', () => {
    const out = subagentTranscriptToMessages([
      { role: 'custom', customType: 'eval-state-context', display: false, content: '内部上下文' },
      { role: 'custom', customType: 'advisor', content: '给面板看的笔记' },
    ])
    expect(out).toHaveLength(1)
    expect(out[0].text).toContain('给面板看的笔记')
  })

  // `<system-notice>` 是 omp 写给模型的内部信封（后台任务完成、迟到 LSP 诊断等），
  // 原样落行会把 XML 标签与工具级细节摊进对话。
  it('system-notice 信封整条不落行，普通笔记照常', () => {
    const state = createTranscriptState()
    mergeHistoryPage(state, [
      {
        id: 'async-1',
        role: 'custom',
        customType: 'async-result',
        display: true,
        content: '<system-notice>\nBackground job bg_12 has completed. Resume your work.\n</system-notice>',
      },
      {
        id: 'lsp-1',
        role: 'custom',
        customType: 'lsp-late-diagnostic',
        display: true,
        content: '<system-notice>\nLate LSP diagnostics arrived after the edit returned:\n</system-notice>',
      },
      { id: 'note-1', role: 'custom', customType: 'advisor', content: '阻塞项：缺少回归测试' },
    ])
    expect(state.messages).toHaveLength(1)
    expect(state.messages[0].text).toContain('阻塞项：缺少回归测试')
  })

  // 工作流扩展（omp-dynamic-workflows）把后台结果与命令输出走 custom 消息：
  // 它们是用户要读的产物，不能被「引擎提示：…」的外壳包住。
  it('workflow-result / workflows 保留 customType 且不套引擎提示壳', () => {
    const state = createTranscriptState()
    applyFrame(state, {
      type: 'message_end',
      message: {
        id: 'wf-1',
        role: 'custom',
        customType: 'workflow-result',
        display: true,
        content: '✓ Background workflow "probe_one" finished (1 agents · 3.6s).\n\nOK',
      },
    } as never)

    expect(state.messages).toHaveLength(1)
    expect(state.messages[0].role).toBe('system')
    expect(state.messages[0].customType).toBe('workflow-result')
    expect(state.messages[0].text).toContain('Background workflow')
    expect(state.messages[0].text).not.toContain('引擎提示')

    mergeHistoryPage(state, [
      { id: 'wf-2', role: 'custom', customType: 'workflows', content: 'No workflow runs yet.' },
    ])
    const command = state.messages[1]
    expect(command.customType).toBe('workflows')
    expect(command.text).toBe('No workflow runs yet.')
  })
})

/**
 * 行为可观测事件与原生队列。
 *
 * 回归原因：这四类事件此前不在 SESSION_EVENT_ALLOWLIST 里，被引擎侧整类挡掉，
 * 表现为「规则命中了但界面什么都不说」「配置写坏了也没人提醒」；
 * 原生队列只有计数没有内容，出现「本地 0 条 / OMP 侧 3 条」时无从判断。
 */
describe('omp 行为可观测事件与原生队列', () => {
  it('ttsr_triggered 渲染成系统行，并列出命中的规则名', () => {
    const state = createTranscriptState()
    applyFrame(state, frame('ttsr_triggered', { rules: [{ name: 'no-box-leak' }, { name: 'always-read-logs' }] }))
    expect(state.messages).toHaveLength(1)
    expect(state.messages[0].role).toBe('system')
    expect(state.messages[0].text).toContain('no-box-leak')
    expect(state.messages[0].text).toContain('always-read-logs')
  })

  it('ttsr_triggered 的规则缺失时仍有一行说明（不能静默）', () => {
    const state = createTranscriptState()
    applyFrame(state, frame('ttsr_triggered', {}))
    expect(state.messages).toHaveLength(1)
    expect(state.messages[0].text.trim().length).toBeGreaterThan(0)
  })

  it('config_warnings_changed 落系统行并发右上角通知（配置坏了用户必须知道）', () => {
    const notifyMock = vi.fn<(payload: { title: string; message: string }) => void>()
    setTranscriptNoticeHandler(notifyMock)
    const state = createTranscriptState()
    applyFrame(state, frame('config_warnings_changed', { warnings: [{ message: '未知键 retry.nope' }, 'skills.badGlob'] }))
    expect(state.messages[0].text).toContain('未知键 retry.nope')
    expect(state.messages[0].text).toContain('skills.badGlob')
    expect(notifyMock).toHaveBeenCalledTimes(1)
    setTranscriptNoticeHandler(null)
  })

  it('config_warnings_changed 无内容时不产生噪音行', () => {
    const state = createTranscriptState()
    applyFrame(state, frame('config_warnings_changed', { warnings: [] }))
    expect(state.messages).toHaveLength(0)
  })

  it('advisor_yielded 仍留一行说明（审查笔记本体走 custom 消息）', () => {
    const state = createTranscriptState()
    applyFrame(state, frame('advisor_yielded', {}))
    expect(state.messages).toHaveLength(1)
    expect(state.messages[0].text).toContain('顾问')
  })

  // omp 在会话初始化时无条件 emit 一次裸的 advisor_cost_changed（费用恢复的完成
  // 信号，不带金额），顾问没开时也照发。翻成系统行就是凭空报一笔不存在的开销。
  it('advisor_cost_changed 不产生任何系统行，无论带不带金额', () => {
    const state = createTranscriptState()
    applyFrame(state, frame('advisor_cost_changed', {}))
    applyFrame(state, frame('advisor_cost_changed', { cost: 0.125 }))
    applyFrame(state, frame('advisor_cost_changed', { cost: { total: 0.5 } }))
    expect(state.messages).toHaveLength(0)
  })

  it('get_state.queuedMessages 解析出条目（steering 与 followUp 分列）', () => {
    const state = createTranscriptState()
    applySnapshot(state, {
      queuedMessageCount: 3,
      queuedMessages: { steering: ['插话 A'], followUp: ['追问 B', '追问 C'], liveSteered: 1 },
    })
    expect(state.status.queuedMessageCount).toBe(3)
    expect(state.status.nativeQueue).toEqual({
      steering: ['插话 A'],
      followUp: ['追问 B', '追问 C'],
      liveSteered: 1,
    })
  })

  it('旧版 omp 不带 queuedMessages 时保持 null（不冒充「队列为空」）', () => {
    const state = createTranscriptState()
    applySnapshot(state, { queuedMessageCount: 0 })
    expect(state.status.nativeQueue).toBeNull()
  })

  it('set_editor_text 存进 editorPrefill 而不是进对话框', () => {
    const state = createTranscriptState()
    applyFrame(state, frame('extension_ui_request', { id: 'ui-1', method: 'set_editor_text', text: '预填的提示词' }))
    expect(state.editorPrefill).toEqual({ text: '预填的提示词', at: expect.any(Number) })
    // 不入对话框：扩展预填草稿不该变成一个需要用户确认的弹窗
    expect(state.uiRequests).toHaveLength(0)
    // 仍要自动应答，否则请求永远占着 UI 队列
    expect(state.silentRequests).toEqual([{ id: 'ui-1', method: 'set_editor_text' }])
  })

  it('cancel（取消另一个挂起请求）静默应答，不弹窗', () => {
    const state = createTranscriptState()
    applyFrame(state, frame('extension_ui_request', { id: 'ui-2', method: 'cancel', targetId: 'ui-1' }))
    expect(state.uiRequests).toHaveLength(0)
    expect(state.silentRequests).toEqual([{ id: 'ui-2', method: 'cancel' }])
  })

  it('set_editor_text 的空文本不产生预填（空草稿没意义，还会清掉用户输入）', () => {
    const state = createTranscriptState()
    applyFrame(state, frame('extension_ui_request', { id: 'ui-3', method: 'set_editor_text', text: '   ' }))
    expect(state.editorPrefill).toBeNull()
  })

  it('hookMessage 的兜底文案归为「钩子」而不是「压缩」', () => {
    const state = createTranscriptState()
    // 不带 summary / content 时才走 engineNoteKind 的兜底分支（带正文就只显示正文）
    mergeHistoryPage(state, [{ role: 'hookMessage', content: [] }])
    const note = state.messages.find((message) => message.role === 'system')
    expect(note?.text).toContain('钩子输出')
    expect(note?.text).toContain('hook')
    expect(note?.text).not.toContain('compaction')
  })

  it('无 id 的引擎笔记在重叠页重复到达时只留一行', () => {
    const state = createTranscriptState()
    const page = [{ role: 'compactionSummary', summary: '压过一次' }]
    mergeHistoryPage(state, page)
    mergeHistoryPage(state, page)
    const notes = state.messages.filter((message) => message.role === 'system')
    expect(notes).toHaveLength(1)
  })

  it('间隔很远的相同系统行不被误吞（去重只看重叠尾窗）', () => {
    const state = createTranscriptState()
    mergeHistoryPage(state, [{ role: 'compactionSummary', summary: '同一句' }])
    // 塞满 30 条其它消息，把上一条挤出尾窗
    mergeHistoryPage(
      state,
      Array.from({ length: 30 }, (_, index) => ({
        role: 'assistant',
        content: [{ type: 'text', text: `回复 ${index}` }],
        timestamp: 1790129200000 + index,
      })),
    )
    mergeHistoryPage(state, [{ role: 'compactionSummary', summary: '同一句' }])
    const notes = state.messages.filter(
      (message) => message.role === 'system' && message.text.includes('同一句'),
    )
    expect(notes).toHaveLength(2)
  })
})

/**
 * 用户发起的 /skill: 请求 = custom + customType:"skill-prompt"。
 *
 * 回归原因：桌面端把它当 ENGINE_NOTE_LABELS.custom 渲染成「引擎提示：<整段技能全文>」，
 * 于是用户问题在转录里冒充系统提示、在问题历史与会话树里完全消失（omp 用
 * details.args 承载真正的提问，条目里没有 role:"user" 消息）。
 */
describe('用户发起的 skill 请求还原为用户消息', () => {
  const args = '需求梳理\n1. 重试接口管理\n2. 重试规则配置'
  const details = { name: 'grill-with-docs', path: 'C:/skills/grill-with-docs/SKILL.md', args }
  const body = '[IMPORTANT: User invoked the "grill-with-docs" skill; follow its instructions. Full skill below.]\n\n...'

  it('实时流：skill-prompt 落成用户消息，正文是 /skill:名 + 参数', () => {
    const state = createTranscriptState()
    applyFrame(state, frame('message_start', { message: { id: 's1', role: 'custom', customType: 'skill-prompt', display: true, attribution: 'user', details, content: body } }))
    applyFrame(state, frame('message_end', { message: { id: 's1', role: 'custom', customType: 'skill-prompt', display: true, attribution: 'user', details, content: body } }))

    expect(state.messages).toHaveLength(1)
    expect(state.messages[0].role).toBe('user')
    expect(state.messages[0].text).toBe(`/skill:grill-with-docs ${args}`)
    // 不能被当成引擎笔记
    expect(state.messages[0].text).not.toContain('引擎提示')
    expect(state.messages[0].text).not.toContain('IMPORTANT')
  })

  it('历史分页：entry 形态（type/custom_message，无 role）同样还原', () => {
    const state = createTranscriptState()
    mergeHistoryPage(state, [
      { type: 'custom_message', id: 'e1', customType: 'skill-prompt', display: true, attribution: 'user', details, content: body },
    ])

    expect(state.messages).toHaveLength(1)
    expect(state.messages[0].role).toBe('user')
    expect(state.messages[0].text).toBe(`/skill:grill-with-docs ${args}`)
  })

  it('同一 id 重复加载不重复入列', () => {
    const state = createTranscriptState()
    const entry = { type: 'custom_message', id: 'e1', customType: 'skill-prompt', display: true, attribution: 'user', details, content: body }
    mergeHistoryPage(state, [entry])
    mergeHistoryPage(state, [entry])
    expect(state.messages.filter((message) => message.role === 'user')).toHaveLength(1)
  })

  it('自动加载的技能（display:false / 无 attribution）不进转录', () => {
    const state = createTranscriptState()
    mergeHistoryPage(state, [
      { role: 'custom', id: 'a1', customType: 'skill-prompt', display: false, details: { name: 'ponytail', args: '' }, content: '技能正文' },
    ])
    expect(state.messages).toHaveLength(0)
  })

  it('没有 details.name 的 skill-prompt 仍按引擎笔记处理', () => {
    const state = createTranscriptState()
    mergeHistoryPage(state, [{ role: 'custom', customType: 'skill-prompt', display: true, content: '普通自定义卡片' }])
    expect(state.messages[0].role).toBe('system')
  })
})

/**
 * 受管后台进程（launch-completion）的结束通知。
 *
 * 回归原因：此前按通用 custom 渲染成「引擎提示：Supervised process omnido-server
 * failed with exit code 127.」——中英混杂的原始报文，用户既看不出这是自己拉起的后台
 * 进程，也看不出失败原因。判据沿用 omp 自己的（state==='failed' 或 exitCode≠0 即失败）。
 */
describe('受管后台进程结束通知', () => {
  const daemon = { name: 'xrepo-login-b', id: 'd1', state: 'failed', exitCode: 127 }

  it('实时流：译成中文系统行，不带「引擎提示」壳', () => {
    const state = createTranscriptState()
    applyFrame(state, {
      type: 'message_end',
      message: {
        id: 'lc-1',
        role: 'custom',
        customType: 'launch-completion',
        display: true,
        attribution: 'agent',
        details: { daemons: [daemon] },
        content: 'Supervised process xrepo-login-b failed with exit code 127.',
      },
    } as never)

    expect(state.messages).toHaveLength(1)
    expect(state.messages[0].role).toBe('system')
    expect(state.messages[0].text).toContain('xrepo-login-b')
    expect(state.messages[0].text).toContain('127')
    expect(state.messages[0].text).not.toContain('引擎提示')
    expect(state.messages[0].text).not.toContain('Supervised process')
  })

  it('历史分页：entry 形态（type/custom_message，无 role）同样落中文行', () => {
    const state = createTranscriptState()
    mergeHistoryPage(state, [
      {
        type: 'custom_message',
        id: 'lc-2',
        customType: 'launch-completion',
        display: true,
        attribution: 'agent',
        details: { daemons: [daemon] },
        content: 'Supervised process xrepo-login-b failed with exit code 127.',
      },
    ])

    expect(state.messages).toHaveLength(1)
    expect(state.messages[0].text).toContain('xrepo-login-b')
    expect(state.messages[0].text).not.toContain('引擎提示')
  })

  it('没有 details 时从英文正文回捞，原始报文不漏回界面', () => {
    const state = createTranscriptState()
    mergeHistoryPage(state, [
      {
        id: 'lc-3',
        role: 'custom',
        customType: 'launch-completion',
        display: true,
        content: 'Supervised process xrepo-login-b failed with exit code 127.',
      },
    ])

    expect(state.messages[0].text).toContain('xrepo-login-b')
    expect(state.messages[0].text).not.toContain('Supervised process')
  })

  it('正常结束的进程不算失败', () => {
    const state = createTranscriptState()
    mergeHistoryPage(state, [
      {
        id: 'lc-4',
        role: 'custom',
        customType: 'launch-completion',
        display: true,
        details: { daemons: [{ name: 'dev-server', state: 'completed', exitCode: 0 }] },
        content: 'Supervised process dev-server completed with exit code 0.',
      },
    ])

    expect(state.messages[0].text).toContain('dev-server')
    expect(state.messages[0].text).not.toContain('127')
  })
})

/**
 * 会话树里的 `/skill:` 提问。
 *
 * 回归原因：omp 把用户发起的技能请求记成 custom_message 条目（不是 role:"user" 消息），
 * 树解析只认 type:"message"，于是这条提问在历史问题面板的树里不存在——面板以树为准，
 * 用户在自己刚提的问题里搜不到。
 */
describe('会话树包含 skill 提问', () => {
  const skillDetails = { name: 'grill-with-docs', path: 'C:/skills/grill-with-docs/SKILL.md', args: '需求梳理' }
  const skillEntry = {
    type: 'custom_message',
    customType: 'skill-prompt',
    display: true,
    attribution: 'user',
    details: skillDetails,
    content: '[IMPORTANT: User invoked ...]',
    id: 'e1',
    parentId: null,
    timestamp: '2026-10-21T03:01:41.000Z',
  }

  it('custom_message 的 skill-prompt 条目还原成 user 节点', () => {
    const view = parseSessionTree([{ entry: skillEntry, children: [] }], 'e1')

    expect(view.nodes).toHaveLength(1)
    expect(view.nodes[0].role).toBe('user')
    expect(view.nodes[0].text).toBe('/skill:grill-with-docs 需求梳理')
    expect(view.nodes[0].active).toBe(true)
  })

  it('非 skill 的 custom_message 条目不进树', () => {
    const view = parseSessionTree(
      [
        {
          entry: {
            type: 'custom_message',
            customType: 'launch-completion',
            display: true,
            attribution: 'agent',
            content: 'Supervised process x failed with exit code 127.',
            id: 'e2',
            parentId: null,
            timestamp: '2026-10-21T03:01:41.000Z',
          },
          children: [],
        },
      ],
      'e2',
    )

    expect(view.nodes).toHaveLength(0)
  })

  it('skill 条目与消息流里的用户消息同文（问题历史配得上）', () => {
    const state = createTranscriptState()
    mergeHistoryPage(state, [{ ...skillEntry, id: 'e1' }])
    const view = parseSessionTree([{ entry: skillEntry, children: [] }], 'e1')

    expect(state.messages[0].role).toBe('user')
    expect(view.nodes[0].text).toBe(state.messages[0].text)
  })
})

/**
 * 手动压缩与回合终态（omp 18.13.3 / 18.13.0）。
 *
 * 两件事此前都不可见：
 * - `compact` 会**先 abort 当前 live turn** 再压缩，没有 manual_compaction_* 帧时
 *   用户看到的是「回合凭空停了 → 一个压缩完成的 toast」；
 * - `prompt_result` 只被当作清占位的信号，`status` / `error` 整块丢弃，provider
 *   失败与花费触顶都无从解释。
 */
describe('手动压缩与 prompt_result 终态', () => {
  it('manual_compaction_start/end 成对落系统行，解释「回合为什么停了」', () => {
    const state = createTranscriptState()
    applyFrame(state, frame('manual_compaction_start'))
    applyFrame(state, frame('manual_compaction_end'))

    const system = state.messages.filter((message) => message.role === 'system')
    expect(system).toHaveLength(2)
    expect(system[0].text).toContain('压缩')
    expect(system[1].text).toContain('压缩完成')
  })

  it('manual_compaction_start 带 mode 时说明用的哪种压缩', () => {
    const state = createTranscriptState()
    applyFrame(state, frame('manual_compaction_start', { mode: 'snapcompact' }))
    expect(state.messages[0].text).toContain('snapcompact')
  })

  it('manual_compaction_end 的失败/中断/无事可做都不能报成成功', () => {
    const failure = createTranscriptState()
    applyFrame(failure, frame('manual_compaction_end', { errorMessage: 'model refused' }))
    expect(failure.messages[0].text).toContain('model refused')
    expect(failure.messages[0].text).toContain('失败')

    const aborted = createTranscriptState()
    applyFrame(aborted, frame('manual_compaction_end', { aborted: true }))
    expect(aborted.messages[0].text).toContain('中断')

    const skipped = createTranscriptState()
    applyFrame(skipped, frame('manual_compaction_end', { skipped: true }))
    expect(skipped.messages[0].text).toContain('无需压缩')
  })

  /**
   * 实测形态（omp 18.14.0，RPC compact 打真实引擎取证）：
   * `{"type":"manual_compaction_end","aborted":false,"skipped":true,
   *   "errorMessage":"Nothing to compact (session too small)"}`
   *
   * skipped 时 errorMessage 说的是**为什么跳过**（引擎 schema 注释原话：
   * "There was nothing to compact; errorMessage says why"），不是失败原因。
   * 先判 errorMessage 会把「无需压缩」误报成「压缩失败」。
   */
  it('manual_compaction_end 的 skipped + errorMessage 报「无需压缩」并附原因', () => {
    const state = createTranscriptState()
    applyFrame(state, frame('manual_compaction_end', {
      aborted: false,
      skipped: true,
      errorMessage: 'Nothing to compact (session too small)',
    }))
    const text = state.messages[0].text
    expect(text).toContain('无需压缩')
    expect(text).toContain('Nothing to compact')
    expect(text).not.toContain('失败')
  })

  it('prompt_result.status=error 把失败原因写进会话流', () => {
    const state = createTranscriptState()
    applyFrame(state, frame('prompt_result', { status: 'error', error: { message: '429 Too Many Requests', httpStatus: 429, retryable: true } }))

    const system = state.messages.filter((message) => message.role === 'system')
    expect(system).toHaveLength(1)
    expect(system[0].text).toContain('429 Too Many Requests')
  })

  it('prompt_result 的 cost_cap 单列口径（花费触顶后不再发请求，不是卡死）', () => {
    const state = createTranscriptState()
    applyFrame(state, frame('prompt_result', { status: 'error', error: { message: 'spend reached 5 USD', code: 'cost_cap' } }))
    expect(state.messages[0].text).toContain('花费上限')
    expect(state.messages[0].text).toContain('spend reached 5 USD')
  })

  it('prompt_result 无 error 原文时也给出可读的失败行', () => {
    const state = createTranscriptState()
    applyFrame(state, frame('prompt_result', { status: 'error' }))
    expect(state.messages).toHaveLength(1)
    expect(state.messages[0].text.trim().length).toBeGreaterThan(0)
  })

  it('prompt_result 的 completed / aborted 不补系统行（abort 是用户自己的意图）', () => {
    for (const status of ['completed', 'aborted']) {
      const state = createTranscriptState()
      applyFrame(state, frame('prompt_result', { status, sessionSettled: true }))
      expect(state.messages, status).toHaveLength(0)
      expect(state.status.awaitingResponse).toBe(false)
    }
  })
})

/**
 * 工具参数 / 输出的硬上限。
 *
 * 回归 2026-11-17 20:50 的 WebView2 renderer V8 OOM（转储
 * `EBWebView/Crashpad/reports/67669b0b-…dmp`：`v8_oom.cc:49 V8 javascript OOM`，
 * 堆 2480 MB 反复 GC 不降）。根因是 `ToolCallView.output` / `argsText` 无上限，
 * 流式增量 + 终态 + 历史合并三条路径都往里写，全部常驻 `state.messages`。
 * 判据：**字符串长度有界**（内容首尾保留），不是「裁过」这个动作本身。
 */
describe('工具文本上限（renderer V8 OOM 回归）', () => {
  /** 超上限的巨型文本 */
  function huge(chars: number): string {
    return 'x'.repeat(chars)
  }

  it('clampToolText：未超限原样返回，超限裁成头 + 尾且有界', () => {
    const small = 'ok'
    expect(clampToolText(small)).toBe(small)

    const big = huge(600 * 1024)
    const clamped = clampToolText(big)
    expect(clamped.length).toBeLessThan(big.length)
    expect(clamped.length).toBeLessThanOrEqual(256 * 1024)
    // 首尾都在：头部与尾部是「参数意图 / 结论」所在
    expect(clamped.startsWith('xxxx')).toBe(true)
    expect(clamped.endsWith('xxxx')).toBe(true)
    expect(clamped).toContain('已截断')
  })

  it('全量快照：tool_execution_update 按覆盖处理，不重复拼接', () => {
    const state = createTranscriptState()
    applyFrame(state, frame('agent_start'))
    applyFrame(state, frame('tool_execution_start', { toolCallId: 't1', toolName: 'bash', args: { command: 'mvn compile' } }))

    // omp 的 partialResult 是当前累积全量文本：后一帧完整覆盖前一帧
    applyFrame(state, frame('tool_execution_update', {
      toolCallId: 't1',
      partialResult: { content: [{ type: 'text', text: 'line1\nline2' }] },
    }))
    applyFrame(state, frame('tool_execution_update', {
      toolCallId: 't1',
      partialResult: { content: [{ type: 'text', text: 'line1\nline2\nline3' }] },
    }))

    const tool = state.messages.at(-1)?.tools.find((item) => item.id === 't1')
    expect(tool?.output).toBe('line1\nline2\nline3')
    expect(tool?.output).not.toContain('line1\nline1')
  })

  it('全量快照超大帧仍裁剪到上限', () => {
    const state = createTranscriptState()
    applyFrame(state, frame('agent_start'))
    applyFrame(state, frame('tool_execution_start', { toolCallId: 't1', toolName: 'bash', args: { command: 'cat huge' } }))
    applyFrame(state, frame('tool_execution_update', {
      toolCallId: 't1',
      partialResult: { content: [{ type: 'text', text: huge(600 * 1024) }] },
    }))

    const tool = state.messages.at(-1)?.tools.find((item) => item.id === 't1')
    expect(tool!.output.length).toBeLessThanOrEqual(256 * 1024)
    expect(tool!.output).toContain('已截断')
  })

  it('旧键 partialOutput 仍按增量累加（兼容旧帧与 mock）', () => {
    const state = createTranscriptState()
    applyFrame(state, frame('agent_start'))
    applyFrame(state, frame('tool_execution_start', { toolCallId: 't1', toolName: 'bash', args: { command: 'cat huge' } }))

    // 200 帧 × 4KB 增量 = 800KB，远超 256KB 上限
    const chunk = huge(4 * 1024)
    for (let i = 0; i < 200; i += 1) {
      applyFrame(state, frame('tool_execution_update', { toolCallId: 't1', partialOutput: chunk }))
    }

    const tool = state.messages.at(-1)?.tools.find((item) => item.id === 't1')
    expect(tool).toBeDefined()
    expect(tool!.output.length).toBeLessThanOrEqual(256 * 1024)
    expect(tool!.output).toContain('已截断')
  })

  it('终态巨型输出同样有界（整仓 git diff 塞进 output 的场景）', () => {
    const state = createTranscriptState()
    applyFrame(state, frame('agent_start'))
    applyFrame(state, frame('tool_execution_start', { toolCallId: 't2', toolName: 'bash', args: { command: 'git diff' } }))
    applyFrame(state, frame('tool_execution_end', { toolCallId: 't2', result: { content: huge(2 * 1024 * 1024) }, success: true }))

    const tool = state.messages.at(-1)?.tools.find((item) => item.id === 't2')
    expect(tool!.output.length).toBeLessThanOrEqual(256 * 1024)
    expect(tool!.output).toContain('已截断')
  })

  it('历史合并：mergeHistoryPage 的超大工具输出也有界', () => {
    const state = createTranscriptState()
    mergeHistoryPage(state, [
      {
        role: 'assistant',
        content: [
          { type: 'toolCall', id: 'h1', name: 'read', arguments: { path: 'big.bin' } },
          { type: 'toolResult', id: 'h1', content: [{ type: 'text', text: huge(1024 * 1024) }] },
        ],
      },
    ])

    const tool = state.messages.at(-1)?.tools.find((item) => item.id === 'h1')
    expect(tool).toBeDefined()
    expect(tool!.output.length).toBeLessThanOrEqual(256 * 1024)
    expect(tool!.output).toContain('已截断')
  })

  it('巨型工具参数同样有界（stringify 整个对象那种）', () => {
    const state = createTranscriptState()
    applyFrame(state, frame('agent_start'))
    applyFrame(state, frame('tool_execution_start', { toolCallId: 't3', toolName: 'write', args: { content: huge(1024 * 1024) } }))

    const tool = state.messages.at(-1)?.tools.find((item) => item.id === 't3')
    expect(tool!.argsText.length).toBeLessThanOrEqual(256 * 1024)
    expect(tool!.argsText).toContain('已截断')
  })

  it('正常工具输出不被裁（无回归噪声）', () => {
    const state = createTranscriptState()
    applyFrame(state, frame('agent_start'))
    const normal = 'line1\nline2\nline3'
    applyFrame(state, frame('tool_execution_start', { toolCallId: 't4', toolName: 'bash', args: { command: 'echo hi' } }))
    applyFrame(state, frame('tool_execution_end', { toolCallId: 't4', result: { content: normal }, success: true }))

    const tool = state.messages.at(-1)?.tools.find((item) => item.id === 't4')
    expect(tool!.output).toBe(normal)
    expect(tool!.output).not.toContain('已截断')
  })
})

describe('后台任务标记（backgroundJob）', () => {
  it('tool_execution_end 带 details.async.state=running 置位，终态 update 清除', () => {
    const state = createTranscriptState()
    applyFrame(state, frame('agent_start'))
    applyFrame(state, frame('tool_execution_start', { toolCallId: 'bg1', toolName: 'bash', args: { command: 'pnpm test' } }))
    applyFrame(
      state,
      frame('tool_execution_end', {
        toolCallId: 'bg1',
        toolName: 'bash',
        success: true,
        result: {
          content: [{ type: 'text', text: '[backgrounded as pnpm-exec-1, deadline 1200s total; result arrives as follow-up; never poll]' }],
          details: { async: { state: 'running', jobId: 'pnpm-exec-1', type: 'bash' } },
        },
      }),
    )
    const tool = state.messages.at(-1)!.tools.find((item) => item.id === 'bg1')!
    expect(tool.backgroundJob).toEqual({ jobId: 'pnpm-exec-1' })

    // 后台任务结束走同一 toolCallId 的 update 帧：partialResult.details.async 终态 → 清除
    applyFrame(
      state,
      frame('tool_execution_update', {
        toolCallId: 'bg1',
        toolName: 'bash',
        partialResult: {
          content: [{ type: 'text', text: 'passed' }],
          details: { async: { state: 'completed', jobId: 'pnpm-exec-1', type: 'bash' } },
        },
      }),
    )
    expect(tool.backgroundJob).toBeUndefined()
  })

  it('toolResult 消息帧带 details.async.state=running 也置位', () => {
    const state = createTranscriptState()
    applyFrame(state, frame('message_start', { message: { id: 'a1', role: 'assistant' } }))
    applyFrame(state, frame('tool_execution_start', { toolCallId: 'call_bg', toolName: 'eval', args: {}, messageId: 'a1' }))
    applyFrame(
      state,
      frame('message_end', {
        message: {
          role: 'toolResult',
          toolCallId: 'call_bg',
          content: [{ type: 'text', text: 'running' }],
          details: { async: { state: 'running', jobId: 'eval-js-2', type: 'eval' } },
        },
      }),
    )
    expect(state.messages[0].tools[0].backgroundJob).toEqual({ jobId: 'eval-js-2' })
  })

  it('历史重开按 details.async.state=running 恢复；快照说无在途任务则清掉陈旧标记', () => {
    const page = [
      { role: 'assistant', timestamp: 100, content: [{ type: 'toolCall', id: 'hbg', name: 'bash', arguments: { command: 'pnpm test' } }] },
      {
        role: 'toolResult',
        toolCallId: 'hbg',
        timestamp: 200,
        isError: false,
        content: [{ type: 'text', text: 'backgrounded' }],
        details: { async: { state: 'running', jobId: 'pnpm-exec-7' } },
      },
    ]
    // 快照未到：先恢复（restored 标记），随后 get_state 说没有在途工作就清掉
    const state = createTranscriptState()
    mergeHistoryPage(state, page)
    const tool = state.messages[0].tools[0]
    expect(tool.backgroundJob).toEqual({ jobId: 'pnpm-exec-7', restored: true })
    applySnapshot(state, { sessionId: 's1', hasPendingAsyncWork: false })
    expect(tool.backgroundJob).toBeUndefined()

    // 快照先到且已说无在途任务：历史恢复不置位
    const fresh = createTranscriptState()
    applySnapshot(fresh, { sessionId: 's1', hasPendingAsyncWork: false })
    mergeHistoryPage(fresh, page)
    expect(fresh.messages[0].tools[0].backgroundJob).toBeUndefined()

    // 快照说仍有在途工作：保留
    const busy = createTranscriptState()
    applySnapshot(busy, { sessionId: 's1', hasPendingAsyncWork: true })
    mergeHistoryPage(busy, page)
    expect(busy.messages[0].tools[0].backgroundJob).toEqual({ jobId: 'pnpm-exec-7', restored: true })
  })
})
