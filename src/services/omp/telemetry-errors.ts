import { telemetryRecordError } from '@/api/omp/commands'
import { isTauriRuntime } from '@/api/omp/bridge'
import type { TelemetryErrorCode, TelemetryErrorInput, TelemetryErrorScope } from '@/api/omp/types'

const WINDOW_MS = 5 * 60_000
/** 同键短节流：挡住同一渲染/循环风暴刷爆 IPC，同时让跨秒重复报错进 Rust 累加真实 count。 */
const COALESCE_WINDOW_MS = 1_000
const MAX_KEYS = 32
const MAX_CALLS = 30

/** 只认白名单分类；日志正文与 extra 的其余字段绝不进入遥测。 */
const SCOPE_MAP: Record<string, { scope: TelemetryErrorScope; code: TelemetryErrorCode; stage?: TelemetryErrorInput['stage'] }> = {
  window: { scope: 'window', code: 'RENDER' },
  promise: { scope: 'window', code: 'UNCLASSIFIED' },
  console: { scope: 'window', code: 'UNCLASSIFIED' },
  resource: { scope: 'app', code: 'RESOURCE', stage: 'render' },
  csp: { scope: 'window', code: 'CSP' },
  vue: { scope: 'ui', code: 'VUE', stage: 'render' },
  ui: { scope: 'ui', code: 'VUE', stage: 'render' },
  runtime: { scope: 'app', code: 'UNCLASSIFIED' },
  logger: { scope: 'logger', code: 'UNCLASSIFIED' },
  invoke: { scope: 'ipc', code: 'IPC', stage: 'ipc' },
  ipc: { scope: 'ipc', code: 'IPC', stage: 'ipc' },
  bridge: { scope: 'ipc', code: 'IPC', stage: 'ipc' },
  session: { scope: 'ipc', code: 'IPC', stage: 'ipc' },
  terminal: { scope: 'ipc', code: 'IPC', stage: 'runtime' },
  remote: { scope: 'app', code: 'NETWORK', stage: 'runtime' },
  sync: { scope: 'app', code: 'NETWORK', stage: 'runtime' },
  'model-sync': { scope: 'app', code: 'NETWORK', stage: 'runtime' },
  composer: { scope: 'ui', code: 'UNCLASSIFIED', stage: 'runtime' },
  palette: { scope: 'ui', code: 'UNCLASSIFIED', stage: 'runtime' },
  settings: { scope: 'ui', code: 'UNCLASSIFIED', stage: 'runtime' },
  feedback: { scope: 'app', code: 'UNCLASSIFIED', stage: 'runtime' },
  queue: { scope: 'app', code: 'UNCLASSIFIED', stage: 'runtime' },
  schedule: { scope: 'app', code: 'UNCLASSIFIED', stage: 'runtime' },
  app_update: { scope: 'appupdate', code: 'UPDATE', stage: 'update' },
  update: { scope: 'appupdate', code: 'UPDATE', stage: 'update' },
  telemetry: { scope: 'telemetry', code: 'TELEMETRY_STATE', stage: 'flush' },
}

export function classifyTelemetryError(scope: string): TelemetryErrorInput {
  const mapped = SCOPE_MAP[scope]
  return mapped
    ? { code: mapped.code, scope: mapped.scope, stage: mapped.stage ?? 'runtime' }
    : { code: 'UNCLASSIFIED', scope: 'unknown', stage: 'runtime' }
}

export function telemetryErrorHttpStatus(extra: unknown): number | undefined {
  if (!extra || typeof extra !== 'object') return undefined
  const status = 'httpStatus' in extra ? extra.httpStatus : undefined
  return typeof status === 'number' && Number.isInteger(status) && status >= 100 && status <= 599
    ? status
    : undefined
}

export type TelemetryErrorReporter = (scope: string, extra?: unknown) => void

/** 纯限流器：便于用确定性时钟测试，不读取日志正文。 */
export function createTelemetryErrorLimiter(
  send: (input: TelemetryErrorInput) => void | Promise<void>,
  now: () => number = Date.now,
): TelemetryErrorReporter {
  const lastSent = new Map<string, number>()
  const calls: number[] = []
  let reporting = false

  return (scope: string, extra?: unknown): void => {
    if (reporting || (!isTauriRuntime() && !import.meta.env.DEV)) return
    const input = classifyTelemetryError(scope)
    const httpStatus = telemetryErrorHttpStatus(extra)
    if (httpStatus !== undefined) input.httpStatus = httpStatus
    const key = `${input.code}:${input.scope}:${input.stage}:${input.httpStatus ?? ''}`
    const at = now()
    const previous = lastSent.get(key)
    if (previous !== undefined && at >= previous && at - previous < COALESCE_WINDOW_MS) return
    while (calls.length > 0 && at - calls[0] >= WINDOW_MS) calls.shift()
    if (calls.length >= MAX_CALLS) return
    if (lastSent.size >= MAX_KEYS) lastSent.delete(lastSent.keys().next().value!)
    lastSent.set(key, at)
    calls.push(at)
    reporting = true
    try {
      void Promise.resolve(send({ ...input })).catch(() => undefined)
    } catch {
      // 遥测失败不得影响日志输出。
    } finally {
      reporting = false
    }
  }
}

const reportError = createTelemetryErrorLimiter((input) => telemetryRecordError(input))

/** 日志只传作用域与受限的 HTTP 状态；重复项由本层五分钟聚合。 */
export function reportTelemetryError(scope: string, extra?: unknown): void {
  reportError(scope, extra)
}
