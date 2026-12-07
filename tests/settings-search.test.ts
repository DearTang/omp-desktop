import { describe, expect, it } from 'vitest'
import { filterSettingsGroups, matchesSettingsSearch } from '@/services/omp/settings-search'

describe('设置分区搜索', () => {
  it('匹配分区名、稳定 key 与本地化别名', () => {
    const ompConfig = { key: 'ompConfig', label: 'OMP 配置', searchTerms: ['记忆', 'Memory'] }
    expect(matchesSettingsSearch(ompConfig, '记忆')).toBe(true)
    expect(matchesSettingsSearch(ompConfig, 'memory')).toBe(true)
    expect(matchesSettingsSearch(ompConfig, 'ompconfig')).toBe(true)
    expect(matchesSettingsSearch(ompConfig, '外观')).toBe(false)
  })

  it('空关键词恢复全部，首尾空格不影响匹配', () => {
    const section = { key: 'appearance', label: '外观', searchTerms: ['主题'] }
    expect(matchesSettingsSearch(section, '   ')).toBe(true)
    expect(matchesSettingsSearch(section, ' 主题 ')).toBe(true)
  })

  it('保留搜索词但分区过滤为空，调用方可区分搜索无结果', () => {
    const groups = [{ titleKey: 'general', items: [{ key: 'appearance', label: '外观' }] }]
    expect(filterSettingsGroups(groups, '不存在')).toEqual([])
  })

  it('过滤分区时移除空分组，搜索记忆只命中 OMP 配置', () => {
    const groups = [
      { titleKey: 'general', items: [{ key: 'appearance', label: '外观' }] },
      { titleKey: 'agent', items: [{ key: 'ompConfig', label: 'OMP 配置', searchTerms: ['记忆'] }] },
    ]
    expect(filterSettingsGroups(groups, '记忆')).toEqual([
      { titleKey: 'agent', items: [{ key: 'ompConfig', label: 'OMP 配置', searchTerms: ['记忆'] }] },
    ])
    expect(filterSettingsGroups(groups, '')).toEqual(groups)
  })
})
