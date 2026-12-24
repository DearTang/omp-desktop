/**
 * 远程镜像会话：桌面端旁观手机/浏览器端经命令代理起的 omp 会话。
 *
 * ## 为什么需要它
 *
 * v1.77.0 起远程端挂的是桌面同一份 `src/`（App.vue + 工作台），手机点开会话走
 * `__cmd__` 命令代理由**桌面端执行** `agent_start`。此前执行完就散了：桌面注册表、
 * 侧栏、工作台对此一无所知，用户看到的只是「手机上在跑，电脑上什么都没发生」。
 * 更糟的是桌面侧栏随后扫到会话文件，点它会 `--resume` 同一会话文件起**第二个**
 * omp 进程，两个进程写同一文件互踩。
 *
 * ## 机制
 *
 * Rust 本来就把 omp 每帧 `emit_to("main", "omp-frame", …)`（agent.rs 的 observer），
 * 桌面缺的只是「谁来听」。这里按手机报来的同一个 tabId 建一个 `OmpSession`
 * （`mirrored: true`）挂上去：不 spawn、不发 negotiate 等启动命令，因此
 * **零新增流量、零协议改动**，帧路由天然对得上（Rust 按 tabId 转发）。
 *
 * ## 自动行为全部归发起端
 *
 * 镜像会话跳过一切主动下发的自动动作（`OmpSession.onFrame` 按 `mirrored` 提前
 * 返回）：回合结束补拉 get_state / get_session_stats、todo 变化补拉、
 * config_update 补拉模型、ask 自动应答、静默 UI 应答。手机端 webview 里挂着
 * 同一份代码的同一套引擎，两端各挂一份就是双发。桌面用户**显式**发起的动作
 * （发消息、切模式、停止）照常——两端共享同一个 omp 进程的 stdin。
 *
 * 注册表侧的自动策略（空闲退出、存活上限）用保活标记豁免，与用户手动标记
 * 的会话同一条豁免路径，不为镜像新增第二种判定口径。
 */
import { emitChannelRequest } from '@/api/omp/bridge'
import { logInfo, logWarn } from '@/services/logger'
import { OmpSession } from './rpc-client'
import {
  allSessions,
  bindTaskSession,
  claimSessionStart,
  dropTaskBinding,
  finishSessionStart,
  getSession,
  liveSessionLimit,
  registerSession,
  rekeySessionKeepAlive,
  setSessionKeepAlive,
} from './session-registry'
import { attachRunLog, rekeyRunLog } from './session-run-log'
import { attachDoneNotice } from './done-notice'

/** 桌面壳层（workbench）监听这个通道把镜像条目摆进 openTasks。 */
export const REMOTE_SESSION_STARTED_EVENT = 'remote://session-started'

/** 手机/浏览器端发起建会话时经由命令代理带上来的参数。 */
export interface MirrorRequest {
  /** 发起端铸的 tabId；Rust 按它转发帧，两端必须严格一致 */
  tabId: string
  /** 会话工作目录 */
  cwd: string
  /** 恢复历史会话时的会话文件 id；新会话为空 */
  resume?: string
  /** 可选展示标题（跨项目协作会话初始标题） */
  title?: string
}

/**
 * 建一个镜像会话并登记进注册表。幂等：同 tabId 已有会话时直接返回它。
 *
 * 上限与本地会话同额度（`liveSessionLimit`）：镜像也持有一份 transcript 与
 * 全部帧回调，不设限会让长期挂着的远程端把桌面内存吃光。超限时手机端照常
 * 可用（进程是它的），只是桌面不同步——记 warn 供排障。
 */
export async function mirrorRemoteSession(request: MirrorRequest): Promise<OmpSession | null> {
  const tabId = request.tabId.trim()
  if (!tabId) return null
  const existing = getSession(tabId)
  if (existing && !existing.isDisposed) return existing
  // 桌面可能已按历史文件 id 恢复同一会话，手机传的是自己的 tabId。
  const resumed = request.resume
    ? allSessions().find((session) => !session.isDisposed && session.state.status.exitCode === null && session.state.status.sessionId === request.resume)
    : undefined
  if (resumed) return resumed
  const claim = request.resume ? claimSessionStart(request.cwd, request.resume, tabId) : null
  // 同 tabId 的占位由 remote-host 在 spawn 前建立，本工厂负责收尾，不能等自己。
  // 不同 tabId 说明桌面已先启动，等待并复用它的 runtime。
  if (claim && !claim.owned && claim.tabId !== tabId) {
    const reused = await claim.ready
    if (reused && !reused.isDisposed) return reused
    finishSessionStart(tabId)
    return null
  }
  // snapshot 是 runtime 已释放的回看副本，不占 omp 进程，不计入额度
  const mirrored = allSessions().filter((session) => session.mirrored && !session.isDisposed)
  if (mirrored.length >= liveSessionLimit()) {
    logWarn('remote', '镜像会话数已达上限，本次不同步', { tabId, limit: liveSessionLimit() })
    if (claim) finishSessionStart(tabId)
    return null
  }

  const session = new OmpSession(tabId, { mirrored: true })
  try {
    await session.attach(request.cwd)
  } catch (error) {
    logWarn('remote', '镜像会话通道绑定失败', { tabId, message: String(error) })
    if (claim) finishSessionStart(tabId)
    session.dispose()
    return null
  }

  // taskId 先用手机给的 resume id（历史会话恢复时它就是侧栏 id）；新会话没有，
  // 等 omp 铸出文件 id 后由 migrateTaskId 补上。
  const initialTaskId = request.resume?.trim() || tabId
  registerSession(session)
  bindTaskSession(initialTaskId, tabId)
  // 保活 = 豁免一切自动回收（空闲退出 + 存活上限），与用户手动标记同路径
  setSessionKeepAlive(initialTaskId, true)
  // 完成提醒与运行记录保留在桌面侧：那是桌面用户「知道手机那边跑完了」的唯一来源。
  // 自动重试**不挂**（手机端挂着同一份，双挂会双发 prompt）。
  attachDoneNotice(session)
  attachRunLog(session, initialTaskId)
  const previousRelease = session.onRuntimeRelease
  session.onRuntimeRelease = (reason: string) => {
    setSessionKeepAlive(initialTaskId, false)
    finishSessionStart(tabId)
    previousRelease?.(reason)
  }

  // 初始加载：让桌面视图有内容可看（消息流 + 状态条）。失败不阻断同步——
  // 进程活着，帧仍会实时进来，用户看到的是「历史空 + 实时更新」。
  const initialLoad = session
    .refreshState()
    .catch(() => undefined)
    .then(() => session.loadHistory().catch(() => undefined))
    .then(() => undefined)
  session.setInitialLoadPromise(initialLoad)
  void initialLoad.then(() => finishSessionStart(tabId, session))
  // 会话 id 迁移：新会话的 taskId 先按 tabId 登记，omp 铸出文件 id 后换成正式 id
  //（resume 会 fork 出新 id，历史会话同样要迁）。漏迁则保活、红点、运行记录
  // 全部静默失效——与工作台 adoptSessionFileId 同一批动作。
  void migrateTaskId(session, initialTaskId)

  logInfo('remote', '已镜像远程会话', { tabId, taskId: initialTaskId, cwd: request.cwd })
  emitChannelRequest(REMOTE_SESSION_STARTED_EVENT, {
    tabId,
    taskId: initialTaskId,
    title: session.state.status.sessionName || request.title || '',
    workspace: request.cwd,
  })
  return session
}

/**
 * 等 omp 铸出会话文件 id 后把 taskId 从临时值迁到正式值。
 *
 * 新会话冷启动秒级才有 id；resume 恢复的会话 omp 会 fork 出一个新文件 id。
 * 最多补拉 3 次（与工作台 adoptSessionFileId 同口径），拿不到就保持临时 id——
 * 侧栏仍可见，只是行 id 与文件 id 不一致。
 */
async function migrateTaskId(session: OmpSession, fromId: string): Promise<void> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const sessionId = session.state.status.sessionId
    if (sessionId && sessionId !== fromId) {
      bindTaskSession(sessionId, session.tabId)
      rekeySessionKeepAlive(fromId, sessionId)
      rekeyRunLog(session, sessionId)
      dropTaskBinding(fromId)
      logInfo('remote', '镜像会话 id 已迁移', { from: fromId, to: sessionId })
      return
    }
    if (session.isDisposed || session.state.status.exited) return
    await session.refreshState().catch(() => undefined)
  }
}
