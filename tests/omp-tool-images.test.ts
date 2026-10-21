/**
 * 工具结果图片单测：工具卡片的结果图片（read/inspect_image 读图、bash 提取终端图形、
 * generate_image 生成图）必须被解析进 ToolCallView.images，而不是序列化成 JSON 文本。
 *
 * 回归背景：此前图片部分被 stringifyArgs 成一段 JSON 塞进 output，用户在工具卡片里
 * 看到一坨 base64/引用而不是图片。
 */
import { describe, expect, it } from 'vitest'
import { applyFrame, createTranscriptState, mergeHistoryPage } from '@/services/omp/transcript'
import { imageSrcOf, imageSrcsOf } from '@/services/omp/image-src'
import type { RawFrame } from '@/api/omp/types'

function frame(type: string, payload: Record<string, unknown> = {}): RawFrame {
  return { type, ...payload }
}

/** 1×1 PNG（合法 base64，仅用于形状验证） */
const PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg=='

describe('工具结果图片解析（实时帧）', () => {
  function toolWith(result: unknown) {
    const state = createTranscriptState()
    applyFrame(state, frame('tool_execution_start', { toolCallId: 't1', toolName: 'read' }))
    applyFrame(state, frame('tool_execution_end', { toolCallId: 't1', toolName: 'read', result }))
    return state.messages[0]?.tools[0]
  }

  it('result.content 里的 image 部分进入 tool.images', () => {
    const tool = toolWith({
      content: [
        { type: 'text', text: '已读取图片' },
        { type: 'image', mimeType: 'image/png', data: PNG_B64 },
      ],
    })
    expect(tool?.images).toHaveLength(1)
    expect(tool?.images?.[0].mimeType).toBe('image/png')
    expect(tool?.images?.[0].data).toBe(PNG_B64)
    // 文本部分仍走 output
    expect(tool?.output).toContain('已读取图片')
  })

  it('blob:sha256 引用形态被保留（渲染层再映射本地文件）', () => {
    const tool = toolWith({ content: [{ type: 'image', mimeType: 'image/png', data: 'blob:sha256:abc123' }] })
    expect(tool?.images?.[0].data).toBe('blob:sha256:abc123')
  })

  it('结果本身就是单个 image 部分时也能收', () => {
    const tool = toolWith({ type: 'image', mimeType: 'image/jpeg', data: PNG_B64 })
    expect(tool?.images).toHaveLength(1)
    expect(tool?.images?.[0].mimeType).toBe('image/jpeg')
  })

  it('content 直接是数组时同样解析', () => {
    const tool = toolWith([{ type: 'image', mimeType: 'image/png', data: PNG_B64 }])
    expect(tool?.images).toHaveLength(1)
  })

  it('无图片的结果不产生 images 字段（保持旧行为）', () => {
    const tool = toolWith({ content: [{ type: 'text', text: '纯文本结果' }] })
    expect(tool?.images).toBeUndefined()
    expect(tool?.output).toContain('纯文本结果')
  })

  it('多张图片全部收下', () => {
    const tool = toolWith({
      content: [
        { type: 'image', mimeType: 'image/png', data: PNG_B64 },
        { type: 'image', mimeType: 'image/webp', data: 'blob:sha256:def456' },
      ],
    })
    expect(tool?.images).toHaveLength(2)
    expect(tool?.images?.map((image) => image.mimeType)).toEqual(['image/png', 'image/webp'])
  })
})

describe('工具结果图片解析（历史分页）', () => {
  it('toolResult 消息里的图片挂回对应工具卡', () => {
    const state = createTranscriptState()
    // 先建工具卡（历史里由 assistant 消息的 toolCall 建立；这里直接走实时帧最简）
    applyFrame(state, frame('tool_execution_start', { toolCallId: 'call-1', toolName: 'inspect_image' }))
    mergeHistoryPage(
      state,
      [
        {
          role: 'toolResult',
          toolCallId: 'call-1',
          content: [
            { type: 'text', text: '图片信息' },
            { type: 'image', mimeType: 'image/png', data: PNG_B64 },
          ],
        },
      ],
      0,
    )
    const tool = state.messages[0]?.tools[0]
    expect(tool?.images).toHaveLength(1)
    expect(tool?.output).toContain('图片信息')
  })
})

describe('imageSrcOf（显示 URL 解析，与消息图片共用）', () => {
  it('data: 与 http(s) 原样返回', () => {
    expect(imageSrcOf({ mimeType: 'image/png', data: 'data:image/png;base64,AAA' }, '')).toBe('data:image/png;base64,AAA')
    expect(imageSrcOf({ mimeType: 'image/png', data: 'https://x/y.png' }, '')).toBe('https://x/y.png')
  })

  it('纯 base64 拼成 data URL', () => {
    expect(imageSrcOf({ mimeType: 'image/webp', data: PNG_B64 }, '')).toBe(`data:image/webp;base64,${PNG_B64}`)
  })

  it('blob 引用在目录未就位时解析为空（不渲染错误路径）', () => {
    expect(imageSrcOf({ mimeType: 'image/png', data: 'blob:sha256:abc' }, '')).toBe('')
  })

  it('blob 引用的 hash 非 hex 时拒绝解析（防路径越界渲染本地文件）', () => {
    expect(imageSrcOf({ mimeType: 'image/png', data: 'blob:sha256:../../secret' }, '/blobs')).toBe('')
    expect(imageSrcOf({ mimeType: 'image/png', data: 'blob:sha256:zzz' }, '/blobs')).toBe('')
  })

  it('imageSrcsOf 过滤解析失败的项（不留空占位）', () => {
    const urls = imageSrcsOf(
      [
        { mimeType: 'image/png', data: PNG_B64 },
        { mimeType: 'image/png', data: 'blob:sha256:nothex' },
      ],
      '',
    )
    expect(urls).toHaveLength(1)
  })
})
