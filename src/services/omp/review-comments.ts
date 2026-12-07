import type { GitDiffResult } from '@/api/omp/types'
import type { DiffLine } from './diff-lines'

export interface ReviewComment {
  id: string
  workspace: string
  path: string
  /** git status 分组（staged / unstaged / untracked / conflicted / branch）。 */
  section: string
  startLine: number
  endLine: number
  text: string
  comment: string
  createdAt: number
  updatedAt: number
  /** 创建评论时的 diff 指纹；只用于识别文件变化。 */
  diffText?: string
  /** 当前 diff 的对应行或原文已变化；保留意见，不自动删除。 */
  stale?: boolean
}

export interface ReviewCommentInput {
  workspace: string
  path: string
  section?: string
  startLine: number
  endLine: number
  text: string
  comment: string
  /** 可选完整 diff 基线；UI 创建评论时传入。 */
  diffText?: string
}

const STORAGE_KEY = 'omp.review-comments.v1'
export const REVIEW_COMMENTS_CHANGED_EVENT = 'omp:review-comments-changed'
const MAX_COMMENTS = 100
const MAX_TEXT = 10_000
const MAX_PATH = 4_096
let fallbackSequence = 0

export function normalizeWorkspaceKey(workspace: string): string {
  return workspace.trim().replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
}

/** 双 32 位 FNV-1a：只用于识别 diff 是否变化，不承担安全校验。 */
export function diffFingerprint(text: string): string {
  let first = 0x811c9dc5
  let second = 0x9e3779b9
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index)
    first = Math.imul(first ^ code, 0x01000193)
    second = Math.imul(second ^ code, 0x85ebca6b)
  }
  return `${(first >>> 0).toString(16).padStart(8, '0')}${(second >>> 0).toString(16).padStart(8, '0')}`
}

function normalizeReviewInput(
  input: ReviewCommentInput,
  preserveFingerprint = false,
): ReviewCommentInput & { section: string } {
  const start = Number.isFinite(input.startLine) ? Math.max(1, Math.trunc(input.startLine)) : 1
  const end = Number.isFinite(input.endLine) ? Math.max(1, Math.trunc(input.endLine)) : 1
  return {
    workspace: input.workspace.trim(),
    path: input.path.trim().slice(0, MAX_PATH),
    section: (input.section ?? 'unstaged').trim().slice(0, 32) || 'unstaged',
    startLine: Math.min(start, end),
    endLine: Math.max(start, end),
    text: input.text.slice(0, MAX_TEXT),
    comment: input.comment.trim().slice(0, MAX_TEXT),
    ...(input.diffText === undefined ? {} : { diffText: preserveFingerprint ? input.diffText.slice(0, 16) : diffFingerprint(input.diffText) }),
  }
}

function parseComments(raw: string | null): ReviewComment[] {
  if (!raw) return []
  try {
    const value: unknown = JSON.parse(raw)
    if (!Array.isArray(value)) return []
    return value.flatMap((item): ReviewComment[] => {
      if (!item || typeof item !== 'object') return []
      const value = item as Record<string, unknown>
      if (
        typeof value.id !== 'string' || !value.id
        || typeof value.workspace !== 'string'
        || typeof value.path !== 'string' || !value.path
        || typeof value.startLine !== 'number' || !Number.isFinite(value.startLine)
        || typeof value.endLine !== 'number' || !Number.isFinite(value.endLine)
        || typeof value.text !== 'string'
        || typeof value.comment !== 'string' || !value.comment.trim()
        || typeof value.createdAt !== 'number' || !Number.isFinite(value.createdAt)
        || typeof value.updatedAt !== 'number' || !Number.isFinite(value.updatedAt)
      ) return []
      const input = normalizeReviewInput({
        workspace: value.workspace,
        path: value.path,
        section: typeof value.section === 'string' ? value.section : undefined,
        startLine: value.startLine,
        endLine: value.endLine,
        text: value.text,
        comment: value.comment,
        diffText: typeof value.diffText === 'string' ? value.diffText : undefined,
      }, true)
      return [{
        id: value.id,
        ...input,
        createdAt: value.createdAt,
        updatedAt: value.updatedAt,
        stale: value.stale === true,
      }]
    })
  } catch {
    return []
  }
}

function readComments(): ReviewComment[] {
  try {
    return parseComments(localStorage.getItem(STORAGE_KEY))
  } catch {
    return []
  }
}

function writeComments(comments: ReviewComment[], workspace: string): void {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(comments))
  window.dispatchEvent(new CustomEvent<string>(REVIEW_COMMENTS_CHANGED_EVENT, {
    detail: normalizeWorkspaceKey(workspace),
  }))
}

function workspaceComments(comments: ReviewComment[], workspace: string): ReviewComment[] {
  const key = normalizeWorkspaceKey(workspace)
  return comments.filter((comment) => normalizeWorkspaceKey(comment.workspace) === key)
}

export function listReviewComments(workspace: string): ReviewComment[] {
  return workspaceComments(readComments(), workspace).sort((a, b) => a.createdAt - b.createdAt)
}

export function createReviewComment(input: ReviewCommentInput): ReviewComment {
  const normalized = normalizeReviewInput(input)
  const comments = readComments()
  const now = Date.now()
  const comment: ReviewComment = {
    id: globalThis.crypto?.randomUUID?.() ?? `review-${now}-${++fallbackSequence}`,
    ...normalized,
    createdAt: now,
    updatedAt: now,
    stale: false,
  }
  const others = comments.filter((item) => normalizeWorkspaceKey(item.workspace) !== normalizeWorkspaceKey(normalized.workspace))
  const sameWorkspace = workspaceComments(comments, normalized.workspace)
  const bounded = [...others, ...sameWorkspace.slice(-(MAX_COMMENTS - 1)), comment].slice(-(MAX_COMMENTS * 2))
  writeComments(bounded, normalized.workspace)
  return comment
}

export function saveReviewComment(input: ReviewComment): ReviewComment {
  // `diffText` 在 ReviewComment 里存的是指纹，不是原文；保存时原样保留，
  // 不能再对它跑一次哈希。只有显式换了基线才由调用方传入新指纹。
  const normalized = normalizeReviewInput(input, true)
  const comments = readComments()
  const index = comments.findIndex((comment) => comment.id === input.id
    && normalizeWorkspaceKey(comment.workspace) === normalizeWorkspaceKey(normalized.workspace))
  if (index < 0) throw new Error('评论不存在或已被删除')
  const previous = comments[index]!
  const updated: ReviewComment = {
    ...previous,
    ...normalized,
    updatedAt: Date.now(),
    stale: previous.stale,
  }
  comments[index] = updated
  writeComments(comments, normalized.workspace)
  return updated
}

export function deleteReviewComment(workspace: string, id: string): boolean {
  const comments = readComments()
  const key = normalizeWorkspaceKey(workspace)
  const next = comments.filter((comment) => !(comment.id === id && normalizeWorkspaceKey(comment.workspace) === key))
  if (next.length === comments.length) return false
  writeComments(next, workspace)
  return true
}

export function reviewCommentMatchesLine(
  comment: Pick<ReviewComment, 'startLine' | 'endLine'>,
  line: Pick<DiffLine, 'kind' | 'oldNo' | 'newNo'>,
): boolean {
  const numbers = line.kind === 'del' ? [line.oldNo] : [line.oldNo, line.newNo]
  return numbers.some((value) => typeof value === 'number' && value >= comment.startLine && value <= comment.endLine)
}

/** diff 刷新后重新对应原文与文件；找不到对应文件时只标记过期。 */
export function updateReviewCommentsStale(
  workspace: string,
  diff: GitDiffResult | null,
  section = 'unstaged',
): ReviewComment[] {
  const sectionKey = section.trim() || 'unstaged'
  const comments = listReviewComments(workspace)
  if (!comments.length) return comments
  const patch = diff?.availability === 'patch' ? diff.patch : ''
  const fingerprint = diffFingerprint(patch)
  const belongs = (comment: ReviewComment): boolean =>
    comment.path === diff?.path && comment.section === sectionKey
  const relevant = comments.filter(belongs)
  const changed = relevant.some((comment) =>
    (comment.diffText !== undefined ? comment.diffText !== fingerprint : !patch.includes(comment.text)))
  if (!changed) return comments.map((comment) => belongs(comment) ? { ...comment, stale: false } : comment)
  const all = readComments()
  const key = normalizeWorkspaceKey(workspace)
  const next = all.map((comment) => normalizeWorkspaceKey(comment.workspace) === key && belongs(comment)
    ? { ...comment, stale: comment.diffText !== undefined ? comment.diffText !== fingerprint : !patch.includes(comment.text) }
    : comment)
  try {
    writeComments(next, workspace)
  } catch {
    // 存储满/不可写时仍让当前 diff 显示正确状态，不阻断 Git 面板。
  }
  return workspaceComments(next, workspace).sort((a, b) => a.createdAt - b.createdAt)
}
