/**
 * 「等待回应」占位生命周期：发出问题后到首个回应帧之间要有提示，
 * 一旦有内容/回合结束/进程退出就必须收起（不能永远转下去）。
 */
import { describe, expect, it } from 'vitest'
import { applyFrame, createTranscriptState } from '@/services/omp/transcript'

function frame(type: string, extra: Record<string, unknown> = {}) {
  return { type, ...extra } as never
}

describe('等待回应占位', () => {
  it('发出问题后置位，收到助手内容后收起', () => {
    const state = createTranscriptState()
    // 模拟 rpc-client.prompt()：发出即置位
    state.status.awaitingResponse = true
    expect(state.status.awaitingResponse).toBe(true)

    // agent_start 到达（回合已起来，但仍无内容）
    applyFrame(state, frame('agent_start'))
    expect(state.status.awaitingResponse, 'agent_start 后仍无内容，占位应保留').toBe(true)

    // 首个思考内容到达 → 真实内容接管
    applyFrame(state, frame('message_update', {
      message: { role: 'assistant', content: [{ type: 'thinking', thinking: '先看代码' }] },
    }))
    expect(state.status.awaitingResponse).toBe(false)
    expect(state.messages.at(-1)?.thinking).toBe('先看代码')
  })

  it('增量回退路径（帧不带累积 content）也应收起占位', () => {
    const state = createTranscriptState()
    state.status.awaitingResponse = true
    applyFrame(state, frame('message_update', {
      message: { role: 'assistant' },
      assistantMessageEvent: { type: 'thinking_delta', delta: '想想' },
    }))
    expect(state.status.awaitingResponse).toBe(false)
    expect(state.messages.at(-1)?.thinking).toBe('想想')
  })

  it('先出正文也应收起占位', () => {
    const state = createTranscriptState()
    state.status.awaitingResponse = true
    applyFrame(state, frame('message_update', {
      message: { role: 'assistant', content: [{ type: 'text', text: '你好' }] },
    }))
    expect(state.status.awaitingResponse).toBe(false)
  })

  it('先出工具卡片也应收起占位', () => {
    const state = createTranscriptState()
    state.status.awaitingResponse = true
    applyFrame(state, frame('tool_execution_start', { id: 't1', name: 'read', args: { path: 'a.ts' } }))
    expect(state.status.awaitingResponse).toBe(false)
  })

  it('回合结束即使没有任何内容也要收起（失败原因由系统行给出）', () => {
    const state = createTranscriptState()
    state.status.awaitingResponse = true
    applyFrame(state, frame('agent_end', { isTerminal: true }))
    expect(state.status.awaitingResponse).toBe(false)
  })

  it('默认状态不显示占位', () => {
    const state = createTranscriptState()
    expect(state.status.awaitingResponse).toBe(false)
  })
})
