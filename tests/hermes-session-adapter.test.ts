import { describe, expect, it } from 'vitest'
import { applyFrame, createTranscriptState } from '@/services/omp/transcript'
import { eventToFrames, historyRowsToFrames, serverRequestToUi, uiResponseToHermes } from '@/services/hermes/session-adapter'

describe('Hermes 会话适配', () => {
  it('流式正文累加，完成帧收口且不重复', () => {
    const state = createTranscriptState()
    for (const frame of eventToFrames({ type: 'message.delta', payload: { text: '你好' } }, 's1')) applyFrame(state, frame)
    for (const frame of eventToFrames({ type: 'message.delta', payload: { text: '，世界' } }, 's1')) applyFrame(state, frame)
    for (const frame of eventToFrames({ type: 'message.complete', payload: { text: '你好，世界', status: 'complete' } }, 's1')) applyFrame(state, frame)
    expect(state.messages).toHaveLength(1)
    expect(state.messages[0].text).toBe('你好，世界')
    expect(state.messages[0].streaming).toBe(false)
    expect(state.status.streaming).toBe(false)
  })

  it('完成事件缺少正文时保留已流式正文，仅收口状态', () => {
    const state = createTranscriptState()
    for (const text of ['你好', '，世界']) {
      for (const frame of eventToFrames({ type: 'message.delta', payload: { text } }, 's1')) applyFrame(state, frame)
    }
    for (const frame of eventToFrames({ type: 'message.complete', payload: { status: 'complete' } }, 's1')) applyFrame(state, frame)
    expect(state.messages).toHaveLength(1)
    expect(state.messages[0].text).toBe('你好，世界')
    expect(state.messages[0].streaming).toBe(false)
  })

  it('完成事件携带 message 对象时提取 content，不清空已流式正文', () => {
    const state = createTranscriptState()
    for (const frame of eventToFrames({ type: 'message.delta', payload: { text: '你好，世界' } }, 's1')) applyFrame(state, frame)
    for (const frame of eventToFrames({
      type: 'message.complete',
      payload: { status: 'complete', message: { content: [{ type: 'text', text: '你好，世界' }] } },
    }, 's1')) applyFrame(state, frame)
    expect(state.messages).toHaveLength(1)
    expect(state.messages[0].text).toBe('你好，世界')
    expect(state.messages[0].streaming).toBe(false)
  })

  it('增量帧不携带累积 content，避免覆盖前一片正文', () => {
    const state = createTranscriptState()
    for (const text of ['你', '好']) {
      for (const frame of eventToFrames({ type: 'message.delta', payload: { text } }, 's1')) applyFrame(state, frame)
    }
    expect(state.messages).toHaveLength(1)
    expect(state.messages[0].text).toBe('你好')
  })

  it('工具开始与结束挂到同一张卡，失败状态保留', () => {
    const state = createTranscriptState()
    for (const frame of eventToFrames({ type: 'tool.start', payload: { tool_id: 'c1', name: 'terminal', args: { command: 'false' } } }, 's1')) applyFrame(state, frame)
    for (const frame of eventToFrames({ type: 'tool.complete', payload: { tool_id: 'c1', name: 'terminal', result: 'exit 1' } }, 's1')) applyFrame(state, frame)
    expect(state.messages.at(-1)?.tools).toHaveLength(1)
    expect(state.messages.at(-1)?.tools[0]).toMatchObject({ id: 'c1', status: 'error', output: 'exit 1' })
  })

  it('历史用户与助手消息按原顺序进入转录', () => {
    const state = createTranscriptState()
    const frames = historyRowsToFrames([
      { id: 1, row_id: 1, role: 'user', text: '改一行配置', timestamp: 1 },
      { id: 2, row_id: 2, role: 'assistant', text: '已修改', timestamp: 2 },
    ])
    for (const frame of frames) applyFrame(state, frame)
    expect(state.messages.map((message) => [message.role, message.text])).toEqual([
      ['user', '改一行配置'],
      ['assistant', '已修改'],
    ])
  })

  it('历史 text 为空时回退 content 文本，不丢助手回复', () => {
    const state = createTranscriptState()
    const frames = historyRowsToFrames([
      { id: 1, role: 'assistant', text: '', content: [{ type: 'text', text: 'content fallback' }] },
    ])
    for (const frame of frames) applyFrame(state, frame)
    expect(state.messages[0]?.text).toBe('content fallback')
  })

  it('审批请求映射为可选卡片，拒绝不会被误译成允许', () => {
    const request = { id: 'r1', method: 'approval', params: { command: 'rm -rf build' } }
    const ui = serverRequestToUi(request)
    expect(ui?.kind).toBe('select')
    expect(ui?.options.map((option) => option.value)).toEqual(['once', 'session', 'deny'])
    expect(uiResponseToHermes(request, { value: 'deny' })).toEqual({ choice: 'deny' })
    expect(uiResponseToHermes(request, { value: 'allow_once' })).toEqual({ choice: 'once' })
  })

  it('canonical 审批事件按 prompt id 与执行代次应答', () => {
    const request = { id: 's1:p1', method: 'approval.request', params: { prompt_id: 'p1', execution_generation: 3, command: 'git status' } }
    const ui = serverRequestToUi(request)
    expect(ui?.message).toBe('git status')
    expect(uiResponseToHermes(request, { value: 'allow_session' })).toEqual({ choice: 'session' })
  })

  it('clarify 保留问题 id，应答按 id 回传', () => {
    const request = {
      id: 'r2',
      method: 'clarify',
      params: { questions: [{ qid: 'db', question: '用哪个数据库？', choices: ['PostgreSQL', 'SQLite'], multi_select: false }] },
    }
    const ui = serverRequestToUi(request)
    expect(ui?.questions?.[0]).toMatchObject({ id: 'db', question: '用哪个数据库？' })
    expect(uiResponseToHermes(request, { answers: [{ id: 'db', selectedOptions: ['PostgreSQL'] }] })).toEqual({ answers: { db: 'PostgreSQL' } })
  })
})
