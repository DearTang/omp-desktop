import { describe, expect, it } from 'vitest'
import { discardTranscriptCollapse, patchMessageCollapse, readMessageCollapse } from '@/services/omp/transcript-collapse'

describe('消息折叠状态缓存', () => {
  it('按会话与消息隔离，合并工具状态', () => {
    const key = 'test-session'
    discardTranscriptCollapse(key)
    patchMessageCollapse(key, 'a', { thinkingOpen: true, tools: { t1: { expanded: true, userToggled: true } } })
    patchMessageCollapse(key, 'a', { markdown: { collapsed: true, userToggled: true }, tools: { t2: { expanded: false, userToggled: true } } })
    expect(readMessageCollapse(key, 'a')).toEqual({
      thinkingOpen: true,
      markdown: { collapsed: true, userToggled: true },
      tools: {
        t1: { expanded: true, userToggled: true },
        t2: { expanded: false, userToggled: true },
      },
    })
    expect(readMessageCollapse(key, 'b')).toBeUndefined()
    expect(readMessageCollapse('other-session', 'a')).toBeUndefined()
    discardTranscriptCollapse(key)
    expect(readMessageCollapse(key, 'a')).toBeUndefined()
  })
})
