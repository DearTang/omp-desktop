/**
 * 计划批注：块编号（点击锚点）与回发反馈的拼装。
 *
 * 这两条是纯逻辑，最容易在改动里静默漂移：块序号错位会让批注指到别的段落，
 * 反馈文案缺了「不要开始执行」会让模型拿批注当开工指令。
 */
import { describe, expect, it } from 'vitest'
import { i18n } from '@/languages'
import {
  MAX_PLAN_NOTE_SETS,
  buildPlanFeedback,
  excerptOf,
  indexPlanBlocks,
  numberPlanSegments,
  writePlanNotes,
  type PlanAnnotationDraft,
} from '@/services/omp/plan-annotations'
import type { CodeSegment, MarkdownSegment } from '@/services/omp/markdown'

const t = ((key: string, params?: Record<string, unknown>) => i18n.global.t(key, params ?? {})) as (
  key: string,
  params?: Record<string, unknown>,
) => string

function codeSegment(code: string): CodeSegment {
  return {
    kind: 'code',
    language: 'ts',
    label: 'TypeScript',
    dot: '',
    code,
    lines: code.split('\n').length,
    bytes: code.length,
    folded: false,
    highlighted: '',
  }
}

describe('块摘录', () => {
  it('空白归一化成单行，过长按码点截断（不切半个代理对）', () => {
    expect(excerptOf('  第一行\n\n第二行\t ')).toBe('第一行 第二行')
    const long = `${'甲'.repeat(80)}`
    const excerpt = excerptOf(long)
    expect(Array.from(excerpt)).toHaveLength(61)
    expect(excerpt.endsWith('…')).toBe(true)
    // emoji 是代理对：按 UTF-16 切会产出半个字符（显示成替换符）
    const emoji = excerptOf(`${'😀'.repeat(70)}`)
    expect(Array.from(emoji).every((char) => char === '😀' || char === '…')).toBe(true)
  })
})

describe('正文块编号', () => {
  it('顶层块元素各占一个序号，块内嵌元素不另起编号', () => {
    const { html, blocks, next } = indexPlanBlocks(
      '<h2>目标</h2><ul><li>一</li><li>二</li></ul><p>正文 <strong>加粗</strong></p>',
      1,
    )
    expect(blocks.map((block) => block.index)).toEqual([1, 2, 3])
    expect(blocks[1].excerpt).toBe('一二')
    expect(next).toBe(4)
    // 只有顶层被标号：<li> 与 <strong> 不得带属性，否则点一次会命中多个块
    expect(html.match(/data-plan-block/g)).toHaveLength(3)
    expect(html).toContain('data-plan-block="1"')
  })

  it('已批注的块带上高亮标记；起始序号可由调用方接续', () => {
    const { html, blocks } = indexPlanBlocks('<p>甲</p><p>乙</p>', 7, new Set([8]))
    expect(blocks.map((block) => block.index)).toEqual([7, 8])
    expect(html).toContain('is-noted')
    expect((html.match(/is-noted/g) ?? [])).toHaveLength(1)
  })
})

describe('段编号', () => {
  it('正文段与代码段连续编号：代码段整体算一块', () => {
    const segments: MarkdownSegment[] = [
      { kind: 'html', html: '<h2>步骤</h2><p>先做 A</p>' },
      codeSegment('const a = 1'),
      { kind: 'html', html: '<p>再跑测试</p>' },
    ]
    const { items, excerpts } = numberPlanSegments(segments)
    expect(items.map((item) => item.block)).toEqual([null, 3, null])
    expect([...excerpts.keys()]).toEqual([1, 2, 3, 4])
    expect(excerpts.get(3)).toBe('const a = 1')
    expect(excerpts.get(4)).toBe('再跑测试')
  })

  it('不可批注的消息不注入（调用方传 annotatable=false 时走 numberPlanSegments 之外的分支）', () => {
    // 这里锁定纯函数本身的行为：空段不产生块、序号从 1 起
    const { items, excerpts } = numberPlanSegments([])
    expect(items).toEqual([])
    expect(excerpts.size).toBe(0)
  })
})

describe('反馈拼装', () => {
  const notes = [
    { block: 3, excerpt: '第二步', note: '改成先跑测试' },
    { block: 1, excerpt: '目标', note: '   ' },
    { block: 2, excerpt: '步骤', note: '拆细一点' },
  ]

  it('按块序排列、跳过空批注、带全局意见与「先别执行」约束', () => {
    const feedback = buildPlanFeedback({ notes, global: '总体太长', t })
    expect(feedback).toContain('请按下面的批注修订计划')
    expect(feedback).toContain('现在不要开始执行')
    const first = feedback.indexOf('拆细一点')
    const second = feedback.indexOf('改成先跑测试')
    expect(first).toBeGreaterThan(-1)
    expect(second).toBeGreaterThan(first)
    expect(feedback).toContain('关于「步骤」')
    expect(feedback).toContain('总体太长')
    expect(feedback).toContain('未提到的部分保持不变')
  })

  it('只有全局意见也成立；两样都没有时返回空串（调用方据此不发）', () => {
    expect(buildPlanFeedback({ notes: [], global: '换个方案', t })).toContain('换个方案')
    expect(buildPlanFeedback({ notes: [{ block: 1, excerpt: 'x', note: ' ' }], global: '', t })).toBe('')
  })
})

describe('草稿记账', () => {
  function draft(global: string): PlanAnnotationDraft {
    return { blocks: { '1': { block: 1, excerpt: 'x', note: '改' } }, global }
  }

  it('空草稿不落键：否则「有没有批注」与发送按钮各信一套数据', () => {
    const target: Record<string, PlanAnnotationDraft> = {}
    writePlanNotes(target, 'p1', { blocks: {}, global: '   ' })
    expect(target).toEqual({})
    writePlanNotes(target, 'p2', draft(''))
    expect(Object.keys(target)).toEqual(['p2'])
  })

  it('同一计划重写不重复、超限淘汰最旧的一份', () => {
    const target: Record<string, PlanAnnotationDraft> = {}
    writePlanNotes(target, 'p1', draft('a'))
    writePlanNotes(target, 'p1', draft('b'))
    expect(target.p1.global).toBe('b')
    for (let i = 2; i <= MAX_PLAN_NOTE_SETS + 1; i += 1) writePlanNotes(target, `p${i}`, draft('x'))
    expect(Object.keys(target)).toHaveLength(MAX_PLAN_NOTE_SETS)
    expect(target.p1).toBeUndefined()
  })

  it('传 null 清除该计划的草稿', () => {
    const target: Record<string, PlanAnnotationDraft> = {}
    writePlanNotes(target, 'p1', draft('a'))
    writePlanNotes(target, 'p1', null)
    expect(target).toEqual({})
  })
})
