/**
 * 已知失败原因的可读说明（explainError）。
 *
 * 实锤来源：会话 01a13e70 在引擎压缩后每轮 404
 * `No endpoints found that support image input`——引擎把 22.9 万字符的旧历史
 * 压成字符网格图片塞回上下文，而当前模型 `inclusionai/ling-3.1-flash` 是纯文本的。
 * 原文既没说是谁的问题也没给出下一步，用户无从判断该做什么。
 *
 * 覆盖：分类边界（顺序敏感：图片那条在 OpenRouter 上也带 404，必须先判能力）
 * 与「不猜未知错误」——未命中一律返回 null，调用方透传原文。
 */
import { describe, expect, it } from 'vitest'
import { explainError } from '@/services/omp/error-explain'

describe('explainError', () => {
  it('图片输入不支持：即使报文带 404 也优先归到能力问题（换模型才有用，重试无效）', () => {
    const hint = explainError('404 No endpoints found that support image input', 404)
    expect(hint?.key).toBe('omp.errImageInputUnsupported')
  })

  it('同一报文的变体形态（OpenRouter 措辞差异）也命中', () => {
    expect(explainError('model does not support image input', 400)?.key).toBe('omp.errImageInputUnsupported')
    expect(explainError('No endpoint that supports image input', 404)?.key).toBe('omp.errImageInputUnsupported')
  })

  it('配额 / 限流 / 凭据 / 上下文溢出 / 服务不可用各自归类', () => {
    expect(explainError('You exceeded your current quota', 429)?.key).toBe('omp.errQuotaExhausted')
    expect(explainError('insufficient credit', 402)?.key).toBe('omp.errQuotaExhausted')
    expect(explainError('Rate limit reached, slow down', 429)?.key).toBe('omp.errRateLimited')
    expect(explainError('Invalid API key provided', 401)?.key).toBe('omp.errCredential')
    expect(explainError('model is forbidden for this account', 403)?.key).toBe('omp.errCredential')
    expect(explainError('maximum context length is 128000 tokens', 400)?.key).toBe('omp.errContextOverflow')
    expect(explainError('upstream returned 503', 503)?.key).toBe('omp.errServiceUnavailable')
  })

  it('5xx 一律按服务不可用兜底（哪怕报文本身没提服务）', () => {
    expect(explainError('something odd happened', 502)?.key).toBe('omp.errServiceUnavailable')
  })

  it('未识别的错误返回 null —— 不猜，调用方透传原文', () => {
    expect(explainError('stream ended unexpectedly', 0)).toBeNull()
    expect(explainError('tool call rejected by policy', 400)).toBeNull()
    expect(explainError('', 404)).toBeNull()
    expect(explainError('   ', 500)).toBeNull()
  })

  it('配额优先于限流（同为 429，结论不同：等重置 vs 等片刻）', () => {
    expect(explainError('429 rate limit exceeded, quota will reset at 15:00', 429)?.key).toBe('omp.errQuotaExhausted')
  })
})