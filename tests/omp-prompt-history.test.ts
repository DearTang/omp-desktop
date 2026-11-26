import { describe, expect, it, beforeEach } from 'vitest'
import {
  discardPromptHistory,
  exitPromptHistory,
  promptHistoryOptions,
  pushPromptHistory,
  resetPromptHistoryCursor,
  seedPromptHistory,
  stepPromptHistory,
  stripInjectedPrompt,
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

describe('打开历史会话后的历史回填', () => {
  beforeEach(() => {
    discardPromptHistory(TAB)
    discardPromptHistory(OTHER)
  })

  it('磁盘历史按新→旧合并，↑ 能召回最近一条', () => {
    seedPromptHistory(TAB, ['最早的问题', '中间的问题', '最近的问题'])
    expect(promptHistoryOptions(TAB, 50)).toEqual(['最近的问题', '中间的问题', '最早的问题'])
    // 修前（无回填）这里是 null——恢复的历史会话按 ↑ 毫无反应
    expect(stepPromptHistory(TAB, -1, '草稿', 50)).toBe('最近的问题')
    expect(stepPromptHistory(TAB, -1, '', 50)).toBe('中间的问题')
  })

  it('本次运行已发的条目优先且全量去重（比磁盘历史更新）', () => {
    pushPromptHistory(TAB, '刚发的')
    seedPromptHistory(TAB, ['旧的', '刚发的'])
    expect(promptHistoryOptions(TAB, 50)).toEqual(['刚发的', '旧的'])
  })

  it('回填同样受 HARD_MAX 上限约束', () => {
    const many = Array.from({ length: 205 }, (_, i) => `问题${i}`)
    seedPromptHistory(TAB, many)
    const list = promptHistoryOptions(TAB, 1000)
    expect(list.length).toBe(200)
    expect(list[0]).toBe('问题204')
    expect(list[199]).toBe('问题5')
  })

  it('空 tabId / 空列表不写任何东西', () => {
    seedPromptHistory(undefined, ['一'])
    seedPromptHistory(TAB, [])
    seedPromptHistory(TAB, ['   '])
    expect(promptHistoryOptions(TAB, 50)).toEqual([])
  })
})

describe('从会话消息里剥离注入段落', () => {
  const DIRECTIVES = ['【计划模式】先出计划。', '【智能计划】先判断复杂度。']
  const ATTACH = '附件（OMP 可按路径读取）'

  it('剥掉模式指令与附件清单，只留用户正文（保留正文内部换行）', () => {
    const body = ['【计划模式】先出计划。', '【智能计划】先判断复杂度。', '请看这个：\n\n- 第一行\n- 第二行', `${ATTACH}\n- F:/a.txt`].join('\n\n')
    expect(stripInjectedPrompt(body, DIRECTIVES, ATTACH)).toBe('请看这个：\n\n- 第一行\n- 第二行')
  })

  it('没有注入段落时原样返回（旧版本/另一种语言的会话）', () => {
    expect(stripInjectedPrompt('用户自己的问题', DIRECTIVES, ATTACH)).toBe('用户自己的问题')
    expect(stripInjectedPrompt('【旧版指令】没匹配上\n\n正文', DIRECTIVES, ATTACH)).toBe('【旧版指令】没匹配上\n\n正文')
  })

  it('只有注入段落（空正文）时返回空串，不把整段指令填进输入框', () => {
    expect(stripInjectedPrompt('【计划模式】先出计划。', DIRECTIVES, ATTACH)).toBe('')
  })
})