export interface SettingsSearchSection {
  key: string
  label: string
  searchTerms?: readonly string[]
}

/** 设置分区搜索：匹配分区名、稳定 key 与本地化别名；空关键词恢复全部。 */
export function matchesSettingsSearch(section: SettingsSearchSection, rawKeyword: string): boolean {
  const keyword = rawKeyword.trim().toLowerCase()
  if (!keyword) return true
  return [section.key, section.label, ...(section.searchTerms ?? [])]
    .join('\n')
    .toLowerCase()
    .includes(keyword)
}

/** 按关键词过滤分区，并移除空分组；空关键词原样返回。 */
export function filterSettingsGroups<T extends SettingsSearchSection>(
  groups: ReadonlyArray<{ titleKey: string; items: readonly T[] }>,
  rawKeyword: string,
): Array<{ titleKey: string; items: T[] }> {
  if (!rawKeyword.trim()) return groups.map((group) => ({ ...group, items: [...group.items] }))
  return groups
    .map((group) => ({ ...group, items: group.items.filter((item) => matchesSettingsSearch(item, rawKeyword)) }))
    .filter((group) => group.items.length > 0)
}
