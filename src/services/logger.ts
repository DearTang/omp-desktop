/**
 * 应用日志：统一转发到 Rust 侧 tauri-plugin-log（文件落盘 + 可配置保留期自动清理）。
 *
 * - 桌面运行时：经插件写入 `%LOCALAPPDATA%/<identifier>/logs/app.log`（Info 级起落盘）；
 * - 远程 Web 端：warn/error 经命令桥回传桌面文件；
 * - 浏览器预览（pnpm dev）：只走本地 console，不落盘；
 * - 插件未就绪/调用失败时进入待发队列，恢复后补写（上限 200 条防撑爆内存）；
 * - installLogger()：接管 console.error/warn、window.onerror、unhandledrejection、
 *   资源加载错误和 CSP 违规（main.ts 创建 app 前调用）。
 */
import { canInvokeCommands, getTauriWindowLabel, invokeCommand, isTauriRuntime } from '@/api/omp/bridge'
import { reportTelemetryError } from '@/services/omp/telemetry-errors'

type LogLevel = 'debug' | 'info' | 'warn' | 'error'

interface PluginLog {
  debug(message: string): Promise<void>
  info(message: string): Promise<void>
  warn(message: string): Promise<void>
  error(message: string): Promise<void>
}

interface PendingLog {
  level: LogLevel
  scope: string
  text: string
}

const MAX_PENDING = 200
/** 单个参数序列化后的字符上限 */
const MAX_ARG_CHARS = 2000
/** 拼装元数据与正文后的单条日志总字符上限 */
const MAX_LINE_CHARS = 2000
const REMOTE_THROTTLE_MS = 10_000
const FAILURE_REPORT_INTERVAL = 100
/**
 * 同类 warn/error 聚合窗口：窗口内的重复条目只计数，窗口结束后补一条汇总。
 *
 * 没有它时一次 ResizeObserver 反馈环三分钟就能写掉近千条同文日志——单文件
 * 512KB 轮转，真正有用的上下文会被整段挤掉。首条仍完整落盘（带当时的视图
 * 上下文），汇总条只补次数与首末时刻。
 */
const AGGREGATE_WINDOW_MS = 30_000
/** 聚合键上限：错误种类爆炸时按最旧淘汰，内存不随故障扩散 */
const AGGREGATE_MAX_KEYS = 64

/** 由工作台注册的视图上下文（当前会话 / 消息数 / 虚拟化 / 滚动位置） */
export type LogContextProvider = () => Record<string, unknown> | null | undefined

interface AggregateEntry {
  level: LogLevel
  scope: string
  message: string
  count: number
  firstAt: number
  lastAt: number
}

const aggregates = new Map<string, AggregateEntry>()
let aggregateTimer: ReturnType<typeof setTimeout> | null = null
let contextProvider: LogContextProvider | null = null
const RESOURCE_TAGS: Record<string, true> = {
  LINK: true, STYLE: true, SCRIPT: true, IMG: true, FONT: true, SOURCE: true,
  VIDEO: true, AUDIO: true, IFRAME: true, OBJECT: true, EMBED: true,
}

const APP_VERSION = __APP_VERSION__
const BUILD_ID = __APP_BUILD_ID__
const INSTANCE_ID = globalThis.crypto?.randomUUID?.() ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`

/**
 * 窗口标签**惰性读**：模块加载时就取会拖垮任何不完整 mock 掉
 * `@/api/omp/bridge` 的测试（缺这个导出直接抛「No export defined」）。
 * 标签在整个进程生命周期里不变，首次用到时取一次即可。
 */
let windowLabel = ''
function currentWindowLabel(): string {
  if (!windowLabel) {
    try {
      windowLabel = getTauriWindowLabel()
    } catch {
      windowLabel = ''
    }
  }
  return windowLabel
}

const pending: PendingLog[] = []
const remotePending: PendingLog[] = []
let droppedCount = 0
let remoteDroppedCount = 0
const lastRemoteAt = new Map<string, number>()
let remoteFailures = 0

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

/** 整条日志的最终收口：先遮罩完整正文，再截断，避免先切分凭据后漏遮罩。 */
function clamp(text: string): string {
  const masked = maskSecrets(text)
  if (masked.length <= MAX_LINE_CHARS) return masked
  const suffix = `…（已截断，共 ${masked.length} 字符）`
  return `${masked.slice(0, Math.max(0, MAX_LINE_CHARS - suffix.length))}${suffix}`
}

function formatLine(scope: string, message: string, extra?: unknown): string {
  const detail = serialize(extra)
  const metadata = `[v:${APP_VERSION}][b:${BUILD_ID}][w:${currentWindowLabel() || 'web'}][i:${INSTANCE_ID}]`
  const body = `[${scope}] ${message}${detail ? ` ${detail}` : ''}`
  return clamp(`${metadata} ${body}`)
}

function enqueue(queue: PendingLog[], entry: PendingLog, onDrop?: () => void): boolean {
  if (queue.length >= MAX_PENDING) {
    queue.shift()
    onDrop?.()
    return false
  }
  queue.push(entry)
  return true
}

let reportingDrops = false

async function drainPending(plugin: PluginLog): Promise<void> {
  while (pending.length > 0) {
    const entry = pending[0]
    try {
      await plugin[entry.level](entry.text)
    } catch {
      return // 写失败留在队头，等下次恢复
    }
    pending.shift()
    if (droppedCount > 0 && !reportingDrops) {
      const dropped = droppedCount
      droppedCount = 0
      reportingDrops = true
      try {
        await plugin.warn(formatLine('logger', `日志队列溢出，已丢弃 ${dropped} 条`))
      } catch {
        droppedCount += dropped
        return
      } finally {
        reportingDrops = false
      }
    }
  }
}

let draining: Promise<void> | null = null
let pluginReady: Promise<PluginLog> | null = null
const writes = new Set<Promise<void>>()

function loadPlugin(): Promise<PluginLog> {
  // 浏览器产物没有 Tauri 插件，仅在桌面写盘分支懒加载。
  pluginReady ??= import('@tauri-apps/plugin-log').catch((error: unknown) => {
    pluginReady = null
    throw error
  }) as unknown as Promise<PluginLog>
  return pluginReady
}

async function write(entry: PendingLog): Promise<void> {
  // 先同步入队，避免并发等待插件 import 时各自错过排水启动。
  if (!enqueue(pending, entry, () => { droppedCount += 1 })) return
  const task = (async () => {
    try {
      const plugin = await loadPlugin()
      // 排水互斥：并发 write 同时进循环会重复写同一条、或把未写入的条目 shift 丢掉
      draining ??= drainPending(plugin).finally(() => {
        draining = null
      })
      await draining
    } catch {
      // 插件不可用时条目已留在队列，等下一条日志触发恢复。
    }
  })()
  writes.add(task)
  try {
    await task
  } finally {
    writes.delete(task)
  }
}

/** 仅供测试：等待所有已触发的插件写入与排水结束，不使用墙钟定时器。 */
export async function flushLogWritesForTest(): Promise<void> {
  while (writes.size > 0) await Promise.allSettled([...writes])
}

let remoteDraining: Promise<void> | null = null

async function sendRemote(entry: PendingLog): Promise<void> {
  if (entry.level === 'debug' || entry.level === 'info') return
  const key = `${entry.level}:${entry.scope}`
  const now = Date.now()
  const last = lastRemoteAt.get(key)
  if (last !== undefined && now - last < REMOTE_THROTTLE_MS) return
  lastRemoteAt.set(key, now)

  if (!enqueue(remotePending, entry, () => { remoteDroppedCount += 1 })) return
  if (remoteDraining) return
  remoteDraining = drainRemote().finally(() => {
    remoteDraining = null
  })
  await remoteDraining
}

function remoteContext(scope: string): Record<string, unknown> {
  // 远程上下文只含环境元数据，绝不携带调用方传入的正文/extra。
  return {
    scope,
    appVersion: APP_VERSION,
    buildId: BUILD_ID,
    window: currentWindowLabel(),
    instance: INSTANCE_ID,
  }
}

async function deliverRemote(entry: PendingLog): Promise<boolean> {
  try {
    await invokeCommand<void>('remote_client_log', {
      level: entry.level,
      message: entry.text,
      context: remoteContext(entry.scope),
    })
    remoteFailures = 0
    return true
  } catch {
    remoteFailures += 1
    if (remoteFailures % FAILURE_REPORT_INTERVAL === 0) {
      ;(nativeConsole ?? console).error?.(`[logger] 远程日志回传持续失败，累计失败 ${remoteFailures} 次，队列 ${remotePending.length} 条`)
    }
    return false
  }
}

async function drainRemote(): Promise<void> {
  while (remotePending.length > 0) {
    const entry = remotePending.shift()!
    if (!await deliverRemote(entry)) {
      remotePending.unshift(entry)
      return
    }
  }
  if (remoteDroppedCount > 0) {
    const dropped = remoteDroppedCount
    remoteDroppedCount = 0
    // 排水仍持有互斥锁，不能重新走 sendRemote（会自等待）；直接发送且不受限流影响。
    if (!await deliverRemote({
      level: 'warn',
      scope: 'logger',
      text: formatLine('logger', `远程日志队列溢出，已丢弃 ${dropped} 条`),
    })) remoteDroppedCount += dropped
  }
}

/** 视图上下文只补调用方没写的字段，绝不覆盖真实的 requestId / tabId */
function withViewContext(extra: unknown): unknown {
  if (!contextProvider) return extra
  let context: Record<string, unknown> | null | undefined
  try {
    context = contextProvider()
  } catch {
    // 上下文读取失败不能连累日志本身：退化成原样落盘
    return extra
  }
  if (!context || Object.keys(context).length === 0) return extra
  if (extra && typeof extra === 'object' && !Array.isArray(extra)) {
    return { ...context, ...(extra as Record<string, unknown>) }
  }
  if (extra === undefined || extra === null) return context
  return { view: context, detail: extra }
}

function aggregateKey(level: LogLevel, scope: string, message: string): string {
  return `${level}\u0000${scope}\u0000${message}`
}

/** 淘汰最久未出现的聚合键：内存保护优先，丢掉的那几次数不再补汇总 */
function evictOldestAggregate(): void {
  let oldestKey = ''
  let oldestAt = Number.POSITIVE_INFINITY
  for (const [key, entry] of aggregates) {
    if (entry.lastAt < oldestAt) {
      oldestAt = entry.lastAt
      oldestKey = key
    }
  }
  if (oldestKey) aggregates.delete(oldestKey)
}

/**
 * 窗口内重复的 warn/error 只计数，返回 true 表示本次不落盘。
 * 窗口到期后的第一条按新窗口的首条处理，并当场结算旧窗口。
 */
function suppressAggregate(level: LogLevel, scope: string, message: string): boolean {
  const key = aggregateKey(level, scope, message)
  const now = Date.now()
  const entry = aggregates.get(key)
  if (!entry) {
    if (aggregates.size >= AGGREGATE_MAX_KEYS) evictOldestAggregate()
    aggregates.set(key, { level, scope, message, count: 1, firstAt: now, lastAt: now })
    scheduleAggregateSweep()
    return false
  }
  if (now - entry.firstAt < AGGREGATE_WINDOW_MS) {
    entry.count += 1
    entry.lastAt = now
    return true
  }
  flushAggregate(key, entry, now)
  if (aggregates.size >= AGGREGATE_MAX_KEYS) evictOldestAggregate()
  aggregates.set(key, { level, scope, message, count: 1, firstAt: now, lastAt: now })
  scheduleAggregateSweep()
  return false
}

/** 结算一个聚合窗口：只有重复过（count > 1）才补汇总，首条已单独落盘 */
function flushAggregate(key: string, entry: AggregateEntry, now: number): void {
  aggregates.delete(key)
  if (entry.count <= 1) return
  output(entry.level, entry.scope, `同类日志聚合：${entry.message}`, {
    aggregate: {
      count: entry.count,
      windowMs: now - entry.firstAt,
      firstAt: new Date(entry.firstAt).toISOString(),
      lastAt: new Date(entry.lastAt).toISOString(),
    },
  })
}

function sweepAggregates(now: number): void {
  for (const [key, entry] of aggregates) {
    if (now - entry.lastAt >= AGGREGATE_WINDOW_MS) flushAggregate(key, entry, now)
  }
  if (aggregates.size > 0) scheduleAggregateSweep()
}

/** 按需启动巡检：没有聚合条目时不常驻定时器，模块在测试里被反复加载也不会留下空转 */
function scheduleAggregateSweep(): void {
  if (aggregateTimer !== null) return
  aggregateTimer = setTimeout(() => {
    aggregateTimer = null
    sweepAggregates(Date.now())
  }, AGGREGATE_WINDOW_MS + 500)
}

/** 注册视图上下文提供者（工作台挂载时注册、卸载时传 null） */
export function registerLogContext(provider: LogContextProvider | null): void {
  contextProvider = provider
}

/** 仅供测试：结算已过窗口的聚合条目，不依赖真实定时器 */
export function flushLogAggregatesForTest(now = Date.now()): void {
  sweepAggregates(now)
}

/** 仅供测试：清空聚合状态与上下文注册 */
export function resetLogAggregatesForTest(): void {
  aggregates.clear()
  if (aggregateTimer !== null) {
    clearTimeout(aggregateTimer)
    aggregateTimer = null
  }
  contextProvider = null
}

function emit(level: LogLevel, scope: string, message: string, extra?: unknown): void {
  if (level === 'error') reportTelemetryError(scope, extra, message)
  if ((level === 'warn' || level === 'error') && suppressAggregate(level, scope, message)) return
  const enriched = level === 'warn' || level === 'error' ? withViewContext(extra) : extra
  output(level, scope, message, enriched)
}

/** 实际输出（聚合汇总也走这里，不再经过聚合判断） */
function output(level: LogLevel, scope: string, message: string, extra?: unknown): void {
  const text = formatLine(scope, message, extra)
  if (isTauriRuntime()) {
    void write({ level, scope, text })
    return
  }
  // 必须走包装前扒下来的原生通道：console[level] 在接管后是包装器自身，会无限自递归。
  ;(nativeConsole ?? console)[level]?.(text)
  if (!import.meta.env.DEV && canInvokeCommands()) {
    void sendRemote({ level, scope, text })
  }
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

/** 资源地址不读用户正文；字体元素没有统一 src/href 属性，只保留 tagName。 */
function resourceName(target: EventTarget | null): string | null {
  const element = target instanceof Element ? target : (target && typeof (target as Element).tagName === 'string' ? target as Element : null)
  const tag = element?.tagName ?? ''
  if (!RESOURCE_TAGS[tag] && !tag.includes('FONT')) return null
  const url = element?.getAttribute('src') ?? element?.getAttribute('href') ?? ''
  return `${tag.toLowerCase()}${url ? `: ${url}` : ''}`
}

/** 资源类型只落封闭枚举，不携带资源地址/文件名。 */
function resourceKindOf(tag: string): string {
  const lower = tag.toLowerCase()
  if (lower === 'img' || lower === 'script' || lower === 'link' || lower === 'style') return lower
  if (lower.includes('font')) return 'font'
  if (lower === 'video' || lower === 'audio' || lower === 'source' || lower === 'iframe') return 'media'
  return 'other'
}

/** 资源 scheme 只取协议头，不携带路径；本地盘符路径归为 file。 */
function resourceSchemeOf(url: string): string {
  if (!url) return 'unknown'
  if (url.startsWith('/') || url.startsWith('assets/')) return 'bundled'
  if (url.startsWith('http://')) return 'http'
  if (url.startsWith('https://')) return 'https'
  if (url.startsWith('data:')) return 'data'
  if (url.startsWith('blob:')) return 'blob'
  if (url.startsWith('tauri:')) return 'tauri'
  if (url.startsWith('file:') || /^[A-Za-z]:[\\/]/.test(url)) return 'file'
  return 'other'
}

/** 资源失败来源只落封闭枚举，不读取 URL 或文件路径。 */
function resourceDetailOf(element: Element | null, tag: string, scheme: string): string {
  if (tag.toLowerCase() !== 'img') return 'resource_ui'
  if (element?.closest('.message-prose')) {
    return scheme === 'http' || scheme === 'https' ? 'resource_markdown_remote' : 'resource_markdown_local'
  }
  if (
    element?.closest(
      '.user-images, .tool-images, .image-chip, .welcome-image-thumb, .image-viewer-overlay, .app-image-viewer, .file-view-image',
    )
  ) {
    return 'resource_attachment'
  }
  return 'resource_ui'
}

/** 接管全局错误通道（幂等）；console.log/info 保持原生，避免接管正常输出。 */
export function installLogger(): void {
  if (installed) return
  installed = true

  // 按名抓函数引用而不是 { ...console }：原型链 console（Node/jsdom）自身属性为空，
  // spread 快照是空对象，后续 .bind / emit 调用直接 TypeError（回归：ocr 第三轮审计）
  const originalWarn = typeof console.warn === 'function' ? console.warn.bind(console) : null
  const originalError = typeof console.error === 'function' ? console.error.bind(console) : null
  nativeConsole = {
    debug: typeof console.debug === 'function' ? console.debug.bind(console) : null,
    info: typeof console.info === 'function' ? console.info.bind(console) : null,
    warn: originalWarn, error: originalError,
  }
  console.error = (...args: unknown[]) => {
    originalError?.(...args)
    emit('error', 'console', args.map(argToString).join(' '))
  }
  console.warn = (...args: unknown[]) => {
    originalWarn?.(...args)
    emit('warn', 'console', args.map(argToString).join(' '))
  }

  // 资源加载失败的 error 事件不冒泡，必须挂在捕获阶段才能截获 <img>/<script>/<link> 失败；
  // 普通脚本异常直接派发在 window 自身，捕获阶段同样只触发一次。
  window.addEventListener('error', (event) => {
    // ResizeObserver 的循环告警是浏览器良性提示：布局稳定后会自行收敛，不是应用故障。
    // 落盘或上报只会淹没真错误（2026-12 取证：一周 6.5 万条，占 ERROR 总量 95%）
    if (typeof event.message === 'string' && event.message.startsWith('ResizeObserver loop')) return
    const resource = resourceName(event.target)
    if (resource) {
      const resourceTag = resource.split(':')[0]
      const url = event.target instanceof Element
        ? (event.target.getAttribute('src') ?? event.target.getAttribute('href') ?? '')
        : ''
      const resourceScheme = resourceSchemeOf(url)
      emit('error', 'resource', `资源加载失败：${resource}`, {
        resourceTag,
        resourceKind: resourceKindOf(resourceTag),
        resourceScheme,
        detail: resourceDetailOf(event.target instanceof Element ? event.target : null, resourceTag, resourceScheme),
      })
      return
    }
    // 捕获阶段会收到所有 DOM 子节点的非冒泡 error 事件；非资源标签的节点事件不属于 window 脚本异常。
    if (event.target instanceof Node) return
    const error = event.error
    emit('error', 'window', event.message || '脚本异常', {
      source: `${event.filename}:${event.lineno}:${event.colno}`,
      ...(error instanceof Error
        ? { name: error.name, message: error.message, stack: error.stack }
        : { message: event.message }),
    })
  }, true)
  window.addEventListener('unhandledrejection', (event) => {
    const reason = event.reason
    // 带上堆栈：只有一行文案时无法定位是谁漏了 catch（现存「会话已关闭」即如此）
    emit('error', 'promise', `未处理的 Promise 拒绝：${argToString(reason)}`, {
      ...(reason instanceof Error
        ? { name: reason.name, message: reason.message, ...(reason.stack ? { stack: reason.stack } : {}) }
        : { message: argToString(reason) }),
    })
  })
  window.addEventListener('securitypolicyviolation', (event) => {
    emit('error', 'csp', '内容安全策略违规', {
      directive: event.effectiveDirective,
      blockedUri: event.blockedURI,
      disposition: event.disposition,
    })
  })
}
