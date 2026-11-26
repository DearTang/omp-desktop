/**
 * 宿主会话契约：渲染层组件对「一个会话」真正需要的最小面。
 *
 * 抽出来的原因：桌面组件（审批弹窗等）原先直接吃 `rpc-client` 的 `OmpSession` 类，
 * 而那个类会把 MyUI / Tauri 桥 / pinia store 整条依赖链拖进任何 import 它的产物。
 * 远程控制 Web 端有自己的会话替身（WS 而非本地 stdin），结构上满足这个契约就能复用
 * 同一个组件——两边共用一份渲染实现，不必再各写一套审批卡。
 *
 * `OmpSession` 天然满足本接口（它有 `state` 与 `respondUi`），桌面侧无需改动。
 */
import type { TranscriptState } from './transcript'

export interface TranscriptHost {
  readonly state: TranscriptState
  /** 应答 omp 的 extension_ui_request：回发形状由实现方负责（两端逐字一致） */
  respondUi(requestId: string, fields: Record<string, unknown>): Promise<void>
  /**
   * 会话工作目录（ask 表单里的本地图片按它解析相对路径）。
   * 远程端替身可以不给：没有基准目录时相对路径不加载，绝对路径/URL 不受影响。
   */
  readonly cwd?: string
}
