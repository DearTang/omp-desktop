import { describe, expect, it } from 'vitest'
import { buildDiffCommentPrompt, normalizeDiffLineRange } from '@/services/omp/diff-comment'

describe('diff 行评论提示', () => {
  it('单行评论带文件、行号、原文与意见', () => {
    const text = buildDiffCommentPrompt({
      path: 'src/a.ts',
      startLine: 12,
      endLine: 12,
      text: '+const x = 1',
      comment: '这里应校验输入',
    })
    expect(text).toContain('src/a.ts 的第 12 行改动')
    expect(text).toContain('```diff\n+const x = 1\n```')
    expect(text).toContain('修改意见：这里应校验输入')
  })

  it('多行选区归一颠倒行号', () => {
    const text = buildDiffCommentPrompt({
      path: 'docs/a b.md',
      startLine: 20,
      endLine: 18,
      text: '-old\n+new',
      comment: '保留原文',
    })
    expect(text).toContain('第 18-20 行')
    expect(normalizeDiffLineRange(20, 18)).toEqual({ start: 18, end: 20 })
  })

  it('空评论或空路径不产生提示', () => {
    expect(buildDiffCommentPrompt({ path: 'a.ts', startLine: 1, endLine: 1, text: '+x', comment: '  ' })).toBe('')
    expect(buildDiffCommentPrompt({ path: '', startLine: 1, endLine: 1, text: '+x', comment: '改' })).toBe('')
  })

  it('原文含代码围栏时升级围栏，特殊路径不被 Markdown 反引号破坏', () => {
    const text = buildDiffCommentPrompt({
      path: 'dir/`odd`/a.ts',
      startLine: 1,
      endLine: 2,
      text: '+```js\n+x\n+```',
      comment: '缩进不对',
    })
    expect(text).toContain('dir/`odd`/a.ts')
    expect(text).toMatch(/^[^\n]*\n````diff\n/)
    expect(text).toContain('\n+```js\n')
  })

  it('原文含四段以上反引号时，围栏必须比最长的再长一段', () => {
    const text = buildDiffCommentPrompt({
      path: 'README.md',
      startLine: 1,
      endLine: 3,
      text: '````md\n+```js\n+````',
      comment: '围栏不够长',
    })
    expect(text).toContain('`````diff\n')
    expect(text).toContain('\n`````')
  })
})
