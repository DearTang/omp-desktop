/**
 * 工具名 → 展示类别的共享判定。
 *
 * 从 ToolCard 抽出：除了卡片自己的图标 / 动词 / 摘要字段，消息流的
 * 「读类工具相邻分组」（见 MessageRow 的 toolSegments）也要同一套分类——
 * 两处各写一份正则迟早漂移成「卡片说它是读取、分组说它是其它」。
 *
 * 规则口径：先匹配先赢；全小写比较。精确名单用 ^...$，家族匹配用子串。
 */
export type ToolCategory = 'terminal' | 'edit' | 'read' | 'search' | 'web' | 'agent' | 'other'

const CATEGORY_RULES: { match: RegExp; category: ToolCategory }[] = [
  { match: /^(bash|shell|terminal|sh|zsh|powershell|cmd|run_command|execute_command|exec)$/, category: 'terminal' },
  // todo 系列先于 edit 规则：`todo_write`/`todowrite` 含 "write" 会被下一条子串
  // 规则判成编辑，图标/动词/「相邻读类分组」全跟着错。它既非读也非写文件，归 other。
  // 前缀匹配即可：没有以 todo 开头的合法编辑类工具。
  { match: /^todo/, category: 'other' },
  { match: /(edit|write|patch|str_replace|apply)/, category: 'edit' },
  { match: /^(read|read_file|view|open_file|list|ls|glob|directory|file|cat|head|tail)$/, category: 'read' },
  // web 规则必须排在 search 之前：`web_search` 含 "search"，先后颠倒会被判成
  // 本地搜索（图标/动词全错）。网络工具优先归 web，语义也更准。
  { match: /(fetch|web|http|request|url|browser|navigate|curl|wget)/, category: 'web' },
  { match: /(search|grep|find|query|ripgrep|fuzzy)/, category: 'search' },
  { match: /^(task|agent|subagent|dispatch|spawn)$/, category: 'agent' },
]

export function toolCategoryOf(name: string): ToolCategory {
  const lowered = name.toLowerCase()
  for (const rule of CATEGORY_RULES) {
    if (rule.match.test(lowered)) return rule.category
  }
  return 'other'
}

