import { describe, expect, it } from 'vitest'
import { serviceTierFamily, supportsFastMode } from '@/services/omp/fast-mode'

describe('omp 极速模式支持判定', () => {
  it('openai 系供应商归 openai 家族', () => {
    expect(serviceTierFamily({ provider: 'openai', id: 'gpt-5.2' })).toBe('openai')
    expect(serviceTierFamily({ provider: 'openai-codex', id: 'gpt-5.2-codex' })).toBe('openai')
  })

  it('anthropic 供应商与线协议均归 anthropic 家族（含 Bedrock/Vertex 上的 Claude）', () => {
    expect(serviceTierFamily({ provider: 'anthropic', id: 'claude-sonnet-4-6' })).toBe('anthropic')
    expect(serviceTierFamily({ provider: 'amazon-bedrock', id: 'claude-sonnet-4-6', api: 'anthropic-messages' })).toBe('anthropic')
    expect(serviceTierFamily({ provider: 'google-vertex', id: 'claude-sonnet-4-6', api: 'anthropic-messages' })).toBe('anthropic')
  })

  it('google 与 google-vertex 归 google 家族', () => {
    expect(serviceTierFamily({ provider: 'google', id: 'gemini-3-pro' })).toBe('google')
    expect(serviceTierFamily({ provider: 'google-vertex', id: 'gemini-3-pro' })).toBe('google')
  })

  it('openrouter 按 model id 命名空间归类', () => {
    expect(serviceTierFamily({ provider: 'openrouter', id: 'anthropic/claude-sonnet-4-6' })).toBe('anthropic')
    expect(serviceTierFamily({ provider: 'openrouter', id: 'google/gemini-3-pro' })).toBe('google')
    expect(serviceTierFamily({ provider: 'openrouter', id: 'openai/gpt-5.2' })).toBe('openai')
    expect(serviceTierFamily({ provider: 'openrouter', id: 'deepseek/deepseek-v4-flash' })).toBeUndefined()
  })

  it('identity.class 优先于 id 命名空间', () => {
    expect(serviceTierFamily({ provider: 'openrouter', id: 'vendor/alias', identityClass: 'gemini' })).toBe('google')
    expect(serviceTierFamily({ provider: 'openrouter', id: 'vendor/alias', identityClass: 'anthropic' })).toBe('anthropic')
  })

  it('无服务层级控制的供应商一律不支持', () => {
    // Fireworks 自持 priority 开关、GitHub Copilot 拒绝 service_tier 字段
    expect(serviceTierFamily({ provider: 'fireworks', id: 'deepseek-v4-flash', api: 'openai-completions', identityClass: 'openai' })).toBeUndefined()
    expect(serviceTierFamily({ provider: 'github-copilot', id: 'gpt-5.2', api: 'openai-completions', identityClass: 'openai' })).toBeUndefined()
    // 中继服务非 OpenAI 系模型（identity 未知/非 openai）
    expect(serviceTierFamily({ provider: 'zhipu-coding-plan', id: 'glm-5.3-flash', api: 'openai-completions' })).toBeUndefined()
    expect(serviceTierFamily({ provider: 'my-gateway', id: 'deepseek-chat', api: 'openai-completions', identityClass: 'deepseek' })).toBeUndefined()
  })

  it('OpenAI 兼容中继仅在确认服务 OpenAI 系模型时支持', () => {
    expect(serviceTierFamily({ provider: 'my-gateway', id: 'gpt-5.2', api: 'openai-responses', identityClass: 'openai' })).toBe('openai')
  })

  it('缺少 provider 时回落到 provider/id 选择器写法', () => {
    expect(serviceTierFamily({ id: 'openai/gpt-5.2' })).toBe('openai')
    expect(serviceTierFamily({ id: 'anthropic/claude-sonnet-4-6', api: 'anthropic-messages' })).toBe('anthropic')
    expect(serviceTierFamily({ id: 'fireworks/deepseek-v4-flash' })).toBeUndefined()
  })

  it('聚合网关选择器的身份取第二段命名空间（目录未命中时）', () => {
    expect(serviceTierFamily({ id: 'openrouter/anthropic/claude-sonnet-4-6' })).toBe('anthropic')
    expect(serviceTierFamily({ id: 'openrouter/openai/gpt-5.2' })).toBe('openai')
    expect(serviceTierFamily({ id: 'openrouter/deepseek/deepseek-v4-flash' })).toBeUndefined()
  })

  it('未选中模型时判定为不支持', () => {
    expect(supportsFastMode(undefined)).toBe(false)
    expect(supportsFastMode({})).toBe(false)
    expect(supportsFastMode({ provider: 'anthropic', id: 'claude-sonnet-4-6' })).toBe(true)
  })
})
