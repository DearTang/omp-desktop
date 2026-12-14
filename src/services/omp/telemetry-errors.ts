import { telemetryRecordError } from '@/api/omp/commands'
import { isTauriRuntime } from '@/api/omp/bridge'
import type {
  TelemetryErrorCode,
  TelemetryErrorInput,
  TelemetryErrorReason,
  TelemetryErrorScope,
} from '@/api/omp/types'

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
  app_update: { scope: 'app_update', code: 'UPDATE', stage: 'update' },
  update: { scope: 'app_update', code: 'UPDATE', stage: 'update' },
  telemetry: { scope: 'telemetry', code: 'TELEMETRY_STATE', stage: 'flush' },
}

const VALID_REASONS: Record<TelemetryErrorReason, true> = {
  not_found: true,
  timeout: true,
  network: true,
  tls: true,
  auth: true,
  permission: true,
  missing_config: true,
  parse: true,
  io: true,
  process: true,
  rate_limited: true,
  server_error: true,
  invalid_input: true,
  type_error: true,
  reference_error: true,
  dom_error: true,
  aborted: true,
  panic: true,
  unclean_exit: true,
  unknown: true,
}

const ERROR_NAME_REASONS: Record<string, TelemetryErrorReason> = {
  TypeError: 'type_error',
  ReferenceError: 'reference_error',
  SyntaxError: 'parse',
  RangeError: 'invalid_input',
  DOMException: 'dom_error',
  AbortError: 'aborted',
}

const MESSAGE_REASON_RULES: Array<[RegExp, TelemetryErrorReason]> = [
  [/\b(?:enoent|not\s+found|os error 2)\b|找不到|不存在|未找到/i, 'not_found'],
  [/\b(?:etimedout|timed?\s*out)\b|超时/i, 'timeout'],
  [/\b(?:tls|ssl|x509|certificate|handshake)\b|证书/i, 'tls'],
  [/\b(?:(?:http|status)\s*[:=]?\s*429|too many requests|rate\s*limit)\b|限流|过于频繁/i, 'rate_limited'],
  [/\b(?:(?:http|status)\s*[:=]?\s*(?:401|403)|unauthorized|forbidden|invalid[_\s-]?token|site_key)\b|未登录|未授权|鉴权失败/i, 'auth'],
  [/\b(?:eacces|eperm|permission denied|access is denied|os error 5)\b|拒绝访问|权限不足/i, 'permission'],
  [/\b(?:not configured|missing config)\b|未配置|缺少配置/i, 'missing_config'],
  [/\b(?:unexpected token|parse error|syntax error|invalid\s+(?:json|yaml|toml)|(?:json|yaml|toml)\s+(?:parse|syntax|decode|error))\b|解析失败|反序列化失败/i, 'parse'],
  [/\b(?:aborted|cancell?ed)\b|已取消/i, 'aborted'],
  [/\b(?:econnrefused|econnreset|enotfound|dns|fetch failed|failed to fetch|network\s*error|offline)\b|网络|连接失败/i, 'network'],
  [/\b(?:HTTP\s+5\d{2}|bad gateway|service unavailable|internal server error)\b/i, 'server_error'],
  [/\b(?:enospc|ebusy|disk full|i\/o error)\b|读写失败|写入失败|读取失败|磁盘/i, 'io'],
  [/\b(?:spawn|exit code|terminated)\b|子进程|进程异常|退出码/i, 'process'],
  [/\b(?:invalid argument|invalid input)\b|参数非法|格式错误/i, 'invalid_input'],
]

const ACTION_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/
const STATIC_LOCATION_RE = /^(assets|src)\/[A-Za-z0-9._/-]{1,80}:[1-9]\d{0,5}(:[1-9]\d{0,5})?$/
const FRAME_EXTRACT_RE = /(?:^|[\s(@])(?:(?:https?:\/\/(?:tauri\.localhost|localhost(?::\d+)?|127\.0\.0\.1(?::\d+)?)|tauri:\/\/localhost)\/)?((?:assets|src)\/[A-Za-z0-9._/-]{1,80}:[1-9]\d{0,5}(?::[1-9]\d{0,5})?)(?=$|[\s)])/

export function classifyTelemetryError(scope: string): TelemetryErrorInput {
  const mapped = Object.hasOwn(SCOPE_MAP, scope) ? SCOPE_MAP[scope] : undefined
  return mapped
    ? { code: mapped.code, scope: mapped.scope, stage: mapped.stage ?? 'runtime' }
    : { code: 'UNCLASSIFIED', scope: 'unknown', stage: 'runtime' }
}

/** 仅放行短 ASCII 静态标识（命令名 / 组件名 / CSP 指令 / 标签名），拒绝路径与自由文本。 */
export function sanitizeTelemetryAction(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (!ACTION_RE.test(trimmed) || trimmed.includes('..') || /^\d+$/.test(trimmed)) return undefined
  return trimmed
}

const WRAPPER_FRAME_RE = /(?:^|\/)(?:bridge|logger|telemetry-errors)(?:-[A-Za-z0-9_-]+)?\.(?:js|ts)$/

/** 从静态 source 或 JS stack 提取本应用相对坐标（`assets/...:行[:列]` / `src/...:行[:列]`），优先跳过公共封装帧指向业务调用点。 */
export function sanitizeTelemetryLocation(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value) return undefined
  let fallback: string | undefined
  for (const rawLine of value.split(/\r?\n/).slice(0, 12)) {
    const line = rawLine.trim()
    if (!line || line.includes('..') || line.includes('\\')) continue
    const match = FRAME_EXTRACT_RE.exec(line)
    const candidate = match?.[1]
    if (!candidate || candidate.length > 96 || candidate.includes('//')) continue
    if (!STATIC_LOCATION_RE.test(candidate)) continue
    const path = candidate.slice(0, candidate.indexOf(':'))
    if (path.length > 80 || path.endsWith('/')) continue
    if (!WRAPPER_FRAME_RE.test(path)) return candidate
    fallback ??= candidate
  }
  return fallback
}

function localDiagnosticTexts(extra: unknown, fallbackMessage?: string): string[] {
  const texts: string[] = []
  if (typeof extra === 'string' && extra) {
    texts.push(extra)
  } else if (extra && typeof extra === 'object') {
    const record = extra as Record<string, unknown>
    for (const field of ['message', 'detail', 'error', 'err'] as const) {
      if (typeof record[field] === 'string' && record[field]) texts.push(record[field] as string)
    }
  }
  if (typeof fallbackMessage === 'string' && fallbackMessage) texts.push(fallbackMessage)
  return texts
}

/** 在客户端本地将错误类型或文案归类为封闭原因枚举，绝不透传原始正文。 */
export function classifyTelemetryReason(extra: unknown, fallbackMessage?: string): TelemetryErrorReason | undefined {
  if (extra && typeof extra === 'object') {
    const record = extra as Record<string, unknown>
    if (typeof record.reason === 'string' && VALID_REASONS[record.reason as TelemetryErrorReason] === true) {
      return record.reason as TelemetryErrorReason
    }
    if (typeof record.name === 'string' && Object.hasOwn(ERROR_NAME_REASONS, record.name)) {
      return ERROR_NAME_REASONS[record.name]
    }
  }
  for (const text of localDiagnosticTexts(extra, fallbackMessage)) {
    for (const [pattern, reason] of MESSAGE_REASON_RULES) {
      if (pattern.test(text)) return reason
    }
  }
  return undefined
}

export function telemetryErrorHttpStatus(extra: unknown, fallbackMessage?: string): number | undefined {
  if (extra && typeof extra === 'object') {
    const status = (extra as Record<string, unknown>).httpStatus
    if (typeof status === 'number' && Number.isInteger(status) && status >= 100 && status <= 599) {
      return status
    }
  }
  for (const text of localDiagnosticTexts(extra, fallbackMessage)) {
    const match = /\bHTTP\s+([45]\d{2})\b/i.exec(text)
    if (match) {
      const parsed = Number.parseInt(match[1], 10)
      if (parsed >= 400 && parsed <= 599) return parsed
    }
  }
  return undefined
}

function extractTelemetryAction(extra: unknown): string | undefined {
  if (!extra || typeof extra !== 'object') return undefined
  const record = extra as Record<string, unknown>
  for (const field of ['command', 'requestType', 'component', 'directive', 'resourceTag', 'action'] as const) {
    const sanitized = sanitizeTelemetryAction(record[field])
    if (sanitized) return sanitized
  }
  return undefined
}

function extractTelemetryLocation(extra: unknown): string | undefined {
  if (!extra || typeof extra !== 'object') return undefined
  const record = extra as Record<string, unknown>
  return (
    sanitizeTelemetryLocation(record.location)
    ?? sanitizeTelemetryLocation(record.source)
    ?? sanitizeTelemetryLocation(record.stack)
  )
}

export type TelemetryErrorReporter = (scope: string, extra?: unknown, message?: string) => void

/** 纯限流器：便于用确定性时钟测试；只提取受控白名单元数据，绝不透传日志正文。 */
export function createTelemetryErrorLimiter(
  send: (input: TelemetryErrorInput) => void | Promise<void>,
  now: () => number = Date.now,
): TelemetryErrorReporter {
  const lastSent = new Map<string, number>()
  const calls: number[] = []
  let reporting = false

  return (scope: string, extra?: unknown, message?: string): void => {
    if (reporting || (!isTauriRuntime() && !import.meta.env.DEV)) return
    const input = classifyTelemetryError(scope)
    const action = extractTelemetryAction(extra)
    const reason = classifyTelemetryReason(extra, message)
    const location = extractTelemetryLocation(extra)
    const httpStatus = telemetryErrorHttpStatus(extra, message)
    if (action !== undefined) input.action = action
    if (reason !== undefined) input.reason = reason
    if (location !== undefined) input.location = location
    if (httpStatus !== undefined) input.httpStatus = httpStatus
    const key = `${input.code}:${input.scope}:${input.stage}:${input.action ?? ''}:${input.reason ?? ''}:${input.location ?? ''}:${input.httpStatus ?? ''}`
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

/** 日志只传受控分类、静态标识与脱敏坐标；重复项由本层短节流并交 Rust 聚合。 */
export function reportTelemetryError(scope: string, extra?: unknown, message?: string): void {
  reportError(scope, extra, message)
}
