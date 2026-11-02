/**
 * 浏览器运行时（远程控制 Web 端）的原生能力替身。
 *
 * 桌面组件复用进 Web 产物时，会带进三个只有 Tauri 才有的动作：打开外链、
 * 用本地程序打开路径、把超长工具输出落盘。它们都走 `invokeCommand`，而浏览器里
 * 既没有 `__TAURI_INTERNALS__` 也没有 Rust：不接管的后果不是报错，是**静默哑火**
 * （生产构建里 mock 分支被编译期常量整块删掉，只有 `pnpm dev` 才看得见它们在动）。
 *
 * 所以 Web 入口装一个分发函数，`invokeCommand` 的非 Tauri 分支优先问它。
 * 桌面端不装，行为一字不变。
 */

/** 命令名 → 参数（与 `bridge.ts` 的 invokeCommand 入参同形）。 */
export type WebCommandArgs = Record<string, unknown>

/** 返回 undefined = 这条命令 Web 端没有替身，交回调用方继续按 mock / 报错处理。 */
export type WebCommandDispatch = (cmd: string, args: WebCommandArgs) => Promise<unknown> | undefined

let dispatch: WebCommandDispatch | null = null

/** 由 Web 入口（`src/mobile/main.ts`）调用；桌面入口不调。 */
export function installWebBridge(next: WebCommandDispatch): void {
  dispatch = next
}

/** 已安装的替身分发器（供 `invokeCommand` 的非 Tauri 分支读取）。 */
export function webBridgeDispatch(): WebCommandDispatch | null {
  return dispatch
}

/**
 * 浏览器运行时的事件源替身（与命令替身对称）。
 *
 * `listenChannel` 在非 Tauri 运行时下默认回落 mock 调度器——那只服务
 * `pnpm dev` 浏览器预览。远程 Web 端（生产构建）需要真实事件流：由
 * `src/mobile/cmd-bridge.ts` 提供——omp-frame/omp-exit 取自 data 帧通道
 * （Rust 已在逐帧转发，不再走事件订阅重复传一遍），其余通道取自 `__cmd__`
 * 帧的 event_push。桌面端不安装，行为一字不变。
 */
export type WebEventUnlisten = () => void
export type WebEventSource = (
  channel: string,
  handler: (payload: Record<string, unknown>) => void,
) => WebEventUnlisten | undefined

let eventSource: WebEventSource | null = null

/** 由 Web 入口（`src/mobile/main.ts`）调用；返回 undefined = 该通道 Web 端没有源，交回 mock。 */
export function installWebEventSource(next: WebEventSource): void {
  eventSource = next
}

/** 已安装的事件源（供 `listenChannel` 的非 Tauri 分支读取）。 */
export function webEventSource(): WebEventSource | null {
  return eventSource
}

/**
 * 「命令层是否可用」：Tauri 桌面运行时，或 Web 端已装命令桥（远程胖客户端）。
 *
 * 与 `isTauriRuntime()` 分工：后者回答「这是不是桌面 shell」——窗口控制、
 * 原生文件对话框、浮球/托盘这类能力必须继续用它；本函数回答「invokeCommand
 * 有没有去处」——设置面板的数据加载、保存、动作类入口该用它，否则远程端
 * 会被误判成浏览器预览而整片降级成「预览模式」。
 */
export function canInvokeCommands(): boolean {
  return typeof window !== 'undefined' && ('__TAURI_INTERNALS__' in window || dispatch !== null)
}
