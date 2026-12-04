import { describe, expect, it } from 'vitest'
import { trimSubagentMessages } from '@/views/workbench/components/use-subagent-transcript'
import { subagentTranscriptToMessages, type ChatMessage } from '@/services/omp/transcript'

const MB = 1024 * 1024

function message(id: string, role: ChatMessage['role'], chars: number): ChatMessage {
  return { id, role, text: 'x'.repeat(chars), thinking: '', tools: [], streaming: role === 'assistant' }
}

describe('子智能体转录裁剪', () => {
  it('超过条数窗口时按轮裁最旧，保留最近完整轮', () => {
    const messages: ChatMessage[] = []
    for (let turn = 0; turn < 250; turn += 1) {
      messages.push(message(`u${turn}`, 'user', 1), message(`a${turn}`, 'assistant', 1))
    }

    const trimmed = trimSubagentMessages(messages, false)

    expect(trimmed).toHaveLength(400)
    expect(trimmed[0].role).toBe('user')
    expect(trimmed[0].id).toBe('u50')
    expect(trimmed.at(-1)?.id).toBe('a249')
  })

  it('长转录按字符预算裁旧轮，运行中的当前轮完整保留', () => {
    const messages = [
      message('u0', 'user', 1024),
      message('a0', 'assistant', 6 * MB),
      message('u1', 'user', 1024),
      message('a1', 'assistant', 6 * MB),
      message('u2', 'user', 1024),
      message('a2', 'assistant', 6 * MB),
    ]

    const running = trimSubagentMessages(messages, true)
    expect(running.map((item) => item.id)).toEqual(['u2', 'a2'])
    expect(running.at(-1)?.text).toHaveLength(6 * MB)

    const stopped = trimSubagentMessages(messages, false)
    expect(stopped.map((item) => item.id)).toEqual(['u2', 'a2'])
  })

  it('裁掉旧轮后下一页 toolResult 仍能归并到保留的最近工具卡', () => {
    const messages = [
      message('u0', 'user', 1),
      message('a0', 'assistant', 1),
      message('u1', 'user', 1),
      message('a1', 'assistant', 1),
      message('u2', 'user', 1),
      message('a2', 'assistant', 6 * MB),
    ]
    messages[1].tools.push({ id: 'call-old', name: 'read', argsText: '', output: '', status: 'running' })
    messages[3].tools.push({ id: 'call-recent', name: 'read', argsText: '', output: '', status: 'running' })
    messages[5].text = 'x'.repeat(9 * MB)

    const kept = trimSubagentMessages(messages, true)
    expect(kept.map((item) => item.id)).not.toContain('a0')
    const anchor = kept.find((item) => item.id === 'a1')!
    expect(anchor.text).toBe('')
    expect(anchor.tools[0]).toMatchObject({ id: 'call-recent', argsText: '', output: '' })

    const page = subagentTranscriptToMessages(
      [{ role: 'toolResult', toolCallId: 'call-recent', content: '后续页才到的工具结果' }],
      10,
      kept,
    )
    expect(anchor.tools[0].output).toBe('后续页才到的工具结果')
    expect(anchor.tools[0].status).toBe('success')
    expect(page).toEqual([])
  })

  it('running 当前轮自身超过字符预算时也不裁', () => {
    const messages = [
      message('u0', 'user', 1024),
      message('a0', 'assistant', 6 * MB),
      message('u1', 'user', 1024),
      message('a1', 'assistant', 9 * MB),
    ]

    expect(trimSubagentMessages(messages, true).map((item) => item.id)).toEqual(['u1', 'a1'])
  })
})
