import { describe, expect, it } from 'vitest'
import { applyFrame, condenseErrorDetail, createTranscriptState, extractErrorStatus } from '@/services/omp/transcript'
import type { RawFrame } from '@/api/omp/types'

function frame(type: string, payload: Record<string, unknown> = {}): RawFrame {
  return { type, ...payload }
}

/** 2026-10-03 智谱限流风暴的真实报文形状：整段 JSON 响应体 + 每次变化的 request_id / retry-after */
function quotaErrorMessage(requestId: string, retryAfterMs: number): string {
  return (
    `429 {"type":"error","error":{"type":"rate_limit_error","code":"1308","message":` +
    `"[1308][已达到 5 小时的使用上限。您的限额将在 2026-10-03 13:08:21 重置。][${requestId}]"},` +
    `"request_id":"${requestId}"} retry-after-ms=${retryAfterMs}`
  )
}

describe('condenseErrorDetail 失败报文瘦身', () => {
  it('JSON 报文取 error.message，剥掉每次变化的 request_id 与 retry-after 尾巴', () => {
    const out = condenseErrorDetail(quotaErrorMessage('2026100310294947813f16605447fe', 9510000))
    expect(out).toBe('[1308][已达到 5 小时的使用上限。您的限额将在 2026-10-03 13:08:21 重置。]')
    expect(out).not.toContain('request_id')
    expect(out).not.toContain('retry-after')
    expect(out).not.toContain('{"type"')
  })

  it('仅 request_id / retry-after 不同的两次失败产出完全相同文案（上层按文去重的前提）', () => {
    const first = condenseErrorDetail(quotaErrorMessage('2026100310294947813f16605447fe', 9510000))
    const second = condenseErrorDetail(quotaErrorMessage('20261003102952470993ecee254a8f', 9508000))
    expect(first).toBe(second)
  })

  it('顶层 message 字段兜底（无 error 包装的响应体）', () => {
    expect(condenseErrorDetail('503 {"message":"Service Unavailable"}')).toBe('Service Unavailable')
  })

  it('非 JSON 文本报错原样保留，尾部的中文括号段不误伤', () => {
    expect(condenseErrorDetail('429 Rate limit exceeded, retry later')).toBe('429 Rate limit exceeded, retry later')
    expect(condenseErrorDetail('402 [payment_required] 余额不足 [请联系管理员]')).toBe(
      '402 [payment_required] 余额不足 [请联系管理员]',
    )
  })

  it('损坏 / 截断的 JSON 原样返回；空串返回空串', () => {
    expect(condenseErrorDetail('429 {"error":{"message":"truncat')).toBe('429 {"error":{"message":"truncat')
    expect(condenseErrorDetail('   ')).toBe('')
  })
})

describe('失败回合落状态的报文口径', () => {
  it('message_end 以 error 收尾：lastError / 系统行均为瘦身后文案，且两次尝试文案一致', () => {
    const state = createTranscriptState()
    applyFrame(
      state,
      frame('message_end', {
        message: {
          id: 'a1',
          role: 'assistant',
          stopReason: 'error',
          errorStatus: 429,
          errorMessage: quotaErrorMessage('2026100310294947813f16605447fe', 9510000),
        },
      }),
    )
    expect(state.lastError).toBe('[1308][已达到 5 小时的使用上限。您的限额将在 2026-10-03 13:08:21 重置。]')
    expect(state.status.lastErrorText).toBe(state.lastError)
    expect(state.status.lastErrorStatus).toBe(429)
    const firstSystemLine = [...state.messages].reverse().find((message) => message.role === 'system')
    expect(firstSystemLine?.text).toContain('本轮失败（HTTP 429）')
    expect(firstSystemLine?.text).not.toContain('request_id')

    const retried = createTranscriptState()
    applyFrame(
      retried,
      frame('message_end', {
        message: {
          id: 'a2',
          role: 'assistant',
          stopReason: 'error',
          errorStatus: 429,
          errorMessage: quotaErrorMessage('20261003102952470993ecee254a8f', 9508000),
        },
      }),
    )
    expect(retried.lastError).toBe(state.lastError)
  })

  it('extractErrorStatus 的文本兜底不受瘦身影响（从原始报文识别状态码）', () => {
    expect(extractErrorStatus({ errorMessage: quotaErrorMessage('2026100310294947813f16605447fe', 9510000) })).toBe(429)
  })
})
