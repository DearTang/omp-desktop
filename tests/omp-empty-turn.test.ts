/**
 * 空回合兜底：
 * - 判定：本回合 assistant 只有 thinking、无正文、无工具调用、非失败/中断才算空；
 * - 行为：第一次空回合自动发「继续」，连续第二次停手并提示（上限 1 次）；
 * - 清零：任何有正文/工具的回合都重置计数。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import type { Mock } from 'vitest'
import { createTranscriptState, type ChatMessage } from '@/services/omp/transcript'
import { attachEmptyTurnResume, detectEmptyTurn, EMPTY_TURN_RESUME_LIMIT } from '@/services/omp/empty-turn'
import { logWarn } from '@/services/logger'

vi.mock('@/services/logger', () => ({ logWarn: vi.fn() }))
import { useOmpSettingsStore } from '@/stores/modules/omp-settings'
import type { OmpSession } from '@/services/omp/rpc-client'

function message(partial: Partial<ChatMessage> & { role: ChatMessage['role'] }): ChatMessage {
  return {
    id: Math.random().toString(36).slice(2),
    text: '',
    thinking: '',
    tools: [],
    streaming: false,
    ...partial,
  }
}

function fakeSession(): OmpSession & { prompt: Mock<(...args: unknown[]) => Promise<void>> } {
  // prompt 成功时 transcript 也会多一条 user 消息——连续空回合的判定依赖它。
  const state = createTranscriptState()
  const prompt = vi.fn(async (text: string) => {
    state.messages.push(message({ role: 'user', text }))
  })
  return {
    isDisposed: false,
    state,
    prompt,
  } as unknown as OmpSession & { prompt: Mock<(...args: unknown[]) => Promise<void>> }
}

/** 模拟一轮：用户消息 + 若干 assistant 消息 + 回合收尾 */
function turn(session: OmpSession, assistant: Partial<ChatMessage>[]): void {
  session.state.messages.push(message({ role: 'user', text: '检查差异' }))
  quietTurn(session, assistant)
}

/** 不追加用户消息：用于「自动催促发出的继续」之后的那一轮。 */
function quietTurn(session: OmpSession, assistant: Partial<ChatMessage>[]): void {
  for (const item of assistant) session.state.messages.push(message({ role: 'assistant', ...item }))
  session.onTurnEnd?.(false, true)
}

function systemTexts(session: OmpSession): string[] {
  return session.state.messages.filter((item) => item.role === 'system').map((item) => item.text)
}

describe('空回合判定', () => {
  const cases: Array<[string, Partial<ChatMessage>[], boolean]> = [
    ['只有思考 → 空', [{ thinking: '继续调研', stopReason: 'stop' }], true],
    ['有正文 → 非空', [{ thinking: '想', text: '结论', stopReason: 'stop' }], false],
    ['有工具调用 → 非空', [{ thinking: '想', tools: [{ id: 't', name: 'bash' } as never], stopReason: 'stop' }], false],
    ['没有思考也没有正文 → 非空（无事可催）', [{ stopReason: 'stop' }], false],
    ['以 error 收尾 → 非空（交给错误重试）', [{ thinking: '想', stopReason: 'error' }], false],
    ['用户打断 → 非空', [{ thinking: '想', stopReason: 'stop', interrupted: true }], false],
  ]

  for (const [name, assistant, expected] of cases) {
    it(name, () => {
      const session = fakeSession()
      session.state.messages.push(message({ role: 'user', text: '问题' }))
      for (const item of assistant) session.state.messages.push(message({ role: 'assistant', ...item }))
      expect(detectEmptyTurn(session.state.messages).empty).toBe(expected)
    })
  }

  it('没有用户消息时不判定为空回合', () => {
    const session = fakeSession()
    session.state.messages.push(message({ role: 'assistant', thinking: '想', stopReason: 'stop' }))
    expect(detectEmptyTurn(session.state.messages).empty).toBe(false)
  })
})

describe('空回合自动催促', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  it('第一次空回合发一条「继续」', async () => {
    const session = fakeSession()
    attachEmptyTurnResume(session)
    turn(session, [{ thinking: '想', stopReason: 'stop' }])
    await Promise.resolve()
    expect(session.prompt).toHaveBeenCalledTimes(1)
    expect(session.prompt.mock.calls[0][0]).toBeTruthy()
    expect(systemTexts(session).some((text) => text.includes(String(EMPTY_TURN_RESUME_LIMIT)))).toBe(true)
  })

  it('同一回合重复收尾只处理一次', () => {
    const session = fakeSession()
    attachEmptyTurnResume(session)
    turn(session, [{ thinking: '想', stopReason: 'stop' }])
    session.onTurnEnd?.(false, true)
    expect(session.prompt).toHaveBeenCalledTimes(1)
  })

  it('催促后仍然只有思考：停手并提示，不再发消息', () => {
    const session = fakeSession()
    attachEmptyTurnResume(session)
    turn(session, [{ thinking: '想', stopReason: 'stop' }])
    quietTurn(session, [{ thinking: '还是想', stopReason: 'stop' }])
    expect(session.prompt).toHaveBeenCalledTimes(1)
    expect(systemTexts(session).some((text) => text.includes('停止'))).toBe(true)
  })

  it('自动催促链与时间无关：隔了很久也只催一次', () => {
    vi.useFakeTimers()
    try {
      const session = fakeSession()
      attachEmptyTurnResume(session)
      turn(session, [{ thinking: '想', stopReason: 'stop' }])
      vi.advanceTimersByTime(5 * 60_000)
      quietTurn(session, [{ thinking: '还是想', stopReason: 'stop' }])
      expect(session.prompt).toHaveBeenCalledTimes(1)
      expect(systemTexts(session).some((text) => text.includes('停止'))).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it('有正文的回合清零计数，之后还能再催一次', () => {
    const session = fakeSession()
    attachEmptyTurnResume(session)
    turn(session, [{ thinking: '想', stopReason: 'stop' }])
    turn(session, [{ thinking: '想', text: '完成', stopReason: 'stop' }])
    turn(session, [{ thinking: '想', stopReason: 'stop' }])
    expect(session.prompt).toHaveBeenCalledTimes(2)
  })

  it('关掉开关后不催促', () => {
    setActivePinia(createPinia())
    useOmpSettingsStore().emptyTurnResumeEnabled = false
    const session = fakeSession()
    attachEmptyTurnResume(session)
    turn(session, [{ thinking: '想', stopReason: 'stop' }])
    expect(session.prompt).not.toHaveBeenCalled()
  })

  it('失败回合不催（交给错误码自动重试）', () => {
    const session = fakeSession()
    attachEmptyTurnResume(session)
    session.state.messages.push(message({ role: 'user', text: '问题' }))
    session.state.messages.push(message({ role: 'assistant', thinking: '想', stopReason: 'error' }))
    session.onTurnEnd?.(true, true)
    expect(session.prompt).not.toHaveBeenCalled()
  })

  it('催促发送失败不写成功提示，只记录原因', async () => {
    setActivePinia(createPinia())
    const session = fakeSession()
    session.prompt.mockRejectedValueOnce(new Error('write failed'))
    attachEmptyTurnResume(session)
    turn(session, [{ thinking: '想', stopReason: 'stop' }])
    await vi.waitFor(() => {
      expect(logWarn).toHaveBeenCalledWith('session', '空回合自动催促发送失败', { message: 'write failed' })
    })
    expect(systemTexts(session).some((text) => text.includes('已自动发送'))).toBe(false)
  })
})
