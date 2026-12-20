/**
 * 会话提醒的队列合并与呈现分流：
 * 1. 同会话同类只留一条（新覆盖旧）；
 * 2. 阻塞类排前，超上限先丢最旧的非阻塞条目；
 * 3. 分流目标按「窗口是否可见 / 是否当前会话」决定，窗口不可见时当前会话也走桌面窗。
 */
import { describe, expect, it } from 'vitest'
import {
  ALERT_THROTTLE_MS,
  NOTICE_MAX,
  isBlockingKind,
  mergeSessionNotices,
  noticeKey,
  noticePriority,
  noticeTarget,
  shouldAlertUnseen,
  type SessionNotice,
} from '@/services/omp/session-notice-model'

function makeNotice(
  overrides: Partial<SessionNotice> & Pick<SessionNotice, 'kind' | 'taskId'>,
): SessionNotice {
  return {
    id: `${overrides.kind}:${overrides.taskId}:${overrides.createdAt ?? 1}`,
    tabId: `tab-${overrides.taskId}`,
    title: overrides.taskId,
    detail: '',
    createdAt: 1,
    ...overrides,
  }
}

describe('session notice model', () => {
  it('merges same session + kind into one entry, newer replaces older', () => {
    const first = makeNotice({ kind: 'approval', taskId: 't1', createdAt: 10, detail: 'bash' })
    const second = makeNotice({ kind: 'approval', taskId: 't1', createdAt: 20, detail: 'edit' })
    const merged = mergeSessionNotices([first], second)
    expect(merged).toHaveLength(1)
    expect(merged[0].detail).toBe('edit')
    expect(noticeKey(merged[0])).toBe('t1:approval')
  })

  it('orders blocking kinds before failed before done, newest first inside a tier', () => {
    const list = [
      makeNotice({ kind: 'done', taskId: 'a', createdAt: 1 }),
      makeNotice({ kind: 'failed', taskId: 'b', createdAt: 2 }),
      makeNotice({ kind: 'approval', taskId: 'c', createdAt: 3 }),
      makeNotice({ kind: 'plan', taskId: 'd', createdAt: 4 }),
      makeNotice({ kind: 'choice', taskId: 'e', createdAt: 5 }),
      makeNotice({ kind: 'approval', taskId: 'f', createdAt: 6 }),
    ]
    const sorted = list.reduce<SessionNotice[]>((acc, next) => mergeSessionNotices(acc, next), [])
    expect(sorted.map((n) => `${n.kind}:${n.taskId}`)).toEqual([
      'approval:f',
      'choice:e',
      'plan:d',
      'approval:c',
      'failed:b',
      'done:a',
    ])
    expect(noticePriority('approval')).toBeLessThan(noticePriority('failed'))
    expect(noticePriority('failed')).toBeLessThan(noticePriority('done'))
    expect(isBlockingKind('plan')).toBe(true)
    expect(isBlockingKind('done')).toBe(false)
  })

  it('drops the oldest non-blocking entry when over capacity', () => {
    const base = Array.from({ length: NOTICE_MAX }, (_, index) =>
      makeNotice({ kind: 'done', taskId: `done-${index}`, createdAt: index + 1 }),
    )
    const merged = mergeSessionNotices(base, makeNotice({ kind: 'done', taskId: 'newest', createdAt: 999 }))
    expect(merged).toHaveLength(NOTICE_MAX)
    // 尾部是更早的 done（createdAt 最小）→ 被淘汰
    expect(merged.some((n) => n.taskId === 'done-0')).toBe(false)
    expect(merged[0].taskId).toBe('newest')
  })

  it('keeps blocking entries when full and only drops a blocking one if all are blocking', () => {
    const base = Array.from({ length: NOTICE_MAX }, (_, index) =>
      makeNotice({ kind: 'approval', taskId: `ap-${index}`, createdAt: index + 1 }),
    )
    const withDone = mergeSessionNotices(base, makeNotice({ kind: 'done', taskId: 'd1', createdAt: 500 }))
    expect(withDone).toHaveLength(NOTICE_MAX)
    expect(withDone.some((n) => n.taskId === 'd1')).toBe(false)
    expect(withDone.filter((n) => n.kind === 'approval')).toHaveLength(NOTICE_MAX)

    const allBlocking = mergeSessionNotices(
      base,
      makeNotice({ kind: 'choice', taskId: 'ch-new', createdAt: 500 }),
    )
    expect(allBlocking).toHaveLength(NOTICE_MAX)
    expect(allBlocking.some((n) => n.taskId === 'ap-0')).toBe(false)
  })

  it('routes desktop window only when desktop and not foreground', () => {
    expect(noticeTarget({ desktop: true, foreground: false, isCurrentSession: true })).toBe('desktop')
    expect(noticeTarget({ desktop: true, foreground: false, isCurrentSession: false })).toBe('desktop')
    expect(noticeTarget({ desktop: true, foreground: true, isCurrentSession: true })).toBe('none')
    expect(noticeTarget({ desktop: true, foreground: true, isCurrentSession: false })).toBe('notify')
    // 远程端没有桌面窗：当前会话由会话内 UI 接管，其余走应用内
    expect(noticeTarget({ desktop: false, foreground: false, isCurrentSession: true })).toBe('none')
    expect(noticeTarget({ desktop: false, foreground: false, isCurrentSession: false })).toBe('notify')
  })

  it('throttles unseen alerts per window', () => {
    const now = 20_000
    expect(shouldAlertUnseen(now, 0)).toBe(true)
    expect(shouldAlertUnseen(now, now - ALERT_THROTTLE_MS + 1)).toBe(false)
    expect(shouldAlertUnseen(now, now - ALERT_THROTTLE_MS)).toBe(true)
  })
})
