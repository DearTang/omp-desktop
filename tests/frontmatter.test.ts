import { describe, expect, it } from 'vitest'
import { splitFrontmatter } from '@/services/omp/frontmatter'

describe('frontmatter', () => {
  it('拆出 frontmatter 与正文', () => {
    const { front, body } = splitFrontmatter('---\nname: demo\ndescription: x\n---\n\n# 正文\n步骤')
    expect(front).toBe('name: demo\ndescription: x')
    expect(body).toBe('# 正文\n步骤')
  })

  it('没有 frontmatter 时原样返回正文', () => {
    const { front, body } = splitFrontmatter('# 正文')
    expect(front).toBe('')
    expect(body).toBe('# 正文')
  })

  it('未闭合的 frontmatter 不吞正文', () => {
    const { body } = splitFrontmatter('---\nname: demo\n# 正文')
    expect(body).toContain('# 正文')
  })
})
