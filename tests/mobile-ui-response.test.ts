/**
 * 手机端上行 RPC 信封的形状。
 *
 * 钉的是一个**已经踩过的坑**：`extension_ui_response` 的帧 id 必须回显 UI
 * 请求的原 id（引擎靠它把应答绑回那次请求）。手机端 `request` 原本统一用
 * `{id, type, ...payload}` 生成信封 id，而应答的 `payload.id` 会把它覆盖掉——
 * 表现为应答带 `id: undefined` 出去，桌面端日志里清楚写着，omp 却认为它不属于
 * 任何请求，会话永远卡在「等待确认」。真机点一次审批能发现，但看不出是信封 id
 * 的问题，所以这里把两种形状都钉住。
 */
import { describe, expect, it } from 'vitest'
import { buildEnvelope, nextEnvelopeId } from '@/mobile/store'

describe('RPC 信封 id 的选取', () => {
  it('普通命令用新生成的信封 id', () => {
    const envelope = buildEnvelope('prompt', { message: '继续' }, 'm-abc-0')
    expect(envelope.id).toBe('m-abc-0')
    expect(envelope.type).toBe('prompt')
    expect(envelope.message).toBe('继续')
  })

  it('UI 应答回显 UI 请求的原 id（引擎靠它绑定应答）', () => {
    const envelope = buildEnvelope('extension_ui_response', { id: 'ui-approve-1', value: 'Approve' }, 'm-abc-1')
    expect(envelope.id).toBe('ui-approve-1')
    expect(envelope.value).toBe('Approve')
  })

  it('UI 应答的 id 只出现一次，不会被信封 id 覆盖回去', () => {
    const serialized = JSON.stringify(
      buildEnvelope('extension_ui_response', { id: 'ui-approve-1', confirmed: true }, 'm-abc-2'),
    )
    expect(serialized.match(/"id":/g)).toHaveLength(1)
    expect(serialized).toContain('"id":"ui-approve-1"')
  })

  it('UI 应答缺 id 时退回信封 id（不发 id=undefined 出去）', () => {
    // payload 里没有 id 是协议违规，但发 `id: undefined` 会被 JSON.stringify 丢掉，
    // 引擎侧同样收不到——这时至少还有个能关联的 id
    const envelope = buildEnvelope('extension_ui_response', { confirmed: true }, 'm-abc-3')
    expect(envelope.id).toBe('m-abc-3')
  })

  it('信封 id 前缀与序列号可辨来源', () => {
    expect(nextEnvelopeId(0, 1_790_600_000_000)).toMatch(/^m-[a-z0-9]+-0$/)
    expect(nextEnvelopeId(7, 1_790_600_000_000)).toMatch(/-7$/)
  })
})