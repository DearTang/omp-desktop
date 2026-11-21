/**
 * 划选拖动的载荷规则：行号与文本必须一一对应。
 *
 * 守护的回归：修前无划选分支会把「起点行原文」配一个跨多行的行号区间
 * （起点登记在第 3 行、却按在第 50 行 → L3-L50 却只有一行内容），
 * 模型照行号去读会对不上。手势本身依赖 elementFromPoint，node 下驱动不了，
 * 所以只测这条纯规则（见 selectionPayload 的注释）。
 *
 * 第二条回归（2026-11-20）：修前在 pointerdown 时读 `window.getSelection()`，
 * 而鼠标按下时浏览器已把选区清空，导致「选中若干行 → 按住拖进输入框」
 * 静默退化成只引用按下那一行。现改为 selectionchange 预缓存快照，
 * 并由 selectionPayload 用锚点/焦点两端的行号拼区间。
 */
import { describe, expect, it } from 'vitest'
import { selectionPayload } from '@/views/workbench/components/use-text-drag'

function row(start: string, text: string): HTMLElement {
  const element = document.createElement('div')
  element.dataset.textDragStart = start
  element.dataset.textDragText = text
  return element
}

describe('划选载荷', () => {
  it('无 Selection：只声称按下那一行，文本取该行原文', () => {
    const payload = selectionPayload(row('3', 'const only = 1'), 'src/a.ts', 50, '')
    expect(payload.path).toBe('src/a.ts')
    // 行号与内容严格对齐：一行原文就只声称一行
    expect(payload.startLine).toBe(50)
    expect(payload.endLine).toBe(50)
    expect(payload.text).toBe('const only = 1')
  })

  it('无 Selection 且起点行缺登记：退化为按下行', () => {
    const payload = selectionPayload(row('', ''), 'src/a.ts', 7, '')
    expect(payload.startLine).toBe(7)
    expect(payload.endLine).toBe(7)
    // 没有原文时 text 为空，buildSelectionMention 会退化成整份引用
    expect(payload.text).toBe('')
  })

  it('有 Selection：选区文本 + 起点行到按下行（含颠倒交换）', () => {
    const forward = selectionPayload(row('12', 'ignored'), 'src/a.ts', 14, '第一行\n第二行')
    expect(forward.startLine).toBe(12)
    expect(forward.endLine).toBe(14)
    // 选区优先于 dataset 快照
    expect(forward.text).toBe('第一行\n第二行')

    const reversed = selectionPayload(row('20', 'ignored'), 'src/a.ts', 8, 'x')
    expect(reversed.startLine).toBe(8)
    expect(reversed.endLine).toBe(20)
  })

  it('起点行属性非数字时按按下行处理', () => {
    const payload = selectionPayload(row('abc', 'text'), 'src/a.ts', 5, 'sel')
    expect(payload.startLine).toBe(5)
    expect(payload.endLine).toBe(5)
  })

  it('多行划选：区间两端取选区锚点行与焦点行，与按下行无关', () => {
    // 选区从第 5 行划到第 14 行，指针落在中间第 9 行按下：
    // 两端都取选区的两端 → L5-L14，按下行只当兜底
    const payload = selectionPayload(row('9', '第9行'), 'src/a.ts', 9, '第5行\n…\n第14行', 5, 0, 14)
    expect(payload.startLine).toBe(5)
    expect(payload.endLine).toBe(14)
    expect(payload.text).toBe('第5行\n…\n第14行')
  })

  it('反向划选（锚点在末行、按在首行）同样产出正序区间', () => {
    const payload = selectionPayload(row('5', 'x'), 'src/a.ts', 5, 'sel', 14, 0, 5)
    expect(payload.startLine).toBe(5)
    expect(payload.endLine).toBe(14)
  })

  it('focusLine 缺失（选区跨出正文、节点未登记）时退化为锚点行到按下行', () => {
    const payload = selectionPayload(row('14', '第14行'), 'src/a.ts', 14, '第5行\n…\n第14行', 5)
    expect(payload.startLine).toBe(5)
    expect(payload.endLine).toBe(14)
  })

  it('给出总行数时经 normalizeLineRange 夹紧到 [1, lineCount]', () => {
    const payload = selectionPayload(row('20', 'x'), 'src/a.ts', 20, 'sel', 5, 10, 20)
    expect(payload.startLine).toBe(5)
    // 焦点行 20 超出总行数 10，夹到 10——行号与文本必须一一对应
    expect(payload.endLine).toBe(10)
  })
})
