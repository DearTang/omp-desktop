/**
 * 用 omp 18.11.1 **实测帧**（脚本 tmp-probe-frames.mjs 抓的真实输出）验证
 * 桌面端的清洗与上界，不是人工构造的样本。
 *
 * 保留原因：扩展上报的转义形态由 omp 的 theme 实现决定，会随版本变。
 * 这几条断言锁住「拿到当前版本的真实帧会渲染成什么」，比再写几组人造
 * 样本更能挡住回归。
 */
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import {
  EXT_WIDGET_LINE_MAX,
  EXT_WIDGET_LINES_MAX,
  applyFrame,
  createTranscriptState,
  stripExtensionAnsi,
} from '@/services/omp/transcript'
import type { RawFrame } from '@/api/omp/types'

/** 本机 omp 18.11.1 + --mode rpc 实测（2026-10-16，`ctx.ui.setStatus` / `setWidget`） */
const REAL_SET_STATUS = {
  type: 'extension_ui_request',
  id: '15a80d5cae55089a',
  method: 'setStatus',
  statusKey: 'probe',
  statusText: '\u001b[38;2;255;0;0m就绪\u001b[39m',
} as RawFrame

const REAL_SET_WIDGET = {
  type: 'extension_ui_request',
  id: '15a80d5cae55089b',
  method: 'setWidget',
  widgetKey: 'probe-w',
  widgetLines: [
    '\u001b[38;5;196m\u001b[1m验收扩展\u001b[0m',
    'OSC8 链接：\u001b]8;;https://example.com/a/very/long/path?x=1&y=2\u001b\\点我\u001b]8;;\u001b\\',
    'ESC(B 字符集切换 与 BEL \u001b(B\u001b[2K文本\u0007',
    '含控制符：\u0000\u0007\b 但保留 tab\td与换行',
  ],
} as RawFrame

describe('omp 实测帧的清洗结果', () => {
  it('truecolor SGR：omp 的 ctx.ui.theme.fg 真实形态', () => {
    expect(stripExtensionAnsi('\u001b[38;2;255;0;0m就绪\u001b[39m')).toBe('就绪')
  })

  it('OSC 8 超链接整段剥掉，URL 不进界面', () => {
    expect(stripExtensionAnsi('OSC8 链接：\u001b]8;;https://example.com/a/very/long/path?x=1&y=2\u001b\\点我\u001b]8;;\u001b\\')).toBe(
      'OSC8 链接：点我',
    )
  })

  it('ESC(B 字符集切换与 [2K 擦行：正文里都出现过', () => {
    expect(stripExtensionAnsi('ESC(B 字符集切换 与 BEL \u001b(B\u001b[2K文本\u0007')).toBe('ESC(B 字符集切换 与 BEL 文本')
  })

  it('C0 控制字符剥掉，tab 与换行保留', () => {
    expect(stripExtensionAnsi('含控制符：\u0000\u0007\b 但保留 tab\td与换行')).toBe('含控制符： 但保留 tab\td与换行')
  })
})

describe('omp 实测帧走完整归并', () => {
  it('setStatus 进 extStatuses，文本已清洗', () => {
    const state = createTranscriptState()
    applyFrame(state, REAL_SET_STATUS)
    expect(state.extStatuses).toEqual([{ key: 'probe', text: '就绪' }])
  })

  it('setWidget 进 extWidgets，四行全部清洗且无转义残留', () => {
    const state = createTranscriptState()
    applyFrame(state, REAL_SET_WIDGET)
    expect(state.extWidgets).toHaveLength(1)
    const card = state.extWidgets[0]
    expect(card.key).toBe('probe-w')
    expect(card.lines).toEqual(['验收扩展', 'OSC8 链接：点我', 'ESC(B 字符集切换 与 BEL 文本', '含控制符： 但保留 tab\td与换行'])
    expect(card.more).toBe(0)
    // 渲染层拿到的必须是纯文本：一个转义字节都不能漏到界面上
    expect(JSON.stringify(card.lines)).not.toContain('\\u001b')
  })

  it('两个方法都照常进 silentRequests（omp 侧的确认不能丢）', () => {
    const state = createTranscriptState()
    applyFrame(state, REAL_SET_STATUS)
    applyFrame(state, REAL_SET_WIDGET)
    expect(state.silentRequests.map((r) => r.method)).toEqual(['setStatus', 'setWidget'])
    expect(state.uiRequests).toEqual([])
  })

  it('同名 key 再报是覆盖：卡片不重复、位置不变', () => {
    const state = createTranscriptState()
    applyFrame(state, REAL_SET_STATUS)
    applyFrame(state, REAL_SET_WIDGET)
    applyFrame(state, { ...REAL_SET_STATUS, id: 'second', statusText: '就绪（已更新）' } as RawFrame)
    applyFrame(state, { ...REAL_SET_WIDGET, id: 'second-w', widgetLines: ['第 2 轮：只剩一行'] } as RawFrame)
    expect(state.extStatuses).toEqual([{ key: 'probe', text: '就绪（已更新）' }])
    expect(state.extWidgets).toEqual([{ key: 'probe-w', lines: ['第 2 轮：只剩一行'], more: 0 }])
  })
})

describe('omp 实测的越界帧被裁到上界', () => {
  it('60 行 widget 裁到 50 行并计入 more（实测 bulk 就是 60 行）', () => {
    const state = createTranscriptState()
    applyFrame(state, {
      type: 'extension_ui_request',
      method: 'setWidget',
      widgetKey: 'bulk',
      widgetLines: Array.from({ length: 60 }, (_, i) => `行 ${i + 1}`),
    } as RawFrame)
    const card = state.extWidgets[0]
    expect(card.lines).toHaveLength(EXT_WIDGET_LINES_MAX)
    expect(card.more).toBe(10)
  })

  it('900 字符单行裁到 500 并补省略号（实测 long 就是 900 个 X）', () => {
    const state = createTranscriptState()
    applyFrame(state, {
      type: 'extension_ui_request',
      method: 'setWidget',
      widgetKey: 'long',
      widgetLines: ['X'.repeat(900)],
    } as RawFrame)
    const line = state.extWidgets[0].lines[0]
    expect(line).toHaveLength(EXT_WIDGET_LINE_MAX)
    expect(line.endsWith('…')).toBe(true)
  })

  it('实测里那个空的 autoresearch widget 不该占一张卡', () => {
    const state = createTranscriptState()
    applyFrame(state, {
      type: 'extension_ui_request',
      method: 'setWidget',
      widgetKey: 'autoresearch',
      widgetLines: [],
    } as RawFrame)
    expect(state.extWidgets).toEqual([])
  })
})

describe('卡片高度封顶（源码契约）', () => {
  /**
   * 走源码扫描而非 JSDOM 断言：jsdom 不做布局，`max-height` 永远算不出效果。
   * 同 tests/omp-event-filter.test.ts 的做法——按内容特征断言，不按行号。
   *
   * 为什么要封顶：实测一张 50 行的 widget 曾把整个会话区顶到 760px，
   * 等于把消息流挤出视野；而扩展上报的行是摘要级信息，本就该内部滚动。
   */
  const CARDS = readFileSync('src/views/workbench/components/ExtensionWidgetCards.vue', 'utf8')

  it('多行 widget 的行列表封顶并可内部滚动', () => {
    const block = CARDS.match(/\.ext-lines\s*\{([^}]*)\}/)?.[1] ?? ''
    expect(block).toMatch(/max-height:\s*220px/)
    expect(block).toMatch(/overflow-y:\s*auto/)
  })

  it('单行状态同样封顶（扩展可以上报几百字的进度描述）', () => {
    const block = CARDS.match(/\.ext-text\s*\{([^}]*)\}/)?.[1] ?? ''
    expect(block).toMatch(/max-height:\s*66px/)
    expect(block).toMatch(/overflow-y:\s*auto/)
  })

  it('扩展产出的文本一律当字面量：模板里没有 v-html', () => {
    expect(CARDS).not.toContain('v-html')
  })
})
