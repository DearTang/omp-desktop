/** diff 行评论 → 可发送给 omp 的评审提示。 */
export interface DiffCommentInput {
  path: string
  startLine: number
  endLine: number
  text: string
  comment: string
}

/** 行号归一：交换起止、夹到正整数；非有限值回落 1。 */
export function normalizeDiffLineRange(
  start: number,
  end: number,
): { start: number; end: number } {
  const a = Number.isFinite(start) ? Math.max(1, Math.trunc(start)) : 1
  const b = Number.isFinite(end) ? Math.max(1, Math.trunc(end)) : 1
  return { start: Math.min(a, b), end: Math.max(a, b) }
}

/**
 * 评论与选区一起进输入框，不自动发送。
 *
 * 文件名不包反引号：Windows/Unix 路径里出现反引号虽罕见，但一旦出现就会
 * 破坏 Markdown，而这段文本首先是给模型读的指令，不是给人渲染的文档。
 */
export function buildDiffCommentPrompt(input: DiffCommentInput): string {
  const path = input.path.trim()
  const comment = input.comment.trim()
  if (!path || !comment) return ''
  const { start, end } = normalizeDiffLineRange(input.startLine, input.endLine)
  const range = start === end ? `第 ${start} 行` : `第 ${start}-${end} 行`
  const body = input.text.replace(/\s+$/, '')
  const longestFence = Math.max(0, ...(body.match(/`+/g) ?? []).map((run) => run.length))
  const fence = '`'.repeat(Math.max(3, longestFence + 1))
  const excerpt = body ? `\n${fence}diff\n${body}\n${fence}` : ''
  return `请评审 ${path} 的${range}改动：${excerpt}\n修改意见：${comment}\n`
}
