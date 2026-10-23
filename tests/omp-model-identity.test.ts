/**
 * 复现「模型标签在 provider/id 与裸 id 之间闪烁」：
 * get_state 回 {id, provider} → status.model = 'wu-gateway/glm-5.3-flash'；
 * message_* 帧的 message.model 只有 {id}（无 provider）→ status.model 被打回裸 id。
 * 两个来源交替到达，选择器显示名就跟着在两个值之间跳。
 */
import { describe, expect, it } from 'vitest'
import { applyFrame, applySnapshot, createTranscriptState } from '@/services/omp/transcript'

function frame(type: string, extra: Record<string, unknown> = {}) {
  return { type, ...extra } as never
}

describe('模型标识稳定性', () => {
  it('message_* 帧的裸 id 不应把 get_state 的 provider/id 覆盖掉', () => {
    const state = createTranscriptState()

    // get_state：带 provider 的权威值
    applySnapshot(state, { model: { id: 'glm-5.3-flash', provider: 'wu-gateway' } })
    expect(state.status.model).toBe('wu-gateway/glm-5.3-flash')

    // 随后到达的 assistant 消息帧只带裸 id（无 provider）
    applyFrame(state, frame('message_update', {
      message: { role: 'assistant', content: [{ type: 'text', text: '收到' }], model: { id: 'glm-5.3-flash' } },
    }))

    // 不应降级成裸 id —— 否则选择器显示名会在两个值之间闪烁
    expect(state.status.model).toBe('wu-gateway/glm-5.3-flash')
  })

  it('先收到裸 id、再收到 provider/id 时应升级（信息更全）', () => {
    const state = createTranscriptState()

    applyFrame(state, frame('message_update', {
      message: { role: 'assistant', content: [{ type: 'text', text: 'hi' }], model: { id: 'glm-5.3-flash' } },
    }))
    expect(state.status.model).toBe('glm-5.3-flash')

    applySnapshot(state, { model: { id: 'glm-5.3-flash', provider: 'wu-gateway' } })
    expect(state.status.model).toBe('wu-gateway/glm-5.3-flash')
  })

  it('换成另一个模型时裸 id 仍要生效（不能一律忽略）', () => {
    const state = createTranscriptState()

    applySnapshot(state, { model: { id: 'glm-5.3-flash', provider: 'wu-gateway' } })
    expect(state.status.model).toBe('wu-gateway/glm-5.3-flash')

    // 切到别的模型：裸 id 与当前不同 → 必须采纳
    applyFrame(state, frame('model_changed', { model: { id: 'gpt-5.3' } }))
    expect(state.status.model).toBe('gpt-5.3')
  })

  it('反复交替到达同一模型时值保持稳定', () => {
    const state = createTranscriptState()
    applySnapshot(state, { model: { id: 'glm-5.3-flash', provider: 'wu-gateway' } })

    const seen = new Set<string>()
    for (let i = 0; i < 6; i += 1) {
      applyFrame(state, frame('message_update', {
        message: { role: 'assistant', content: [{ type: 'text', text: `t${i}` }], model: { id: 'glm-5.3-flash' } },
      }))
      seen.add(state.status.model)
      applySnapshot(state, { model: { id: 'glm-5.3-flash', provider: 'wu-gateway' } })
      seen.add(state.status.model)
    }
    expect([...seen]).toEqual(['wu-gateway/glm-5.3-flash'])
  })

  // 会话内切模型后旧回合仍在跑：消息帧带的是旧模型标识，绝不能把它写回 status，
  // 否则输入栏在新模型与旧模型之间反复跳（get_state 随后又修回新模型）
  it('会话内切模型后旧回合消息帧不把 status 打回旧模型', () => {
    const state = createTranscriptState()

    applySnapshot(state, { model: { id: 'glm-5.3-flash', provider: 'wu-gateway' } })
    expect(state.status.model).toBe('wu-gateway/glm-5.3-flash')

    // 切到新模型：model_changed + get_state
    applyFrame(state, { type: 'model_changed' })
    applySnapshot(state, { model: { id: 'glm-5.2', provider: 'wu-gateway' } })
    expect(state.status.model).toBe('wu-gateway/glm-5.2')

    // 旧回合仍在流式，消息帧带旧模型（裸 id）
    applyFrame(state, frame('message_update', {
      message: { role: 'assistant', content: [{ type: 'text', text: '旧回合还在吐' }], model: { id: 'glm-5.3-flash' } },
    }))
    expect(state.status.model).toBe('wu-gateway/glm-5.2')

    // 新回合消息帧带新模型（裸 id）：同样不覆盖，值保持稳定
    applyFrame(state, frame('message_update', {
      message: { role: 'assistant', content: [{ type: 'text', text: '新回合' }], model: { id: 'glm-5.2' } },
    }))
    expect(state.status.model).toBe('wu-gateway/glm-5.2')
  })

  // 冷启动：首个 get_state 未到时消息帧要能播种，否则那几秒选择器显示空占位
  it('status.model 为空时消息帧仍播种（冷启动首帧）', () => {
    const state = createTranscriptState()
    expect(state.status.model).toBe('')

    applyFrame(state, frame('message_update', {
      message: { role: 'assistant', content: [{ type: 'text', text: 'hi' }], model: { id: 'glm-5.3-flash', provider: 'wu-gateway' } },
    }))
    expect(state.status.model).toBe('wu-gateway/glm-5.3-flash')
  })
})
