/**
 * 历史问题 × 会话树 合并清单（buildQuestionRows）：
 * 重点是「树节点 id 与消息流 id 对不上」时的配对行为，以及树不可用时的降级。
 */
import { describe, expect, it } from 'vitest'
import { buildQuestionRows } from '@/services/omp/question-tree'
import type { ChatMessage, SessionTreeNodeView, SessionTreeView } from '@/services/omp/transcript'

function userMessage(id: string, text: string, timestamp?: number): ChatMessage {
  return { id, role: 'user', text, thinking: '', tools: [], streaming: false, timestamp }
}

function node(id: string, text: string, extra: Partial<SessionTreeNodeView> = {}): SessionTreeNodeView {
  return {
    id,
    parentId: null,
    role: 'user',
    text,
    children: [],
    active: true,
    branchCount: 0,
    ...extra,
  }
}

/** allNodes 的契约是时间正序，树面板展示时再反转成新→旧 */
function treeOf(allNodes: SessionTreeNodeView[], leafId = 'a2'): SessionTreeView {
  return { nodes: [], allNodes, leafId, activePath: new Set(allNodes.filter((n) => n.active).map((n) => n.id)) }
}

describe('buildQuestionRows', () => {
  it('树不可用时降级为当前路径清单：可跳转但没有分支能力', () => {
    const rows = buildQuestionRows(
      [userMessage('h1', '第一问', 1000), userMessage('h2', '第二问', 2000)],
      null,
    )

    expect(rows.map((row) => row.text)).toEqual(['第二问', '第一问'])
    expect(rows.every((row) => row.nodeId === null)).toBe(true)
    expect(rows.map((row) => row.messageId)).toEqual(['h2', 'h1'])
  })

  it('树到位后覆盖消息流：非当前分支的问题也在清单里，且不提供跳转落点', () => {
    // allNodes 的契约就是时间正序（parseSessionTree 排过序）
    const tree = treeOf([
      node('a1', '第一问', { timestamp: 1000 }),
      node('b1', '第一问的另一种答法', { active: false, parentId: 'a1', timestamp: 1500 }),
      node('a2', '第二问', { timestamp: 2000, branchCount: 2 }),
    ])

    const rows = buildQuestionRows([userMessage('h1', '第一问', 1000), userMessage('h2', '第二问', 2000)], tree)

    // 展示时反转成新→旧
    expect(rows.map((row) => row.key)).toEqual(['a2', 'b1', 'a1'])
    expect(rows.map((row) => row.messageId)).toEqual(['h2', null, 'h1'])
    expect(rows[0].branchCount).toBe(2)
  })

  it('配不上的当前路径节点不跳转，绝不误跳到别的问题', () => {
    const tree = treeOf([node('a1', '树里的第一问', { timestamp: 1000 }), node('a2', '树里的第二问', { timestamp: 2000 })])
    const rows = buildQuestionRows([userMessage('h1', '完全不同的甲', 1000), userMessage('h2', '完全不同的乙', 2000)], tree)

    expect(rows.every((row) => row.messageId === null)).toBe(true)
  })

  it('文本只差连续空白时也能配对', () => {
    const tree = treeOf([node('a1', '第一问  有\n空白', { timestamp: 1000 })])
    const rows = buildQuestionRows([userMessage('h1', '第一问 有 空白', 1000)], tree)
    expect(rows[0].messageId).toBe('h1')
  })

  it('文本前段一致但被截断时按同一 timestamp 兜底配对', () => {
    const tree = treeOf([
      node('a1', '这是一个很长的问题，前半段一致，后半段内容因长度限制被截断', { timestamp: 1000 }),
    ])
    const rows = buildQuestionRows([userMessage('h1', '这是一个很长的问题，前半段一致', 1000)], tree)
    expect(rows[0].messageId).toBe('h1')
  })

  it('消息流多出一条导致整体错位时，在邻近窗口内按文本找回', () => {
    const tree = treeOf([node('a1', '甲', { timestamp: 1000 }), node('a2', '乙', { timestamp: 2000 })])
    // 消息流里「乙」之前多了一条树中没有的提问（omp 折叠/去重口径差异）
    const rows = buildQuestionRows(
      [userMessage('h1', '甲', 1000), userMessage('h2', '树里没有的中间问', 1500), userMessage('h3', '乙', 2000)],
      tree,
    )

    expect(rows.find((row) => row.key === 'a2')?.messageId).toBe('h3')
    expect(rows.find((row) => row.key === 'a1')?.messageId).toBe('h1')
  })

  it('展示文本用调用方的规整函数：模式指令被剥离后再配对', () => {
    const tree = treeOf([node('a1', '[模式: plan] 第一问', { timestamp: 1000 })])
    const rows = buildQuestionRows(
      [userMessage('h1', '[模式: plan] 第一问', 1000)],
      tree,
      (raw) => raw.replace(/\[模式:[^\]]*\]/, '').trim(),
    )

    expect(rows[0].text).toBe('第一问')
    expect(rows[0].messageId).toBe('h1')
  })

  it('树到位但一个用户问题都没有时退回消息流，不把清单清空', () => {
    // get_tree 回空树（条目未就绪 / 全被折叠 / 预览态未知命令回 undefined）时，
    // 采信它会让「本会话还没有提问」盖住真实存在的提问
    const emptyTree = treeOf([])
    const rows = buildQuestionRows([userMessage('h1', '明明提过的问题', 1000)], emptyTree)

    expect(rows.map((row) => row.messageId)).toEqual(['h1'])
    expect(rows[0].nodeId).toBeNull()
  })

  it('消息流丢掉一大段早期提问时，后面仍在流里的问题照样能跳转', () => {
    // 压缩/裁剪后消息流只剩末尾几条，树里早期问题还在。
    // 旧实现的前向游标遇到连续配不上的节点就不前进，8 条之后就再也够不着
    // 消息流里剩下的那几条 —— 一个都没匹配上，全表失去跳转落点。
    const active = Array.from({ length: 20 }, (_, index) =>
      node(`q${index}`, `第 ${index} 问`, { timestamp: 1000 + index }),
    )
    const tree = treeOf(active, 'q19')
    const rows = buildQuestionRows(
      [userMessage('m17', '第 17 问', 1017), userMessage('m18', '第 18 问', 1018), userMessage('m19', '第 19 问', 1019)],
      tree,
    )

    const byKey = new Map(rows.map((row) => [row.key, row.messageId]))
    expect(byKey.get('q17')).toBe('m17')
    expect(byKey.get('q18')).toBe('m18')
    expect(byKey.get('q19')).toBe('m19')
    // 流里确实没有的早期问题仍然不跳转（不能误配）
    expect(byKey.get('q0')).toBeNull()
  })

  it('同文多次提问按出现顺序一一对应，不复用同一条消息', () => {
    const tree = treeOf([node('a1', '重名问题', { timestamp: 1000 }), node('a2', '重名问题', { timestamp: 2000 })])
    const rows = buildQuestionRows(
      [userMessage('h1', '重名问题', 1000), userMessage('h2', '重名问题', 2000)],
      tree,
    )

    expect(rows.find((row) => row.key === 'a1')?.messageId).toBe('h1')
    expect(rows.find((row) => row.key === 'a2')?.messageId).toBe('h2')
  })

  it('页面只有后一次同名提问时，前一个同文节点不能错配到它', () => {
    const tree = treeOf([
      node('a1', '重名问题', { timestamp: 1000 }),
      node('a2', '重名问题', { timestamp: 2000 }),
    ])
    const rows = buildQuestionRows([userMessage('h2', '重名问题', 2000)], tree)

    expect(rows.find((row) => row.key === 'a1')?.messageId).toBeNull()
    expect(rows.find((row) => row.key === 'a2')?.messageId).toBe('h2')
  })

  it('空白问题不进清单（树与消息流两侧都过滤）', () => {
    const tree = treeOf([node('a1', '有内容', { timestamp: 1000 }), node('a2', '   ', { timestamp: 2000 })])
    const rows = buildQuestionRows([userMessage('h1', '有内容', 1000), userMessage('h2', '  ', 2000)], tree)

    expect(rows).toHaveLength(1)
    expect(rows[0].text).toBe('有内容')
  })
})
