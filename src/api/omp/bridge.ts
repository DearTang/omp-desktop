/**
 * Tauri 运行时桥接：统一 invoke / 事件订阅入口。
 *
 * - Tauri 桌面运行时：懒加载 @tauri-apps/api，每个通道一个原生监听器、多路分发；
 * - 浏览器开发预览（pnpm dev）：回落到 mock 调度器，界面可完整浏览。
 */
import type { RawFrame } from './types'
import { webBridgeDispatch, webEventSource } from './web-bridge'
import { logError } from '@/services/logger'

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

const AUX_WINDOW_LABELS = new Set(['float-ball', 'float-panel', 'desktop-pet'])

/** 是否辅助小窗（悬浮球 / 悬浮面板 / 桌宠）：同步读取窗口标签，不依赖路由解析完成 */
export function isAuxWindow(): boolean {
  return AUX_WINDOW_LABELS.has(getTauriWindowLabel())
}

/**
 * Rust 返回的 Err(String) 在 JS 侧是「字符串拒绝」而非 Error，
 * 调用方的 `error instanceof Error` 会判否、把真实原因丢掉（只剩笼统提示）。
 * 这里统一规整为 Error，保留原始文案。
 */
function toError(cause: unknown): Error {
  if (cause instanceof Error) return cause
  if (typeof cause === 'string') return new Error(cause)
  return new Error(cause == null ? '未知错误' : String(cause))
}

/**
 * 桌面命令调用。非 Tauri 运行时的两条分流：
 * 1. 远程控制 Web 端装了 webBridge 替身（浏览器能做的：开外链 / 落盘下载）→ 用它；
 * 2. 否则是 `pnpm dev` 浏览器预览 → mock 调度器（编译期常量把守，见 loadMock）。
 * 顺序不能反：Web 产物是生产构建，DEV 恒为 false，mock 那条路在它里面根本不存在。
 */
export async function invokeCommand<T>(cmd: string, args?: EventPayload): Promise<T> {
  if (!isTauriRuntime()) {
    const bridged = webBridgeDispatch()?.(cmd, args ?? {})
    if (bridged !== undefined) return (await bridged) as T
    const mock = await loadMock()
    return mock.invokeMock<T>(cmd, args)
  }
  const { invoke } = await import('@tauri-apps/api/core')
  try {
    return await invoke<T>(cmd, args)
  } catch (cause) {
    const err = toError(cause)
    // 命令失败统一落日志（Rust 侧 Err 文案 + 命令名），排查后端问题时可全文检索
    logError('invoke', `命令 ${cmd} 失败`, { message: err.message })
    throw err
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
      logError('bridge', `通道 ${channel} 的事件处理器抛错`, { message: String(error) })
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
