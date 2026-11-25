/**
 * 会话文本的内存预算闸门（2026-11-25 主窗口 renderer V8 OOM 的修复）。
 *
 * 崩溃现场：EBWebView/Crashpad/reports/0db37411-…dmp 里写着
 * `v8_oom.cc:49 V8 javascript OOM (MarkCompactCollector: young object promotion failed)`，
 * V8 堆 2406MB（上限 4192MB）。单条上限（工具文本 256KB）管得住「一条」，
 * 管不住「一万条」——于是加了会话级字符预算：超预算裁掉最旧的整轮，
 * 裁掉的轮次折叠成骨架摘要（用户在「更早历史」里仍能看到）。
 */
import { describe, expect, it } from 'vitest'

import {
  applyFrame,
  createTranscriptState,
  enforceTextBudget,
  mergeHistoryPage,
  transcriptTextChars,
} from '@/services/omp/transcript'
import type { ChatMessage } from '@/services/omp/transcript'
import type { RawFrame } from '@/api/omp/types'

const MB = 1024 * 1024

function message(id: string, role: ChatMessage['role'], chars: number): ChatMessage {
  return { id, role, text: 'x'.repeat(chars), thinking: '', tools: [], images: [], streaming: false }
}

/** 两轮对话：每条正文 chars 字符 */
function twoTurns(chars: number): ChatMessage[] {
  return [
    message('u1', 'user', chars),
    message('a1', 'assistant', chars),
    message('u2', 'user', chars),
    message('a2', 'assistant', chars),
  ]
}

describe('会话文本预算闸门', () => {
  it('未超预算时不裁剪', () => {
    const state = createTranscriptState()
    state.messages = twoTurns(1024)
    expect(enforceTextBudget(state)).toBe(0)
    expect(state.messages).toHaveLength(4)
    expect(state.historyTurns).toHaveLength(0)
  })

  it('超预算时裁掉最旧的整轮，当前轮与骨架摘要都留着', () => {
    const state = createTranscriptState()
    state.messages = twoTurns(5 * MB)
    expect(transcriptTextChars(state)).toBeGreaterThan(8 * MB)

    const cut = enforceTextBudget(state)

    expect(cut).toBe(2)
    expect(state.messages.map((item) => item.id)).toEqual(['u2', 'a2'])
    expect(state.historyTurns).toHaveLength(1)
    expect(state.historyTurns[0].messageCount).toBe(2)
  })

  it('切在轮中间时整轮裁掉，不腰斩一轮（工具卡不悬空）', () => {
    const state = createTranscriptState()
    state.messages = [
      message('u1', 'user', 1024),
      message('a1', 'assistant', 8 * MB),
      message('u2', 'user', 1024),
      message('a2', 'assistant', 1024),
    ]

    const cut = enforceTextBudget(state)

    // a1 单独就撑爆预算：它所在的轮（u1 + a1）整轮被裁，保留区从 u2 起
    expect(cut).toBe(2)
    expect(state.messages.map((item) => item.id)).toEqual(['u2', 'a2'])
  })

  it('单轮就超预算时原样保留（不砍当前轮）', () => {
    const state = createTranscriptState()
    state.messages = [message('u1', 'user', 9 * MB), message('a1', 'assistant', 9 * MB)]

    expect(enforceTextBudget(state)).toBe(0)
    expect(state.messages).toHaveLength(2)
  })

  it('实时帧路径也会触发裁剪', () => {
    const state = createTranscriptState()
    state.messages = twoTurns(5 * MB)

    applyFrame(state, { type: 'agent_end' } as RawFrame)

    expect(state.messages.map((item) => item.id)).toEqual(['u2', 'a2'])
    expect(state.historyTurns).toHaveLength(1)
  })

  it('历史合并路径也会触发裁剪', () => {
    const state = createTranscriptState()
    // 单条正文上限 256KB：要让会话总量过预算，得有足够多条
    const rows: unknown[] = []
    for (let turn = 0; turn < 20; turn += 1) {
      rows.push({ id: `h${turn}u`, role: 'user', content: 'y'.repeat(300 * 1024) })
      rows.push({ id: `h${turn}a`, role: 'assistant', content: 'y'.repeat(300 * 1024) })
    }
    mergeHistoryPage(state, rows)

    expect(state.messages.length).toBeLessThan(40)
    expect(state.historyTurns.length).toBeGreaterThan(0)
  })
})

describe('单条文本与图片载荷上限', () => {
  it('超长的助手正文被裁成「头 + 标记 + 尾」', () => {
    const state = createTranscriptState()
    mergeHistoryPage(state, [{ id: 'm1', role: 'assistant', content: 'z'.repeat(300 * 1024) }])

    const text = state.messages[0].text
    expect(text.length).toBeLessThan(300 * 1024)
    expect(text).toContain('已截断')
    expect(text.endsWith('z')).toBe(true)
  })

  it('超限的图片载荷被丢弃（base64 截断后解不出图）', () => {
    const state = createTranscriptState()
    mergeHistoryPage(state, [
      {
        id: 'm1',
        role: 'assistant',
        content: [{ type: 'image', mimeType: 'image/png', data: 'q'.repeat(9 * MB) }],
      },
    ])

    expect(state.messages[0].images ?? []).toHaveLength(0)
  })
})
