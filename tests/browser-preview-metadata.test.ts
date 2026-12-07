import { describe, expect, it } from 'vitest'
import { applyFrame, createTranscriptState, parseBrowserDetails } from '@/services/omp/transcript'
import type { RawFrame } from '@/api/omp/types'

function frame(type: string, payload: Record<string, unknown> = {}): RawFrame {
  return { type, ...payload }
}

describe('omp browser 预览元数据', () => {
  it('实时工具结果保留 URL 与截图，清理时删除旧值', () => {
    const state = createTranscriptState()
    state.messages.push({ id: 'm1', role: 'assistant', text: '', thinking: '', tools: [], streaming: false, timestamp: Date.now() })
    applyFrame(state, frame('tool_execution_start', { toolCallId: 'b1', toolName: 'browser', messageId: 'm1' }))
    applyFrame(state, frame('tool_execution_end', {
      toolCallId: 'b1',
      toolName: 'browser',
      success: true,
      result: {
        content: [{ type: 'text', text: 'opened' }],
        details: { url: 'http://127.0.0.1:5173', screenshots: [{ dest: 'C:/tmp/shot.png', mimeType: 'image/png', bytes: 12 }] },
      },
    }))
    expect(state.messages[0].tools[0].browserDetails).toEqual({
      url: 'http://127.0.0.1:5173',
      screenshots: [{ dest: 'C:/tmp/shot.png', mimeType: 'image/png', bytes: 12 }],
    })
    applyFrame(state, frame('tool_execution_end', {
      toolCallId: 'b1', toolName: 'browser', success: true, result: { content: [{ type: 'text', text: 'closed' }] },
    }))
    expect(state.messages[0].tools[0].browserDetails).toBeUndefined()
  })

  it('忽略非 browser 工具与不完整截图', () => {
    expect(parseBrowserDetails({ url: 'http://localhost:3000' })).toEqual({ url: 'http://localhost:3000' })
    expect(parseBrowserDetails({ screenshots: [{ dest: '' }, { dest: 3 }] })).toBeUndefined()
    expect(parseBrowserDetails(null)).toBeUndefined()
  })
})
