/**
 * 应用运行平台判定（更新链路用）。
 *
 * 为什么需要：一个 release tag 可以同时挂多个平台的产物（Windows 的
 * `*-setup.exe` 与 Linux 的 `*.deb`）。选错平台的包 = 下载一个装不上的文件。
 * 所以解析 release 附件前必须先知道「本机是哪个平台」。
 *
 * 为什么用 `navigator.platform` 而不是后端命令：`navigator.platform` 在
 * Tauri 的 webview 里就是宿主 OS（WebView2 / WebKitGTK 都如实报告），
 * 仓内已有同款惯例（`src/config/shortcuts.ts` 的 `isMacPlatform()`），
 * 不必为一次平台判定新增一条 IPC 命令。
 *
 * 口径与 Rust 侧 `omp_env::platform_key()` 一致：windows / macos / linux。
 */

/** 应用运行平台 */
export type AppPlatform = 'windows' | 'macos' | 'linux'

/**
 * 判定宿主平台。
 *
 * `navigator.platform` 在现代浏览器里已被标记为废弃，但 WebView2 与
 * WebKitGTK 至今仍如实报告 `Win32` / `MacIntel` / `Linux x86_64`，
 * 且仓内已有依赖它的先例（`src/config/shortcuts.ts`）。
 * 取不到时按 linux 兜底——与 `src/config/ompInstall.ts` 的 `normalizePlatform`
 * 同一口径（那里也是「不是 win 也不是 mac 就是 linux」）。
 *
 * 顺序必须是**先 mac 后 win**：`darwin` 里含 `win`，先判 win 会把 macOS
 * 判成 Windows。又不能用 `startsWith('win')`——部分环境（如 happy-dom）
 * 报的是 `X11; Win32 x64`，前缀是 X11，只 contains 才认得出。
 */
export function detectAppPlatform(): AppPlatform {
  if (typeof navigator === 'undefined') return 'linux'
  const platform = (navigator.platform || '').toLowerCase()
  if (platform.includes('mac') || platform.includes('darwin')) return 'macos'
  if (platform.includes('win')) return 'windows'
  return 'linux'
}
