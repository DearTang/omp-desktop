/**
 * 会话客户端注册表：tabId → OmpSession。
 * 页面被 keep-alive 缓存或重建时，运行中的会话进程与状态不丢。
 *
 * 另维护 taskId → tabId 的绑定：侧栏用它在会话行上画「运行中/未运行」小点，
 * 并支持主动结束会话进程（释放内存；会话记录仍在，可再次点击恢复）。
 */
import { computed, ref, shallowRef } from 'vue'
import type { OmpSession } from './rpc-client'
import { useOmpSettingsStore } from '@/stores/modules/omp-settings'
import { getRunRecord, isExpired, clearRunningRecord, clearAbnormalMark, isFailureHandled, markFailureHandled } from './session-run-log'
import { appWorkingSetBytes } from './memory-pressure'
import { findPendingPlanId } from './turn-stats'
import { transcriptTextChars, type TodoPhaseView } from './transcript'
import { hasRunningWorkflow as hasRunningWorkflowRun } from './workflow-progress'
import { clearMarkdownCaches } from './markdown'

/**
 * 计划任务（todoPhases）按 omp sessionId 的暂存。
 *
 * omp 的 todo 是**进程内存态**：--resume 恢复会话时不还原（实测
 * get_state.todoPhases 为空），而桌面端 state.todos 的唯一数据源就是
 * get_state。于是任何让 runtime 释放的操作（空闲回收、LRU 回收、
 * 自然退出、手动结束进程）之后切回该会话，resume 重建都会把待办清掉。
 * releaseRuntime 时把最后的全量快照暂存于此，resume 初始加载完成
 * （get_state 已把 state.todos 写空）后取回写回（见 workbench createSession）。
 */
const stashedTodos = new Map<string, TodoPhaseView[]>()
/** 暂存上限：不再 resume 的会话也会占位，超限按插入序淘汰最旧。 */
const MAX_STASHED_TODOS = 64

export function stashSessionTodos(sessionId: string, todos: TodoPhaseView[]): void {
  if (!sessionId || todos.length === 0) return
  stashedTodos.set(sessionId, todos.map((phase) => ({ ...phase, tasks: [...phase.tasks] })))
  while (stashedTodos.size > MAX_STASHED_TODOS) {
    const oldest = stashedTodos.keys().next().value
    if (oldest === undefined) break
    stashedTodos.delete(oldest)
  }
}

export function takeStashedTodos(sessionId: string): TodoPhaseView[] | undefined {
  if (!sessionId) return undefined
  const todos = stashedTodos.get(sessionId)
  stashedTodos.delete(sessionId)
  return todos
}

/**
 * 同时保留的 live OmpSession runtime 默认上限；超出后把最旧 runtime 降级为 snapshot。
 *
 * 4 而不是 8：每个 runtime 是**一整棵**进程树（bun + 整套 MCP + 各自的索引进程），
 * 实测单棵 0.3–4.3 GB（重 MCP 拉满时），开满就吃掉好几 GB。超出部分降级为
 * snapshot，切回时 resume 重建，代价是几秒启动。
 *
 * 取 4 的依据：这是「同时有多个任务在跑」与「会话开太多忘关」之间的平衡点。
 * 实测两棵就占 6.4–7.1 GB / 83 进程（其中 MCP 一族占三成，而 MCP 是**每会话一份**
 * ——每会话一棵自己的进程树，各自 spawn 各自的 MCP），但**正在跑的会话一个都不能
 * 砍**，所以这个上界只约束「跑完之后还赖着不走的会话」。
 *
 * 只影响「同时开的会话数超过上限」：多出来的那个降级为 snapshot（进程结束、记录
 * 保留），切回时几秒重建。用户主动开的会话不会被踢——LRU 排除当前标签，
 * 且空闲会话还有「空闲自动退出」之外的显式释放入口（页脚扫帚）。
 *
 * 回收只动**空闲**会话（见 enforceLiveLimit）：正在跑的回合被降级等于腰斩它。
 * 全都忙时宁可暂时超限，等空闲回收扫描在忙→闲的边沿重新收敛。
 *
 * 界面可调（设置 → 会话管理「存活会话数上限」，默认 4），真值经 liveSessionLimit()
 * 读取；取不到 store（测试替身 / 早期启动）时回落本常量。
 *
 * 上限本身还有一道内存闸门（见 liveSessionLimitArmed）：应用整树工作集没超过
 * 设置阈值（默认 5 GB）时完全不回收——实测「开七八个会话但都闲着」整树只有
 * 2–3 GB，按会话数硬砍只是让用户白等 resume 重建。闸门只管这一条自动策略，
 * 空闲超时与「一键释放内存」各自独立。
 */
export const MAX_LIVE_SESSIONS = 4
/** 存活会话上限的下界：1 等于禁用后台会话，与「多开会话」的产品形态矛盾 */
export const MAX_LIVE_SESSIONS_MIN = 2
/** 内存闸门阈值的下界（GB）：1 GB 近似「总是启用上限」 */
export const LIVE_SESSION_MEMORY_THRESHOLD_MIN_GB = 1
/** 内存闸门阈值的上界（GB）：再高也只会让上限长期不生效，不如直接调大上限 */
export const LIVE_SESSION_MEMORY_THRESHOLD_MAX_GB = 32
/** 最多保留的已退出 transcript snapshot；超过后按 LRU 回收最旧 snapshot。 */
export const MAX_SESSION_SNAPSHOTS = 32
/** 已退出 transcript snapshot 的总文本预算（字符）；条数少但正文长也必须有界。 */
export const MAX_SESSION_SNAPSHOT_CHARS = 32 * 1024 * 1024
/** 语义更明确的别名，供调用方/测试引用而不改变原有 API。 */
export const MAX_LIVE_SESSION_RUNTIMES = MAX_LIVE_SESSIONS

/**
 * 当前生效的存活会话上限：设置里的值（受下界约束），异常时回落 MAX_LIVE_SESSIONS。
 *
 * 每次调用都读 store 而不是缓存：用户改设置要立刻生效，而 registerSession 与
 * enforceLiveLimit 都是同步路径，缓存只会引入「改了不生效」的第二套状态。
 */
export function liveSessionLimit(): number {
  try {
    const settings = useOmpSettingsStore()
    const value = Math.round(settings.maxLiveSessions)
    return Number.isFinite(value) ? Math.max(MAX_LIVE_SESSIONS_MIN, value) : MAX_LIVE_SESSIONS
  } catch {
    // 无活跃 Pinia（测试替身 / 早于 app.use(pinia) 的调用）：用默认值
    return MAX_LIVE_SESSIONS
  }
}

/**
 * 内存闸门：应用总占用（整棵进程树工作集，与页脚「资源占用」同源）**超过**
 * 设置里的阈值（默认 5 GB）时，才启用存活会话数上限的回收。
 *
 * 低于阈值时不回收——多开的会话本身不贵，砍掉只是让用户等几秒 resume 重建。
 * 无读数（首拍未到 / 平台不支持采样 / 采样失败）按「阈值已超」处理，维持旧
 * 行为：豁免破坏性回收需要证据，拿不到证据就不豁免，避免上限在采样异常时
 * 彻底失效。
 */
export function liveSessionLimitArmed(): boolean {
  try {
    const settings = useOmpSettingsStore()
    const gb = Number(settings.liveSessionMemoryThresholdGb)
    if (!Number.isFinite(gb)) return true
    const clamped = Math.min(
      LIVE_SESSION_MEMORY_THRESHOLD_MAX_GB,
      Math.max(LIVE_SESSION_MEMORY_THRESHOLD_MIN_GB, gb),
    )
    const reading = appWorkingSetBytes()
    if (reading === null) return true
    return reading > clamped * 1024 ** 3
  } catch {
    // 无活跃 Pinia：与 liveSessionLimit 同一口径，维持旧行为
    return true
  }
}

const liveSessions = new Map<string, OmpSession>()
const sessionSnapshots = new Map<string, OmpSession>()
/** snapshot 内容在降级后不再流式增长，字符数只需估算一次。 */
const snapshotChars = new WeakMap<OmpSession, number>()

interface RuntimeReleaseBinding {
  previous?: (reason: string) => void
  hook: (reason: string) => void
}
const runtimeReleaseBindings = new WeakMap<OmpSession, RuntimeReleaseBinding>()

/** 当前 UI 偏好的 tab：回收时优先保留，避免切换回来时当前页面突然失效。 */
let preferredTabId: string | null = null

/** taskId → tabId（响应式：侧栏小点随之联动） */
const taskSessions = ref<Record<string, string>>({})

/** 恢复同一历史会话的启动声明：桌面与远程共享，键含工作目录。 */
interface SessionStartClaim {
  tabId: string
  sourceId: string
  session?: OmpSession
  ready: Promise<OmpSession | undefined>
  finish: (session?: OmpSession) => void
}

const sessionStartClaims = new Map<string, SessionStartClaim>()

function isAliveSession(session: OmpSession): boolean {
  const status = session.state?.status
  return !session.isDisposed && !status?.exited && typeof status?.exitCode !== 'number'
}

function sessionStartKey(cwd: string, resumeId: string): string {
  const normalizePath = (value: string) => value.trim().replace(/\\/g, '/').replace(/\/+$/, '')
  // Windows 路径大小写不敏感；历史会话 id 本身仍按大小写敏感比较。
  return JSON.stringify([normalizePath(cwd).toLowerCase(), resumeId.trim()])
}

/**
 * 认领一次历史会话恢复。同目录、同 resumeId 的第二个调用等待并复用第一个 runtime。
 * resume 会 fork 出新文件 id，所以运行期继续保留原恢复键，不能只按新 sessionId 查找。
 */
export function claimSessionStart(cwd: string, resumeId: string, tabId: string): {
  tabId: string
  owned: boolean
  ready: Promise<OmpSession | undefined>
} {
  const key = sessionStartKey(cwd, resumeId)
  const existing = sessionStartClaims.get(key)
  if (existing) {
    if (existing.session && !isAliveSession(existing.session)) {
      sessionStartClaims.delete(key)
    } else {
      // 尚未 finish 的占位没有可用 runtime，等待者必须等 ready，不能把空壳当复用结果。
      return { tabId: existing.tabId, owned: false, ready: existing.ready }
    }
  }
  // ES2022 没有 Promise.withResolvers；保留 executor 以兼容现有构建目标。
  let finish!: (session?: OmpSession) => void
  const ready = new Promise<OmpSession | undefined>((resolve) => { finish = resolve })
  const claim: SessionStartClaim = { tabId, sourceId: resumeId.trim(), ready, finish }
  sessionStartClaims.set(key, claim)
  return { tabId, owned: true, ready }
}

/** 登记已启动的 runtime；失败或会话已失效时释放占位，唤醒等待者并允许重试。 */
export function finishSessionStart(tabId: string, session?: OmpSession): void {
  if (!tabId) return
  const alive = session && isAliveSession(session) ? session : undefined
  for (const [key, claim] of sessionStartClaims) {
    if (claim.tabId !== tabId) continue
    claim.session = alive
    claim.finish(alive)
    if (!alive) sessionStartClaims.delete(key)
  }
}

/** 当前 runtime 由哪个历史文件恢复而来；resume fork 后手机仍靠旧 id 对齐。 */
export function sessionStartSourceOf(session: OmpSession): string {
  for (const claim of sessionStartClaims.values()) {
    if (claim.session === session) return claim.sourceId
  }
  return ''
}

/**
 * 桌面端下发的侧栏运行态（远程端专用回落源）：sessionId → TaskRunState。
 *
 * 远程端（手机/浏览器）跑的是 relay 域名下的另一份页面，它的注册表里只有
 * 本窗口 `registerSession` 过的会话。桌面端开的会话、以及手机发起由桌面
 * `mirrorRemoteSession` 建的镜像会话，在远程注册表里都不存在——于是侧栏
 * 没有任何状态点。桌面端把每条会话的 `visibleRunState` 随 index 帧推下来，
 * 本地注册表查不到时从这里读，让两端小点一致。
 *
 * 只影响**展示**（isTaskAlive / displayRunState / visibleRunState 的回落），
 * 不参与 isSessionBusy 等「要不要动这个进程」的判定：那必须以本地真实状态为准，
 * 拿桌面的一份快照当依据会在远程端误判可回收。
 */
const remoteRunStates = ref<Record<string, TaskRunState>>({})

/** 合并桌面端下发的运行态。整表替换：桌面每轮推全量，本地没有更多信息可保留。 */
export function injectRemoteRunStates(source: Record<string, string>): void {
  const next: Record<string, TaskRunState> = {}
  for (const [taskId, state] of Object.entries(source)) {
    if (state === 'running' || state === 'failed' || state === 'done' || state === 'stopped') {
      next[taskId] = state
    }
  }
  remoteRunStates.value = next
}

/** 桌面下发的运行态（本地查不到时的回落）；无记录返回 undefined。 */
function remoteRunStateOf(taskId: string): TaskRunState | undefined {
  return remoteRunStates.value[taskId]
}

/**
 * 桌面端正在运行的会话文件 id（远程端专用）：index 帧里带 `runtime` 的条目。
 *
 * 不并进 `remoteRunStates`：那边的 `stopped` 既可能是「进程在、空闲」，也可能是
 * 「没进程」，分不清；而「这个文件还能不能再 resume」只看进程在不在。
 */
const remoteLiveSessionIds = ref<Record<string, true>>({})

/** 合并 index 帧里在运行的条目。整表替换，与 `injectRemoteRunStates` 同拍。 */
export function injectRemoteLiveSessions(sessionIds: readonly string[]): void {
  const next: Record<string, true> = {}
  for (const id of sessionIds) {
    if (id) next[id] = true
  }
  remoteLiveSessionIds.value = next
}

/**
 * 这个会话文件此刻有没有活进程。
 *
 * 有就不能再 `--resume` 它：文件被占用，omp 会 fork 出一份副本，同一个会话变成
 * 两个进程各写各的，侧栏也多一条同名会话。
 *
 * 本窗口注册表里有记录（活着，或刚退出还在快照里）就以本地为准：桌面每 2 秒才
 * 推一轮 index，进程退出后的自动重试不能被上一轮快照挡住；本地完全不认识的
 * 文件才看桌面下发的清单。
 */
export function isSessionFileLive(sessionId: string): boolean {
  if (!sessionId) return false
  const local = allSessions().find((session) => session.state.status.sessionId === sessionId)
  if (local) return !local.isDisposed && !local.state.status.exited && local.state.status.exitCode === null
  return remoteLiveSessionIds.value[sessionId] === true
}

/** 注册表代数：register/remove 时递增，让依赖会话清单的 computed 失效重算 */
const registryTick = ref(0)

/**
 * 保活会话（会话 id → true）：用户显式标记「别自动回收我」的会话。
 *
 * 内存态、应用运行期有效，不落盘——进程本就随应用退出消失，重启后重开会话
 * 需要重新点一次。键与侧栏行 id 同源（= omp 会话文件 id = taskSessions 的键）；
 * omp `--resume` 每次 fork 出新文件 id，由工作台 adoptSessionFileId 随迁
 * （见 rekeySessionKeepAlive），所以「关标签再打开」仍保活。
 *
 * 唯一作用是豁免**自动**回收：空闲超时退出（useAutoCompact）、存活数上限
 * （enforceLiveLimit）与「一键释放内存」的批量候选（idleLiveSessions）。
 * 显式停止 / 关标签照常生效——保活挡的是自动策略，不是用户自己点的结束。
 */
const keepAliveIds = ref<Record<string, true>>({})

/** 该会话是否被保活（taskId 视角：侧栏菜单与状态点共用） */
export function isSessionKeepAlive(taskId: string): boolean {
  return Boolean(taskId && keepAliveIds.value[taskId])
}

/** 设置 / 取消保活；空 id 是空操作（还没铸出文件 id 的会话无从标记） */
export function setSessionKeepAlive(taskId: string, keep: boolean): void {
  if (!taskId) return
  if (keep) keepAliveIds.value[taskId] = true
  else delete keepAliveIds.value[taskId]
}

/**
 * 会话 id 迁移时把保活标记带过去（new-<ts> → 文件 id、resume fork 出的新 id）。
 *
 * 与 rekeyRunLog / rekeySessionMemories 同一批迁移点：不迁的话，重启会话或
 * 关标签后重开（`--resume` 必然 fork 新 id）保护就静默失效。
 */
export function rekeySessionKeepAlive(fromId: string, toId: string): void {
  if (!fromId || !toId || fromId === toId) return
  if (!keepAliveIds.value[fromId]) return
  if (!keepAliveIds.value[toId]) keepAliveIds.value[toId] = true
  delete keepAliveIds.value[fromId]
}

/** 仅供测试：清空保活标记（应用运行期有效，测试之间互不污染） */
export function resetKeepAliveForTest(): void {
  keepAliveIds.value = {}
}

/**
 * tabId 视角的保活判定：两条自动回收按运行时对象遍历，手上只有 tabId。
 *
 * 反查 taskSessions 的绑定（与 moveToSnapshot 清理运行记录同一口径）：侧栏标记
 * 按会话 id 存，运行时按 tabId 存，这张绑定表是两者唯一的对照表。
 */
export function isTabKeepAlive(tabId: string): boolean {
  for (const [taskId, bound] of Object.entries(taskSessions.value)) {
    if (bound === tabId && keepAliveIds.value[taskId]) return true
  }
  return false
}

function detachRuntimeRelease(session: OmpSession): void {
  const binding = runtimeReleaseBindings.get(session)
  if (!binding) return
  if (session.onRuntimeRelease === binding.hook) session.onRuntimeRelease = binding.previous
  runtimeReleaseBindings.delete(session)
}

function attachRuntimeRelease(session: OmpSession): void {
  if (runtimeReleaseBindings.has(session)) return
  const previous = session.onRuntimeRelease
  const hook = (reason: string) => {
    try {
      previous?.(reason)
    } finally {
      // OmpSession 释放 runtime 后仍保留 transcript；注册表只把它从 live 移入 snapshot。
      if (liveSessions.get(session.tabId) === session) moveToSnapshot(session)
    }
  }
  runtimeReleaseBindings.set(session, { previous, hook })
  session.onRuntimeRelease = hook
}

function pruneSnapshots(): void {
  let chars = 0
  for (const session of sessionSnapshots.values()) chars += snapshotChars.get(session) ?? 0
  while (sessionSnapshots.size > MAX_SESSION_SNAPSHOTS || chars > MAX_SESSION_SNAPSHOT_CHARS) {
    let oldest: string | undefined
    for (const tabId of sessionSnapshots.keys()) {
      if (tabId === preferredTabId) continue
      oldest = tabId
      break
    }
    // 当前页豁免；只剩它时允许暂时超预算，不能把正在回看的会话从手下释放掉。
    if (oldest === undefined) return
    const session = sessionSnapshots.get(oldest)
    sessionSnapshots.delete(oldest)
    if (session) chars -= snapshotChars.get(session) ?? 0
  }
}

function moveToSnapshot(session: OmpSession): void {
  const tabId = session.tabId
  // 只有 runtime 真正释放才撤销恢复声明；关标签不在这里处理。
  if (!isAliveSession(session)) {
    finishSessionStart(tabId)
  }
  if (liveSessions.get(tabId) === session) liveSessions.delete(tabId)
  sessionSnapshots.delete(tabId)
  snapshotChars.set(session, transcriptTextChars(session.state))
  sessionSnapshots.set(tabId, session)
  // 降级即回收 runtime：这个会话不再是「在后台跑着」。不清的话 markRunStarted
  // 写下的 running 会一直悬空，下次启动 reconcileOnStart 改判失败——把一个
  // 只是被 LRU 挤掉的正常会话标成「运行失败」（与 killTaskSession 同一口径：
  // 用户/系统主动结束的都不是失败）。这里按 tabId 反查 taskId：LRU 回收走不到
  // killTaskSession，而一个 tabId 可能被多个 taskId 指向（会话 id 迁移前后）。
  for (const [taskId, bound] of Object.entries(taskSessions.value)) {
    if (bound === tabId) clearRunningRecord(taskId)
  }
  pruneSnapshots()
  registryTick.value += 1
}

/**
 * live 会话超出上限时的回收：把最旧的 runtime 降级为 snapshot。
 *
 * 只回收**空闲**的：正在跑的回合被 dispose 会腰斩它（与页脚「一键释放内存」
 * 同一把尺子，见 isSessionBusy）。全都在忙时宁可暂时超限——那些进程正在干活，
 * 杀掉丢的是用户的工作；等它们闲下来再收（由空闲回收扫描重新调用本函数收敛）。
 *
 * 保留两个：当前 UI 会话（preferredTabId）与刚注册进来的这个（exclude）——
 * 后者是用户正要用的，踢掉等于白开。
 *
 * 保活会话独立于上限：既不计入计数（用户标记的就是「这条不在额度内」），
 * 也永不成为回收候选。于是总 live 进程数可以超过上限——这是显式豁免的代价，
 * 标记由用户逐个点出，不是系统自行扩张。
 *
 * 导出：空闲回收扫描（useAutoCompact）在会话忙→闲时重新调用它收敛上限。
 *
 * 内存闸门（见 liveSessionLimitArmed）：应用总占用没超过设置阈值（默认 5 GB）
 * 时本函数直接返回——会话数超限但不占内存是正常形态，不该为此杀进程。读不到
 * 内存读数时按「已超阈值」处理，维持旧行为。
 */
export function enforceLiveLimit(exclude?: OmpSession): void {
  // 内存闸门：未超阈值时超限也不回收（多开的空闲会话不贵，砍掉只会让用户等重建）
  if (!liveSessionLimitArmed()) return
  clearMarkdownCaches()
  while (countedLiveSessions() > liveSessionLimit()) {
    let candidate: [string, OmpSession] | undefined
    for (const entry of liveSessions) {
      if (entry[1] === exclude) continue
      if (entry[0] === preferredTabId) continue
      if (isSessionBusy(entry[1])) continue
      if (isTabKeepAlive(entry[0])) continue
      candidate = entry
      break
    }
    // 全在忙（或只剩当前 UI 会话 / 只剩保活会话）：本轮不回收，等它们闲下来再说。
    if (!candidate) return
    const [tabId, session] = candidate
    try {
      session.dispose()
    } finally {
      // 测试替身或异常 dispose 不一定触发 hook；这里仍保证 runtime 不留在 live 表。
      if (liveSessions.get(tabId) === session) moveToSnapshot(session)
    }
  }
}

/** 计入存活上限的 live 会话数（保活会话不占名额，见 enforceLiveLimit 的注释） */
function countedLiveSessions(): number {
  let count = 0
  for (const tabId of liveSessions.keys()) {
    if (!isTabKeepAlive(tabId)) count += 1
  }
  return count
}

export function registerSession(session: OmpSession): void {
  const tabId = session.tabId
  const previous = liveSessions.get(tabId) ?? sessionSnapshots.get(tabId)
  if (previous && previous !== session) {
    if (liveSessions.get(tabId) === previous) {
      try {
        previous.dispose()
      } finally {
        liveSessions.delete(tabId)
      }
    } else {
      sessionSnapshots.delete(tabId)
      snapshotChars.delete(previous)
    }
    detachRuntimeRelease(previous)
  }

  attachRuntimeRelease(session)
  if (session.isDisposed) {
    liveSessions.delete(tabId)
    moveToSnapshot(session)
    return
  }
  sessionSnapshots.delete(tabId)
  liveSessions.delete(tabId)
  liveSessions.set(tabId, session)
  snapshotChars.delete(session)
  enforceLiveLimit(session)
  registryTick.value += 1
}

export function getSession(tabId: string): OmpSession | undefined {
  // live/snapshot 都是普通 Map；显式读注册表代数，让依赖会话对象的 computed 在回收后失效。
  void registryTick.value
  const live = liveSessions.get(tabId)
  if (live) return live
  const snapshot = sessionSnapshots.get(tabId)
  if (snapshot) {
    // snapshot 采用 LRU：回看一次即可延长保留时间。
    sessionSnapshots.delete(tabId)
    sessionSnapshots.set(tabId, snapshot)
  }
  return snapshot
}

export function removeSession(tabId: string): void {
  const session = liveSessions.get(tabId) ?? sessionSnapshots.get(tabId)
  if (session) {
    detachRuntimeRelease(session)
    snapshotChars.delete(session)
  }
  finishSessionStart(tabId)
  liveSessions.delete(tabId)
  sessionSnapshots.delete(tabId)
  if (preferredTabId === tabId) preferredTabId = null
  registryTick.value += 1
}

/**
 * 渲染层取会话：**只给 live**，已 dispose / 已退出的会话一律 undefined。
 *
 * 与 getSession 的差别在 snapshot：后者会把 runtime 已释放（LRU 降级、进程退出）
 * 的会话也返回，用于「退出后回看 transcript」。渲染链路不能这么用——那种会话的
 * `state.messages` 是它自己最后那一刻的快照，与用户当前要看的会话不是同一份数据。
 * 新开会话冷启动（omp ready + 历史翻页要数秒）期间若让这种旧会话占着会话态模板，
 * 消息流会短暂显示上一个会话的内容，即「新会话顶部冒出别处输出」。
 *
 * 退出后回看请显式走 getSession（调用方自己承担这是历史数据的语义）。
 */
export function getRenderSession(tabId: string): OmpSession | undefined {
  // 显式读注册表代数：与 getSession 同口径，回收后 computed 能失效重算
  void registryTick.value
  const live = liveSessions.get(tabId)
  if (!live) return undefined
  // dispose / 进程退出双重判定：live 表里的会话也可能刚被 releaseRuntime 置 disposed
  // （hook 会搬去 snapshot，但异常路径下兜底判断更稳）
  if (live.isDisposed) return undefined
  // 两个状态都要看，缺一个就有漏：`releaseRuntime`（LRU 降级 / 主动 dispose）只置
  // exited 不动 exitCode，而进程自然退出走 SessionExit 帧只置 exitCode
  if (live.state.status.exited) return undefined
  if (live.state.status.exitCode !== null) return undefined
  return live
}

/** 全部在册会话（live + 有界 snapshot；调用方仍应自行过滤 isDisposed）。 */
export function allSessions(): OmpSession[] {
  void registryTick.value
  return [...liveSessions.values(), ...sessionSnapshots.values()]
}

/** 只读计数：给生命周期测试/诊断确认 live 与 snapshot 都没有越过硬上限。 */
export function sessionRegistryCounts(): { live: number; snapshots: number } {
  void registryTick.value
  return { live: liveSessions.size, snapshots: sessionSnapshots.size }
}

/** 只读估算：已退出 snapshot 当前占用的文本字符数。 */
export function sessionSnapshotTextChars(): number {
  void registryTick.value
  let chars = 0
  for (const session of sessionSnapshots.values()) chars += snapshotChars.get(session) ?? 0
  return chars
}

/**
 * 正在运行的会话数（live 且未退出；与 getRenderSession 同口径）。
 *
 * 消费方：模型配置落盘后的「需重启会话生效」提醒——omp 子进程不重读
 * models.yml，只有运行中会话会踩到旧目录，没有就直接不提醒。
 */
export function runningSessionCount(): number {
  void registryTick.value
  let count = 0
  for (const session of liveSessions.values()) {
    if (session.isDisposed) continue
    if (session.state.status.exited) continue
    if (session.state.status.exitCode !== null) continue
    count += 1
  }
  return count
}

/** 模型刷新最多并发 4 路；single-flight 防止保存/登录事件叠成 RPC 风暴。 */
let refreshAllModelsPromise: Promise<void> | null = null
export const MODEL_REFRESH_CONCURRENCY = 4

/**
 * 让所有在册会话重拉 `get_available_models`。
 *
 * 触发场景：用户在设置页保存了自定义供应商（增/删/改 model），落盘到 `models.yml`；
 * 但 omp 子进程内已加载的目录缓存不会主动重读，session.state.models 还是旧的。
 */
export function refreshAllSessionModels(): Promise<void> {
  if (refreshAllModelsPromise) return refreshAllModelsPromise

  const targets = allSessions().filter((session) => !session.isDisposed)
  const promise = (async () => {
    let cursor = 0
    const worker = async () => {
      while (cursor < targets.length) {
        const session = targets[cursor]
        cursor += 1
        if (!session || session.isDisposed) continue
        await session.refreshModels().catch(() => undefined)
      }
    }
    const workers = Array.from(
      { length: Math.min(MODEL_REFRESH_CONCURRENCY, targets.length) },
      () => worker(),
    )
    await Promise.all(workers)
  })()
  refreshAllModelsPromise = promise
  const clear = () => {
    if (refreshAllModelsPromise === promise) refreshAllModelsPromise = null
  }
  promise.then(clear, clear)
  return promise
}

export function disposeAllSessions(): void {
  const all = [...liveSessions.values(), ...sessionSnapshots.values()]
  for (const session of all) finishSessionStart(session.tabId)
  // 未进入注册表的失败占位也要收尾，否则等待者会永久悬挂。
  for (const claim of sessionStartClaims.values()) claim.finish(undefined)
  sessionStartClaims.clear()
  // 先摘掉回调，避免 dispose 触发的 runtime-release 重新把对象塞回 snapshot。
  for (const session of all) detachRuntimeRelease(session)
  for (const session of all) session.dispose()
  liveSessions.clear()
  sessionSnapshots.clear()
  preferredTabId = null
  uiCarrierPreferred.value = null
  taskSessions.value = {}
  remoteLiveSessionIds.value = {}
  registryTick.value += 1
}

/** 建会话时登记 taskId ↔ tabId */
export function bindTaskSession(taskId: string, tabId: string): void {
  taskSessions.value[taskId] = tabId
}

/**
 * 主动结束会话：杀掉 omp 子进程并解除绑定（减少内存占用）。
 * 会话记录不受影响，侧栏再点即恢复（重新 resume）。
 *
 * 只清「进行中」的运行痕迹（用户主动停止不是失败）；已判定的失败保留，
 * 那是上一次执行的真实结果，正是侧栏该回看的信息。
 */
export function killTaskSession(taskId: string): void {
  const session = resolveTaskSession(taskId)
  if (!session) return
  // 反查命中 = 绑定缺席（id 迁移没跟上）：先补绑定，killSessionByTabId 的
  // 「清掉该 tabId 的全部 owner」才会把这个 taskId 的运行记录一并收走
  if (!taskSessions.value[taskId]) bindTaskSession(taskId, session.tabId)
  killSessionByTabId(session.tabId)
}

/**
 * 按 tabId 结束会话（供只有 tabId 的调用方使用，如空闲超时自动退出）。
 *
 * 不再经由 taskSessions 反查 taskId：反查不到时旧实现会拿空串去调
 * killTaskSession，整条链静默无操作，而调用方已经弹了「已释放」——
 * 界面说释放了，进程其实还在跑。这里直接按 tabId 收口。
 */
export function killSessionByTabId(tabId: string): void {
  getSession(tabId)?.dispose()
  removeSession(tabId)
  // 一个 tabId 可能被多个 taskId 指向（会话 id 迁移前后的窗口），
  // 只清 find 到的第一个会留下悬空的绑定与运行记录
  const owners = Object.keys(taskSessions.value).filter((id) => taskSessions.value[id] === tabId)
  for (const id of owners) {
    delete taskSessions.value[id]
    clearRunningRecord(id)
  }
}

/** 页面侧关闭任务标签时调用（进程可能仍在跑，需一并回收） */
export function unbindTaskSession(taskId: string): void {
  const session = resolveTaskSession(taskId)
  if (!session) return
  session.dispose()
  removeSession(session.tabId)
  // 一个 tabId 可能被多个 taskId 指向（会话 id 迁移前后的窗口）：只删 taskId 会留悬空绑定
  for (const id of Object.keys(taskSessions.value)) {
    if (taskSessions.value[id] === session.tabId) delete taskSessions.value[id]
  }
}

/**
 * tabId → taskId 反查（提醒跳转用：会话对象只有 tabId，路由要 taskId）。
 *
 * 一个 tabId 可能被多个 taskId 指向（会话 id 迁移前后的窗口）：取绑定表里
 * 最后写入的那个，与 removeSession 的清理口径一致。
 */
export function taskIdOfTab(tabId: string): string | undefined {
  let found: string | undefined
  for (const [taskId, bound] of Object.entries(taskSessions.value)) {
    if (bound === tabId) found = taskId
  }
  return found
}

/**
 * 只解除 taskId → tabId 的绑定（不动注册表、不碰进程）：
 * 新建会话把内部 new-<ts> 临时 id 迁到会话文件 id 后，清掉旧键用这个——
 * 误用 unbindTaskSession 会把会话从注册表摘掉，视图立刻失去 activeSession。
 */
export function dropTaskBinding(taskId: string): void {
  delete taskSessions.value[taskId]
}

/**
 * 会话是否在后台存活（进程未退出且未被主动关闭）：侧栏行尾「结束进程」按钮与保活标记的判定，模板内调用保持响应式。
 *
 * 本地注册表没有绑定时（远程端最常见：桌面开的会话、镜像会话在远程注册表里都不在册）
 * 回落到桌面端下发的运行态——`running` 意味着桌面那边进程确实在跑。
 */
export function isTaskAlive(taskId: string): boolean {
  const session = resolveTaskSession(taskId)
  if (!session) return remoteRunStateOf(taskId) === 'running'
  return !session.isDisposed && session.state.status.exitCode === null
}

/**
 * 智能计划待确认：回合已停、消息流末尾挂着「按计划执行 / 调整计划」卡片。
 *
 * 判据是**正文内容**（末尾那条计划消息之后没有新的用户消息），与消息流的计划卡片
 * 同源（findPendingPlanId）。内容判据本身没有上界——消息一直在，标记就一直在——
 * 所以必须自己加两道门：
 * - 进程存活：死会话上永远等不到确认，标记只会误导（点进去什么也点不动）；
 * - 未在生成中：计划正文是流式吐出来的，标题一到就命中，而这时回合还没结束
 *   （消息流的卡片此刻按钮也是禁用的）。不加这道门，侧栏会在模型还在写计划时
 *   就催用户确认。
 * - 失败 / 中断 / 重试中的半截计划：由 findPendingPlanId 按轮末消息终态排除；
 *   这里再挡一道重试态，避免重试 saga 收尾前的空窗误标。
 * - 且该计划**还没被查看过**（见 viewedPlans）：侧栏的用途是「提醒你去看一眼」，
 *   看过了就不该继续催。
 */
export function isPlanAwaitingConfirm(session: OmpSession, taskId: string): boolean {
  const status = session.state.status
  if (session.isDisposed || status.exited || status.exitCode !== null) return false
  if (status.streaming || status.awaitingResponse || status.retrying || status.retryStartedAt > 0) return false
  const planId = findPendingPlanId(session.state.messages)
  if (planId === null) return false
  return !isPlanViewed(taskId, planId)
}

/* ---------- 「已查看」记账（侧栏待办标记的去重） ----------
 *
 * 侧栏的「待确认」标记是**提醒去看一眼**，不是权限门：用户已经点进那个会话、
 * 计划就摆在眼前了，还继续标红点只是在制造噪声。而判据本身是纯内容的
 * （findPendingPlanId 没有已读概念），所以需要在这里记一笔「这条计划被看过」。
 *
 * 记的是 **plan message id** 而非 taskId：同一会话可能先后产出多条计划，
 * 看过第一条不该把第二条也静默吞掉。
 * 只存内存：重启后重新提醒一次是可接受的行为（用户未必还记得）。
 *
 * `viewedPlansVersion` 是给模板用的响应式信号：Map 本身不可响应，侧栏的
 * `isTaskAwaitingInput()` 调用不会因记账而重算——记账后递增它来触发重渲染。
 */
const viewedPlans = new Map<string, Set<string>>()
const viewedPlansVersion = ref(0)

/** 侧栏模板读它建立依赖（值本身无意义，只为让「已查看」的写入能触发重算） */
export function planViewedVersion(): number {
  return viewedPlansVersion.value
}

/** 记下某人看过了某会话的某条计划；侧栏读它来抑制重复提醒 */
export function markPlanViewed(taskId: string, planMessageId: string): void {
  let seen = viewedPlans.get(taskId)
  if (!seen) {
    seen = new Set()
    viewedPlans.set(taskId, seen)
  }
  if (seen.has(planMessageId)) return
  seen.add(planMessageId)
  viewedPlansVersion.value += 1
}

function isPlanViewed(taskId: string, planMessageId: string): boolean {
  return viewedPlans.get(taskId)?.has(planMessageId) ?? false
}

/**
 * 把某任务「当前待确认的计划」记成已查看。会话被打开时调用。
 *
 * 返回是否真有记账（供调用方决定要不要刷新侧栏）——没有待确认计划时是 no-op。
 * 需要外部传 taskId：`OmpSession` 本身不带它（注册表里是 taskId → tabId → session 的反查）。
 */
export function markSessionPlansViewed(taskId: string): boolean {
  const session = getTaskSession(taskId)
  if (!session) return false
  const planId = findPendingPlanId(session.state.messages)
  if (planId === null) return false
  markPlanViewed(taskId, planId)
  return true
}

/**
 * 该会话是否卡在等用户应答的 UI 请求上（路径护栏授权、OAuth 登录等）。
 *
 * 与 isSessionBusy 刻意分开：那个回答「现在动它安不安全」，把工具、子智能体、
 * 排队计数都算进去；这里只回答「它在等你点一下」——是**需要用户去做点什么**的
 * 状态，性质不同，值得在侧栏单独立一个提示。混进 isSessionBusy 只会让「有工具在跑」
 * 也被标成待确认，反而稀释了这个信号。
 *
 * 判据有两类，都满足「不处理就永远停在这」：
 * - 未过期的待应答 UI 请求（extension_ui_request）；**不**按 streaming 门控：
 *   路径护栏正是在工具执行中途发问的，按「在生成中」过滤会把最常见的场景滤掉；
 * - 智能计划待确认（见 isPlanAwaitingConfirm）且该计划还没被查看过。这一类原先只在
 *   消息流内部判定，侧栏看不到——现场里会话停在等确认，用户在侧栏扫过去以为它只是闲着。
 */
export function isTaskAwaitingInput(taskId: string): boolean {
  const session = getTaskSession(taskId)
  if (!session) return false
  if (hasPendingUiRequest(session)) return true
  return isPlanAwaitingConfirm(session, taskId)
}

/**
 * 会话最近一次运行的结果（侧栏行首状态点）：
 * - running：会话此刻仍在干活（橙点）——流式输出、等首个回应、工具 / 子智能体在跑、恢复中、后台在途；
 * - failed：最近一个回合失败，或进程异常退出（红点）；
 * - done：进程存活但当前空闲，上一个回合正常结束（蓝点）；
 * - stopped：没有后台进程，或还没跑过任何回合（侧栏不展示状态点）。
 *
 * 进程不在册时回落到持久化的运行记录（session-run-log）：这样「上次没跑完就关了」
 * 或「上次失败后进程已退出」仍然显示红点，而不是退回无状态。
 */
export type TaskRunState = 'running' | 'failed' | 'done' | 'stopped'

/** 是否已经跑过真实回合（刚打开的会话没有运行结果可展示） */
function hasRunHistory(session: OmpSession): boolean {
  return session.state.messages.some((message) => message.role === 'user' || message.role === 'assistant')
}

export function taskRunState(taskId: string): TaskRunState {
  const session = resolveTaskSession(taskId)
  if (!session || session.isDisposed) return 'stopped'
  const status = session.state.status
  if (status.exitCode !== null) return status.exitCode === 0 ? 'stopped' : 'failed'
  if (status.streaming || status.awaitingResponse) return 'running'
  if (status.lastRunFailed) return 'failed'
  // 其余「活还没干完」的证据（后台在途、工具 / 子智能体仍在跑、恢复中）与界面各处
  // 同源，统一走 hasLiveWork：只认 streaming 会把只剩 detached 子代理的会话显示成
  // 「已完成」（实测 17m31s 的等待期），侧栏还会把它折进「显示更多」——那是个假信号。
  // 放在 lastRunFailed 之后：「上一轮失败了」是用户要看到的结果，不该被后台在途盖掉。
  if (hasLiveWork(session)) return 'running'
  return hasRunHistory(session) ? 'done' : 'stopped'
}

/**
 * taskId → 会话：先按绑定取，绑定缺席或指向已摘除的 runtime 时按会话文件 id 反查。
 *
 * 反查是 id 迁移失败的自愈路径：omp 在 fork / branch / 续作时静默换掉会话文件
 * （新 sessionId、同一个进程），侧栏行按新文件 id 展示，而 openTasks 的键可能
 * 还停在旧 id——只认绑定会让那行判定成 stopped：没有状态点、没有结束按钮、
 * 没有当前行高亮，底部计时却照常（它读的是 activeSession 对象，与绑定无关）。
 */
function resolveTaskSession(taskId: string): OmpSession | undefined {
  const tabId = taskSessions.value[taskId]
  const bound = tabId ? getSession(tabId) : undefined
  if (bound) return bound
  return sessionByFileId(taskId)
}

/**
 * 按会话文件 id 反查在册会话。
 *
 * live 优先：快照是同一会话退场后的残留，存活与运行判定必须落在还在跑的进程上。
 * 快照仍返回（没有 live 命中时），失败记录 / 待看的红点还要读它。
 */
function sessionByFileId(taskId: string): OmpSession | undefined {
  if (!taskId) return undefined
  let snapshot: OmpSession | undefined
  for (const session of allSessions()) {
    if (session.isDisposed) continue
    if (session.state.status.sessionId !== taskId) continue
    if (liveSessions.get(session.tabId) === session) return session
    snapshot ??= session
  }
  return snapshot
}

/** 按 taskId 取运行中的会话客户端（无绑定或已回收返回 undefined） */
export function getTaskSession(taskId: string): OmpSession | undefined {
  return resolveTaskSession(taskId)
}

/** 当前任务的远程身份；本地会话或已回收会话返回 undefined。 */
export function remoteIdentityOfTask(taskId: string): { hostId: string; workspace: string } | undefined {
  const session = resolveTaskSession(taskId)
  if (!session?.remoteHostId) return undefined
  return { hostId: session.remoteHostId, workspace: session.remoteWorkspace }
}

/** 会话是否「正在忙」——破坏性操作（归档、空闲回收、关标签）的统一拦截口径。
 *
 * 判据不能只看「有没有帧流入」：`lastFrameAt` 只在收到帧时前进，而下面几种
 * 状态期间帧流可以长时间为空，光靠帧间隔会把「正在执行」误判成「闲置」：
 * - `streaming`：正在流式输出；
 * - `awaitingResponse`：prompt 已发出、首个回应帧未到；
 * - 待应答的 `extension_ui_request`：omp 卡在等宿主回答（**仅限未过期的**，
 *   见 UI_REQUEST_LIVENESS_MS —— 没有上界时整晚不答的请求会废掉自动压缩与超时退出）；
 * - **有工具仍在 running**：长耗时工具（构建 / sleep）执行期间不再有帧，
 *   但工具条目自己记着 startedAt，是「确实在干活」的直接证据；
 * - **有子智能体仍在 running**：detached 子智能体按设计脱离父回合运行，
 *   父回合的 agent_end 早就发过了 —— 这时父会话看着完全空闲，子进程却还在跑。
 *   只看 streaming / 帧间隔会把这种会话当闲置杀掉，正在跑的子任务被腰斩；
 * - **omp 报告后台仍有活干**（`hasPendingAsyncWork`）：async bash / task 子代理 /
 *   eval 或待投递的结果会在完成时注入后续回合把会话唤醒。它是「会话静默却仍在进行」
 *   的权威依据，此前只有侧栏小点（taskRunState）在用，忙碌判定漏了它 ——
 *   结果是「侧栏显示运行中、归档与空闲回收却当成闲置」的自相矛盾。
 *
 * 每一条判据都必须有存活上界（UI 请求见 UI_REQUEST_LIVENESS_MS，其余见 STALE_BUSY_MS）。
 * 任一条永久为真，空闲自动压缩与超时退出就会一起失效——实测一条整晚没人回答的 UI
 * 请求让会话从 23:20 挂到次日 08:17 未回收，上下文涨到 76 万 token。判断「还在忙」
 * 可以靠状态位，判断「不再忙」绝不能靠状态位消失。
 */
export function isSessionBusy(session: OmpSession | null | undefined): boolean {
  if (!session || session.isDisposed) return false
  const status = session.state.status
  if (status.exitCode !== null) return false
  if (session.isStarting === true) return true
  if (status.streaming || status.awaitingResponse) return true
  if (status.advisorCatchup && !isStaleBusy(status.advisorCatchupStartedAt || session.state.lastFrameAt, Date.now())) {
    return true
  }
  if (hasPendingUiRequest(session)) return true
  if (hasRunningTool(session)) return true
  if (hasRunningSubagent(session)) return true
  if (hasRunningWorkflow(session)) return true
  // 后台在途与 taskRunState 同口径：同一份判据两处各写一遍必然走偏，
  // 复用它避免再出现「小点说在跑、归档却放行」的裂缝。
  if (status.hasPendingAsyncWork && !isStaleBusy(session.state.lastFrameAt, Date.now())) return true
  // omp 侧还有排队消息（steer/followUp 未消化完）时同样视为作业中；
  // 与上面几条同受 STALE_BUSY_MS 约束——排队计数同样只会被新快照刷新。
  return status.queuedMessageCount > 0 && !isStaleBusy(session.state.lastFrameAt, Date.now())
}

/**
 * 后台还在跑、但**当前空闲**的会话（"可释放"的候选）。
 *
 * 与 `isSessionBusy` 是同一套判据的反面：这里要挑的是**活着但不忙**的会话——
 * 正在跑的、流式中的、有工具在跑、有子代理在跑、后台还有活干的，一律排除。
 *
 * 用途：「一键释放内存」只能结束这类会话。结束一个正在跑的会话会腰斩当前回合，
 * 而结束空闲会话只是把进程回收掉（记录保留，再点即 resume 重建），代价最小。
 * 保活会话不进候选：批量释放同样属于「自动回收」，用户已显式要求别动它
 * （单条「停止会话」/行尾 X 仍可结束，那是显式动作）。
 *
 * 排序：先按 tabId 排（注册表插入序 ≈ 开起来的时间），保证结果稳定可预期。
 */
export function idleLiveSessions(): OmpSession[] {
  void registryTick.value
  return [...liveSessions.values()]
    .filter((session) => !session.isDisposed && session.state.status.exitCode === null)
    .filter((session) => !isSessionBusy(session))
    .filter((session) => !isTabKeepAlive(session.tabId))
    .sort((a, b) => a.tabId.localeCompare(b.tabId))
}

/**
 * 待应答 UI 请求的存活上界（毫秒）。
 *
 * UI 请求只有被用户作答（respondUi）才出队。用户整晚不回来是常态，一旦如此，
 * 这条记录会无限期地把会话钉成「忙」——而空闲自动压缩与超时退出都以 isSessionBusy
 * 为前置，于是两个功能一起失效（实测：会话涨到 76 万 token 整晚不回收，
 * 第二天恢复时才被引擎侧 snapcompact 一次性压掉）。
 *
 * 上界必须**长于**超时退出时长：真有人对着对话框发呆时仍算忙，不该被回收；
 * 超过上界则认定「等下去也没人答」，放行回收流程。
 */
export const UI_REQUEST_LIVENESS_MS = 60 * 60_000

/**
 * 帧驱动判据的存活上界（毫秒）。
 *
 * 与 UI 请求同源的问题：这几条都靠「某状态位没被清掉」来推断还在忙，
 * 收尾帧一丢状态位就永久停在 running/true——和 UI 请求一样，会把空闲回收、
 * 超时退出、归档一起废掉（实测一条整晚没人回答的 UI 请求让会话从 23:20 挂到
 * 次日 08:17 未回收，上下文涨到 76 万 token）。
 *
 * 取值锚在 Bash 工具的 300s 墙钟上限之上，留足余量取 1 小时：
 * 单个工具不存在合法跑满 1 小时的情形，而卡死的状态位 1 小时后必须放行。
 *
 * 子智能体与后台在途标记也用它兜底（见 hasRunningSubagent /
 * taskRunState）：这两者正常运行时都有帧流在动——detached 子代理推进度、
 * 后台任务完成都会发帧——所以「帧流静默满一小时」本身就是它们已经消失的证据。
 * **注意**：原先注释写「子智能体靠 get_subagents 归并自愈」，那是错的——
 * refreshSubagents 全仓只有会话启动、SubagentPanel 挂载与插话失败后三处调用点，
 * 没有任何定时刷新，自愈路径事实上不存在。
 */
export const STALE_BUSY_MS = 60 * 60_000

/**
 * 工具条目的存活上界（毫秒）：**只给界面判据用**，与会话回收用的 STALE_BUSY_MS
 * 分开——后者是一小时级的不可逆保护口径，这里是「这一条工具卡还值不值得信」。
 *
 * 取 bash 引擎 300s 墙钟上限的 3 倍（15 分钟）：合法长任务（构建、全量测试）
 * 在界面上照常计时，而丢了终态帧的幽灵条目超时后放行，交给 idle→interrupted 降级。
 */
export const STALE_TOOL_MS = 15 * 60_000

/**
 * 判据是否已过期（不再计入忙碌）。
 *
 * 拿不到时间锚点时一律按「仍忙」处理：宁可多保护一次，也不能因为数据缺失
 * 把正在执行的会话误判成闲置而杀掉——这与 hasPendingUiRequest 同一条 fail-safe 原则。
 */
function isStaleBusy(anchor: number, now: number): boolean {
  if (!Number.isFinite(anchor) || anchor <= 0) return false
  return now - anchor >= STALE_BUSY_MS
}

/**
 * 会话此刻是否仍在干活 —— **界面各处「运行中」判定的唯一口径**。
 *
 * 判据按可靠性排序：
 * 1. `streaming` / `awaitingResponse`：当前回合在流式输出或在等首个回应；
 * 2. **仍有子智能体在册且 running**：detached 子代理按设计脱离父回合运行，
 *    父回合的 `agent_end` 早就发过了，子进程却还在跑。此时 `streaming` 与
 *    `awaitingResponse` 全为 false，界面看起来完全空闲（实测 17 分 31 秒的等待期）；
 * 3. **仍有工具条目 running**：长耗时工具（构建 / sleep）执行期间不再有帧。
 *
 * **不要拿 `hasPendingAsyncWork` 当主判据**：它在 `agent_start` 时会被清零
 * （见 transcript.ts），而后台子智能体推进度本身就会触发新的 agent_start，
 * 于是「子代理还在跑、标志位已被清」——正是「只有子智能体在跑时底部计时消失」
 * 的成因。它只能作为补充信号，且必须配存活上界（卡住时恒为 true，会让表盘永久空转）。
 *
 * 子智能体与工具**不套** STALE_BUSY_MS 静默上界：那是一小时级的保护口径，
 * 用于「要不要回收/杀进程」这类不可逆判断；界面上的计时与状态展示需要「此刻」，
 * 套上界会让已消失的后台任务在屏幕上挂一小时。用户自己看得到子智能体控制台，
 * 真有幽灵条目（subagent_lifecycle 丢帧）由那里点取消即可。
 */
export function hasLiveWork(session: OmpSession | null | undefined): boolean {
  if (!session || session.isDisposed) return false
  const status = session.state?.status
  if (!status) return false
  // exitCode 用松散 != null 而非 !== null / 真值判断——三种情况要分开：
  // undefined = 字段缺失（精简状态 / 测试替身，不能当成已退出），
  // null = 进程还活着，0 与非 0 = 已退出（两种都要拦）。
  // 真值判断会漏掉 exitCode===0（正常退出），!== null 会误伤 undefined。
  if (status.exitCode != null) return false
  if (status.recoveryPhase === 'recovering') return true
  if (status.streaming || status.awaitingResponse) return true
  if (status.advisorCatchup) {
    const anchor = status.advisorCatchupStartedAt || session.state.lastFrameAt
    if (!anchor || Date.now() - anchor < STALE_TOOL_MS) return true
  }
  // subagents / messages 走 ?? []：本函数被界面多处与测试直接调用，
  // 不能假设调用方构造的是完整的 createTranscriptState（缺字段时判成不在跑，
  // 表现为指示器整枚消失——宁可少判也不能抛错崩掉整条 computed 链）。
  if ((session.state.subagents ?? []).some((agent) => agent.status === 'running')) return true
  if (hasRunningWorkflow(session)) return true
  // 工具条目套 STALE_TOOL_MS 上界（与 isSessionBusy 的会话级一小时上界不同档）：
  // 丢了终态帧的 running 条目不能把界面永久钉成「运行中」——任务面板转圈永不熄灭、
  // 输入栏计时永远走。锚点优先条目自己的 startedAt，其次其最近活动帧，最后会话帧流。
  // 有 running 条目但全部超界 → 不因它们判活，落到下面的 pendingAsyncWork 分支：
  // 幽灵条目是「不计入」而不是「否决」——否则一条僵尸卡会压掉另一路新鲜的
  // 异步忙信号（hasPendingAsyncWork），指示器提前熄灭（ocr 第三轮审计）。
  const now = Date.now()
  for (const message of session.state.messages ?? []) {
    for (const tool of message.tools ?? []) {
      if (tool.status !== 'running') continue
      const anchor = tool.startedAt ?? tool.lastActivityAt ?? session.state.lastFrameAt
      // 三个锚点全缺（fresh state 的 lastFrameAt 初值 0）时按「仍忙」处理：
      // 缺数据宁可多显示一次运行中，也不能让计时器永远走——那会误导用户以为会话还活着。
      if (!anchor || now - anchor < STALE_TOOL_MS) return true
    }
  }
  return status.hasPendingAsyncWork === true && !isStaleBusy(session.state.lastFrameAt, now)
}

/**
 * 会话内后台工作流（pi-dynamic-workflows 插件）是否仍在运行。
 *
 * 工作流在会话主回合结束后仍可能在后台跑（插件独立推进度条目），
 * 与子智能体同属「当前没有流式输出但仍在干活」。新鲜度判据在
 * workflow-progress：只认本次进程启动之后写入、且 1 小时内有更新的 running，
 * 恢复历史里残留的 running 不会把会话永远钉成忙。
 */
export function hasRunningWorkflow(session: OmpSession | null | undefined): boolean {
  if (!session || session.isDisposed) return false
  const status = session.state?.status
  if (!status) return false
  if (status.exitCode !== null && status.exitCode !== undefined) return false
  return hasRunningWorkflowRun(session.state.workflowRuns, session.processStartedAt)
}

/**
 * 是否仍有工具在执行。
 *
 * 锚点与 hasLiveWork 同链（startedAt → lastActivityAt → 会话帧流）：缺中间层会把
 * 「无 startedAt 但 update 帧不断刷新 lastActivityAt」的长任务误判成幽灵。
 * 两者都拿不到时按「仍忙」处理。
 */
function hasRunningTool(session: OmpSession): boolean {
  const now = Date.now()
  return session.state.messages.some((message) =>
    message.tools.some(
      (tool) =>
        tool.status === 'running' &&
        !isStaleBusy(tool.startedAt ?? tool.lastActivityAt ?? session.state.lastFrameAt, now),
    ),
  )
}

/**
 * 仍有子智能体在跑。
 *
 * 加帧流静默上界（不是裸时间界）：detached 子智能体按设计可以脱离父回合跑很久，
 * 所以不能按「跑了多久」判死；但它活着时一定在发帧（进度、完成、生命周期），
 * 帧流静默满 STALE_BUSY_MS 本身就是它已经消失的证据。
 *
 * 原先这里刻意不设界，理由是「自愈靠 get_subagents 归并」——该假设经核实不成立：
 * refreshSubagents 全仓只有会话启动、SubagentPanel 挂载与插话失败后三处调用，没有定时刷新。
 */
function hasRunningSubagent(session: OmpSession): boolean {
  if (!session.state.subagents.some((agent) => agent.status === 'running')) return false
  return !isStaleBusy(session.state.lastFrameAt, Date.now())
}

/**
 * 仍有**未过期**的待应答 UI 请求。
 *
 * 过期判定按请求自身的到达时刻，不看会话帧流：帧流停了不代表用户没在对话框前，
 * 但停太久就说明这条请求已经等不到答案了。
 */
function hasPendingUiRequest(session: OmpSession): boolean {
  const now = Date.now()
  return session.state.uiRequests.some((request) => {
    const at = request.requestedAt
    // 拿不到到达时刻（历史状态、字段缺失）时按「刚到」处理。
    // 这里必须 fail-safe 偏向保护：若把无法定年的请求当成陈旧，
    // 「正卡在对话框上」的会话会被立刻判成闲置而误杀——那正是当初把 UI 请求
    // 计入 isSessionBusy 要避免的事。宁可多保护一次，下一轮还能自然过期。
    if (typeof at !== 'number' || !Number.isFinite(at)) return true
    return now - at < UI_REQUEST_LIVENESS_MS
  })
}

/**
 * 按 taskId 判忙（归档 / 空闲回收等破坏性操作的拦截口径）。
 *
 * 只走 isSessionBusy、不借用 taskRunState：后者是**展示**口径（hasLiveWork 的子智能体
 * 分支不带静默上界，丢帧的幽灵条目会让状态点一直亮），拿来判忙会把归档与回收
 * 一起永久堵死——判忙的每条判据都必须带存活上界。
 */
export function isTaskBusy(taskId: string): boolean {
  return isSessionBusy(getTaskSession(taskId))
}

/* ---------- UI 请求承载会话（单源：登录流程与应答对话框必须选同一个会话） ---------- */

/** 组件级首选（当前打开任务的会话）；失效时回落最新存活会话。shallowRef：会话是类实例，不做深层解包 */
const uiCarrierPreferred = shallowRef<OmpSession | null>(null)

/**
 * 用户当前正在看的任务 id（workbench 打开中的任务）；null = 没停在会话界面。
 * 会话提醒据此判定「已在对应会话界面」：不随 uiCarrierSession 回落，避免把别的
 * 存活会话误判成正在看而清掉它的提醒。
 */
const viewedTask = shallowRef<string | null>(null)

export const viewedTaskId = computed<string | null>(() => viewedTask.value)

export function setViewedTaskId(taskId: string | null): void {
  if (viewedTask.value !== taskId) viewedTask.value = taskId
}

export function setUiCarrierPreferred(session: OmpSession | null): void {
  uiCarrierPreferred.value = session
  preferredTabId = session?.tabId ?? null
  if (session) {
    // 重新成为当前 UI 的会话时刷新 LRU 位置。
    const snapshot = sessionSnapshots.get(session.tabId)
    if (snapshot === session) {
      sessionSnapshots.delete(session.tabId)
      sessionSnapshots.set(session.tabId, session)
    }
  }
}

function isAlive(session: OmpSession | null): session is OmpSession {
  return !!session && !session.isDisposed && session.state.status.exitCode === null
}

/**
 * extension_ui_request 的应答承载会话（响应式）：
 * 首选当前打开任务的会话，否则取注册表里最新的存活会话。
 * 设置页的订阅登录与 App 级 UiRequestDialog 都从这里取——两个入口各选各的
 * 会话会导致「帧发给 A、对话框在答 B」，登录流程静默挂死。
 */
export const uiCarrierSession = computed<OmpSession | null>(() => {
  void registryTick.value
  if (isAlive(uiCarrierPreferred.value)) return uiCarrierPreferred.value
  const alive = allSessions().filter(isAlive)
  return alive.length ? alive[alive.length - 1] : null
})

/**
 * 侧栏展示用的运行结果：实时状态有话说就用实时状态，否则回落到持久化记录。
 *
 * 「实时状态没话说」包括三种情形：进程根本不在册（重启后 / 已退出）、进程在册
 * 但当前空闲且还没跑过任何回合、以及**本地注册表里没有这个会话**（远程端的主要
 * 形态）。三种情形下，上次留下的失败才是更有信息量的那个——正是用户要回看的
 * 「上一次执行结果」。最后一种回落的是桌面端下发的运行态：远程浏览器里没有
 * 桌面那份注册表与运行记录，只有这条路能让手机侧栏的小点与桌面一致。
 */
export function displayRunState(taskId: string): TaskRunState {
  const live = taskRunState(taskId)
  if (live !== 'stopped') return live
  const record = getRunRecord(taskId)
  if (!record || isExpired(record)) return remoteRunStateOf(taskId) ?? 'stopped'
  return record.status === 'failed' ? 'failed' : 'running'
}

/** 这个状态是从桌面端下发的（本地注册表与运行记录都没有话说）。 */
function isRemoteFallback(taskId: string): boolean {
  if (resolveTaskSession(taskId)) return false
  const record = getRunRecord(taskId)
  return !record || isExpired(record)
}

/**
 * 这次失败发生在什么时候（用于与「已查看」水位线比较）。
 *
 * 取「实时失败时刻」与「持久化记录时刻」中更晚的那个：两者同源但写入时机略有
 * 前后差（实时位在 message_end 写，记录在回合收尾写），取晚的那个才是保守口径
 * ——宁可多挂一次红点，也不要把没看过的失败误判成已处理。
 */
function failureAt(taskId: string, session: OmpSession | undefined): number {
  const record = getRunRecord(taskId)
  const recordAt = record?.status === 'failed' ? record.at : 0
  const status = session?.state.status
  const liveAt = status?.lastRunFailed ? status.lastFailureAt || 0 : 0
  return Math.max(recordAt, liveAt)
}

/**
 * 侧栏小点展示用的运行结果：**看过的失败不再展示**（记录仍在）。
 *
 * 红点是「你还没去看」的提醒——用户点进会话、看到报错之后就该撤掉，
 * 否则它会一直挂在列表里，第二次失败时还会让人误以为是同一次。
 *
 * 与 `displayRunState` 的差别只在失败这一态：展示层隐藏已处理的失败，
 * 右键菜单的「取消异常标识」与异常会话恢复仍按原始记录判定
 * （红点消失不该顺带把恢复能力一起砍掉）。
 *
 * **桌面回落来的 failed 不再过这道门**：桌面推下来的 `runState` 已经是它自己
 * `visibleRunState` 的结果（看过即撤算过了），远程端没有失败时刻可判
 * （`failureAt` 拿不到，返回 0；而 0 按设计永远判「没看过」），二次判定只会把
 * 桌面已经撤掉的红点又翻回来。
 */
export function visibleRunState(taskId: string): TaskRunState {
  const state = displayRunState(taskId)
  if (state !== 'failed') return state
  if (isRemoteFallback(taskId)) return 'failed'
  const session = resolveTaskSession(taskId)
  return isFailureHandled(taskId, failureAt(taskId, session)) ? 'stopped' : 'failed'
}

/**
 * 用户看过该会话的失败：记下水位线，侧栏红点随之撤销。
 *
 * 触发时机：进入会话（点开就是看）与关闭会话（看过并处理完了）。
 * 水位线只前进不后退：反复进入不会把「新失败」误标成已处理——新失败的时刻
 * 一定晚于水位线，仍会重新提示。
 */
export function acknowledgeTaskFailure(taskId: string): void {
  if (!taskId) return
  const session = resolveTaskSession(taskId)
  const at = failureAt(taskId, session)
  if (!at) return
  markFailureHandled(taskId, Math.max(Date.now(), at))
}

/**
 * 手动取消异常会话标识：同时清除持久化失败记录与内存会话的实时失败态。
 */
export function clearTaskFailure(taskId: string): void {
  if (!taskId) return
  clearAbnormalMark(taskId)
  const session = resolveTaskSession(taskId)
  if (session) {
    session.state.status.lastRunFailed = false
    session.state.status.lastFailureAt = 0
  }
}
