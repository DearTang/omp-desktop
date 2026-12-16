/**
 * 会话列表 → 远程中转。
 *
 * 桌面端渲染层是**唯一**知道「现在有哪些会话、叫什么、在不在跑」的地方：
 * Rust 侧只持有 omp 进程与裸 NDJSON 管道，中转与手机更是一无所知。
 * 所以手机首页那张表由这里整表推给 Rust，再由中转原样转发。
 *
 * 两个来源合并：
 * - 注册表里的会话（live 进程 + 已退出快照）——带实时状态与模式；
 * - 会话文件索引（`list_sessions`）——覆盖**从未在本进程打开过**的历史会话。
 *   少了这一路，手机只能看到电脑上「当前开着」的那几个会话，历史记录全不可见。
 *
 * 轮询而非事件驱动：会话状态散布在多处（run-log、退出、重试、todo），
 * 挂一堆监听容易漏；2 秒一轮的代价可以忽略，且天然覆盖「别的路径改了状态」
 * 这种事件容易漏的情况。
 */
import { listSessions, remotePublishIndex, remoteSnapshot } from '@/api/omp/commands'
import type { RemoteTab, SessionMeta, SidebarSnapshot } from '@/api/omp/types'
import { i18n } from '@/languages'
import { isTauriRuntime } from '@/api/omp/bridge'
import { allSessions, isSessionBusy, sessionStartSourceOf, visibleRunState } from './session-registry'
import type { OmpSession } from './rpc-client'
import { setRemoteEnabled } from './remote-flag'
import { useOmpProjectsStore } from '@/stores/modules/omp-projects'
import { useOmpSettingsStore } from '@/stores/modules/omp-settings'
import { handledFailuresOf } from './session-run-log'
import { desktopBaselineAt, ensureDesktopBaseline } from './desktop-sessions'
import { logWarn } from '@/services/logger'
import { worktreeOwnerEntries } from './worktree-owners'

const POLL_INTERVAL = 2000
/**
 * 会话文件索引的重扫间隔。`refresh:false` 只读缓存（毫秒级），
 * 全量增量扫描（目录遍历 + mtime/size 命中）较贵，没必要 2 秒一次。
 */
const HISTORY_REFRESH_MS = 60_000
const HISTORY_LIMIT = 300

/** 手机端关心的运行态。与侧栏的状态语义（status-semantics.ts）保持同一套口径。 */
function statusOf(session: OmpSession): string {
  if (session.state.status.exited) return 'error'
  if (isSessionBusy(session)) return 'running'
  if (session.state.status.lastRunFailed) return 'error'
  return 'idle'
}

function titleOf(session: OmpSession): string {
  const name = session.state.status.sessionName?.trim()
  if (name) return name
  const firstUser = session.state.messages.find((message) => message.role === 'user')
  const head = firstUser?.text.trim().split('\n')[0] ?? ''
  if (head) return head.slice(0, 40)
  return session.tabId
}

/**
 * 时间字段优先级：帧流时间 → 末条消息 → 0（未知）。
 *
 * 用 `lastFrameAt` 而不是「重新算一遍消息长度」：流式期间每隔几十毫秒就有帧，
 * 它天然是「会话刚刚动过」的证据，且 O(1)。
 *
 * 必须取整：Rust 侧 `RemoteTab.created_at/updated_at` 是 i64，omp 的秒级
 * 时间戳带小数（毫秒甚至微秒位），浮点数过 `remote_publish_index` 会被
 * serde 整帧拒掉——index 永远发不出去，手机端列表恒空（实测翻过车）。
 */
function updatedAtOf(session: OmpSession): number {
  const lastMessage = session.state.messages[session.state.messages.length - 1]
  const stamp = Math.max(session.state.lastFrameAt, lastMessage?.completedAt ?? 0, lastMessage?.timestamp ?? 0)
  return Number.isFinite(stamp) ? Math.round(stamp) : 0
}

function createdAtOf(session: OmpSession): number {
  const first = session.state.messages[0]
  const stamp = first?.timestamp ?? 0
  return Number.isFinite(stamp) ? Math.round(stamp) : 0
}

/**
 * 运行中会话 → 手机端条目。
 *
 * `id` 必须是渲染层 tabId：Rust 把 omp 的每一行 NDJSON 打上 tabId 再转发，
 * 手机按这个字段归档消息。`sessionId` 单独给出，供手机请求恢复/对号入座。
 */
function liveTab(session: OmpSession, tags: string[] = [], pinned = false): RemoteTab {
  // 侧栏行 id = 会话文件 id（get_state 回来前退化为 tabId）。置顶账本与运行态都以它为键。
  const rowId = session.state.status.sessionId || session.tabId
  return {
    id: session.tabId,
    sessionId: rowId,
    runtime: session.tabId,
    resumeId: sessionStartSourceOf(session) || undefined,
    title: titleOf(session),
    cwd: session.cwd,
    status: statusOf(session),
    unread: false,
    mode: session.chatMode ?? '',
    createdAt: createdAtOf(session),
    updatedAt: updatedAtOf(session),
    // 空数组不占线上字节（Rust/TS 两侧都按「缺省 = 无标签」处理）
    tags: tags.length ? tags : undefined,
    // 置顶与运行态：远程端没有桌面那份账本与注册表，只能由这里算好带下去。
    // pinned 缺省 false（Rust 侧 skip_serializing_if = Not::not，不占字节）。
    pinned,
    // 侧栏小点口径：含「看过的失败不再挂红」与持久化运行记录回落
    runState: visibleRunState(rowId),
  }
}

/** 历史会话（只有会话文件、没在跑）→ 手机端条目。点击后由桌面端 resume。 */
function historyTab(meta: SessionMeta, tags: string[] = [], pinned = false): RemoteTab {
  return {
    id: meta.id,
    sessionId: meta.id,
    runtime: '',
    // 与桌面端侧栏同口径：标题槽为空时不显示裸时间戳
    title: meta.title || i18n.global.t('omp.unnamedSession'),
    cwd: meta.cwd,
    status: 'stopped',
    unread: false,
    mode: '',
    createdAt: Math.round(meta.modified * 1000),
    updatedAt: Math.round(meta.modified * 1000),
    tags: tags.length ? tags : undefined,
    pinned,
    // 进程不在册时 visibleRunState 仍会回落持久化记录：上次失败的红点
    // 不该因为「会话没开」就在手机上消失——那正是用户要回看的东西。
    runState: visibleRunState(meta.id),
  }
}

/**
 * 合并两路来源（纯函数，可单测）。
 *
 * 去重键是会话文件 id：同一个会话在注册表里活着时，历史条目必须让位——
 * 否则手机上会出现两张同名卡片，一张点了有响应、一张点了发不出消息。
 * 运行中的会话在 `get_state` 回来前 sessionId 还是 tabId，这时可能短暂
 * 出现一条重复历史条目；2 秒后自愈，不值得为此引入模糊匹配。
 */
export function buildRemoteIndex(
  live: readonly OmpSession[],
  history: readonly SessionMeta[],
  isHidden: (sessionId: string, cwd: string) => boolean = () => false,
  tagsOf: (cwd: string) => string[] = () => [],
  isPinned: (sessionId: string) => boolean = () => false,
): RemoteTab[] {
  const tabs: RemoteTab[] = []
  const liveIds = new Set<string>()
  for (const session of live) {
    // 侧栏行 id（= 会话文件 id）是置顶账本的键，与 liveTab 内部同一取值
    const rowId = session.state.status.sessionId || session.tabId
    const tab = liveTab(session, tagsOf(session.cwd), isPinned(rowId))
    if (isHidden(tab.sessionId, tab.cwd)) continue
    liveIds.add(tab.sessionId)
    if (tab.resumeId) liveIds.add(tab.resumeId)
    tabs.push(tab)
  }
  for (const meta of history) {
    if (!meta.id || !meta.cwd || liveIds.has(meta.id)) continue
    if (isHidden(meta.id, meta.cwd)) continue
    tabs.push(historyTab(meta, tagsOf(meta.cwd), isPinned(meta.id)))
  }
  return tabs
}

/**
 * 侧栏外观账本：桌面 projects store 与 settings 里决定列表顺序与可见性的那部分。
 *
 * 远程端（relay 域名下的另一份页面）这些全是空的，项目组会按「各组最新会话
 * mtime」排、归档会话照常显示、置顶失效、桌面改过的名字看不到——也就是
 * 桌面 43 条 / 远程 186 条、两个项目组上下颠倒的那种差距。所以整份推下去。
 *
 * 纯函数：不读 pinia，由调用方把 store 传进来（单测因此不必装 store）。
 */
export function buildSidebarSnapshot(source: {
  activeWorkspace: string
  projectOrder: string[]
  pinnedSessionIds: string[]
  archivedSessionIds: string[]
  archivedProjectPaths: string[]
  sessionNames: Record<string, string>
  handledFailures: Record<string, number>
  worktreeOwners?: Record<string, string>
}): SidebarSnapshot {
  return {
    activeWorkspace: source.activeWorkspace ?? '',
    projectOrder: source.projectOrder ?? [],
    pinnedSessionIds: source.pinnedSessionIds ?? [],
    archivedSessionIds: source.archivedSessionIds ?? [],
    archivedProjectPaths: source.archivedProjectPaths ?? [],
    sessionNames: source.sessionNames ?? {},
    handledFailures: source.handledFailures ?? {},
    worktreeOwners: source.worktreeOwners ?? {},
  }
}

/** 两份账本是否一致：任一字段变化都要重推（顺序变了列表不动，用户会以为同步坏了）。 */
function sameSidebar(a: SidebarSnapshot, b: SidebarSnapshot): boolean {
  const vec = (x: string[], y: string[]) => x.length === y.length && x.every((v, i) => v === y[i])
  const map = (x: Record<string, unknown>, y: Record<string, unknown>) => {
    const kx = Object.keys(x)
    const ky = Object.keys(y)
    return kx.length === ky.length && kx.every((k) => x[k] === y[k])
  }
  return (
    a.activeWorkspace === b.activeWorkspace &&
    vec(a.projectOrder, b.projectOrder) &&
    vec(a.pinnedSessionIds, b.pinnedSessionIds) &&
    vec(a.archivedSessionIds, b.archivedSessionIds) &&
    vec(a.archivedProjectPaths, b.archivedProjectPaths) &&
    map(a.sessionNames, b.sessionNames) &&
    map(a.handledFailures, b.handledFailures) &&
    map(a.worktreeOwners ?? {}, b.worktreeOwners ?? {})
  )
}

/** 整表是否与上一次一致：避免每 2 秒都过一次 IPC。 */
function sameIndex(a: RemoteTab[], b: RemoteTab[]): boolean {
  if (a.length !== b.length) return false
  return a.every((item, i) => {
    const other = b[i]
    return (
      item.id === other.id &&
      item.sessionId === other.sessionId &&
      (item.resumeId ?? '') === (other.resumeId ?? '') &&
      item.runtime === other.runtime &&
      item.title === other.title &&
      item.cwd === other.cwd &&
      item.status === other.status &&
      item.mode === other.mode &&
      item.updatedAt === other.updatedAt &&
      Boolean(item.pinned) === Boolean(other.pinned) &&
      (item.runState ?? '') === (other.runState ?? '') &&
      (item.tags ?? []).join('\u0000') === (other.tags ?? []).join('\u0000')
    )
  })
}

/**
 * 归档会话 / 归档项目一律不下发给手机。
 *
 * 归档在桌面端是「收进回收站」的语义，手机列表照常出现会让人以为没生效，
 * 点进去还会把会话重新拉起来。
 */
function hiddenFilter(): (sessionId: string, cwd: string) => boolean {
  try {
    const projects = useOmpProjectsStore()
    return (sessionId, cwd) =>
      projects.isSessionArchived(sessionId) || (cwd ? projects.isProjectArchived(cwd) : false)
  } catch {
    // 预览模式 / pinia 未安装：没有归档账本可查，全量下发
    return () => false
  }
}

/** 侧栏「只显示桌面端会话」：手机历史列表同步该口径。 */
function onlyDesktopEnabled(): boolean {
  try {
    return useOmpProjectsStore().onlyDesktopSessions && desktopBaselineAt() > 0
  } catch {
    // 预览模式 / pinia 未安装：不过滤
    return false
  }
}

/** 项目标签查询：手机端「按标签」分组与项目标签展示的数据源。 */
function tagsOfProject(): (cwd: string) => string[] {
  try {
    const projects = useOmpProjectsStore()
    return (cwd) => projects.projectTagsOf(cwd)
  } catch {
    // 预览模式 / pinia 未安装：没有标签账本，按无标签下发
    return () => []
  }
}

/** 置顶查询：组内置顶账本在桌面 projects store 里，远程端只能问桌面要。 */
function pinnedOfSession(): (sessionId: string) => boolean {
  try {
    const projects = useOmpProjectsStore()
    return (sessionId) => projects.isSessionPinned(sessionId)
  } catch {
    // 预览模式 / pinia 未安装：没有置顶账本，按未置顶下发
    return () => false
  }
}

/** 侧栏账本：从桌面 store 读一份完整外观。失败（预览模式）时返回 undefined，不下发。 */
function sidebarSnapshot(): SidebarSnapshot | undefined {
  try {
    const projects = useOmpProjectsStore()
    const settings = useOmpSettingsStore()
    return buildSidebarSnapshot({
      activeWorkspace: settings.activeWorkspace ?? '',
      projectOrder: projects.projectOrder ?? [],
      pinnedSessionIds: Object.keys(projects.pinnedSessions ?? {}),
      archivedSessionIds: projects.archivedSessions.map((entry) => entry.id),
      archivedProjectPaths: Object.values(projects.projects)
        .filter((meta) => meta.archivedAt)
        .map((meta) => meta.path),
      sessionNames: projects.sessionNames ?? {},
      handledFailures: handledFailuresOf(),
      worktreeOwners: worktreeOwnerEntries(),
    })
  } catch {
    // 预览模式 / pinia 未安装：没有账本可推，远程端退回本地默认
    return undefined
  }
}

let timer: number | null = null
let last: RemoteTab[] = []
/** 上一轮推出的侧栏账本。与 `last` 一起判重：任一变化都要重推。 */
let lastSidebar: SidebarSnapshot | undefined
/** 会话文件索引缓存。`refresh:false` 时只读磁盘缓存，不必每轮都扫目录。 */
let history: SessionMeta[] = []
let historyAt = 0
/** 上一轮还没跑完时为 true，防止慢 IPC 下的请求堆积 */
let inFlight = false
/** 连续失败次数。用来给日志降频：一次偶发失败刷一行还行，持续失败会以 0.5Hz 淹掉日志。 */
let failures = 0

/**
 * 启动发布循环。远程没开时不发——Rust 侧会在未连接时直接丢弃，
 * 但省掉 IPC 往返更干净。
 */
export function startRemoteIndexPublisher(): () => void {
  if (timer !== null) return stopRemoteIndexPublisher
  if (!isTauriRuntime()) return () => {}

  timer = window.setInterval(() => {
    // 重入保护：上一轮 await 还没回来就跳过这一拍。少了它，IPC 一慢
    // 请求就会按 2 秒的节奏堆积，且 last 的写入顺序不再等于完成顺序。
    if (inFlight) return
    inFlight = true
    void (async () => {
      try {
        const snapshot = await remoteSnapshot()
        // 图标着色的主路径是 remote-flag 的 remote://status 订阅（实时）；
        // 这里只是订阅万一没建起来时的兜底。必须放在 enabled 判断之前——
        // 否则从开→关这一路永远没人写，图标会一直绿着。
        setRemoteEnabled(snapshot.config.enabled)
        if (!snapshot.config.enabled) return
        const now = Date.now()
        await ensureDesktopBaseline()
        if (now - historyAt >= HISTORY_REFRESH_MS) {
          // 首次扫描必须 refresh：缓存文件可能还不存在（应用刚装 / 缓存被清）
          history = await listSessions(HISTORY_LIMIT, historyAt === 0)
          historyAt = now
        }
        const visibleHistory = onlyDesktopEnabled()
          ? history.filter((session) => session.owned === true)
          : history
        const next = buildRemoteIndex(
          allSessions(),
          visibleHistory,
          hiddenFilter(),
          tagsOfProject(),
          pinnedOfSession(),
        )
        const sidebar = sidebarSnapshot()
        // 账本单独判重：顺序/归档/置顶变了而条目没变时，仍要重推——
        // 否则远程端列表不动，用户以为同步是坏的。
        const tabsChanged = !sameIndex(last, next)
        const sidebarChanged = !lastSidebar || !sidebar || !sameSidebar(lastSidebar, sidebar)
        if (!tabsChanged && !sidebarChanged) return
        last = next
        lastSidebar = sidebar
        await remotePublishIndex(next, sidebar)
        failures = 0
      } catch (error) {
        // 远程没开是常态，不该刷日志；只警告真正的异常，且要降频
        failures += 1
        if (failures === 1 || failures % 20 === 0) {
          logWarn('remote', '推送会话列表失败', { message: String(error), failures })
        }
      } finally {
        inFlight = false
      }
    })()
  }, POLL_INTERVAL)

  return stopRemoteIndexPublisher
}

export function stopRemoteIndexPublisher(): void {
  if (timer !== null) {
    window.clearInterval(timer)
    timer = null
  }
  last = []
  lastSidebar = undefined
  history = []
  historyAt = 0
  failures = 0
  inFlight = false
}
