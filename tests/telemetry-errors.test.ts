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
  classifyTelemetryReason,
  createTelemetryErrorLimiter,
  sanitizeTelemetryAction,
  sanitizeTelemetryLocation,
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
    // Rust ErrorScope::AppUpdate 显式映射为 "app_update"，与 OmniDo analytics 服务端白名单一致
    expect(classifyTelemetryError('app_update')).toEqual({ code: 'UPDATE', scope: 'app_update', stage: 'update' })
    expect(classifyTelemetryError('session')).toEqual({ code: 'IPC', scope: 'ipc', stage: 'ipc' })
    expect(classifyTelemetryError('terminal')).toEqual({ code: 'IPC', scope: 'ipc', stage: 'runtime' })
    expect(classifyTelemetryError('remote')).toEqual({ code: 'NETWORK', scope: 'app', stage: 'runtime' })
    expect(classifyTelemetryError('model-sync')).toEqual({ code: 'NETWORK', scope: 'app', stage: 'runtime' })
    expect(classifyTelemetryError('composer')).toEqual({ code: 'UNCLASSIFIED', scope: 'ui', stage: 'runtime' })
    expect(classifyTelemetryError('updates')).toEqual({ code: 'UNCLASSIFIED', scope: 'unknown', stage: 'runtime' })
    // 原型链属性名不得穿透白名单映射表
    expect(classifyTelemetryError('constructor')).toEqual({ code: 'UNCLASSIFIED', scope: 'unknown', stage: 'runtime' })
    expect(classifyTelemetryError('toString')).toEqual({ code: 'UNCLASSIFIED', scope: 'unknown', stage: 'runtime' })
  })

  it('只接受 extra 中 100..599 的整数 HTTP 状态或本地文案中的 HTTP 4xx/5xx', () => {
    expect(telemetryErrorHttpStatus({ httpStatus: 503, message: 'secret', path: '/private' })).toBe(503)
    expect(telemetryErrorHttpStatus({ message: '上游返回 HTTP 502 Bad Gateway' })).toBe(502)
    expect(telemetryErrorHttpStatus({ message: '共处理 200 条记录' })).toBeUndefined()
    for (const httpStatus of [99, 600, 200.5, '500', Number.NaN]) {
      expect(telemetryErrorHttpStatus({ httpStatus })).toBeUndefined()
    }
    expect(telemetryErrorHttpStatus({ status: 500 })).toBeUndefined()
  })

  it('只提取受控静态标识、封闭原因与脱敏坐标，绝不泄露本机路径或密钥', () => {
    expect(sanitizeTelemetryAction('quota_query_test')).toBe('quota_query_test')
    expect(sanitizeTelemetryAction('WorkbenchView')).toBe('WorkbenchView')
    expect(sanitizeTelemetryAction('script-src')).toBe('script-src')
    expect(sanitizeTelemetryAction('C:\\Users\\alice\\secret.txt')).toBeUndefined()
    expect(sanitizeTelemetryAction('../etc/passwd')).toBeUndefined()
    expect(sanitizeTelemetryAction('https://evil.example/a')).toBeUndefined()
    expect(sanitizeTelemetryAction('12345')).toBeUndefined()
    expect(sanitizeTelemetryAction('C:Users')).toBeUndefined()

    // 构建 hash 剥离后 location 跨版本稳定
    expect(
      sanitizeTelemetryLocation('http://tauri.localhost/assets/bridge-tBBRE6fq.js:2:24448'),
    ).toBe('assets/bridge.js:2:24448')
    expect(
      sanitizeTelemetryLocation(
        'TypeError: Cannot read\n    at foo (http://tauri.localhost/assets/Workbench-abc123.js:18:90)',
      ),
    ).toBe('assets/Workbench-abc123.js:18:90')
    // 多帧堆栈优先跳过公共封装帧（bridge/logger/telemetry-errors），直指业务调用方；含连字符哈希亦须识别
    expect(
      sanitizeTelemetryLocation(
        'Error: invoke failed\n    at invokeCommand (http://tauri.localhost/assets/bridge-CJ-6Hbc9.js:2:120)\n    at logError (http://tauri.localhost/assets/logger-a-b1.js:8:4)\n    at sendPrompt (http://tauri.localhost/assets/Workbench-abc123.js:44:12)',
      ),
    ).toBe('assets/Workbench-abc123.js:44:12')
    expect(sanitizeTelemetryLocation('http://tauri.localhost/assets/app.js:0:0')).toBeUndefined()
    expect(sanitizeTelemetryLocation('C:/Users/alice/app/src/main.ts:42:5')).toBeUndefined()
    expect(sanitizeTelemetryLocation('file:///Users/alice/src/main.ts:42:5')).toBeUndefined()
    expect(sanitizeTelemetryLocation('https://secret.example/assets/app.js:1:2')).toBeUndefined()
    expect(sanitizeTelemetryLocation('http://tauri.localhost/assets/app.js?token=sk-123:1:2')).toBeUndefined()
    // 与 Rust sanitize_location 契约对齐：拒绝目录尾斜杠与超过 80 字节的相对路径
    expect(sanitizeTelemetryLocation('http://tauri.localhost/assets/foo/:12:3')).toBeUndefined()
    expect(sanitizeTelemetryLocation(`http://tauri.localhost/assets/${'a'.repeat(74)}.js:1:2`)).toBeUndefined()

    expect(classifyTelemetryReason({ name: 'TypeError', message: 'Cannot read C:\\Users\\alice' })).toBe('type_error')
    expect(classifyTelemetryReason({ name: 'toString' })).toBeUndefined()
    expect(classifyTelemetryReason({ name: 'constructor' })).toBeUndefined()
    expect(classifyTelemetryReason({ message: '读取 F:\\secret\\a.json 失败：系统找不到指定的文件 (os error 2)' })).toBe('not_found')
    expect(classifyTelemetryReason({ message: '写入 telemetry.json 失败：磁盘已满 (ENOSPC)' })).toBe('io')
    expect(classifyTelemetryReason({ message: '下载 manifest.json 连接失败 (ECONNREFUSED)' })).toBe('network')
    expect(classifyTelemetryReason({ message: 'JSON parse error at line 1' })).toBe('parse')
    expect(classifyTelemetryReason({ message: '读取第 401 行失败' })).toBeUndefined()
    expect(classifyTelemetryReason({ message: '端口 429 连接失败' })).toBe('network')
    expect(classifyTelemetryReason({ message: '上游返回 status 429' })).toBe('rate_limited')
    expect(classifyTelemetryReason({ message: 'Bearer sk-secret 鉴权失败 HTTP 401' })).toBe('auth')
    expect(classifyTelemetryReason({ message: '配额响应缺少 data（code=Some(1000) msg=Some("身份验证失败。")）' })).toBe('auth')
    expect(classifyTelemetryReason({ message: '上游认证失败：token 已失效' })).toBe('auth')
    expect(classifyTelemetryReason({ message: "error: invalid path 'nul'" })).toBe('invalid_input')
    expect(classifyTelemetryReason('连接 https://secret.example 失败 (ECONNREFUSED)')).toBe('network')
    expect(classifyTelemetryReason(undefined, '推送失败：上游返回 HTTP 502 Bad Gateway')).toBe('server_error')
    expect(telemetryErrorHttpStatus(undefined, '推送失败：上游返回 HTTP 502 Bad Gateway')).toBe(502)
    expect(classifyTelemetryReason({ message: '未知业务提示' })).toBeUndefined()
    expect(classifyTelemetryReason('资源加载失败：img: F:/tmp/glass-shots/a.png')).toBe('resource_load')
    expect(classifyTelemetryReason({ message: '权限拒绝：命令“telemetry_record_error”仅允许主窗口调用' })).toBe('permission')
    expect(classifyTelemetryReason({ message: '连接 ZCode 网关失败：error sending request for url (https://x/y)' })).toBe('network')

    const send = vi.fn()
    const report = createTelemetryErrorLimiter(send, () => 1_000_000)
    report('invoke', {
      command: 'read_image_file',
      message: '打开 C:\\Users\\alice\\private.png 失败：系统找不到指定的文件 (os error 2)',
    })
    report('session', {
      requestType: 'prompt',
      message: '请求 https://secret.example/v1 超时 (ETIMEDOUT)',
    })
    report('model-sync', undefined, '推送失败：https://secret.example 返回 HTTP 503 Service Unavailable')
    report('window', {
      source: 'http://tauri.localhost/assets/app.js:0:0',
      stack: 'Error: x\n    at bar (http://tauri.localhost/assets/real-123.js:24:8)',
    })
    expect(send).toHaveBeenCalledTimes(4)
    // 未显式给 operation 时退回 action：指纹按操作名区分，不塌缩成 scope_error。
    expect(send.mock.calls[0][0]).toEqual({
      code: 'IPC',
      scope: 'ipc',
      stage: 'ipc',
      action: 'read_image_file',
      operation: 'read_image_file',
      reason: 'not_found',
      windowLabel: 'main',
    })
    expect(send.mock.calls[1][0]).toEqual({
      code: 'IPC',
      scope: 'ipc',
      stage: 'ipc',
      action: 'prompt',
      operation: 'prompt',
      reason: 'timeout',
      windowLabel: 'main',
    })
    expect(send.mock.calls[2][0]).toEqual({
      code: 'NETWORK',
      scope: 'app',
      stage: 'runtime',
      reason: 'server_error',
      httpStatus: 503,
      windowLabel: 'main',
    })
    expect(send.mock.calls[3][0]).toEqual({
      code: 'RENDER',
      scope: 'window',
      stage: 'runtime',
      location: 'assets/real-123.js:24:8',
      windowLabel: 'main',
    })
    expect(JSON.stringify(send.mock.calls)).not.toMatch(/alice|private|secret/)
  })

  it('同键 1 秒短节流、跨秒可继续送入 Rust 聚合计数，且不同 HTTP 状态不互相吞掉', () => {
    const send = vi.fn()
    let now = 1_000_000
    const report = createTelemetryErrorLimiter(send, () => now)
    const extra = { message: 'private/path', stack: 'secret', httpStatus: 502, url: 'https://secret' }
    report('window', extra)
    report('window', { message: 'burst within 1s', httpStatus: 502 })
    expect(send).toHaveBeenCalledTimes(1)
    expect(send.mock.calls[0][0]).toEqual({ code: 'RENDER', scope: 'window', stage: 'runtime', httpStatus: 502, windowLabel: 'main' })
    expect(JSON.stringify(send.mock.calls)).not.toMatch(/private|secret|https/)
    // 同分类但不同 HTTP 状态应独立放行
    report('window', { httpStatus: 429 })
    expect(send).toHaveBeenCalledTimes(2)
    expect(send.mock.calls[1][0]).toEqual({ code: 'RENDER', scope: 'window', stage: 'runtime', httpStatus: 429, windowLabel: 'main' })
    // 跨过 1 秒短节流后允许再次送入后端累计真实 count
    now += 1_000
    report('window', extra)
    expect(send).toHaveBeenCalledTimes(3)
  })

  it('结构化错误码映射为受控 detail，未知 detail 被丢弃', () => {
    const send = vi.fn()
    let now = 3_000_000
    const report = createTelemetryErrorLimiter(send, () => now)
    report('invoke', {
      command: 'quota_query_test',
      code: 'QUOTA_AUTH_FAILED',
      message: '配额响应缺少 data（code=Some(1000) msg=Some("身份验证失败。")）',
    })
    now += 2_000
    report('invoke', {
      command: 'git_checkpoint_snapshot',
      code: 'GIT_INVALID_PATH',
      detail: 'git_invalid_path',
      message: "error: invalid path 'nul'",
    })
    now += 2_000
    report('invoke', { command: 'list_project_dir', detail: 'file_probe_docs', message: '目录不存在或不可访问：docs' })
    now += 2_000
    report('invoke', { command: 'list_project_dir', code: 'FILE_MISSING_DIRECTORY', detail: 'raw/path/leak', message: '目录不存在或不可访问：docs' })
    expect(send.mock.calls[0][0]).toMatchObject({ errorCode: 'QUOTA_AUTH_FAILED', detail: 'quota_auth', reason: 'auth' })
    expect(send.mock.calls[1][0]).toMatchObject({ errorCode: 'GIT_INVALID_PATH', detail: 'git_invalid_path', reason: 'invalid_input' })
    expect(send.mock.calls[2][0]).toMatchObject({ detail: 'file_probe_docs', reason: 'not_found' })
    // 非法 detail 不落库，但可回退到 errorCode 推导出的受控值
    expect(send.mock.calls[3][0]).toMatchObject({ detail: 'file_missing_directory' })
  })

  it('提取受控定位维度：errorType/errorCode/windowLabel/资源类别与 scheme', () => {
    const send = vi.fn()
    let now = 2_000_000
    const report = createTelemetryErrorLimiter(send, () => now)
    report('invoke', {
      command: 'zcode_reset_status',
      code: 'ECONNREFUSED',
      errorType: 'TypeError',
      message: '连接 ZCode 网关失败：error sending request',
    })
    report('resource', { resourceTag: 'img', resourceKind: 'img', resourceScheme: 'file' }, '资源加载失败：img: F:/tmp/glass-shots/a.png')
    now += 2_000
    report('window', { windowLabel: 'float-panel', message: '权限拒绝：命令仅允许主窗口调用' })
    expect(send.mock.calls[0][0]).toEqual({
      code: 'IPC', scope: 'ipc', stage: 'ipc',
      action: 'zcode_reset_status', operation: 'zcode_reset_status', reason: 'network', errorCode: 'ECONNREFUSED', errorType: 'TypeError', windowLabel: 'main',
    })
    expect(send.mock.calls[1][0]).toEqual({
      code: 'RESOURCE', scope: 'app', stage: 'render',
      action: 'img', operation: 'img', reason: 'resource_load', resourceKind: 'img', resourceScheme: 'file', windowLabel: 'main',
    })
    expect(send.mock.calls[2][0]).toMatchObject({
      code: 'RENDER', scope: 'window', stage: 'runtime', reason: 'permission', windowLabel: 'float-panel',
    })
  })

  it('IPC 失败调用栈定位到命令包装帧并剥离构建 hash', () => {
    const send = vi.fn()
    const report = createTelemetryErrorLimiter(send, () => 1_000_000)
    report('invoke', {
      command: 'quota_query_test',
      name: 'Error',
      message: '配额请求失败：连接被拒绝 (ECONNREFUSED)',
      stack: [
        'Error: 命令 quota_query_test 失败',
        '    at invokeCommand (http://tauri.localhost/assets/bridge-CJ-6Hbc9.js:2:120)',
        '    at quotaQueryTest (http://tauri.localhost/assets/commands-BNBX9-Ys.js:42:7)',
        '    at checkDraft (http://tauri.localhost/assets/Settings-abc123.js:9:1)',
      ].join('\n'),
    })
    expect(send).toHaveBeenCalledTimes(1)
    expect(send.mock.calls[0][0]).toMatchObject({
      code: 'IPC', scope: 'ipc', stage: 'ipc', action: 'quota_query_test', operation: 'quota_query_test',
      reason: 'network', location: 'assets/commands.js:42:7', windowLabel: 'main',
    })
    expect(JSON.stringify(send.mock.calls)).not.toMatch(/bridge-CJ|commands-BNBX9|Settings-abc123|Error:/)
  })

  it('限流 key 区分 windowLabel/resourceKind/resourceScheme，不同维度互不吞掉', () => {
    const send = vi.fn()
    const report = createTelemetryErrorLimiter(send, () => 1_000_000)
    report('resource', { resourceTag: 'img', resourceKind: 'img', resourceScheme: 'https' }, '资源加载失败：img: https://x/a.png')
    report('resource', { resourceTag: 'img', resourceKind: 'img', resourceScheme: 'bundled' }, '资源加载失败：img: /assets/a.png')
    report('window', { windowLabel: 'float-panel' })
    report('window', { windowLabel: 'float-ball' })
    // 同维度 1 秒内重复仍被节流
    report('window', { windowLabel: 'float-ball' })
    expect(send).toHaveBeenCalledTimes(4)
    expect(send.mock.calls[0][0]).toMatchObject({ operation: 'img', resourceScheme: 'https' })
    expect(send.mock.calls[1][0]).toMatchObject({ operation: 'img', resourceScheme: 'bundled' })
    expect(send.mock.calls[2][0]).toMatchObject({ windowLabel: 'float-panel' })
    expect(send.mock.calls[3][0]).toMatchObject({ windowLabel: 'float-ball' })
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
    expect(classifyRemoteCmd('telemetry_health_note')).toBe('deny')
  })
})
