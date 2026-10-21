import { describe, expect, it, beforeEach } from 'vitest'
import {
  discardPromptHistory,
  exitPromptHistory,
  promptHistoryOptions,
  pushPromptHistory,
  resetPromptHistoryCursor,
  stepPromptHistory,
} from '@/views/workbench/components/prompt-history'

const TAB = 'tab-1'
const OTHER = 'tab-2'

describe('prompt 历史', () => {
  beforeEach(() => {
    discardPromptHistory(TAB)
    discardPromptHistory(OTHER)
  })

  it('按 tab 隔离：另一个会话的历史不串台', () => {
    pushPromptHistory(TAB, '甲会话的问题')
    pushPromptHistory(OTHER, '乙会话的问题')
    expect(promptHistoryOptions(TAB, 50)).toEqual(['甲会话的问题'])
    expect(promptHistoryOptions(OTHER, 50)).toEqual(['乙会话的问题'])
  })

  it('倒序存：最新的在最前', () => {
    pushPromptHistory(TAB, '一')
    pushPromptHistory(TAB, '二')
    pushPromptHistory(TAB, '三')
    expect(promptHistoryOptions(TAB, 50)).toEqual(['三', '二', '一'])
  })

  it('连续发同一个问题只留最新那条（否则会把有用条目挤出上限）', () => {
    pushPromptHistory(TAB, '重问')
    pushPromptHistory(TAB, '别的')
    pushPromptHistory(TAB, '重问')
    expect(promptHistoryOptions(TAB, 50)).toEqual(['重问', '别的'])
  })

  it('↑ 逐条往回走，↓ 退回草稿', () => {
    pushPromptHistory(TAB, '一')
    pushPromptHistory(TAB, '二')
    expect(stepPromptHistory(TAB, -1, '草稿', 50)).toBe('二')
    expect(stepPromptHistory(TAB, -1, '', 50)).toBe('一')
    // 已经在最旧一条，再往上不该动
    expect(stepPromptHistory(TAB, -1, '', 50)).toBeNull()
    expect(stepPromptHistory(TAB, 1, '', 50)).toBe('二')
    // 已在最旧一条，再往下直接回到 -1（草稿），没有第三条可走
    expect(stepPromptHistory(TAB, 1, '', 50)).toBe('草稿')
    // 已在草稿，再往下也不该动
    expect(stepPromptHistory(TAB, 1, '草稿', 50)).toBeNull()
  })

  it('进入历史时只暂存一次草稿：连按 ↑ 再 ↓ 回到的是同一份草稿', () => {
    pushPromptHistory(TAB, '一')
    pushPromptHistory(TAB, '二')
    expect(stepPromptHistory(TAB, -1, '原始草稿', 50)).toBe('二')
    expect(stepPromptHistory(TAB, -1, '召回后的值', 50)).toBe('一')
    expect(stepPromptHistory(TAB, 1, '', 50)).toBe('二')
    expect(stepPromptHistory(TAB, 1, '', 50)).toBe('原始草稿')
  })

  it('手动改动草稿即退出历史态（否则 ↑ 会把刚打的字当成离开前的草稿存走）', () => {
    pushPromptHistory(TAB, '一')
    stepPromptHistory(TAB, -1, '原始草稿', 50)
    exitPromptHistory(TAB)
    // 游标已回 -1，下一次 ↑ 重新从最新那条开始
    expect(stepPromptHistory(TAB, -1, '现在草稿', 50)).toBe('一')
    expect(stepPromptHistory(TAB, 1, '', 50)).toBe('现在草稿')
  })

  it('上限截断可见范围：超出的老条目仍在库里但不参与 ↑/↓', () => {
    for (let i = 0; i < 5; i += 1) pushPromptHistory(TAB, `问题${i}`)
    // 列表是 4..0；上限 2 只看得到 4 与 3
    expect(promptHistoryOptions(TAB, 2)).toEqual(['问题4', '问题3'])
    expect(stepPromptHistory(TAB, -1, '', 2)).toBe('问题4')
    expect(stepPromptHistory(TAB, -1, '', 2)).toBe('问题3')
    expect(stepPromptHistory(TAB, -1, '', 2)).toBeNull()
  })

  it('上限 0 = 功能关闭：任何方向都不接管按键', () => {
    pushPromptHistory(TAB, '一')
    expect(stepPromptHistory(TAB, -1, '草稿', 0)).toBeNull()
    expect(promptHistoryOptions(TAB, 0)).toEqual([])
  })

  it('空白不入栈', () => {
    pushPromptHistory(TAB, '   ')
    pushPromptHistory(TAB, '\n\n')
    expect(promptHistoryOptions(TAB, 50)).toEqual([])
  })

  it('选择器选中后重置游标：下一次 ↑ 从最新那条重新开始', () => {
    pushPromptHistory(TAB, '一')
    pushPromptHistory(TAB, '二')
    stepPromptHistory(TAB, -1, '', 50)
    resetPromptHistoryCursor(TAB)
    expect(stepPromptHistory(TAB, -1, '新草稿', 50)).toBe('二')
  })

  it('会话关闭后清空，不给已关会话留残条', () => {
    pushPromptHistory(TAB, '一')
    stepPromptHistory(TAB, -1, '', 50)
    discardPromptHistory(TAB)
    expect(promptHistoryOptions(TAB, 50)).toEqual([])
    expect(stepPromptHistory(TAB, -1, '', 50)).toBeNull()
  })
})