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
