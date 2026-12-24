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
import { reactive, toRaw } from 'vue'

import {
  applyFrame,
  createTranscriptState,
  enforceTextBudget,
  MAX_HISTORY_TURNS,
  mergeHistoryPage,
  transcriptTextChars,
  trimOldestTurns,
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

  it('单轮就超预算时就地瘦身，保留提问与最后结论', () => {
    const state = createTranscriptState()
    state.messages = [message('u1', 'user', 9 * MB), message('a1', 'assistant', 9 * MB)]

    expect(enforceTextBudget(state)).toBe(0)
    expect(state.messages).toHaveLength(2)
    expect(transcriptTextChars(state)).toBeLessThanOrEqual(8 * MB)
    expect(state.messages[0].text.length).toBeGreaterThan(0)
    expect(state.messages[1].text.length).toBeGreaterThan(0)
    expect(state.messages[1].text).toContain('已截断')
  })

  it('单轮超预算时最后一条助手消息的思考与工具输出也会清理', () => {
    const state = createTranscriptState()
    const assistant = message('a1', 'assistant', 1024)
    assistant.text = '最终结论'
    assistant.thinking = 't'.repeat(9 * MB)
    assistant.tools.push({
      id: 't1',
      name: 'bash',
      argsText: '',
      output: 'o'.repeat(9 * MB),
      status: 'success',
      images: [],
    })
    state.messages = [message('u1', 'user', 1024), assistant]

    expect(enforceTextBudget(state)).toBe(0)
    expect(state.messages[1].thinking).toBe('')
    expect(state.messages[1].tools[0].output).toBe('')
    expect(state.messages[1].text).toBe('最终结论')
    expect(transcriptTextChars(state)).toBeLessThanOrEqual(8 * MB)
  })

  it('单轮超预算时用户图片被清理但提问正文保留', () => {
    const state = createTranscriptState()
    const user = message('u1', 'user', 1024)
    user.text = '用户提问'
    user.images = [{ mimeType: 'image/png', data: 'i'.repeat(9 * MB) }]
    state.messages = [user, message('a1', 'assistant', 1024)]

    expect(transcriptTextChars(state)).toBeGreaterThan(8 * MB)
    expect(enforceTextBudget(state)).toBe(0)
    expect(state.messages[0].text).toBe('用户提问')
    expect(state.messages[0].images).toEqual([])
    expect(transcriptTextChars(state)).toBeLessThanOrEqual(8 * MB)
  })

  it('裁掉旧轮后最后一轮仍超预算时也会就地瘦身', () => {
    const state = createTranscriptState()
    state.messages = [
      message('u1', 'user', 5 * MB),
      message('a1', 'assistant', 5 * MB),
      message('u2', 'user', 1024),
      message('a2', 'assistant', 9 * MB),
    ]

    expect(enforceTextBudget(state)).toBe(2)
    expect(state.messages.map((item) => item.id)).toEqual(['u2', 'a2'])
    expect(state.messages[0].text).toHaveLength(1024)
    expect(transcriptTextChars(state)).toBeLessThanOrEqual(8 * MB)
  })

  it('实时帧路径也会触发裁剪', () => {
    const state = createTranscriptState()
    state.messages = twoTurns(5 * MB)

    applyFrame(state, { type: 'agent_end' } as RawFrame)

    expect(state.messages.map((item) => item.id)).toEqual(['u2', 'a2'])
    expect(state.historyTurns).toHaveLength(1)
  })

  it('工具图片载荷计入字符预算并触发整轮裁剪', () => {
    const state = createTranscriptState()
    state.messages = [
      message('u1', 'user', 1024),
      message('a1', 'assistant', 1024),
      message('u2', 'user', 1024),
      message('a2', 'assistant', 1024),
    ]
    state.messages[1].tools.push({
      id: 't1',
      name: 'read',
      argsText: '',
      output: '',
      status: 'success',
      images: [{ mimeType: 'image/png', data: 'i'.repeat(9 * MB) }],
    })

    expect(transcriptTextChars(state)).toBeGreaterThan(9 * MB)
    expect(enforceTextBudget(state)).toBe(2)
    expect(state.messages.map((item) => item.id)).toEqual(['u2', 'a2'])
  })

  it('流式更新分片不重复扫描旧消息，结束帧才执行全量预算', () => {
    const state = reactive(createTranscriptState())
    const initial = twoTurns(3 * MB)
    state.messages.push(...initial)
    applyFrame(state, { type: 'agent_end' } as RawFrame)
    // 下面把历史旧轮重新放回保留区，只观察流式分片是否再全量扫描它。
    const oldMessage = toRaw(initial[1])!
    let reads = 0
    Object.defineProperty(oldMessage, 'text', {
      configurable: true,
      get() {
        reads += 1
        return 'x'.repeat(5 * MB)
      },
    })
    // 把被裁掉的旧轮放回非当前轮，模拟裁剪后仍存活的历史消息。
    state.messages.unshift(toRaw(initial[0])!, oldMessage)

    for (let index = 0; index < 50; index += 1) {
      applyFrame(state, {
        type: 'message_update',
        message: { role: 'assistant' },
        assistantMessageEvent: { type: 'text_delta', delta: 'y' },
      } as RawFrame)
    }

    expect(reads).toBe(0)
    expect(state.messages).toHaveLength(5)
    applyFrame(state, { type: 'agent_end' } as RawFrame)
    expect(reads).toBeGreaterThan(0)
    expect(state.messages.length).toBeLessThan(5)
    expect(state.messages[0].role).toBe('user')
  })

  it.each([
    ['command_output', { text: '/local output' }],
    ['prompt_result', { status: 'error', error: { message: 'provider failed' } }],
    ['notice', { text: 'session notice' }],
    ['extension_error', { error: 'extension failed' }],
  ] as Array<[string, Record<string, unknown>]>)('%s 新增消息后立即触发预算裁剪', (type, payload) => {
    const state = createTranscriptState()
    state.messages = twoTurns(2 * MB)
    const previousHistory = state.historyTurns.length

    applyFrame(state, { type, ...payload } as RawFrame)

    expect(state.messages.map((item) => item.id)).not.toContain('a1')
    expect(state.historyTurns.length).toBeGreaterThan(previousHistory)
    expect(transcriptTextChars(state)).toBeLessThanOrEqual(8 * MB)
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

describe('历史骨架容量', () => {
  it('持续裁剪时只保留最近的骨架，消息保留窗口不受影响', () => {
    const state = createTranscriptState()
    for (let turn = 0; turn < MAX_HISTORY_TURNS + 20; turn += 1) {
      state.messages.push(message(`u-${turn}`, 'user', 1), message(`a-${turn}`, 'assistant', 1))
      trimOldestTurns(state, 2)
    }

    expect(state.historyTurns).toHaveLength(MAX_HISTORY_TURNS)
    expect(state.historyTurns[0].question).toBe('x')
    expect(state.messages.map((item) => item.id)).toEqual([
      `u-${MAX_HISTORY_TURNS + 19}`,
      `a-${MAX_HISTORY_TURNS + 19}`,
    ])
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
