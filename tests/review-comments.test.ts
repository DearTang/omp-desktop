import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  createReviewComment,
  deleteReviewComment,
  listReviewComments,
  normalizeWorkspaceKey,
  reviewCommentMatchesLine,
  saveReviewComment,
  updateReviewCommentsStale,
} from '@/services/omp/review-comments'
import type { GitDiffResult } from '@/api/omp/types'

const KEY = 'omp.review-comments.v1'
const DIFF: GitDiffResult = {
  path: 'src/a.ts', availability: 'patch', added: 1, removed: 1, summary: '',
  patch: '--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1,2 +1,2 @@\n-old\n+new\n context\n',
}

beforeEach(() => localStorage.clear())
afterEach(() => localStorage.clear())

describe('评审评论存储', () => {
  it('按工作区与文件隔离，Windows 路径分隔符等价', () => {
    createReviewComment({ workspace: 'F:\\Work\\Repo', path: 'src/a.ts', startLine: 1, endLine: 1, text: '+new', comment: '校验输入' })
    createReviewComment({ workspace: 'F:/Work/Repo', path: 'src/b.ts', startLine: 2, endLine: 2, text: '+b', comment: '另一个文件' })
    expect(normalizeWorkspaceKey('F:\\Work\\Repo\\')).toBe('f:/work/repo')
    expect(listReviewComments('F:/Work/Repo')).toHaveLength(2)
    expect(listReviewComments('F:/Work/Other')).toEqual([])
    const existing = listReviewComments('F:/Work/Repo').find((item) => item.path === 'src/a.ts')!
    saveReviewComment({ ...existing, comment: '修订意见' })
    expect(listReviewComments('F:/Work/Repo').find((item) => item.path === 'src/a.ts')?.comment).toBe('修订意见')
  })

  it('创建、编辑、删除评论并广播同一工作区变更', () => {
    const events: string[] = []
    const listener = (event: Event) => events.push((event as CustomEvent<string>).detail)
    window.addEventListener('omp:review-comments-changed', listener)
    const created = createReviewComment({ workspace: 'F:/repo', path: 'a.ts', startLine: 3, endLine: 4, text: '+x', comment: '初稿' })
    const edited = saveReviewComment({ ...created, comment: '修订意见' })
    expect(edited.id).toBe(created.id)
    expect(listReviewComments('F:/repo')[0].comment).toBe('修订意见')
    expect(deleteReviewComment('F:/repo', created.id)).toBe(true)
    expect(listReviewComments('F:/repo')).toEqual([])
    expect(events).toEqual(['f:/repo', 'f:/repo', 'f:/repo'])
    window.removeEventListener('omp:review-comments-changed', listener)
  })

  it('损坏 JSON、非法条目与超限输入不污染存储', () => {
    localStorage.setItem(KEY, '{broken')
    expect(listReviewComments('F:/repo')).toEqual([])
    localStorage.setItem(KEY, JSON.stringify([{ id: 1 }, null, 'x']))
    expect(listReviewComments('F:/repo')).toEqual([])
    const created = createReviewComment({ workspace: 'F:/repo', path: 'a.ts', startLine: 1, endLine: 1, text: '+x', comment: 'x'.repeat(10001) })
    expect(created.comment).toHaveLength(10000)
  })

  it('超过条数上限时淘汰最旧评论', () => {
    for (let index = 0; index < 105; index += 1) {
      createReviewComment({ workspace: 'F:/repo', path: 'a.ts', startLine: index + 1, endLine: index + 1, text: '+x', comment: String(index) })
    }
    const comments = listReviewComments('F:/repo')
    expect(comments).toHaveLength(100)
    expect(comments[0].comment).toBe('5')
  })
})

describe('评论与差异对应', () => {
  it('行号命中新增、删除与上下文行', () => {
    const comment = createReviewComment({ workspace: 'F:/repo', path: 'src/a.ts', startLine: 1, endLine: 2, text: '-old\n+new', comment: '意见' })
    expect(reviewCommentMatchesLine(comment, { kind: 'del', oldNo: 1, newNo: null })).toBe(true)
    expect(reviewCommentMatchesLine(comment, { kind: 'add', oldNo: null, newNo: 1 })).toBe(true)
    expect(reviewCommentMatchesLine(comment, { kind: 'ctx', oldNo: 2, newNo: 2 })).toBe(true)
    expect(reviewCommentMatchesLine(comment, { kind: 'ctx', oldNo: 3, newNo: 3 })).toBe(false)
  })

  it('diff 以指纹持久化，重读后仍能正确判断过期', () => {
    const comment = createReviewComment({ workspace: 'F:/repo', path: 'src/a.ts', startLine: 1, endLine: 1, text: '+new', comment: '意见', diffText: DIFF.patch })
    const persisted = listReviewComments('F:/repo')[0]
    expect(persisted.diffText).toHaveLength(16)
    expect(persisted.diffText).toBe(comment.diffText)
    expect(updateReviewCommentsStale('F:/repo', DIFF)[0].stale).toBe(false)
    expect(updateReviewCommentsStale('F:/repo', { ...DIFF, patch: DIFF.patch.replace('+new', '+changed') })[0].stale).toBe(true)
    const write = vi.spyOn(Storage.prototype, 'setItem')
    updateReviewCommentsStale('F:/repo', { ...DIFF, patch: DIFF.patch.replace('+new', '+changed') })
    expect(write).not.toHaveBeenCalled()
    write.mockRestore()
  })

  it('文件或原文变化后标记可能过期，不删除评论', () => {
    const comment = createReviewComment({ workspace: 'F:/repo', path: 'src/a.ts', startLine: 1, endLine: 1, text: '+new', comment: '意见', diffText: DIFF.patch })
    expect(updateReviewCommentsStale('F:/repo', DIFF).find((item) => item.id === comment.id)?.stale).toBe(false)
    const changed = { ...DIFF, patch: DIFF.patch.replace('+new', '+changed') }
    expect(updateReviewCommentsStale('F:/repo', changed).find((item) => item.id === comment.id)?.stale).toBe(true)
    expect(listReviewComments('F:/repo')).toHaveLength(1)
    const unrelatedDiff = { ...DIFF, path: 'other.ts', patch: DIFF.patch.replaceAll('src/a.ts', 'other.ts').replace('+new', '+other') }
    const unrelated = createReviewComment({ workspace: 'F:/repo', path: 'other.ts', startLine: 1, endLine: 1, text: '+other', comment: '保留', diffText: unrelatedDiff.patch })
    updateReviewCommentsStale('F:/repo', unrelatedDiff)
    expect(listReviewComments('F:/repo').find((item) => item.id === comment.id)?.stale).toBe(true)
    expect(listReviewComments('F:/repo').find((item) => item.id === unrelated.id)?.stale).toBe(false)
  })

  it('同一文件 staged 与 unstaged 评论的过期状态互不串扰', () => {
    const stagedDiff = { ...DIFF, patch: DIFF.patch.replace('+new', '+staged') }
    const staged = createReviewComment({
      workspace: 'F:/repo', path: 'src/a.ts', section: 'staged',
      startLine: 1, endLine: 1, text: '+staged', comment: '暂存区意见', diffText: stagedDiff.patch,
    })
    const unstaged = createReviewComment({
      workspace: 'F:/repo', path: 'src/a.ts', section: 'unstaged',
      startLine: 1, endLine: 1, text: '+new', comment: '工作区意见', diffText: DIFF.patch,
    })

    const changedStaged = { ...stagedDiff, patch: stagedDiff.patch.replace('+staged', '+changed') }
    updateReviewCommentsStale('F:/repo', changedStaged, 'staged')
    const comments = listReviewComments('F:/repo')
    expect(comments.find((item) => item.id === staged.id)?.stale).toBe(true)
    expect(comments.find((item) => item.id === unstaged.id)?.stale).toBe(false)
  })
})
