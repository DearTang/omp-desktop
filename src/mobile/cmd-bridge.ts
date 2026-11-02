/**
 * 手机端命令代理桥：把 `invokeCommand` / `listenChannel` 接到 relay 的 `__cmd__` 帧通道。
 *
 * 与桌面端 `services/omp/remote-host.ts` 对称的另一半。帧全部借用既有
 * `data` 通道的保留 tab（见 Rust 侧 `REMOTE_CMD_TAB`），relay 零改动：
 *
 * - 上行 `cmd_request {reqId, cmd, args}` / `event_subscribe {channels}`；
 * - 下行 `cmd_response {reqId, ok, result|error}` / `event_push {channel, payload}`。
 *
 * 会话帧（omp 的 NDJSON）不走这里——Rust 逐帧转发的 data 流已经在了，
 * `feedSessionFrameEvent` 把它反向适配成桌面事件的形状
 * （`{tabId, frame}` / `{tabId, code}`），桌面组件的 store 因此完全无感：
 * 它以为自己监听的是本地 `omp-frame` 事件。
 */
import {
  installWebBridge,
  installWebEventSource,
  type WebCommandDispatch,
} from '@/api/omp/web-bridge'
import type { RemoteTransport } from './transport'

/** 与 Rust 侧 `remote::REMOTE_CMD_TAB` 同值。 */
export const REMOTE_CMD_TAB = '__cmd__'

/**
 * 服务端公告的保留 tab。relay 切换网页版本时借它向在线手机广播
 * 「有新版本」——与会话帧、命令帧共用 data 通道，relay 无需新帧类型。
 */
export const REMOTE_NOTICE_TAB = '__notice__'

interface CmdResponseFrame {
  t: 'cmd_response'
  reqId: string
  ok: boolean
  result?: unknown
  error?: string
}
interface EventPushFrame {
  t: 'event_push'
  channel: string
  payload: Record<string, unknown>
}
/** 桌面端握手应答：版本 + 能力集。 */
export interface CmdHello {
  /** 桌面端应用版本（如 1.76.0） */
  version: string
  /** 桌面端支持的能力标识；远程端据此决定启用哪些界面 */
  capabilities: string[]
}
interface CmdHelloFrame {
  t: 'cmd_hello'
  hello: CmdHello
}
type CmdInbound = CmdResponseFrame | EventPushFrame | CmdHelloFrame

/**
 * 握手超时。
 *
 * 比普通命令短得多：握手是「桌面端在不在、支不支持」的一次判定，
 * 让用户等 60 秒才知道对面太旧是糟糕的体验。8 秒足够本地网络往返。
 */
const HANDSHAKE_TIMEOUT = 8_000

/** 远程端（网页）自身的版本号：构建期常量。 */
const CLIENT_VERSION = __APP_VERSION__

/** 桌面端握手信息（收到后缓存；未握手时为 null）。 */
let desktopHello: CmdHello | null = null
/** 等待握手的等待者（多个并发调用共享同一次握手）。 */
let helloWaiters: Array<(hello: CmdHello | null) => void> = []

/**
 * 命令超时。桌面命令大多毫秒级，但探测类（test_provider_connection）、
 * 走 LLM 的（omp_commit_generate）会到几十秒；会话 RPC 不经过这里
 * （store 的 request 走 data 帧 + 180s 超时），60s 只管配置与动作命令。
 */
const REQUEST_TIMEOUT = 60_000

let seq = 0
const pendingCmd = new Map<string, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: number }>()

/** channel → handler 集合。空集合的通道整个删除，保证订阅表=真实需求。 */
const channelHandlers = new Map<string, Set<(p: Record<string, unknown>) => void>>()

let transport: RemoteTransport | null = null

/** store.start() 建立 transport 后绑定；断开重连由同一个实例复用。 */
export function bindCmdTransport(next: RemoteTransport): void {
  transport = next
}

function sendFrame(payload: Record<string, unknown>): void {
  transport?.sendToTab(REMOTE_CMD_TAB, JSON.stringify(payload))
}

function requestRemote(cmd: string, args: Record<string, unknown>): Promise<unknown> {
  const reqId = `c-${Date.now().toString(36)}-${seq++}`
  return new Promise((resolve, reject) => {
    const timer = window.setTimeout(() => {
      pendingCmd.delete(reqId)
      reject(new Error(`远程命令 ${cmd} 超时`))
    }, REQUEST_TIMEOUT)
    pendingCmd.set(reqId, { resolve, reject, timer })
    sendFrame({ t: 'cmd_request', reqId, cmd, args })
  })
}

/** `__cmd__` data 帧入口（store.onData 分流到这里）。非法帧静默丢弃。 */
export function ingestCmdFrame(payload: string): void {
  let frame: CmdInbound
  try {
    frame = JSON.parse(payload) as CmdInbound
  } catch {
    return
  }
  if (frame.t === 'cmd_response') {
    const waiter = pendingCmd.get(frame.reqId)
    if (!waiter) return
    pendingCmd.delete(frame.reqId)
    window.clearTimeout(waiter.timer)
    if (frame.ok) waiter.resolve(frame.result ?? null)
    else waiter.reject(new Error(frame.error || '远程命令失败'))
    return
  }
  if (frame.t === 'cmd_hello') {
    desktopHello = frame.hello
    const waiters = helloWaiters
    helloWaiters = []
    for (const settle of waiters) settle(frame.hello)
    return
  }
  if (frame.t === 'event_push') dispatchEventToHandlers(frame.channel, frame.payload)
}

/** 已收到的桌面端握手信息（未握手时为 null）。 */
export function knownDesktopHello(): CmdHello | null {
  return desktopHello
}

/**
 * 清空握手缓存（仅测试用）。
 *
 * `desktopHello` 是模块级缓存，正常生命周期内「连一次就够」；测试之间
 * 需要清掉，否则上一个用例的握手结果会让下一个用例直接命中缓存。
 *
 * 只清状态、不 resolve：在途的等待者由它们自己的 timer 收尾
 * （真实 timer 已由 vitest 的 useRealTimers 恢复）。这里 resolve 反而会让
 * 已结束的用例里未 await 的 Promise 在下一个用例中才 settle。
 */
export function resetHandshakeForTest(): void {
  desktopHello = null
  helloWaiters = []
}

/**
 * 与桌面端握手：确认它支持命令代理，并拿到版本号与能力集。
 *
 * 旧桌面端不认识 `cmd_handshake` 帧（会把它当成未知 tab 丢弃），因此
 * 握手超时**就是**「对面太旧」的判据——这比比对应用版本号更准：版本号
 * 可能相同但协议已变（开发版、灰度版），能力集才是实际可用性的依据。
 *
 * 超时返回 null（不抛错）：调用方据此决定「拒绝并提示升级」还是「降级」。
 */
export function handshakeWithDesktop(): Promise<CmdHello | null> {
  if (desktopHello) return Promise.resolve(desktopHello)
  // 已有在途握手：等它，不重复发帧。同步判断（不等 Promise 落库）
  // ——否则连续两次调用会各发一次握手帧，relay 与桌面端看到两次。
  if (helloWaiters.length > 0) {
    return new Promise((resolve) => {
      helloWaiters.push(resolve)
    })
  }
  let timeoutHandle: number | null = null
  return new Promise((resolve) => {
    timeoutHandle = window.setTimeout(() => {
      const waiters = helloWaiters
      helloWaiters = []
      if (timeoutHandle !== null) window.clearTimeout(timeoutHandle)
      for (const settle of waiters) settle(null)
    }, HANDSHAKE_TIMEOUT)
    // 存的是 resolve 本身（不是包装器）：ingestCmdFrame 唤醒时逐个调用即可。
    // 包一层再遍历数组会读到自己刚清空的集合——等待者永远等不到应答。
    helloWaiters.push(resolve)
    sendFrame({ t: 'cmd_handshake', client: 'web', version: CLIENT_VERSION })
  })
}

function dispatchEventToHandlers(channel: string, payload: Record<string, unknown>): void {
  const set = channelHandlers.get(channel)
  if (!set) return
  // 复制后遍历：允许 handler 在回调里退订自己（与 bridge.ts 同款约定）
  for (const handler of [...set]) {
    try {
      handler(payload)
    } catch {
      // 单个 handler 抛错不能连坐同通道其他订阅者
    }
  }
}

/**
 * 会话 data 帧反向适配成桌面事件形状。
 *
 * - `omp-frame`：桌面 FrameEvent 同形 `{tabId, frame}`；
 * - `omp-exit`：Rust 在 data 通道里塞的 `omp_exit` 合成帧
 *   （`{type:'omp_exit', tabId, code}`）重组为桌面 ExitEvent 形状 `{tabId, code}`。
 */
export function feedSessionFrameEvent(tab: string, payload: string): void {
  dispatchEventToHandlers('omp-frame', { tabId: tab, frame: payload })
  if (!payload.includes('"omp_exit"')) return
  try {
    const parsed = JSON.parse(payload) as { type?: string; tabId?: string; code?: number | null }
    if (parsed.type === 'omp_exit') {
      dispatchEventToHandlers('omp-exit', { tabId: parsed.tabId ?? tab, code: parsed.code ?? null })
    }
  } catch {
    // 粗判命中但整帧非法：ingest 那条路已按非法帧处理，这里不重复报错
  }
}

/** 订阅集合变化后发全量通道表。桌面端幂等对齐，无需增量协议。 */
function publishSubscriptions(): void {
  sendFrame({ t: 'event_subscribe', channels: [...channelHandlers.keys()] })
}

/** 已装的 fallback（幂等守卫：重复安装会把 dispatch 链越套越长）。 */
let installedFallback: WebCommandDispatch | null = null
/** 桥是否已装。幂等守卫的第二个字段：装过就不再包装一层。 */
let bridgeInstalled = false

/**
 * 装桥：命令 dispatch（浏览器替身优先、远程代理兜底）+ 事件源。
 * 由 mobile/main.ts 调一次；桌面入口不调，行为不变。
 *
 * 幂等：重复调用只替换 fallback，不叠加包装——否则测试里多次安装会把
 * dispatch 套成多层链，最终每发一条命令都触发一次 requestRemote。
 */
export function installRemoteCmdBridge(fallback: WebCommandDispatch): void {
  installedFallback = fallback
  if (bridgeInstalled) return
  bridgeInstalled = true
  installWebBridge((cmd, args) => installedFallback?.(cmd, args) ?? requestRemote(cmd, args))
  installWebEventSource((channel, handler) => {
    let set = channelHandlers.get(channel)
    if (!set) {
      set = new Set()
      channelHandlers.set(channel, set)
      publishSubscriptions()
    }
    set.add(handler)
    let active = true
    return () => {
      if (!active) return
      active = false
      set.delete(handler)
      if (set.size === 0) {
        channelHandlers.delete(channel)
        publishSubscriptions()
      }
    }
  })
}

/** 链路就绪（首次或重连）：重发订阅表——断线期间桌面端可能重建了转发循环。 */
export function republishOnReady(): void {
  if (channelHandlers.size > 0) publishSubscriptions()
}

/** 断线时清空在途请求：界面按失败走，不挂着等到超时。 */
export function failAllPendingCmd(reason: string): void {
  for (const waiter of pendingCmd.values()) {
    window.clearTimeout(waiter.timer)
    waiter.reject(new Error(reason))
  }
  pendingCmd.clear()
  // 握手等待者同样要清：链路都断了，桌面端不可能再应答。
  // 不清的话它们会挂到 8 秒超时——期间界面既不开门也不提示，像卡死。
  helloWaiters = []
}
