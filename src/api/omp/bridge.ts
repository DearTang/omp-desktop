/**
 * Tauri 运行时桥接：统一 invoke / 事件订阅入口。
 *
 * - Tauri 桌面运行时：懒加载 @tauri-apps/api，每个通道一个原生监听器、多路分发；
 * - 浏览器开发预览（pnpm dev）：回落到 mock 调度器，界面可完整浏览。
 */
import type { RawFrame, TelemetryErrorDetail } from './types'
import { webBridgeDispatch, webEventSource } from './web-bridge'
import { logError, logWarn } from '@/services/logger'

type EventPayload = Record<string, unknown>
type EventHandler = (payload: EventPayload) => void

const handlers = new Map<string, Set<EventHandler>>()
/** 进行中的原生注册也缓存为 Promise：先同步占位再 await，消除并发订阅同通道时的重复注册（TOCTOU） */
const channelUnlistens = new Map<string, Promise<() => void>>()

export { canInvokeCommands } from './web-bridge'

export function isTauriRuntime(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window
}

/**
 * 浏览器预览（`pnpm dev` 直接开浏览器）的 mock 调度器。
 *
 * 关键在用**编译期**常量 `import.meta.env.DEV` 把守，而不是运行时的
 * `isTauriRuntime()`：后者对打包器来说不可判定，那 27KB 假数据会作为独立
 * chunk 原样发给每个桌面用户却永不执行。生产构建把 DEV 折叠成 false 后，
 * 三元表达式整体不可达，rolldown 会连同 `import('./mock')` 一起删掉。
 */
async function loadMock(): Promise<typeof import('./mock')> {
  const mock = import.meta.env.DEV ? await import('./mock') : null
  if (!mock) {
    throw new Error('非 Tauri 运行时缺少 mock 调度器（mock 仅供 pnpm dev 浏览器预览使用）')
  }
  return mock
}

/** 当前 webview 所属的 Tauri 窗口标签（浏览器预览 / 取不到时为空串） */
export function getTauriWindowLabel(): string {
  const metadata = (window as unknown as {
    __TAURI_INTERNALS__?: {
      metadata?: { currentWindow?: { label?: string }; currentWebview?: { windowLabel?: string } }
    }
  }).__TAURI_INTERNALS__?.metadata
  // 主取 currentWindow.label，兼容 currentWebview.windowLabel（不同版本注入字段名差异）
  return metadata?.currentWindow?.label ?? metadata?.currentWebview?.windowLabel ?? ''
}

const AUX_WINDOW_LABELS: Record<string, true> = {
  'float-ball': true,
  'float-panel': true,
  'desktop-pet': true,
  'desktop-activity': true,
  'desktop-notice': true,
}

/** 是否辅助小窗（悬浮球 / 悬浮面板 / 桌宠 / 桌面提示窗）：同步读取窗口标签，不依赖路由解析完成 */
export function isAuxWindow(): boolean {
  return AUX_WINDOW_LABELS[getTauriWindowLabel()] === true
}

/**
 * Rust 返回的 Err(String) 在 JS 侧是「字符串拒绝」而非 Error，
 * 调用方的 `error instanceof Error` 会判否、把真实原因丢掉（只剩笼统提示）。
 * 这里统一规整为 Error，保留原始文案。
 */
function toError(cause: unknown): Error {
  if (cause instanceof Error) return cause
  if (typeof cause === 'string') return new Error(cause)
  if (cause && typeof cause === 'object') {
    const record = cause as Record<string, unknown>
    const message = typeof record.message === 'string' ? record.message : String(cause)
    const error = new Error(message)
    if (typeof record.code === 'string') (error as Error & { code?: string }).code = record.code
    return error
  }
  return new Error(cause == null ? '未知错误' : String(cause))
}

interface CommandTelemetryContext {
  /** 调用点显式声明的受控细分上下文（如 manual-qa 探测 docs 目录）。 */
  detail?: TelemetryErrorDetail
}

/**
 * 桌面命令调用。非 Tauri 运行时的两条分流：
 * 1. 远程控制 Web 端装了 webBridge 替身（浏览器能做的：开外链 / 落盘下载）→ 用它；
 * 2. 否则是 `pnpm dev` 浏览器预览 → mock 调度器（编译期常量把守，见 loadMock）。
 * 顺序不能反：Web 产物是生产构建，DEV 恒为 false，mock 那条路在它里面根本不存在。
 */
export async function invokeCommand<T>(cmd: string, args?: EventPayload, telemetry?: CommandTelemetryContext): Promise<T> {
  if (!isTauriRuntime()) {
    const bridged = webBridgeDispatch()?.(cmd, args ?? {})
    if (bridged !== undefined) return (await bridged) as T
    const mock = await loadMock()
    return mock.invokeMock<T>(cmd, args)
  }
  const { invoke } = await import('@tauri-apps/api/core')
  try {
    return await invoke<T>(cmd, args ?? {})
  } catch (cause) {
    const err = toError(cause)
    // 命令失败统一落日志（Rust 侧 Err 文案 + 命令名），排查后端问题时可全文检索。
    //
    // 但**级别按失败性质分流**，否则预期性失败会把 app-error.log 刷爆：
    // 配额/登录态类命令每 30s 一轮全源查询，「未登录该账号」「未配置查询地址」
    // 是用户尚未完成配置的正常状态，不是故障。实测 2026-11-19 一天
    // quota_query_test 刷了 1782 条 ERROR、minimax_reset_status 538 条，
    // 真正的故障被埋在里面看不见。这类降为 WARN；其余仍按 ERROR。
    //
    // 同一命令短时间内重复同一文案时只落第一条：降级后仍是每 30s 一条，
    // 限流让日志反映"发生过"而不淹没有用信息。
    if (isExpectedFailure(cmd, err.message)) {
      logExpectedFailure(cmd, err.message)
    } else if (shouldLogFailure(cmd, err.message, Date.now())) {
      // 真故障保留 ERROR 档，但同一命令 + 同一文案 10 分钟内只落一条：
      // 配额轮询对失败源放宽到 5 分钟一轮，不限流的话一个失败源一天刷上百条，
      // 还是会把真正的故障埋掉（2026-12 日志取证：QUOTA_NETWORK 一天 60+ 条）。
      // name 让遥测按错误类型结构化归类（TypeError/AbortError…），不必靠文案正则猜。
      // stack 供遥测提取调用点（脱敏为静态坐标）；message 仍按原样落日志。
      logError('invoke', `命令 ${cmd} 失败`, {
        command: cmd,
        name: err.name,
        message: err.message,
        code: (err as Error & { code?: string }).code,
        detail: telemetry?.detail,
        stack: new Error().stack,
      })
    }
    throw err
  }
}

/**
 * 预期性失败：用户尚未完成配置 / 尚未登录某账号时的正常返回。
 *
 * 这些文案由 Rust 侧在 quota / *_reset_status 系列命令里给出，判据是文案模式
 * 而不是命令名——同一命令也能返回真故障（网络错误、HTTP 5xx），那些仍要走 ERROR。
 * 导出供单测直接覆盖判定表（改错一个词就会把真故障降级成 WARN，无人发现）。
 */
export function isExpectedFailure(cmd: string, message: string): boolean {
  if (EXPECTED_FAILURE_COMMANDS[cmd] !== true) return false
  if (EXPECTED_FAILURE_PATTERNS.some((pattern) => pattern.test(message))) return true
  const scoped = SCOPED_EXPECTED_FAILURE_PATTERNS[cmd]
  return Boolean(scoped?.some((pattern) => pattern.test(message)))
}

/** 会返回「未配置/未登录/环境不满足」这类预期性失败的命令（轮询或状态查询，失败不影响其它功能） */
export const EXPECTED_FAILURE_COMMANDS: Record<string, true> = {
  quota_query_test: true,
  quota_refresh_all: true,
  minimax_reset_status: true,
  zcode_reset_status: true,
  // 非 git 目录 / 未安装 git 是项目状态，面板按空态降级，不是故障
  git_status: true,
  git_branches: true,
  git_worktree_list: true,
  // daemon 探针是可选增强：daemon 没运行或正忙时读不到，性能面板自行降级
  omp_daemon_units: true,
  // 文件树探测不存在的子目录（如真机测试探测 docs）：缺失目录是项目状态，不是故障
  list_project_dir: true,
}

/** 预期性失败的文案特征（Rust 侧同源文案，见 quota/mod.rs、minimax_reset.rs、zcode_reset.rs）。
 *  只匹配"用户还没配好"这一族——网络失败、HTTP 状态码、超时都不在其中，
 *  那些是真故障，必须留在 ERROR 档。 */
export const EXPECTED_FAILURE_PATTERNS = [
  /尚未获取/,
  /尚未捕获/,
  /尚未登录/,
  /未配置/,
  /请先登录/,
  /请先在/,
  /请先填写/,
  /还是空的/,
  // Base URL 填成相对路径（最常见：只写了 /api/user/self）：
  // Rust 侧文案是「查询地址不是合法的 URL：…（relative URL without a base）」
  /不是合法的 URL/,
  /只支持 http\/https/,
  // 套餐订阅态缺失（MiniMax code 2062 / 未订阅 Coding Plan）：配置/账号状态，非程序故障
  /no active token plan subscription/i,
  /未订阅 Coding Plan/,
  // 非 git 项目：git_status / git_branches / git_worktree_list 的原生文案
  /not a git repository/,
  // omp daemon 探针超时或未输出有效数据：daemon 未运行、正在更新或正忙，可选增强项降级
  /读取 omp daemon 探针超时/,
  /omp daemon 探针未返回有效数据/,
]

/** 仅对特定只读探测命令生效的预期性失败模式（不放进全局表，避免配额/启动等命令误命中）。 */
const GIT_MISSING_WORKSPACE = /工作区目录不存在或不可访问/
/** 上游凭据失效（API 返回 code=1000「身份验证失败」等）：账号状态，需用户重新登录 / 填 Key，非程序故障 */
const QUOTA_AUTH_FAILED = /身份验证失败|认证失败|鉴权失败|登录已过期|登录失效|未授权/
export const SCOPED_EXPECTED_FAILURE_PATTERNS: Record<string, readonly RegExp[]> = {
  // 配额是轮询命令：凭据失效不折腾程序，但每 5 分钟一轮会按 ERROR 刷满 app-error.log
  quota_query_test: [QUOTA_AUTH_FAILED],
  quota_refresh_all: [QUOTA_AUTH_FAILED],
  git_status: [GIT_MISSING_WORKSPACE],
  git_branches: [GIT_MISSING_WORKSPACE],
  git_worktree_list: [GIT_MISSING_WORKSPACE],
  list_project_dir: [/目录不存在或不可访问/],
}

/** 预期性失败的限流窗：同一命令 + 同一文案在此窗口内只落一条 */
const EXPECTED_FAILURE_DEDUPE_MS = 10 * 60_000
const MAX_FAILURE_THROTTLE_ENTRIES = 500
const expectedFailureLastLogged = new Map<string, number>()

/**
 * 限流判定：这条要不要落日志。`now` 由调用方给（毫秒时间戳）——纯函数才能被单测
 * 驱动，否则只能等真实 10 分钟。
 *
 * 预期失败（WARN）与非预期真故障（ERROR）共用这张表：同一条命令 + 同一文案
 * 10 分钟内只落第一条，限流键互不冲突。
 */
export function shouldLogFailure(cmd: string, message: string, now: number): boolean {
  const key = `${cmd}\u0000${message}`
  if ((expectedFailureLastLogged.get(key) ?? 0) + EXPECTED_FAILURE_DEDUPE_MS > now) return false
  // shortcut: 超限按插入序淘汰最旧键，只损失其限流记忆，不会丢失新的故障记录。
  if (expectedFailureLastLogged.size >= MAX_FAILURE_THROTTLE_ENTRIES) {
    expectedFailureLastLogged.delete(expectedFailureLastLogged.keys().next().value!)
  }
  expectedFailureLastLogged.set(key, now)
  return true
}

/** 旧名保留：既有单测与调用方按预期失败语义使用，行为同 shouldLogFailure */
export const shouldLogExpectedFailure = shouldLogFailure

/** 清空限流表。只给测试用：用例之间要干净的起点，生产无调用方。 */
export function resetExpectedFailureThrottleForTests(): void {
  expectedFailureLastLogged.clear()
}

function logExpectedFailure(cmd: string, message: string): void {
  if (shouldLogExpectedFailure(cmd, message, Date.now())) {
    logWarn('invoke', `命令 ${cmd} 返回预期性失败（未配置 / 未登录 / 环境不满足）`, { message })
  }
}

function dispatch(channel: string, payload: EventPayload): void {
  const set = handlers.get(channel)
  if (!set) return
  // 逐个 handler 隔离：omp-frame 等通道是多会话共享的，一个会话的 handler 抛错
  // 会连带饿死其它会话这一帧的投递，而流式帧丢了不会补发。
  // 同时复制一份集合，允许 handler 在回调里退订自己。
  for (const handler of [...set]) {
    try {
      handler(payload)
    } catch (error) {
      logError('bridge', `通道 ${channel} 的事件处理器抛错`, { operation: 'event_handler', message: String(error) })
    }
  }
}

function ensureChannelListener(channel: string): Promise<() => void> {
  let pending = channelUnlistens.get(channel)
  if (!pending) {
    pending = (async () => {
      const { listen } = await import('@tauri-apps/api/event')
      const unlisten = await listen<EventPayload>(channel, (event) => {
        dispatch(channel, (event.payload ?? {}) as EventPayload)
      })
      return unlisten as () => void
    })()
    channelUnlistens.set(channel, pending)
    // 注册失败（IPC 抖动、窗口销毁）时必须把槽位清掉，否则这个 Promise 被永久缓存，
    // 该通道此后再也订阅不上且无法恢复（辅助小窗重建后事件全丢）。
    pending.catch(() => {
      if (channelUnlistens.get(channel) === pending) channelUnlistens.delete(channel)
    })
  }
  return pending
}

/**
 * 订阅后端事件通道。channel 与 Rust 侧 emit 的名称一致：
 * `omp-frame` / `omp-log` / `omp-exit` / `pty-output` / `pty-exit`。
 */
export async function listenChannel(channel: string, handler: EventHandler): Promise<() => void> {
  if (!isTauriRuntime()) {
    const viaWeb = webEventSource()?.(channel, handler)
    if (viaWeb) return viaWeb
    const mock = await loadMock()
    return mock.subscribeMock(channel, handler)
  }
  // 只 await 一次是不够的：挂起期间另一个订阅者可能刚好退订，把原生监听拆掉
  // 并清空了槽位。直接往下走会把 handler 登记到一个已经没有原生监听的通道上，
  // 此后该通道彻底静默、且没有任何自愈路径。确认槽位没被换掉，否则重新注册。
  // 比较的是表里那个 Promise 本身（表存的就是注册中的 Promise），不是 await 后的值。
  let registered = ensureChannelListener(channel)
  await registered
  while (channelUnlistens.get(channel) !== registered) {
    registered = ensureChannelListener(channel)
    await registered
  }
  let set = handlers.get(channel)
  if (!set) {
    set = new Set()
    handlers.set(channel, set)
  }
  set.add(handler)
  return () => {
    set?.delete(handler)
    // 最后一个订阅者退订时把原生监听也拆掉，否则 channelUnlistens 是一张只写不读的表，
    // 辅助小窗反复开关会在 webview 里留下多个永不释放的原生监听
    if (set && set.size === 0) {
      if (handlers.get(channel) === set) handlers.delete(channel)
      const off = channelUnlistens.get(channel)
      if (off) {
        channelUnlistens.delete(channel)
        void off.then((fn) => fn()).catch(() => undefined)
      }
    }
  }
}

/**
 * 从辅助窗口向主窗口回传一条请求（emit 到全局通道，主窗口 listenChannel 收）。
 *
 * 与 pet-bridge 的 notifyPetReload 同构：辅助窗口没有主窗口 store 的写权限，
 * 只把「意图」发出去，由主窗口落库并广播结果——单一真源留在主窗口。
 * 浏览器预览下无人接收，静默忽略（与其它辅助窗口能力一致）。
 */
export async function emitChannelRequest(channel: string, payload: EventPayload): Promise<void> {
  if (!isTauriRuntime()) return
  const { emit } = await import('@tauri-apps/api/event')
  await emit(channel, payload)
}

/** 解析一行 NDJSON 帧；非法行返回 null */
export function parseFrame(line: string): RawFrame | null {
  if (!line.trim()) return null
  try {
    const parsed: unknown = JSON.parse(line)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as RawFrame
    }
    return null
  } catch {
    return null
  }
}
