import { describe, expect, it } from 'vitest'
import {
  EXT_WIDGET_KEYS_MAX,
  EXT_WIDGET_LINE_MAX,
  EXT_WIDGET_LINES_MAX,
  applyFrame,
  createTranscriptState,
  stripExtensionAnsi,
} from '@/services/omp/transcript'
import type { RawFrame } from '@/api/omp/types'

const ESC = '\x1b'

function frame(type: string, payload: Record<string, unknown> = {}): RawFrame {
  return { type, ...payload }
}

/** setStatus 帧（omp: extension_ui_request + method + statusKey/statusText） */
function status(key: string, text: string): RawFrame {
  return frame('extension_ui_request', { id: `r-${key}-${text}`, method: 'setStatus', statusKey: key, statusText: text })
}

function widget(key: string, lines: string[]): RawFrame {
  return frame('extension_ui_request', { id: `w-${key}-${lines.length}`, method: 'setWidget', widgetKey: key, widgetLines: lines })
}

describe('stripExtensionAnsi', () => {
  it('剥掉 truecolor / 256 色 SGR（omp 的 ctx.ui.theme.fg 无论有无 TTY 都发）', () => {
    // 上游实测形态：真彩色前景 + ESC[39m 复位
    expect(stripExtensionAnsi(`${ESC}[38;2;255;0;0m错误${ESC}[39m`)).toBe('错误')
    expect(stripExtensionAnsi(`${ESC}[38;5;196m警告${ESC}[0m`)).toBe('警告')
  })

  it('剥掉 OSC 8 超链接的整段（含可能很长的 URL），只留可见文本', () => {
    const line = `见 ${ESC}]8;;https://example.com/a/very/long/path?x=1&y=2${ESC}\\文档${ESC}]8;;${ESC}\\ 结束`
    expect(stripExtensionAnsi(line)).toBe('见 文档 结束')
  })

  it('剥掉以 BEL 结尾的 OSC', () => {
    expect(stripExtensionAnsi(`${ESC}]0;window title\x07ok`)).toBe('ok')
  })

  it('剥掉两字符转义与落单 ESC', () => {
    expect(stripExtensionAnsi(`${ESC}(B${ESC}文本`)).toBe('文本')
  })

  it('剥掉 C0/C1 控制字符，但保留 tab 与换行', () => {
    // BEL 与 NUL 被剥掉，字母原样相邻；tab 与换行保留
    expect(stripExtensionAnsi(`a\x07b\x00c\td\ne`)).toBe('abc\td\ne')
  })
})

describe('extension setStatus 卡片', () => {
  it('收集并按 key 覆盖，保留首次出现的位置', () => {
    const state = createTranscriptState()
    applyFrame(state, status('a', '一'))
    applyFrame(state, status('b', '二'))
    applyFrame(state, status('a', '一改'))
    expect(state.extStatuses.map((item) => [item.key, item.text])).toEqual([
      ['a', '一改'],
      ['b', '二'],
    ])
  })

  it('statusText 缺失即删除该 key', () => {
    const state = createTranscriptState()
    applyFrame(state, status('a', '一'))
    applyFrame(state, frame('extension_ui_request', { method: 'setStatus', statusKey: 'a' }))
    expect(state.extStatuses).toEqual([])
  })

  it('超长 key（>200 UTF-8 字节）整次忽略', () => {
    const state = createTranscriptState()
    applyFrame(state, status('k'.repeat(201), '值'))
    expect(state.extStatuses).toEqual([])
    // 恰好 200 字节应当放行（边界不是排他）
    applyFrame(state, status('k'.repeat(200), '值'))
    expect(state.extStatuses).toHaveLength(1)
  })

  it('清洗后的文本超行宽上限时截断并补省略号', () => {
    const state = createTranscriptState()
    applyFrame(state, status('a', 'x'.repeat(EXT_WIDGET_LINE_MAX + 100)))
    expect(state.extStatuses[0].text).toHaveLength(EXT_WIDGET_LINE_MAX)
    expect(state.extStatuses[0].text.endsWith('…')).toBe(true)
  })

  it('key 数量封顶，超出的 key 不再入列', () => {
    const state = createTranscriptState()
    for (let i = 0; i < EXT_WIDGET_KEYS_MAX + 5; i += 1) applyFrame(state, status(`k${i}`, 'v'))
    expect(state.extStatuses).toHaveLength(EXT_WIDGET_KEYS_MAX)
  })
})

describe('extension setWidget 卡片', () => {
  it('收集多行，跳过非字符串行与清洗后为空的行', () => {
    const state = createTranscriptState()
    applyFrame(state, widget('w', ['一', '', 42 as unknown as string, `  二  `]))
    expect(state.extWidgets).toEqual([{ key: 'w', lines: ['一', '二'], more: 0 }])
  })

  it('widgetLines 非数组即删除该 key', () => {
    const state = createTranscriptState()
    applyFrame(state, widget('w', ['一']))
    applyFrame(state, frame('extension_ui_request', { method: 'setWidget', widgetKey: 'w' }))
    expect(state.extWidgets).toEqual([])
  })

  it('行数超上限计入 more 而不是静默丢弃', () => {
    const state = createTranscriptState()
    const lines = Array.from({ length: EXT_WIDGET_LINES_MAX + 3 }, (_, i) => `行${i}`)
    applyFrame(state, widget('w', lines))
    expect(state.extWidgets[0].lines).toHaveLength(EXT_WIDGET_LINES_MAX)
    expect(state.extWidgets[0].more).toBe(3)
  })

  it('状态与 widget 是两个独立的 key 空间', () => {
    const state = createTranscriptState()
    applyFrame(state, status('same', '状态'))
    applyFrame(state, widget('same', ['控件']))
    expect(state.extStatuses).toHaveLength(1)
    expect(state.extWidgets).toHaveLength(1)
  })
})

describe('silentRequests 自动应答不受影响', () => {
  it('setStatus / setWidget 仍进 silentRequests（omp 侧的确认不能丢）', () => {
    const state = createTranscriptState()
    applyFrame(state, status('a', '一'))
    applyFrame(state, widget('w', ['二']))
    expect(state.silentRequests.map((item) => item.method)).toEqual(['setStatus', 'setWidget'])
    // 也不能误入对话框：它们是免交互方法
    expect(state.uiRequests).toEqual([])
  })
})