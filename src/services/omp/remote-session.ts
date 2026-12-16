/**
 * 手机端的会话请求落地：open（恢复会话）/ create（项目里新建）/ mode（切换对话模式）。
 *
 * ## 为什么走渲染层而不是 Rust 侧直接开进程
 *
 * 会话的登记（session-registry）、resume 参数拼装、worktree 隔离、
 * 失败回退与提示全在渲染层，Rust 侧只握裸管道。桌面端 remote 模块因此
 * 只把请求原样转发成 `remote://session-request` 事件，由这里消费。
 *
 * ## 落地方式是「像用户点了一下」
 *
 * 直接调内部函数会绕过欢迎态、路由意图与提示。这里复用**路由**入口——
 * `/workbench?task=<会话id>` 恢复、`?task=new&cwd=<目录>` 新建，
 * 与「点侧栏那一下」走的是同一条路（workbench/index.vue 的 route.query
 * watcher），行为自然一致，也不必在这里复刻 resume 参数。
 *
 * 校验放在消费时而不是 Rust 侧：sessionId 必须在本机在册会话**或会话文件索引**
 * 里，cwd 必须是本机已登记的项目目录——两者都是渲染层才有的信息。
 * 只认在册会话会让手机看不到任何历史记录（那才是远程控制最常见的用法：
 * 在外面看看昨天那个会话跑到哪了）。
 */
import { listenChannel } from '@/api/omp/bridge'
import { listSessions } from '@/api/omp/commands'
import router from '@/routers'
import { allSessions, getSession } from './session-registry'
import type { OmpSession } from './rpc-client'
import { useOmpProjectsStore } from '@/stores/modules/omp-projects'
import { CHAT_MODE_APPROVAL_TIER, normalizeChatMode } from '@/config/ompPrompts'
import { logError, logInfo, logWarn } from '@/services/logger'
import { useOmpSettingsStore } from '@/stores/modules/omp-settings'
import { carryThinkingLevelAfterSwitch, leanThinkingSwitchOf } from './thinking-levels'
import { compactIfModelOverflow } from './context-guard'

/** 手机端会话键 → 在册会话。历史会话（只有会话文件）返回 undefined。 */
function liveSessionOf(sessionId: string): OmpSession | undefined {
  const direct = getSession(sessionId)
  if (direct) return direct
  // 手机端的 id 是会话文件 id；恢复后的运行中会话也可能只登记了 tabId。
  return allSessions().find((session) => session.state.status.sessionId === sessionId)
}

async function handleSessionOpen(sessionId: string): Promise<void> {
  const live = liveSessionOf(sessionId)
  let cwd = live?.cwd ?? ''
  if (!live) {
    // 历史会话：从会话文件索引取工作目录（`refresh:false` 只读缓存，毫秒级）。
    // 没有这一步，恢复请求只能带一个 sessionId，工作台会退回当前工作区，
    // 在错误目录下 resume 出来的会话记录会挂到别的项目下。
    try {
      const sessions = await listSessions(300, false)
      const meta = sessions.find((item) => item.id === sessionId)
      if (!meta) {
        logError('remote', '手机请求打开的会话既不在册也不在会话索引里', { operation: 'session_lookup', sessionId })
        return
      }
      cwd = meta.cwd
    } catch (error) {
      logError('remote', '会话索引读取失败，无法恢复手机请求的会话', {
        operation: 'session_index_read',
        sessionId,
        message: String(error),
      })
      return
    }
  }
  // 已经聚焦在这个会话上就不重复 resume
  const current = router.currentRoute.value
  if (current.path === '/workbench' && String(current.query.task ?? '') === sessionId) return
  logInfo('remote', '手机请求打开会话，转发到工作台路由', { sessionId, cwd })
  await router.push({
    path: '/workbench',
    query: { task: sessionId, ...(cwd ? { cwd } : {}), t: String(Date.now()) },
  })
}

async function handleSessionCreate(cwd: string): Promise<void> {
  const projects = useOmpProjectsStore()
  // 手机只能在本机登记过的项目下建会话：随手一个目录等于让它在任意路径
  // 起 omp 进程，越过了侧栏能做的所有校验
  if (!projects.projects[cwd] || projects.isProjectArchived(cwd)) {
    logError('remote', '手机请求新建会话的项目目录不在本机登记列表', { operation: 'session_create_project', cwd })
    return
  }
  logInfo('remote', '手机请求新建会话，转发到工作台欢迎态', { cwd })
  await router.push({
    path: '/workbench',
    query: { task: 'new', cwd, t: String(Date.now()) },
  })
}

/**
 * 切换对话模式。
 *
 * 模式有两个作用面：提示词指令（发送时由 `buildMessage` 按会话记账拼进正文）
 * 与引擎级审批档位（`switchApprovalTier` 改写 overlay 文件，热生效）。
 * 这里必须两个都改：只改 `chatMode` 会让界面显示「计划模式」而引擎仍按
 * yolo 跑——那正是之前合并这两个控件要消灭的错配。
 *
 * 进程没起（历史会话）时 `switchApprovalTier` 返回 false，档位会在 resume
 * 启动时按 chatMode 组参下发，所以先设 chatMode 已经足够。
 */
async function handleSessionMode(sessionId: string, mode: string): Promise<void> {
  const session = liveSessionOf(sessionId)
  if (!session) {
    logWarn('remote', '手机请求切换模式的会话不在运行，忽略', { sessionId, mode })
    return
  }
  const next = normalizeChatMode(mode)
  session.chatMode = next
  logInfo('remote', '手机请求切换对话模式', { sessionId, mode: next })
  await session.switchApprovalTier(CHAT_MODE_APPROVAL_TIER[next])
}

/**
 * 切换模型：与桌面选择器同一套逻辑（单一实现，防止两端口径漂移）。
 *
 * set_model 之外还做两件桌面端必做的事：
 * 1. 思考档对齐——新模型可能不支持当前档（glm-5.2 只吃 high/max），
 *    不对齐的话之后每次提交都会被 omp 拒，两端一起遭殃；
 * 2. 溢出压缩——切到小窗口模型时主动 compact，否则下一轮请求直接被拒。
 */
async function handleSessionModel(sessionId: string, selector: string): Promise<void> {
  const session = liveSessionOf(sessionId)
  if (!session) {
    logWarn('remote', '手机请求切换模型的会话不在运行，忽略', { sessionId, selector })
    return
  }
  // 快照必须在 setModel 之前取：切换后补拉的状态已是新模型的档位
  const leanSwitch = leanThinkingSwitchOf(session, session.state.models ?? [])
  try {
    await session.setModel(selector)
  } catch (error) {
    // Model not found 之类：手机端靠 refreshState 对账看到「没切过去」，桌面记日志即可
    logWarn('remote', '手机请求切换模型失败', { sessionId, selector, message: String(error) })
    return
  }
  const settings = useOmpSettingsStore()
  await carryThinkingLevelAfterSwitch(session, selector, leanSwitch, {
    // 远程路径没有「用户在本机手调过等级」的记账，按已调过处理（就近迁移）：
    // 拉满最高档对远程场景太激进，保持用户当前档位语义更接近
    available: session.state.models,
    touched: true,
    defaultThinking: settings.defaultThinking,
    profiles: settings.modelProfiles,
  })
  void compactIfModelOverflow(session)
  logInfo('remote', '手机请求切换模型', { sessionId, selector })
}

/**
 * 手机端更新项目标签：直接写 projects store（与桌面弹窗同一动作），
 * 远程索引的下一拍轮询会把新标签推回手机，两端自然对齐。
 */
function handleTagUpdate(cwd: string, tags: string[]): void {
  const projects = useOmpProjectsStore()
  projects.setProjectTags(cwd, tags.filter((tag) => typeof tag === 'string'))
  logInfo('remote', '手机请求更新项目标签', { cwd, n: tags.length })
}

/** 订阅手机端的会话请求。返回取消订阅函数。 */
export async function startRemoteSessionRequests(): Promise<() => void> {
  return listenChannel('remote://session-request', (payload) => {
    const kind = payload.t
    if (kind === 'session_open' && typeof payload.sessionId === 'string') {
      void handleSessionOpen(payload.sessionId)
    } else if (kind === 'session_create' && typeof payload.cwd === 'string') {
      void handleSessionCreate(payload.cwd)
    } else if (kind === 'session_mode' && typeof payload.sessionId === 'string' && typeof payload.mode === 'string') {
      void handleSessionMode(payload.sessionId, payload.mode)
    } else if (kind === 'session_model' && typeof payload.sessionId === 'string' && typeof payload.selector === 'string') {
      void handleSessionModel(payload.sessionId, payload.selector)
    } else if (
      kind === 'tag_update' &&
      typeof payload.cwd === 'string' &&
      Array.isArray(payload.tags) &&
      payload.tags.every((tag) => typeof tag === 'string')
    ) {
      handleTagUpdate(payload.cwd, payload.tags)
    } else {
      logError('remote', '手机端会话请求形状不认识', { operation: 'session_request_shape', payload: JSON.stringify(payload) })
    }
  })
}
