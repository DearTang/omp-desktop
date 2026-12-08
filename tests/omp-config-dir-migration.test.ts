/**
 * omp 配置目录首启提示的决策门禁。
 *
 * 四种组合直接决定用户会不会被打扰：没配置目录不问、已迁移只提示一次、
 * 拒绝过不再问、只有真正需要迁移时才弹确认框。
 */
import { describe, expect, it } from 'vitest'
import { decideConfigMigration, skippedLinksSummary } from '@/services/omp/config-dir-migration'

const flags = (dismissed: boolean, notified: boolean) => ({ dismissed, notified })

describe('omp 配置目录迁移提示决策', () => {
  it('没有配置目录时不打扰（本机还没装 omp）', () => {
    expect(decideConfigMigration({ exists: false, isLinked: false }, flags(false, false))).toBe('skip')
  })

  it('已迁移且没提示过：只给一次成功提示', () => {
    expect(decideConfigMigration({ exists: true, isLinked: true }, flags(false, false))).toBe('notice')
  })

  it('已迁移且提示过：不再出现', () => {
    expect(decideConfigMigration({ exists: true, isLinked: true }, flags(true, true))).toBe('skip')
  })

  it('未迁移但拒绝过：不再询问', () => {
    expect(decideConfigMigration({ exists: true, isLinked: false }, flags(true, false))).toBe('skip')
  })

  it('未迁移且没问过：建议迁移', () => {
    expect(decideConfigMigration({ exists: true, isLinked: false }, flags(false, false))).toBe('prompt')
  })
})

describe('未搬动链接的提示', () => {
  it('没有链接时不提示', () => {
    expect(skippedLinksSummary(undefined)).toBeNull()
    expect(skippedLinksSummary([])).toBeNull()
  })

  it('列出全部路径', () => {
    expect(skippedLinksSummary(['a', 'b'])).toEqual({ count: 2, paths: 'a, b' })
  })

  it('超过 5 条只列前 5 条，数量按实际报', () => {
    const summary = skippedLinksSummary(['1', '2', '3', '4', '5', '6', '7'])
    expect(summary?.count).toBe(7)
    expect(summary?.paths).toBe('1, 2, 3, 4, 5 …')
  })
})
