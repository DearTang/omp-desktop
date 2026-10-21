/**
 * MiniMax「调用通道」两态：识别、切换、保存前改写。
 *
 * 现场：MiniMax Code 通道的鉴权借用桌面客户端登录态，只能经本地转发器走；
 * 若保存时把直连地址写进 models.yml，请求会必然 401。所以这里钉住三件事：
 * 端点识别（按 host / 转发器 URL 而不是 provider id）、切换后的字段、以及
 * 转发器不可用时拒绝保存。
 */
import { describe, expect, it } from 'vitest'
import {
  applyMinimaxChannel,
  canonicalizeMinimaxForSave,
  isMinimaxCodeProxyUrl,
  minimaxChannelOf,
  minimaxCodeProxyBaseUrl,
  supportsMinimaxChannel,
} from '@/config/ompProviders'
import type { OmpCustomProvider } from '@/api/omp/types'

function provider(baseUrl: string, overrides: Partial<OmpCustomProvider> = {}): OmpCustomProvider {
  return {
    id: 'minimax',
    alias: 'MiniMax',
    baseUrl,
    apiKey: '',
    api: 'openai-completions',
    authHeader: true,
    models: [],
    ...overrides,
  }
}

describe('MiniMax 通道识别', () => {
  it('官方域名判为标准端点，转发器 URL 判为 code', () => {
    expect(minimaxChannelOf(provider('https://api.minimaxi.com/v1'))).toBe('standard')
    expect(minimaxChannelOf(provider('https://api.minimax.io/anthropic'))).toBe('standard')
    expect(minimaxChannelOf(provider('http://127.0.0.1:48770/minimax/minimax-code'))).toBe('code')
    expect(minimaxChannelOf(provider('https://agent.minimax.cn/mavis/api/v1/llm'))).toBe('code')
  })

  it('非 MiniMax 端点不显示通道选择', () => {
    expect(minimaxChannelOf(provider('https://api.deepseek.com/v1'))).toBeNull()
    expect(supportsMinimaxChannel(provider('https://api.deepseek.com/v1'))).toBe(false)
    // 仿冒后缀不算 MiniMax（必须整段域名匹配）
    expect(minimaxChannelOf(provider('https://api.minimaxi.com.example.com/v1'))).toBeNull()
  })

  it('转发器 URL 必须同时满足 loopback、两段路径与 minimax-code 段', () => {
    expect(isMinimaxCodeProxyUrl('http://127.0.0.1:48770/minimax/minimax-code')).toBe(true)
    expect(isMinimaxCodeProxyUrl('http://localhost:48770/minimax/minimax-code/')).toBe(true)
    expect(isMinimaxCodeProxyUrl('https://127.0.0.1:48770/minimax/minimax-code')).toBe(false)
    expect(isMinimaxCodeProxyUrl('http://127.0.0.1:48770/minimax/anthropic')).toBe(false)
    expect(isMinimaxCodeProxyUrl('http://127.0.0.1:48770/minimax')).toBe(false)
  })
})

describe('MiniMax 通道切换', () => {
  it('切到 code 写成直连标记 + Anthropic 协议 + keyless 鉴权', () => {
    const draft = provider('https://api.minimaxi.com/v1', {
      headers: { 'x-zcode-proxy-token': 'old' },
      apiKey: 'sk-user',
    })
    expect(applyMinimaxChannel(draft, 'code')).toBe(true)
    expect(draft.baseUrl).toBe('https://agent.minimax.cn/mavis/api/v1/llm')
    expect(draft.api).toBe('anthropic-messages')
    expect(draft.authHeader).toBe(false)
    expect(draft.auth).toBe('none')
    expect(draft.apiKey).toBe('')
    expect(draft.headers).toBeUndefined()
  })

  it('切回 standard 恢复 OpenAI 兼容端点与 Bearer 注入', () => {
    const draft = provider('http://127.0.0.1:48770/minimax/minimax-code', { auth: 'none' })
    expect(applyMinimaxChannel(draft, 'standard')).toBe(true)
    expect(draft.baseUrl).toBe('https://api.minimaxi.com/v1')
    expect(draft.api).toBe('openai-completions')
    expect(draft.authHeader).toBe(true)
    expect(draft.auth).toBeUndefined()
  })

  it('同通道重复设置不产生改动', () => {
    const draft = provider('https://api.minimaxi.com/v1')
    expect(applyMinimaxChannel(draft, 'standard')).toBe(false)
    expect(draft.baseUrl).toBe('https://api.minimaxi.com/v1')
  })
})

describe('MiniMax Code 保存改写', () => {
  it('转发器可用时改写为 loopback + 令牌头，并保持 keyless', () => {
    const draft = provider('https://agent.minimax.cn/mavis/api/v1/llm', { apiKey: 'sk-stale' })
    expect(canonicalizeMinimaxForSave(draft, { port: 48770, token: 'tok' })).toBe(true)
    expect(draft.baseUrl).toBe(minimaxCodeProxyBaseUrl({ port: 48770, token: 'tok' }, 'minimax'))
    expect(draft.baseUrl).toBe('http://127.0.0.1:48770/minimax/minimax-code')
    expect(draft.headers).toEqual({ 'x-zcode-proxy-token': 'tok' })
    expect(draft.auth).toBe('none')
    expect(draft.apiKey).toBe('')
  })

  it('转发器不可用且仍是直连标记时拒绝保存', () => {
    const draft = provider('https://agent.minimax.cn/mavis/api/v1/llm')
    expect(canonicalizeMinimaxForSave(draft, null)).toBe(false)
    expect(draft.baseUrl).toBe('https://agent.minimax.cn/mavis/api/v1/llm')
  })

  it('转发器不可用但已是转发器 URL 时保留（端口漂移由 Rust 启动时同步）', () => {
    const draft = provider('http://127.0.0.1:49999/minimax/minimax-code')
    expect(canonicalizeMinimaxForSave(draft, null)).toBe(true)
    expect(draft.baseUrl).toBe('http://127.0.0.1:49999/minimax/minimax-code')
  })

  it('标准端点不参与改写', () => {
    const draft = provider('https://api.minimaxi.com/anthropic')
    expect(canonicalizeMinimaxForSave(draft, { port: 48770, token: 'tok' })).toBe(true)
    expect(draft.baseUrl).toBe('https://api.minimaxi.com/anthropic')
    expect(draft.headers).toBeUndefined()
  })
})
