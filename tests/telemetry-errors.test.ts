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
    expect(classifyTelemetryError('updates')).toEqual({ code: 'UNCLASSIFIED', scope: 'unknown', stage: 'runtime' })
  })

  it('只接受 extra 中 100..599 的整数 HTTP 状态', () => {
    expect(telemetryErrorHttpStatus({ httpStatus: 503, message: 'secret', path: '/private' })).toBe(503)
    for (const httpStatus of [99, 600, 200.5, '500', Number.NaN]) {
      expect(telemetryErrorHttpStatus({ httpStatus })).toBeUndefined()
    }
    expect(telemetryErrorHttpStatus({ status: 500 })).toBeUndefined()
  })

  it('同一分类五分钟只报一次，窗口结束后可再报', () => {
    const send = vi.fn()
    let now = 1_000_000
    const report = createTelemetryErrorLimiter(send, () => now)
    const extra = { message: 'private/path', stack: 'secret', httpStatus: 502, url: 'https://secret' }
    report('window', extra)
    report('window', { message: 'different but same classification' })
    expect(send).toHaveBeenCalledTimes(1)
    expect(send.mock.calls[0][0]).toEqual({ code: 'RENDER', scope: 'window', stage: 'runtime', httpStatus: 502 })
    expect(JSON.stringify(send.mock.calls)).not.toMatch(/private|secret|https/)
    now += 5 * 60_000
    report('window', extra)
    expect(send).toHaveBeenCalledTimes(2)
  })

  it('五分钟最多十次调用，未知分类也不能绕过额度', () => {
    const send = vi.fn()
    let now = 1_000_000
    const report = createTelemetryErrorLimiter(send, () => now)
    for (let index = 0; index < 25; index += 1) report('window')
    expect(send).toHaveBeenCalledTimes(1)
    now += 5 * 60_000
    for (const [scope, httpStatus] of [
      ['window', 500], ['console', 501], ['promise', 502], ['runtime', 503], ['logger', 504],
      ['csp', 505], ['resource', 506], ['vue', 507], ['ui', 508], ['update', 509], ['ipc', 510], ['telemetry', 511],
    ] as const) report(scope, { httpStatus })
    // HTTP 状态只补充字段，不参与分类键；十次额度耗尽后即使不同状态也丢弃。
    expect(send).toHaveBeenCalledTimes(11)
    now += 5 * 60_000
    report('scope-24')
    expect(send).toHaveBeenCalledTimes(12)
    now += 5 * 60_000
    report('scope-0')
    expect(send).toHaveBeenCalledTimes(13)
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
