import { describe, expect, it } from 'vitest'
import {
  buildPromptSuggestions,
  buildWorkflowSuggestions,
  normalizePromptForFingerprint,
  promptFingerprint,
} from '@/services/omp/flow-suggestions'

const DAY = 24 * 60 * 60 * 1000

describe('flow-suggestions', () => {
  it('归一化抹掉路径、数字与引号内容', () => {
    const a = normalizePromptForFingerprint('把 F:/tmp/deploy.mjs 分发到 3 台服务器，执行 "重启服务"')
    expect(a).not.toContain('tmp')
    expect(a).not.toContain('3')
    expect(a).toContain('分发到')
    expect(promptFingerprint(a)).toBe(a)
  })

  it('重复提问跨天达到阈值才成为候选', () => {
    const now = Date.now()
    const suggestions = buildPromptSuggestions([
      { text: '把脚本分发到多台服务器并执行', timestamp: now - 2 * DAY, sessionId: 's1' },
      { text: '把脚本分发到多台服务器并执行', timestamp: now - DAY, sessionId: 's2' },
      { text: '把脚本分发到多台服务器并执行', timestamp: now, sessionId: 's3' },
    ])
    expect(suggestions).toHaveLength(1)
    expect(suggestions[0].count).toBe(3)
    expect(suggestions[0].days).toBe(3)
  })

  it('同一天内重复三次不入选（还不够成为习惯）', () => {
    const now = Date.now()
    const suggestions = buildPromptSuggestions([
      { text: '把脚本分发到多台服务器并执行', timestamp: now - 1000, sessionId: 's1' },
      { text: '把脚本分发到多台服务器并执行', timestamp: now - 2000, sessionId: 's2' },
      { text: '把脚本分发到多台服务器并执行', timestamp: now - 3000, sessionId: 's3' },
    ])
    expect(suggestions).toHaveLength(0)
  })

  it('过短的问题不进候选', () => {
    const now = Date.now()
    const suggestions = buildPromptSuggestions([
      { text: '继续', timestamp: now - 2 * DAY, sessionId: 's1' },
      { text: '继续', timestamp: now - DAY, sessionId: 's2' },
      { text: '继续', timestamp: now, sessionId: 's3' },
    ])
    expect(suggestions).toHaveLength(0)
  })

  it('工作流手动运行三次成为候选', () => {
    const suggestions = buildWorkflowSuggestions([
      { workflowName: 'review-diff', updatedAt: '2026-11-01T00:00:00Z' },
      { workflowName: 'review-diff', updatedAt: '2026-11-02T00:00:00Z' },
      { workflowName: 'review-diff', updatedAt: '2026-11-03T00:00:00Z' },
      { workflowName: 'once', updatedAt: '2026-11-03T00:00:00Z' },
    ])
    expect(suggestions).toHaveLength(1)
    expect(suggestions[0].name).toBe('review-diff')
    expect(suggestions[0].count).toBe(3)
  })
})
