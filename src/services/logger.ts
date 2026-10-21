/**
 * 应用日志：统一转发到 Rust 侧 tauri-plugin-log（文件落盘 + 3 天保留自动清理）。
 *
 * - 桌面运行时：经插件写入 `%LOCALAPPDATA%/<identifier>/logs/app.log`（Info 级起落盘）；
 * - 浏览器预览（pnpm dev）：只走本地 console，不落盘；
 * - 插件未就绪/调用失败时进入待发队列，恢复后补写（上限 200 条防撑爆内存）；
 * - installLogger()：接管 console.error/warn、window.onerror、unhandledrejection，
 *   未捕获异常同样落盘（main.ts 创建 app 前调用）。
 */
import { isTauriRuntime } from '@/api/omp/bridge'

type LogLevel = 'debug' | 'info' | 'warn' | 'error'

interface PluginLog {
  debug(message: string): Promise<void>
  info(message: string): Promise<void>
  warn(message: string): Promise<void>
  error(message: string): Promise<void>
}

const MAX_PENDING = 200
/** 单个参数序列化后的字符上限 */
const MAX_ARG_CHARS = 2000
/**
 * 单条日志的字符上限。
 * console.warn(x, y, z) 会把每个参数各截 2000 再拼起来，仍能到 6000+；
 * 而单个日志文件才 512KB —— 一条失控的告警（把整个 store 序列化进来那种）
 * 就能挤掉几十条正常记录，所以必须在**拼完之后**再对整条收一次口。
 */
const MAX_LINE_CHARS = 2000

const pending: { level: LogLevel; text: string }[] = []

/** 值序列化为单行文本（截断 MAX_ARG_CHARS 字符），失败时降级 String() */
function serialize(value: unknown): string {
  if (value === undefined || value === null) return ''
  let text: string
  try {
    text = typeof value === 'string' ? value : JSON.stringify(value)
  } catch {
    text = String(value)
  }
  return text.length > MAX_ARG_CHARS ? `${text.slice(0, MAX_ARG_CHARS)}…` : text
}

function argToString(value: unknown): string {
  if (typeof value === 'string') return value
  if (value instanceof Error) return value.stack || `${value.name}: ${value.message}`
  return serialize(value) || String(value)
}

function formatLine(scope: string, message: string, extra?: unknown): string {
  const detail = serialize(extra)
  return clamp(`[${scope}] ${message}${detail ? ` ${detail}` : ''}`)
}

/**
 * 凭据遮罩。落盘前的最后一道。
 *
 * 日志本身有收口（每条 2000 字符），但 Rust 侧的错误串是**原文**进来的
 * （`bridge.ts` 把 `Err(String)` 原样交给 log），而错误串里可能带完整请求 URL。
 * 通用 HTTP 配额源支持把凭据渲染进 URL（`QuotaSource.extraVars` 的 `{{name}}`），
 * 2000 字符足够把一个 `Authorization: Bearer sk-…` 整个写进 app.log。
 *
 * 日志是要被贴到 Issue 里的东西，宁可遮多一点也不要漏。
 */
const SECRET_PATTERNS: Array<[RegExp, string]> = [
  [/\b(bearer|token|authorization)\s*[:=]?\s*[A-Za-z0-9._-]{8,}/gi, '$1 <已遮罩>'],
  [/\bsk-[A-Za-z0-9._-]{8,}/g, 'sk-<已遮罩>'],
  [/\b(ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}\b/g, '<已遮罩>'],
]

function maskSecrets(text: string): string {
  let out = text
  for (const [pattern, replacement] of SECRET_PATTERNS) out = out.replace(pattern, replacement)
  return out
}

/** 整条日志的最终收口：先遮罩凭据，再截断并标注丢了多少 */
function clamp(text: string): string {
  const masked = maskSecrets(text)
  if (masked.length <= MAX_LINE_CHARS) return masked
  return `${masked.slice(0, MAX_LINE_CHARS)}…（已截断，共 ${masked.length} 字符）`
}

function enqueue(level: LogLevel, text: string): void {
  if (pending.length >= MAX_PENDING) {
    pending.shift()
  }
  pending.push({ level, text })
}

async function drainPending(plugin: PluginLog): Promise<void> {
  while (pending.length > 0) {
    try {
      await plugin[pending[0].level](pending[0].text)
    } catch {
      return // 写失败留在队头，等下次恢复
    }
    pending.shift()
  }
}

let draining: Promise<void> | null = null

async function write(level: LogLevel, text: string): Promise<void> {
  try {
    const plugin = (await import('@tauri-apps/plugin-log')) as unknown as PluginLog
    enqueue(level, text)
    // 排水互斥：并发 write 同时进循环会重复写同一条、或把未写入的条目 shift 丢掉
    draining ??= drainPending(plugin).finally(() => {
      draining = null
    })
    await draining
  } catch {
    enqueue(level, text)
  }
}

function emit(level: LogLevel, scope: string, message: string, extra?: unknown): void {
  const text = formatLine(scope, message, extra)
  if (!isTauriRuntime()) {
    // 必须走包装前扒下来的原生通道：console[level] 在接管后是包装器自身，会无限自递归。
    // 快照级别可能缺失（原型链 console 抓不到），缺失就静默跳过。
    ;(nativeConsole ?? console)[level]?.(text)
    return
  }
  void write(level, text)
}

export function logDebug(scope: string, message: string, extra?: unknown): void {
  emit('debug', scope, message, extra)
}

export function logInfo(scope: string, message: string, extra?: unknown): void {
  emit('info', scope, message, extra)
}

export function logWarn(scope: string, message: string, extra?: unknown): void {
  emit('warn', scope, message, extra)
}

export function logError(scope: string, message: string, extra?: unknown): void {
  emit('error', scope, message, extra)
}

let installed = false

/** 接管前扒下来的原生 console 快照：emit 落 console 必须用它，否则 warn → 包装器 → emit 无限自递归（每层加一个 [console] 前缀直到爆栈，整页白屏）。方法可能缺失（Node/jsdom 的 console 方法在原型链上，spread 拿不到），按 null 处理 */
let nativeConsole: { [level in LogLevel]: ((...args: unknown[]) => void) | null } | null = null

/** 接管全局错误通道（幂等）：console.error/warn、脚本异常、未处理的 Promise 拒绝 */
export function installLogger(): void {
  if (installed) return
  installed = true

  // 按名抓函数引用而不是 { ...console }：原型链 console（Node/jsdom）自身属性为空，
  // spread 快照是空对象，后续 .bind / emit 调用直接 TypeError（回归：ocr 第三轮审计）
  const originalDebug = typeof console.debug === 'function' ? console.debug.bind(console) : null
  const originalInfo = typeof console.info === 'function' ? console.info.bind(console) : null
  const originalWarn = typeof console.warn === 'function' ? console.warn.bind(console) : null
  const originalError = typeof console.error === 'function' ? console.error.bind(console) : null
  nativeConsole = { debug: originalDebug, info: originalInfo, warn: originalWarn, error: originalError }
  console.error = (...args: unknown[]) => {
    originalError?.(...args)
    emit('error', 'console', clamp(args.map(argToString).join(' ')))
  }
  console.warn = (...args: unknown[]) => {
    originalWarn?.(...args)
    emit('warn', 'console', clamp(args.map(argToString).join(' ')))
  }

  window.addEventListener('error', (event) => {
    emit('error', 'window', event.message || '脚本异常', {
      source: `${event.filename}:${event.lineno}:${event.colno}`,
    })
  })
  window.addEventListener('unhandledrejection', (event) => {
    emit('error', 'promise', `未处理的 Promise 拒绝：${argToString(event.reason)}`)
  })
}
