/**
 * 桌面端会话白名单（侧栏「只显示桌面端开启的会话」）。
 *
 * 会话文件里没有客户端来源字段（见 Rust `desktop_sessions.rs` 模块头），
 * 所以来源由桌面端自己记账：
 * - 运行期：RPC 状态报出 `sessionFile` 就 {@link markOwnedSession}；
 * - 一次性基线：首次开启（或白名单版本升级）时 {@link ensureDesktopBaseline}
 *   让 Rust 把当前可见的全部会话纳管为历史；之后只追加桌面端新开/打开的会话。
 *
 * 基线未建立（或读取失败）时 {@link desktopBaselineAt} 返回 0，调用方**不要过滤**——
 * 宁可多显示，也不能把整片历史会话藏掉。
 */
import { desktopSessionsState, enableDesktopOnly, markDesktopSession } from '@/api/omp/commands'
import { isTauriRuntime } from '@/api/omp/bridge'
import { allSessions } from './session-registry'
import { logWarn } from '@/services/logger'

let baselineAt = 0
let ready: Promise<void> | null = null
/** 已记账的会话文件（同一会话每帧都会带 sessionFile，只发一次） */
const marked = new Set<string>()

export function desktopBaselineAt(): number {
  return baselineAt
}

/** 建立基线（幂等）。所有入口共用同一个 Promise，避免首屏并发扫两遍。 */
export function ensureDesktopBaseline(): Promise<void> {
  if (ready) return ready
  ready = (async () => {
    try {
      const state = await desktopSessionsState()
      baselineAt = state.baselineAt
      // 基线只在桌面壳建立（远程端的只读房间没有写权限；桌面端建好后两端共用）
      if (!isTauriRuntime()) return
      // 每次都问一次 Rust：它按白名单版本决定是否重建（首次安装 / 版本升级时
      // 把当前全部会话纳管为历史），已是当前版本时只读一次文件、不扫目录。
      // session-registry 对 transcript 只有 type-only 引用，静态导入不成环
      const running = allSessions()
        .map((session) => session.state.status.sessionFile)
        .filter((file): file is string => !!file)
      const next = await enableDesktopOnly(running)
      baselineAt = next.baselineAt
    } catch (error) {
      // 下次加载重试（只读房间 / 启动瞬间命令未就绪都会走到这里）
      ready = null
      logWarn('desktop-sessions', '会话白名单基线失败，侧栏暂不按来源过滤', error)
    }
  })()
  return ready
}

/** 运行期记账：把桌面端此刻持有的会话文件写进白名单（失败只记日志，不影响会话）。 */
export function markOwnedSession(file?: string | null): void {
  if (!file || marked.has(file)) return
  marked.add(file)
  void markDesktopSession([file]).catch((error) => {
    // 下次该会话再报 status 时重试
    marked.delete(file)
    logWarn('desktop-sessions', '会话记账失败', error)
  })
}

/** 测试用：重置模块内状态。 */
export function resetDesktopSessionsForTest(): void {
  baselineAt = 0
  ready = null
  marked.clear()
}
