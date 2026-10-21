/**
 * 模型切换协议（omp v18 RPC 实测契约）：
 *
 * 1. `set_model` 要 **分开的 provider + modelId**。此前只发 `{ model }`，服务端两边
 *    都是 undefined → 恒定 `Model not found: undefined/undefined`，每次切换静默失败
 *    （界面表现就是用户反馈的「点了没反应、还是原来那个模型」）。
 * 2. `get_state.model` 是对象 `{id, provider, …}`，必须归一成 `provider/id`，否则同名
 *    模型跨供应商分不清，也让 set_model 缺 provider。
 */
import { describe, expect, it } from 'vitest'
import { setModelPayload } from '@/services/omp/rpc-client'
import { applyFrame, applyModels, applySnapshot, createTranscriptState } from '@/services/omp/transcript'

describe('setModelPayload：selector → omp set_model 载荷', () => {
  it('provider/id 拆成两个字段（不是单个 model 字段）', () => {
    expect(setModelPayload('wu-gateway/glm-5.2', [])).toEqual({ provider: 'wu-gateway', modelId: 'glm-5.2' })
  })

  it('裸 id 用可用模型清单反查归属供应商', () => {
    const available = [{ id: 'glm-5.2', provider: 'zhipu-coding-plan' }]
    expect(setModelPayload('glm-5.2', available)).toEqual({ provider: 'zhipu-coding-plan', modelId: 'glm-5.2' })
  })

  it('裸 id 且清单里查不到归属 → null（调用方报错，绝不静默发失败请求）', () => {
    expect(setModelPayload('unknown-model', [])).toBeNull()
    expect(setModelPayload('glm-5.2', [{ id: 'glm-5.2' }])).toBeNull()
  })

  it('空值 / 残缺 selector 一律拒绝', () => {
    expect(setModelPayload('', [{ id: 'a', provider: 'p' }])).toBeNull()
    expect(setModelPayload('   ', [])).toBeNull()
    // 只有供应商没有模型 id
    expect(setModelPayload('wu-gateway/', [])).toBeNull()
  })

  it('去掉首尾空白后再拆分', () => {
    expect(setModelPayload('  wu-gateway/glm-5.2  ', [])).toEqual({ provider: 'wu-gateway', modelId: 'glm-5.2' })
  })

  it('模型 id 自身含斜杠时只按第一个斜杠拆（provider 段不含斜杠）', () => {
    expect(setModelPayload('openrouter/z-ai/glm-5.2', [])).toEqual({ provider: 'openrouter', modelId: 'z-ai/glm-5.2' })
  })
})

describe('get_state / model_changed 的模型归一', () => {
  it('get_state.model 是对象时归一成 provider/id 选择器', () => {
    const state = createTranscriptState()
    // 实测 v18：data.model = { id, provider, name, api, contextWindow, … }
    applySnapshot(state, {
      model: { id: 'glm-5.2', provider: 'wu-gateway', name: 'glm-5.2' },
      thinkingLevel: 'high',
      isStreaming: false,
    })
    expect(state.status.model).toBe('wu-gateway/glm-5.2')
  })

  it('字符串形态（历史/降级帧）保持原样，不被拼成 /xxx', () => {
    const state = createTranscriptState()
    applySnapshot(state, { model: 'glm-5.3-flash', isStreaming: false })
    expect(state.status.model).toBe('glm-5.3-flash')
  })

  it('对象缺 provider 时退回裸 id（兼容旧帧与测试构造）', () => {
    const state = createTranscriptState()
    applySnapshot(state, { model: { id: 'glm-5.3' }, isStreaming: false })
    expect(state.status.model).toBe('glm-5.3')
  })

  it('已经带 provider 前缀的 id 不重复拼接', () => {
    const state = createTranscriptState()
    applySnapshot(state, { model: { id: 'wu-gateway/glm-5.2', provider: 'wu-gateway' }, isStreaming: false })
    expect(state.status.model).toBe('wu-gateway/glm-5.2')
  })

  it('model_changed 对象帧同样归一；无数据的推送不清空当前值', () => {
    const state = createTranscriptState()
    applyFrame(state, { type: 'model_changed', model: { id: 'glm-5.2', provider: 'wu-gateway' } })
    expect(state.status.model).toBe('wu-gateway/glm-5.2')

    // 实测 v18 的推送就是裸 {"type":"model_changed"}
    applyFrame(state, { type: 'model_changed' })
    expect(state.status.model).toBe('wu-gateway/glm-5.2')
  })

  it('assistant 消息自带的 model 也归一（流式期间的模型展示）', () => {
    const state = createTranscriptState()
    applyFrame(state, {
      type: 'message_update',
      message: { id: 'a1', role: 'assistant', model: { id: 'deepseek-v4.1-flash', provider: 'wu-gateway' } },
      assistantMessageEvent: { type: 'text_delta', delta: 'hi' },
    })
    expect(state.status.model).toBe('wu-gateway/deepseek-v4.1-flash')
  })

  it('模型清单保留 provider（选择器分组与归属反查的依据）', () => {
    const state = createTranscriptState()
    applyModels(state, [{ id: 'glm-5.2', provider: 'wu-gateway' }], '')
    expect(state.models[0].provider).toBe('wu-gateway')
  })
})
