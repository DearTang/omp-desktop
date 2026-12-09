import { describe, expect, it } from 'vitest'
import { applyFrame, createTranscriptState, parseBrowserDetails, parseBrowserDetailsFromTool } from '@/services/omp/transcript'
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

  it('omp 19 的 eval 帧从 cells[].statusEvents 取浏览器 URL', () => {
    const state = createTranscriptState()
    state.messages.push({ id: 'm1', role: 'assistant', text: '', thinking: '', tools: [], streaming: false, timestamp: Date.now() })
    applyFrame(state, frame('tool_execution_start', { toolCallId: 'e1', toolName: 'eval', messageId: 'm1' }))
    applyFrame(state, frame('tool_execution_end', {
      toolCallId: 'e1',
      toolName: 'eval',
      success: true,
      result: {
        content: [{ type: 'text', text: 'opened' }],
        details: {
          cells: [{
            status: 'complete',
            statusEvents: [
              { op: 'browser', detail: 'open main http://127.0.0.1:5173/' },
              { op: 'browser', detail: 'open my tab https://10.0.0.8:8080/app' },
              { op: 'browser', detail: 'close main' },
            ],
          }],
        },
      },
    }))
    expect(state.messages[0].tools[0].browserDetails).toEqual({ url: 'https://10.0.0.8:8080/app' })
  })

  it('eval 没有浏览器 status 时不产生预览元数据', () => {
    expect(parseBrowserDetailsFromTool('eval', { cells: [{ statusEvents: [{ op: 'bash', detail: 'ls' }] }] })).toBeUndefined()
    // 其他工具的 url 字段不算浏览器结果（read 读 URL 也会带 url）
    expect(parseBrowserDetailsFromTool('bash', { url: 'http://127.0.0.1:5173' })).toBeUndefined()
    expect(parseBrowserDetailsFromTool('browser', { url: 'http://127.0.0.1:5173' })).toEqual({ url: 'http://127.0.0.1:5173' })
  })
})
