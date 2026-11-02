/**
 * 出网 GET 的两条路径：桌面端必须经 Rust（应用网络代理对 webview fetch 不可见，
 * 企业网里人格市场 / 专家库 / omp 版本检查会全部静默失败），浏览器预览直连。
 *
 * 锁的是「桌面端偷偷走回 fetch」这个回归：只要 isTauriRuntime 判真时用了
 * fetch，代理就白配了，而症状只在企业网里出现，普通网络下测试全绿。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { invoke } from '@tauri-apps/api/core'

const state = vi.hoisted(() => ({ tauri: false }))

vi.mock('@/api/omp/bridge', () => ({ isTauriRuntime: () => state.tauri, canInvokeCommands: () => true }))

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(async (command: string, args: Record<string, unknown>) => {
    if (command !== 'http_fetch_text') throw new Error(`unexpected command: ${command}`)
    if (args.url === 'https://example.com/missing') throw new Error('HTTP 404')
    if (args.url === 'https://example.com/broken') throw new Error('请求失败：connection refused')
    return JSON.stringify({ ok: true, accept: args.accept ?? null })
  }),
}))

import { httpGetJson, httpGetText } from '@/services/http-get'

beforeEach(() => {
  vi.clearAllMocks()
  state.tauri = false
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('桌面端（Tauri 运行时）', () => {
  beforeEach(() => {
    state.tauri = true
  })

  it('经 http_fetch_text 命令出网，带上超时与 Accept', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    const text = await httpGetText('https://example.com/list', { timeoutMs: 8_000, accept: 'application/json' })
    expect(text).toBe(JSON.stringify({ ok: true, accept: 'application/json' }))
    expect(invoke).toHaveBeenCalledWith('http_fetch_text', {
      url: 'https://example.com/list',
      accept: 'application/json',
      timeoutMs: 8_000,
    })
    // 桌面端不允许退回 webview fetch：那条路没有应用代理
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('未指定 Accept / 超时时传 null，由 Rust 侧按默认处理', async () => {
    await httpGetText('https://example.com/list')
    expect(invoke).toHaveBeenCalledWith('http_fetch_text', {
      url: 'https://example.com/list',
      accept: null,
      timeoutMs: null,
    })
  })

  it('非 2xx 以 HTTP <状态码> 原样抛出（调用方 catch 分支靠这个形态）', async () => {
    await expect(httpGetText('https://example.com/missing')).rejects.toThrow('HTTP 404')
  })

  it('网络失败也原样抛出，不吞异常', async () => {
    await expect(httpGetText('https://example.com/broken')).rejects.toThrow('请求失败')
  })

  it('httpGetJson 解析命令返回的文本', async () => {
    const payload = await httpGetJson<{ ok: boolean }>('https://example.com/list')
    expect(payload.ok).toBe(true)
  })
})

describe('浏览器预览（非 Tauri）', () => {
  it('直连 fetch，非 2xx 抛 HTTP <状态码>', async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => ({ ok: false, status: 503 }) as unknown as Response)
    vi.stubGlobal('fetch', fetchMock)

    await expect(httpGetText('https://example.com/list', { timeoutMs: 1_000 })).rejects.toThrow('HTTP 503')
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [, init] = fetchMock.mock.calls[0]
    expect(init?.cache).toBe('no-store')
    expect(init?.signal).toBeInstanceOf(AbortSignal)
  })

  it('Accept 头只在调用方指定时带', async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => ({ ok: true, status: 200, text: async () => 'body' }) as unknown as Response)
    vi.stubGlobal('fetch', fetchMock)

    await httpGetText('https://example.com/list', { accept: 'text/markdown' })
    const [, init] = fetchMock.mock.calls[0]
    expect((init?.headers as Record<string, string>).Accept).toBe('text/markdown')

    vi.clearAllMocks()
    await httpGetText('https://example.com/list')
    const [, init2] = fetchMock.mock.calls[0]
    expect(init2?.headers).toBeUndefined()
  })

  it('预览端不碰 invoke', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, text: async () => '{}' }) as unknown as Response))
    await httpGetJson('https://example.com/list')
    expect(invoke).not.toHaveBeenCalled()
  })
})
