import type { OmpSession } from '@/services/omp/rpc-client'
import type { SessionFallbackKind } from '@/services/omp/session-exit-reason'

export interface OpenTask {
  taskId: string
  tabId: string
  title: string
  workspace: string
  /** 远程开发：来源主机与文件域；缺省即本机。 */
  remoteHostId?: string
  backend?: 'omp' | 'hermes'
  remoteWorkspace?: string
  hermesTunnelId?: string
  /** 初始状态与历史已经 settle；输入可编辑不代表消息已经下发 */
  ready: boolean
  /** 新会话：等首条用户消息到达后按内容命名 */
  pendingTitle: boolean
  /** 远端连接已断开：保留只读 transcript，允许手动重连 */
  connectionLost?: boolean
  /** 会话级精简模式：重启/切换模型等链路据此保持精简档位与注入规则 */
  lean?: boolean
  /** 恢复的历史会话标题槽为空：首条消息后补命名 */
  pendingUnnamedTitle: boolean
  /** 本会话启动费用上限（USD）；不持久化，由输入区显式设置后重开生效 */
  maxCost?: number
}

export interface CreatedSession {
  session: OmpSession
  /** refreshState + loadHistory 的统一完成信号，用户发送通过 OmpSession 自动等待 */
  ready: Promise<void>
}

export interface CreateSessionOptions {
  taskId: string
  title: string
  resumeId?: string
  /** 本次会话费用上限（USD）；仅当前进程生效，不持久化 */
  maxCost?: number
  workspace: string
  remoteHostId?: string
  /** 会话级精简模式：新会话显式传入；恢复会话按桌面侧标记表自动解析 */
  lean?: boolean
  backend?: 'omp' | 'hermes'
  remoteWorkspace?: string
  remoteForce?: boolean
  hermesGatewayUrl?: string
  hermesTunnelId?: string
  hermesMode?: boolean
  /** 强制指定模型（仅在「会话记录的模型已失效」重试时使用）。 */
  forceModel?: string
  /** 自动切换登记的待切换模型；启动失败重试时随 options 传递。 */
  pendingModel?: string
  /** 恢复「上次没跑完的工作」：会话起来后下发 /retry。 */
  restoreInterrupted?: boolean
  /** 本次打开链内已用过的回退（按 kind 去重）。 */
  fallbackTried?: Set<SessionFallbackKind>
}

export interface ComposerSentContext {
  taskId: string
  sessionId: string
  generation: number
  session: OmpSession
}

/** 项目菜单的一个选项；远程项目额外带主机名、应用类型与服务器上的目录 */
export interface ProjectOption {
  path: string
  name: string
  type: string
  remote?: { hostName: string; backend: 'omp' | 'hermes'; detail: string }
}
