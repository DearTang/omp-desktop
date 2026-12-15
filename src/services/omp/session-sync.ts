/**
 * 会话同步的编排层：算项目身份、判断该不该推、调 Rust 命令、维护台账。
 *
 * ## 路径对应的分工
 *
 * 会话文件头里的 `cwd` 是推送方的绝对路径（Windows `F:\x` / Linux
 * `/home/x`），两端一定不同。这件事**不由本模块解决**：落地时
 * `omp session unpack --cwd <本地目录>` 会重写头部 cwd、搬运 artifacts 与
 * 图片 blob、往会话里追加一条迁移说明（「旧路径下的文件现在在新路径下」），
 * 引擎把这些语义做完了。
 *
 * 本模块只负责在它前面补一层：**远端项目 → 本地目录**的映射。
 * 项目身份优先取 git remote（同一仓库两端必然相同），非 git 项目退化为
 * 目录名，并在首次拉取时由用户指定本地目录。
 *
 * ## 什么时候推
 *
 * 「会话没有在启动状态」是硬条件：正在写的会话文件会拿到半截内容，
 * 落地后是残缺会话。判断走 `isTaskAlive`（注册表里的进程存活），
 * 再加一道 `sessionLeaseProbe`——注册表可能漏掉由定时任务拉起的会话。
 */
import {
  gitRemoteUrl,
  listSessions,
  remoteSessionPull,
  remoteSessionPush,
  remoteSessionList,
  remoteSnapshot,
  sessionLeaseProbe,
} from '@/api/omp/commands'
import type { SessionMeta, SessionPackMeta } from '@/api/omp/types'
import { isTaskAlive } from './session-registry'
import { useOmpSessionSyncStore } from '@/stores/modules/omp-session-sync'
import { useOmpProjectsStore } from '@/stores/modules/omp-projects'
import { logError, logInfo, logWarn } from '@/services/logger'

/** 自动同步的巡检间隔下限（毫秒）。免得用户把间隔设成 1 分钟把链路打满。 */
const MIN_INTERVAL_MINUTES = 5

/**
 * 一个项目的同步身份。
 *
 * `key` 是跨机器可比的字符串；`name` 是给人看的项目名。
 * git 项目取规整后的 remote（`host/owner/repo`），非 git 项目退回目录名——
 * 后者两端可能撞名，所以拉取时要求用户确认本地目录，不自动匹配。
 */
export interface ProjectIdentity {
  key: string
  name: string
  /** `key` 是否来自 git remote（true = 可跨机器自动认领） */
  fromGit: boolean
}

/** 项目目录名：兼容 Windows 反斜杠与末尾分隔符。 */
export function projectDirName(cwd: string): string {
  const trimmed = cwd.trim().replace(/[\\/]+$/, '')
  const parts = trimmed.split(/[\\/]/)
  return parts[parts.length - 1] || trimmed
}

/**
 * 算一个本地项目的跨机身份（纯函数部分，便于单测）。
 *
 * `remoteUrl` 是 Rust 侧规整过的 `host/owner/repo`，空串表示非 git 项目。
 */
export function identityOf(cwd: string, remoteUrl: string): ProjectIdentity {
  const name = projectDirName(cwd)
  const key = remoteUrl.trim()
  if (key) return { key, name, fromGit: true }
  // 非 git：用目录名当身份。两端大概率能对上，但同名不同库的情况真实存在，
  // 所以拉取时仍要求用户确认目标目录（见 SessionSyncDialog）。
  return { key: `dir:${name}`, name, fromGit: false }
}

/**
 * 读取项目的跨机身份。
 *
 * 不缓存：`git config --get` 是毫秒级，而一轮同步只调一两次；反过来，缓存
 * 会让「先推送（还没配 origin）→ 后来配了 origin」这种情况一直用旧的
 * `dir:` 键，远端分组从此错位，且用户看不出原因。
 */
export async function resolveProjectIdentity(cwd: string): Promise<ProjectIdentity> {
  let remote = ''
  try {
    remote = await gitRemoteUrl(cwd)
  } catch {
    // 非 git 仓库 / 没装 git：退化为目录名，不是错误
    remote = ''
  }
  return identityOf(cwd, remote)
}

/**
 * 一次推送的候选：会话元数据 + 是否可推。
 *
 * 不可推的原因分开列，界面据此显示「为什么这条没同步」，而不是静默跳过。
 */
export interface PushCandidate {
  session: SessionMeta
  /** 空串 = 可推；否则是跳过原因（直接可展示） */
  skipReason: string
}

/**
 * 从会话清单里挑出本轮该推的会话（纯函数，便于单测）。
 *
 * 跳过规则，按判定顺序：
 * 1. 会话不在这个项目下（`cwd` 不匹配）——调用方已过滤，这里再兜一次；
 * 2. 没有会话文件（只有内存态）——没有可打包的东西；
 * 3. 正在运行——文件在写，打包会拿到半截内容；
 * 4. 台账里 sha256 与远端一致——内容没变，重推是浪费带宽；
 * 5. 会话已归档——归档是「收进回收站」，不该再往远端推。
 */
export function pickPushCandidates(
  sessions: readonly SessionMeta[],
  cwd: string,
  options: {
    /** 会话 id → 远端已记录的 sha256（空 = 远端没有这个包） */
    remoteSha: ReadonlyMap<string, string>
    /** 本机已推送的 sha256 */
    localSha: ReadonlyMap<string, string>
    isRunning: (sessionId: string) => boolean
    isArchived: (sessionId: string) => boolean
  },
): PushCandidate[] {
  const out: PushCandidate[] = []
  for (const session of sessions) {
    if (session.cwd !== cwd) continue
    if (!session.file) {
      out.push({ session, skipReason: '会话还没有落盘文件' })
      continue
    }
    if (options.isRunning(session.id)) {
      out.push({ session, skipReason: '会话正在运行，跳过' })
      continue
    }
    if (options.isArchived(session.id)) {
      out.push({ session, skipReason: '会话已归档' })
      continue
    }
    const remote = options.remoteSha.get(session.id) ?? ''
    const local = options.localSha.get(session.id) ?? ''
    // 远端有且与本地记账一致 = 上次推的就是这一版；远端没有则必须推
    if (remote && local && remote === local) {
      out.push({ session, skipReason: '内容未变化' })
      continue
    }
    out.push({ session, skipReason: '' })
  }
  return out
}

/** 推送一条会话并更新台账所需的最小字段。 */
export type SyncableSession = Pick<SessionMeta, 'id' | 'title' | 'cwd' | 'file'>

/** 推送一个会话并更新台账。返回服务端确认的版本号。 */
export async function pushOne(
  session: SyncableSession,
  identity: ProjectIdentity,
): Promise<number> {
  const store = useOmpSessionSyncStore()
  const report = await remoteSessionPush({
    sessionFile: session.file,
    projectKey: identity.key,
    projectName: identity.name,
    cwd: session.cwd,
    title: session.title || session.id,
  })
  store.markPushed(session.id, {
    sha256: report.sha256,
    bytes: report.bytes,
    at: Date.now(),
    projectKey: identity.key,
  })
  return report.revision
}

/**
 * 同步一个项目下的全部候选会话。
 *
 * 串行执行而不是并发：打包是一次 `omp session pack` 子进程，几个同时起
 * 会把机器拖慢；而且出站帧队列是共享的，并发推送只会让分片交错。
 */
export async function pushProject(
  cwd: string,
  options: { onProgress?: (done: number, total: number, label: string) => void } = {},
): Promise<{ pushed: number; skipped: number; failed: number; messages: string[] }> {
  const store = useOmpSessionSyncStore()
  const projects = useOmpProjectsStore()
  const identity = await resolveProjectIdentity(cwd)

  const sessions = await listSessions(1000, true)
  let remote: SessionPackMeta[] = []
  try {
    remote = await remoteSessionList()
  } catch (error) {
    // 远端不可用（没开远程 / 没配密钥）：报错而不是静默当作「远端为空」。
    // 静默当作空会导致「每次都全量重推」，把链路打满。
    throw new Error(`读取远端会话清单失败：${error instanceof Error ? error.message : String(error)}`)
  }
  const remoteSha = new Map(remote.map((item) => [item.sessionId, item.sha256]))

  const candidates = pickPushCandidates(sessions, cwd, {
    remoteSha,
    localSha: new Map(Object.entries(store.pushed).map(([id, record]) => [id, record.sha256])),
    isRunning: (id) => isTaskAlive(id),
    isArchived: (id) => projects.isSessionArchived(id),
  })

  // 第二道保险：注册表可能漏掉由定时任务拉起的会话，用引擎的租约再查一遍
  const pendingIds = candidates.filter((item) => !item.skipReason).map((item) => item.session.id)
  const leased = new Set<string>()
  if (pendingIds.length > 0) {
    try {
      for (const id of await sessionLeaseProbe(pendingIds)) leased.add(id)
    } catch (error) {
      logWarn('sync', '会话租约查询失败，按注册表判断继续', {
        message: error instanceof Error ? error.message : String(error),
      })
    }
  }

  let pushed = 0
  let skipped = 0
  let failed = 0
  const messages: string[] = []
  const total = candidates.length
  let done = 0

  for (const item of candidates) {
    done += 1
    const label = item.session.title || item.session.id
    if (item.skipReason) {
      skipped += 1
      options.onProgress?.(done, total, label)
      continue
    }
    if (leased.has(item.session.id)) {
      skipped += 1
      messages.push(`${label}：被运行中的 omp 持有，跳过`)
      options.onProgress?.(done, total, label)
      continue
    }
    try {
      await pushOne(item.session, identity)
      pushed += 1
    } catch (error) {
      failed += 1
      const reason = error instanceof Error ? error.message : String(error)
      messages.push(`${label}：${reason}`)
      logError('sync', '会话推送失败', { operation: 'session_push', session: item.session.id, message: reason })
    }
    options.onProgress?.(done, total, label)
  }

  if (pushed > 0) {
    logInfo('sync', `已推送 ${pushed} 个会话到远端`, { cwd, project: identity.key })
  }
  return { pushed, skipped, failed, messages }
}

/**
 * 拉取一个远端会话包并落地到本机目录。
 *
 * `localPath` 由调用方决定（首次询问用户、之后从台账复用）。落地由
 * `omp session unpack --cwd` 完成，它负责重写会话头 cwd 与搬运附件。
 */
export async function pullOne(
  meta: SessionPackMeta,
  localPath: string,
): Promise<{ sessionFile: string }> {
  const store = useOmpSessionSyncStore()
  const report = await remoteSessionPull(meta.sessionId, localPath)
  // 落地即绑定映射：下次同一个远端项目直接复用这个目录
  store.bindRemoteProject(meta.projectKey, localPath)
  logInfo('sync', '会话已从远端落地', {
    session: meta.sessionId,
    file: report.sessionFile,
    localPath,
  })
  return { sessionFile: report.sessionFile }
}

/* ---------- 自动同步循环 ---------- */

let timer: number | null = null
let inFlight = false

/** 按「本项目」筛选出参与自动同步的项目（纯函数，便于单测）。 */
export function autoSyncProjects(
  projects: Record<string, { auto: boolean }>,
): string[] {
  return Object.entries(projects)
    .filter(([, state]) => state.auto)
    .map(([cwd]) => cwd)
}

/**
 * 启动自动同步循环。
 *
 * 与 `remote-index` 的 2 秒轮询同一套写法：`inFlight` 防慢 IPC 下的请求堆积，
 * 但间隔是分钟级——同步一个项目要跑 N 次 `omp session pack`，每次都起子进程。
 */
export function startSessionSyncLoop(): () => void {
  stopSessionSyncLoop()
  // 持久化值可能缺失或被手改（localStorage 任何脚本都能碰）：
  // NaN 会让 setInterval 变成 0ms，把整条同步链路打成忙轮询
  const configured = Number(useOmpSessionSyncStore().autoIntervalMinutes)
  const minutes = Number.isFinite(configured) ? configured : MIN_INTERVAL_MINUTES
  const intervalMs = Math.max(MIN_INTERVAL_MINUTES, minutes) * 60_000
  const tick = async () => {
    // 检查后立即置位：置位若放在多个 await 之后，慢同步撞上下一次
    // interval 时会重入，同一批会话被推两遍。
    if (inFlight) return
    inFlight = true
    try {
      const current = useOmpSessionSyncStore()
      if (!current.autoEnabled) return
      // 远程开关关着 / 没配密钥时直接返回：否则每轮都白跑一次 IPC
      const snapshot = await remoteSnapshot().catch(() => null)
      if (!snapshot?.config.sessionSyncEnabled) return
      const targets = autoSyncProjects(current.projects)
      if (targets.length === 0) return
      for (const cwd of targets) {
        try {
          await pushProject(cwd)
        } catch (error) {
          logWarn('sync', '自动同步项目失败', {
            cwd,
            message: error instanceof Error ? error.message : String(error),
          })
        }
      }
    } finally {
      inFlight = false
    }
  }
  timer = window.setInterval(() => {
    void tick()
  }, intervalMs)
  logInfo('sync', `会话自动同步已启动（间隔 ${intervalMs / 60_000} 分钟）`)
  return stopSessionSyncLoop
}

export function stopSessionSyncLoop(): void {
  if (timer !== null) {
    window.clearInterval(timer)
    timer = null
  }
}
