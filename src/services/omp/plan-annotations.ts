/**
 * 计划批注：把「点计划里的某一段 → 写意见」收成结构化反馈，回发给模型让它重出一版。
 *
 * 为什么锚点是**块**而不是文本选区：正文是 markdown-it 渲染后的 HTML（见 markdown.ts），
 * 选区要映射回源码位置得维护「渲染节点 ↔ 源行」对照表，而流式重渲染每 120ms 重建一次
 * 那份表；块序号在渲染时当场注入（indexPlanBlocks），点谁就是谁，零映射成本。
 * 代价是粒度到不了句中——所以反馈里连同「原文摘录」一起送给模型，由它去定位。
 *
 * 注入只发生在**组件侧**（MessageMarkdown 的 computed），不进 renderMarkdown 的缓存：
 * 缓存里必须是干净 HTML，否则带 data-plan-block 的版本会污染其它消息。
 */
import type { MarkdownSegment } from './markdown'

/** 计划正文里的块锚点属性（点击判定与样式都认它） */
export const PLAN_BLOCK_ATTR = 'data-plan-block'
/** 已写批注的块标记类名（高亮用） */
export const PLAN_BLOCK_NOTED_CLASS = 'is-noted'

/** 摘录长度：太长会让反馈正文反客为主，太短又定位不到 */
const EXCERPT_MAX_CHARS = 60
/** 每个会话最多保留几份计划的批注草稿（新的顶掉最旧的） */
export const MAX_PLAN_NOTE_SETS = 5

/** 一个可批注的块：序号 1 起，摘录是归一化后的开头若干字 */
export interface PlanBlock {
  index: number
  excerpt: string
}

/** 一条块级批注。excerpt 随草稿一起存：发送时不必回头再渲染一遍计划正文 */
export interface PlanBlockNote {
  block: number
  excerpt: string
  note: string
}

/** 一份计划的批注草稿：块序号（字符串键，便于放进 reactive 对象）→ 批注 + 全局意见 */
export interface PlanAnnotationDraft {
  blocks: Record<string, PlanBlockNote>
  global: string
}

export type PlanTranslate = (key: string, params?: Record<string, unknown>) => string

/** 段号化后的一段：正文段已在 HTML 里注入属性，代码段的序号挂在组件外层 */
export interface NumberedSegment {
  segment: MarkdownSegment
  /** 代码段的块序号；正文段为 null（属性在 html 内部） */
  block: number | null
}

/** 摘录：空白归一化成单行，过长按码点截断（slice 数的是 UTF-16 码元，会切出半个代理对） */
export function excerptOf(text: string): string {
  const clean = text.replace(/\s+/g, ' ').trim()
  const chars = Array.from(clean)
  return chars.length > EXCERPT_MAX_CHARS ? `${chars.slice(0, EXCERPT_MAX_CHARS).join('')}…` : clean
}

/**
 * 给一段正文 HTML 的**顶层块元素**编号（标题 / 段落 / 列表 / 表格 / 引用各自算一块）。
 *
 * 入参必须是已净化的 HTML（与 splitMarkdown 同一约定）：这里只 setAttribute 再序列化，
 * 不做任何净化，产物会进 v-html。
 */
export function indexPlanBlocks(
  html: string,
  start: number,
  noted: ReadonlySet<number> = new Set(),
): { html: string; blocks: PlanBlock[]; next: number } {
  const host = document.createElement('div')
  host.innerHTML = html
  const blocks: PlanBlock[] = []
  let index = start
  for (const node of Array.from(host.children)) {
    node.setAttribute(PLAN_BLOCK_ATTR, String(index))
    if (noted.has(index)) node.classList.add(PLAN_BLOCK_NOTED_CLASS)
    blocks.push({ index, excerpt: excerptOf(node.textContent ?? '') })
    index += 1
  }
  return { html: host.innerHTML, blocks, next: index }
}

/**
 * 把正文段与代码段连续编号。
 *
 * 只在该消息真的可批注时调用（annotatable），其余消息原样返回——注入要重建 DOM
 * 再序列化，长会话里不该为「不可批注的消息」付这笔钱。
 */
export function numberPlanSegments(
  segments: readonly MarkdownSegment[],
  noted: ReadonlySet<number> = new Set(),
): { items: NumberedSegment[]; excerpts: Map<number, string> } {
  const items: NumberedSegment[] = []
  const excerpts = new Map<number, string>()
  let next = 1
  for (const segment of segments) {
    if (segment.kind === 'html') {
      const indexed = indexPlanBlocks(segment.html, next, noted)
      items.push({ segment: { kind: 'html', html: indexed.html }, block: null })
      for (const block of indexed.blocks) excerpts.set(block.index, block.excerpt)
      next = indexed.next
      continue
    }
    excerpts.set(next, excerptOf(segment.code))
    items.push({ segment, block: next })
    next += 1
  }
  return { items, excerpts }
}

/**
 * 拼出回发给模型的反馈正文。空批注条目跳过；全部为空时返回空串（调用方据此不发）。
 *
 * 语气是「修订计划」而不是「执行」：这份反馈发出后会话仍停在计划档，模型必须重新
 * 输出完整计划再等确认——否则批注会被当成新一轮指令直接开工。
 */
export function buildPlanFeedback(input: {
  notes: readonly PlanBlockNote[]
  global: string
  t: PlanTranslate
}): string {
  const ordered = input.notes.filter((note) => note.note.trim()).sort((a, b) => a.block - b.block)
  const global = input.global.trim()
  if (ordered.length === 0 && !global) return ''
  const parts = [input.t('omp.planAnnotateFeedbackTitle')]
  ordered.forEach((note, index) => {
    parts.push(
      input.t('omp.planAnnotateFeedbackItem', {
        n: index + 1,
        excerpt: note.excerpt,
        note: note.note.trim(),
      }),
    )
  })
  if (global) parts.push(input.t('omp.planAnnotateFeedbackGlobal', { note: global }))
  parts.push(input.t('omp.planAnnotateFeedbackEnd'))
  return parts.join('\n')
}

/**
 * 写入 / 清除一份计划的批注草稿。
 *
 * 空草稿直接删键：留着一条空记录会让「有没有批注」的判定与界面上的发送按钮
 * 各信一套数据。重新插入以维持「最近写过」的键序，超限淘汰最旧的那份。
 */
export function writePlanNotes(
  target: Record<string, PlanAnnotationDraft>,
  planId: string,
  notes: PlanAnnotationDraft | null,
): void {
  delete target[planId]
  if (!notes || (Object.keys(notes.blocks).length === 0 && !notes.global.trim())) return
  target[planId] = notes
  while (Object.keys(target).length > MAX_PLAN_NOTE_SETS) {
    const oldest = Object.keys(target)[0]
    if (oldest === undefined) break
    delete target[oldest]
  }
}
