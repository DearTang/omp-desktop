import { describe, expect, it } from 'vitest'
import {
  EMPTY_SKILL_CATALOG_PATCH,
  matchCatalog,
  mergeCatalogEntries,
  SKILL_CATALOG_BUILTIN,
  stackTagsOf,
  type SkillCatalogEntry,
  type SkillCatalogUserPatch,
} from '@/config/skillCatalog'

describe('技能推荐清单纯函数', () => {
  const entry = (id: string, categories: string[]): SkillCatalogEntry => ({
    id,
    installTarget: `plugin-of-${id}`,
    categories,
    summary: `${id} 摘要`,
  })

  describe('stackTagsOf：项目指纹 → 分类标签', () => {
    it('语言直通，依赖名按映射表展开', () => {
      const tags = stackTagsOf({ languages: ['typescript', 'rust'], packages: ['vue', 'vitest', 'unknown-pkg'] })
      expect(tags).toContain('typescript')
      expect(tags).toContain('rust')
      expect(tags).toContain('frontend')
      expect(tags).toContain('testing')
      expect(tags).not.toContain('unknown-pkg')
    })

    it('未收录的依赖不会产生标签（宁缺毋滥）', () => {
      expect(stackTagsOf({ languages: [], packages: ['left-pad'] })).toEqual([])
    })
  })

  describe('mergeCatalogEntries：内置为底、用户覆盖、隐藏剔除', () => {
    it('modified 覆盖分类与摘要，其余字段保持内置', () => {
      const patch: SkillCatalogUserPatch = {
        ...EMPTY_SKILL_CATALOG_PATCH,
        modified: { 'mattpocock/tdd': { categories: ['docs'], summary: '改过的摘要' } },
      }
      const merged = mergeCatalogEntries(SKILL_CATALOG_BUILTIN, patch)
      const tdd = merged.find((item) => item.id === 'mattpocock/tdd')
      expect(tdd?.categories).toEqual(['docs'])
      expect(tdd?.summary).toBe('改过的摘要')
      expect(tdd?.installTarget).toBe('mattpocock-skills@mattpocock')
    })

    it('hidden 剔除内置条目，恢复（移出列表）后重新出现', () => {
      const hidden: SkillCatalogUserPatch = { ...EMPTY_SKILL_CATALOG_PATCH, hidden: ['mattpocock/tdd'] }
      expect(mergeCatalogEntries(SKILL_CATALOG_BUILTIN, hidden).some((item) => item.id === 'mattpocock/tdd')).toBe(false)
      expect(mergeCatalogEntries(SKILL_CATALOG_BUILTIN, EMPTY_SKILL_CATALOG_PATCH).some((item) => item.id === 'mattpocock/tdd')).toBe(true)
    })

    it('custom 条目追加在内置之后，也能被隐藏', () => {
      const custom = entry('my/custom', ['database'])
      const patch: SkillCatalogUserPatch = { ...EMPTY_SKILL_CATALOG_PATCH, custom: [custom] }
      const merged = mergeCatalogEntries(SKILL_CATALOG_BUILTIN, patch)
      expect(merged[merged.length - 1]?.id).toBe('my/custom')

      const hiddenCustom: SkillCatalogUserPatch = { ...patch, hidden: ['my/custom'] }
      expect(mergeCatalogEntries(SKILL_CATALOG_BUILTIN, hiddenCustom).some((item) => item.id === 'my/custom')).toBe(false)
    })

    it('空分类覆盖不生效（避免把条目改成不可匹配）', () => {
      const patch: SkillCatalogUserPatch = {
        ...EMPTY_SKILL_CATALOG_PATCH,
        modified: { 'mattpocock/tdd': { categories: [] } },
      }
      expect(mergeCatalogEntries(SKILL_CATALOG_BUILTIN, patch).find((item) => item.id === 'mattpocock/tdd')?.categories).toContain('testing')
    })
  })

  describe('matchCatalog：标签匹配与排序', () => {
    const entries = [
      entry('vue-helper', ['frontend', 'typescript']),
      entry('py-test', ['testing', 'python']),
      entry('always-good', ['general']),
      entry('db-mig', ['database']),
    ]

    it('栈命中的排在前，语言命中计双权', () => {
      const matches = matchCatalog(entries, ['typescript', 'frontend', 'testing'])
      expect(matches[0]?.entry.id).toBe('vue-helper')
      expect(matches.map((match) => match.entry.id)).not.toContain('db-mig')
    })

    it('未命中但非 general 的不出现；general 条目垫底出现', () => {
      const matches = matchCatalog(entries, ['database'])
      expect(matches.map((match) => match.entry.id)).toEqual(['db-mig', 'always-good'])
      expect(matches[1]?.general).toBe(true)
    })

    it('内置清单自身可被空标签匹配出 general 条目（冒烟）', () => {
      const matches = matchCatalog(SKILL_CATALOG_BUILTIN, [])
      expect(matches.length).toBeGreaterThan(0)
      expect(matches.every((match) => match.general || match.matchedCategories.length > 0)).toBe(true)
    })
  })
})
