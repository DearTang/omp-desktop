/** SKILL.md / 命令文件的 frontmatter 拆分（只给编辑器用，不解析字段） */
export interface FrontmatterSplit {
  /** 去掉 --- 包裹后的 frontmatter 原文；没有则空串 */
  front: string
  /** 正文（frontmatter 之后，去掉开头空行） */
  body: string
}

export function splitFrontmatter(text: string): FrontmatterSplit {
  if (!text.startsWith('---')) return { front: '', body: text }
  const end = text.indexOf('\n---', 3)
  if (end < 0) return { front: '', body: text }
  const front = text.slice(3, end).trim()
  const body = text.slice(end + 4).replace(/^\n+/, '')
  return { front, body }
}
