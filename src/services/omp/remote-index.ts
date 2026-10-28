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
import type { RemoteTab, SessionMeta } from '@/api/omp/types'
import { i18n } from '@/languages'
import { isTauriRuntime } from '@/api/omp/bridge'
import { allSessions, isSessionBusy } from './session-registry'
import type { OmpSession } from './rpc-client'
import { setRemoteEnabled } from './remote-flag'
import { useOmpProjectsStore } from '@/stores/modules/omp-projects'
import { logWarn } from '@/services/logger'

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
function liveTab(session: OmpSession, tags: string[] = []): RemoteTab {
  return {
    id: session.tabId,
    sessionId: session.state.status.sessionId || session.tabId,
    runtime: session.tabId,
    title: titleOf(session),
    cwd: session.cwd,
    status: statusOf(session),
    unread: false,
    mode: session.chatMode ?? '',
    createdAt: createdAtOf(session),
    updatedAt: updatedAtOf(session),
    // 空数组不占线上字节（Rust/TS 两侧都按「缺省 = 无标签」处理）
    tags: tags.length ? tags : undefined,
  }
}

/** 历史会话（只有会话文件、没在跑）→ 手机端条目。点击后由桌面端 resume。 */
function historyTab(meta: SessionMeta, tags: string[] = []): RemoteTab {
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
): RemoteTab[] {
  const tabs: RemoteTab[] = []
  const liveIds = new Set<string>()
  for (const session of live) {
    const tab = liveTab(session, tagsOf(session.cwd))
    if (isHidden(tab.sessionId, tab.cwd)) continue
    liveIds.add(tab.sessionId)
    tabs.push(tab)
  }
  for (const meta of history) {
    if (!meta.id || !meta.cwd || liveIds.has(meta.id)) continue
    if (isHidden(meta.id, meta.cwd)) continue
    tabs.push(historyTab(meta, tagsOf(meta.cwd)))
  }
  return tabs
}

/** 整表是否与上一次一致：避免每 2 秒都过一次 IPC。 */
function sameIndex(a: RemoteTab[], b: RemoteTab[]): boolean {
  if (a.length !== b.length) return false
  return a.every((item, i) => {
    const other = b[i]
    return (
      item.id === other.id &&
      item.sessionId === other.sessionId &&
      item.runtime === other.runtime &&
      item.title === other.title &&
      item.cwd === other.cwd &&
      item.status === other.status &&
      item.mode === other.mode &&
      item.updatedAt === other.updatedAt &&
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

let timer: number | null = null
let last: RemoteTab[] = []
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
        if (now - historyAt >= HISTORY_REFRESH_MS) {
          // 首次扫描必须 refresh：缓存文件可能还不存在（应用刚装 / 缓存被清）
          history = await listSessions(HISTORY_LIMIT, historyAt === 0)
          historyAt = now
        }
        const next = buildRemoteIndex(allSessions(), history, hiddenFilter(), tagsOfProject())
        if (sameIndex(last, next)) return
        last = next
        await remotePublishIndex(next)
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
  history = []
  historyAt = 0
  failures = 0
  inFlight = false
}
