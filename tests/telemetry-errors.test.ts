import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const bridge = vi.hoisted(() => ({ tauri: true, dev: true }))
vi.mock('@/api/omp/bridge', () => ({
  isTauriRuntime: () => bridge.tauri,
  canInvokeCommands: () => false,
  getTauriWindowLabel: () => 'main',
  invokeCommand: vi.fn(),
}))

import {
  classifyTelemetryError,
  createTelemetryErrorLimiter,
  telemetryErrorHttpStatus,
  type TelemetryErrorReporter,
} from '@/services/omp/telemetry-errors'
import { classifyRemoteCmd } from '@/services/omp/remote-cmd-policy'

afterEach(() => vi.unstubAllEnvs())

describe('前端错误结构化分类与限流', () => {
  beforeEach(() => {
    bridge.tauri = true
    bridge.dev = true
    vi.stubEnv('DEV', true)
  })

  it('按作用域映射白名单，未知作用域不泄露正文', () => {
    expect(classifyTelemetryError('window')).toEqual({ code: 'RENDER', scope: 'window', stage: 'runtime' })
    expect(classifyTelemetryError('resource')).toEqual({ code: 'RESOURCE', scope: 'app', stage: 'render' })
    expect(classifyTelemetryError('invoke')).toEqual({ code: 'IPC', scope: 'ipc', stage: 'ipc' })
    expect(classifyTelemetryError('csp')).toEqual({ code: 'CSP', scope: 'window', stage: 'runtime' })
    expect(classifyTelemetryError('vue')).toEqual({ code: 'VUE', scope: 'ui', stage: 'render' })
    // Rust ErrorScope 是 #[serde(rename_all = "lowercase")]：AppUpdate → "appupdate"
    expect(classifyTelemetryError('app_update')).toEqual({ code: 'UPDATE', scope: 'appupdate', stage: 'update' })
    expect(classifyTelemetryError('session')).toEqual({ code: 'IPC', scope: 'ipc', stage: 'ipc' })
    expect(classifyTelemetryError('terminal')).toEqual({ code: 'IPC', scope: 'ipc', stage: 'runtime' })
    expect(classifyTelemetryError('remote')).toEqual({ code: 'NETWORK', scope: 'app', stage: 'runtime' })
    expect(classifyTelemetryError('model-sync')).toEqual({ code: 'NETWORK', scope: 'app', stage: 'runtime' })
    expect(classifyTelemetryError('composer')).toEqual({ code: 'UNCLASSIFIED', scope: 'ui', stage: 'runtime' })
    expect(classifyTelemetryError('updates')).toEqual({ code: 'UNCLASSIFIED', scope: 'unknown', stage: 'runtime' })
  })

  it('只接受 extra 中 100..599 的整数 HTTP 状态', () => {
    expect(telemetryErrorHttpStatus({ httpStatus: 503, message: 'secret', path: '/private' })).toBe(503)
    for (const httpStatus of [99, 600, 200.5, '500', Number.NaN]) {
      expect(telemetryErrorHttpStatus({ httpStatus })).toBeUndefined()
    }
    expect(telemetryErrorHttpStatus({ status: 500 })).toBeUndefined()
  })

  it('同键 1 秒短节流、跨秒可继续送入 Rust 聚合计数，且不同 HTTP 状态不互相吞掉', () => {
    const send = vi.fn()
    let now = 1_000_000
    const report = createTelemetryErrorLimiter(send, () => now)
    const extra = { message: 'private/path', stack: 'secret', httpStatus: 502, url: 'https://secret' }
    report('window', extra)
    report('window', { message: 'burst within 1s', httpStatus: 502 })
    expect(send).toHaveBeenCalledTimes(1)
    expect(send.mock.calls[0][0]).toEqual({ code: 'RENDER', scope: 'window', stage: 'runtime', httpStatus: 502 })
    expect(JSON.stringify(send.mock.calls)).not.toMatch(/private|secret|https/)
    // 同分类但不同 HTTP 状态应独立放行
    report('window', { httpStatus: 429 })
    expect(send).toHaveBeenCalledTimes(2)
    expect(send.mock.calls[1][0]).toEqual({ code: 'RENDER', scope: 'window', stage: 'runtime', httpStatus: 429 })
    // 跨过 1 秒短节流后允许再次送入后端累计真实 count
    now += 1_000
    report('window', extra)
    expect(send).toHaveBeenCalledTimes(3)
  })

  it('五分钟最多三十次调用，洪峰与未知分类都不能绕过额度', () => {
    const send = vi.fn()
    let now = 1_000_000
    const report = createTelemetryErrorLimiter(send, () => now)
    for (let index = 0; index < 25; index += 1) report('window')
    expect(send).toHaveBeenCalledTimes(1)
    now += 5 * 60_000
    for (let index = 0; index < 40; index += 1) {
      report(`scope-${index}`, { httpStatus: 500 + index })
    }
    // 窗口内最多放行 30 次，超出后全部丢弃
    expect(send).toHaveBeenCalledTimes(31)
    now += 5 * 60_000
    report('scope-after-window')
    expect(send).toHaveBeenCalledTimes(32)
  })

  it('上报失败与递归调用不破坏日志，也不继续发请求', () => {
    let report: TelemetryErrorReporter
    const send = vi.fn(() => {
      report('window')
      throw new Error('telemetry unavailable')
    })
    report = createTelemetryErrorLimiter(send)
    expect(() => report('window')).not.toThrow()
    report('resource')
    expect(send).toHaveBeenCalledTimes(2)
  })

  it('远程 Web 不直接上报；三条遥测命令均为 deny', () => {
    bridge.tauri = false
    vi.stubEnv('DEV', false)
    const send = vi.fn()
    createTelemetryErrorLimiter(send)('window')
    expect(send).not.toHaveBeenCalled()
    expect(classifyRemoteCmd('telemetry_get')).toBe('deny')
    expect(classifyRemoteCmd('telemetry_set')).toBe('deny')
    expect(classifyRemoteCmd('telemetry_acknowledge')).toBe('deny')
    expect(classifyRemoteCmd('telemetry_record_error')).toBe('deny')
  })
})
