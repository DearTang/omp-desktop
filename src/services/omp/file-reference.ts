/**
 * 「把文件内容拖进输入框」的文本拼装。
 *
 * 三种输入来源，产出同一种「omp 能直接解析」的文本：
 * 1. 拖文件树节点 → `@相对路径 `（与输入框 `@` 补全的回填格式完全一致，
 *    omp RPC 会自己去读该文件）；
 * 2. 拖预览正文的划选 → `@相对路径#L起-L止` + fenced 引用块，
 *    行号让模型知道去看哪几行，引用块把**选中的原文**直接摆进去
 *    （模型不必再开一次文件，也避免它读到改动后的版本）；
 * 3. 单击预览正文某行 → 同 2，但区间只有一行。
 *
 * 为什么用 fenced 块而不是行内代码：多行内容进行内代码会撑爆一行，
 * 且模型对代码围栏的内容边界识别更稳。语言标注取 hljs 语言名，
 * 与预览正文用的高亮语言同源。
 */

/** 单行区间归一：交换颠倒的起止、夹到 [1, lineCount]、非有限值回落 1 */
export function normalizeLineRange(start: number, end: number, lineCount: number): { start: number; end: number } {
  const max = Math.max(1, Math.trunc(lineCount) || 1)
  const a = Number.isFinite(start) ? Math.trunc(start) : 1
  const b = Number.isFinite(end) ? Math.trunc(end) : 1
  const lo = Math.min(Math.max(1, Math.min(a, b)), max)
  const hi = Math.min(Math.max(1, Math.max(a, b)), max)
  return { start: lo, end: hi }
}

/** 拖文件节点（无选区）：只插路径引用，与 `@` 补全的回填格式一致 */
export function buildFileMention(path: string): string {
  return `@${path} `
}

/** 拖划选 / 单击行：路径 + 行号锚 + 选中原文的引用块 */
export function buildSelectionMention(
  path: string,
  startLine: number,
  endLine: number,
  text: string,
  language = '',
): string {
  const body = text.replace(/\s+$/, '')
  if (!body) return buildFileMention(path)
  const fence = body.includes('```') ? '````' : '```'
  // 语言标注紧跟围栏（```ts 而不是 ``` ts）：markdown 的 info string 不接受前导空格
  return `@${path}#L${startLine}-L${endLine}\n${fence}${language}\n${body}\n${fence}\n`
}
