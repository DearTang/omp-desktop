/**
 * 更新历史（CHANGELOG.md）解析。
 *
 * 只依赖 Keep a Changelog 的约定：`## x.y.z - 日期` 为版本标题，`### 分组` 为小节，
 * `- 条目` 为变更项。解析是纯函数，便于单测；内容较大（约 30KB），
 * 由「关于」对话框打开时动态 import(?raw) 懒加载，不进入口 chunk。
 */
export interface ChangelogSection {
  title: string
  items: string[]
}

export interface ChangelogEntry {
  version: string
  date: string
  sections: ChangelogSection[]
}

const VERSION_HEADING = /^##\s+(\d+[0-9A-Za-z.+-]*)\s+-\s+(.+?)\s*$/
const SECTION_HEADING = /^###\s+(.+?)\s*$/

/** 解析 CHANGELOG 原文；limit 限制返回的版本数量（文件按新版本在前书写） */
export function parseChangelog(raw: string, limit = 10): ChangelogEntry[] {
  const entries: ChangelogEntry[] = []
  let current: ChangelogEntry | null = null

  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim()

    const versionMatch = VERSION_HEADING.exec(line)
    if (versionMatch) {
      if (entries.length >= limit) break
      current = { version: versionMatch[1], date: versionMatch[2], sections: [] }
      entries.push(current)
      continue
    }
    if (!current) continue

    const sectionMatch = SECTION_HEADING.exec(line)
    if (sectionMatch) {
      current.sections.push({ title: sectionMatch[1], items: [] })
      continue
    }

    if (line.startsWith('- ')) {
      const item = line.slice(2).trim()
      const section = current.sections[current.sections.length - 1]
      if (item && section) section.items.push(item)
    }
  }

  return entries
}
