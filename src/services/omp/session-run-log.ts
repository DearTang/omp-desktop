/**
 * 会话运行记录：跨进程重启保留「上一次跑成什么样」。
 *
 * 侧栏状态点原本只在会话进程存活时才有数据（`taskRunState` 读的是内存里的
 * OmpSession），进程一退、应用一关，条目就退回「无状态」——用户下次打开侧栏
 * 完全看不出上一轮是跑完了还是崩了。这里把**未完成的运行**落盘，让失败在关掉
 * 之后仍然看得见。
 *
 * 生命周期（与 `taskRunState` 的分工：后者管「现在」，这里管「上次」）：
 * 1. 回合开始 → 写 `running`（带时刻）；
 * 2. 回合正常结束 / 用户打断 → **删除记录**（成功不留痕，侧栏回到无小点）；
 * 3. 回合失败 → 改写为 `failed`（带错误码与原因）；
 * 4. 进程异常退出（非 0 且非用户主动结束）→ 改写为 `failed`；
 * 5. 用户主动结束会话（停止 / 归档 / 关标签）→ 删除记录（这是用户要的停止，不算失败）；
 * 6. 下次启动仍停在 `running` → 说明上次没能跑完（应用被关 / 崩溃），
 *    统一改判为 `failed` 并标注「异常关闭」——这正是「上次没执行完」的可见化。
 *
 * 保留期：失败保留 FAILURE_TTL_MS（1 天），超时不再展示（启动清理 + 运行期定时清理）。
 * 持久化用 localStorage，否则「关掉再打开」这个最需要看到结果的时刻反而什么都没有。
 *
 * 「已查看」水位线（handledFailures）：红点是「你还没去看」的提醒，用户点进会话
 * 看过之后就不该继续挂着。记的是**查看时刻**而不是布尔位——同一会话后来又失败
 * 一次（失败时刻更晚）仍要重新提示，否则真出问题的回合会被旧的红点吞掉。
 */
import { ref } from 'vue'
import { getSessionTailState } from '@/api/omp/commands'
import { isTauriRuntime } from '@/api/omp/bridge'
import { logError, logInfo, logWarn } from '@/services/logger'
import type { OmpSession } from './rpc-client'
import { fallbackExitDetail } from './session-exit-reason'

/** 失败红点的保留时长：超过 1 天的失败不再展示 */
export const FAILURE_TTL_MS = 86_400_000

const STORAGE_KEY = 'ompdesktop-session-runs'
const HANDLED_KEY = 'ompdesktop-session-handled'
const STOPS_KEY = 'ompdesktop-session-stops'

/** 异常关闭的哨兵原因：展示时按语言取词条，不把某种语言写进持久化数据 */
export const INTERRUPTED_REASON = '@interrupted'

/** 持久化的两种状态：进行中（可能演变成失败）与失败 */
export type SessionRunStatus = 'running' | 'failed'

export interface SessionRunRecord {
  status: SessionRunStatus
  /** 记录写入时刻（回合开始 / 失败判定） */
  at: number
  /** 失败时的 HTTP 状态码（0 = 未识别） */
  code: number
  /** 失败原因摘要（展示用，已截断；或 INTERRUPTED_REASON 哨兵） */
  reason: string
}

/** 记录表：taskId → 未完成 / 失败的运行记录（响应式，侧栏小点随之联动） */
const records = ref<Record<string, SessionRunRecord>>({})

/**
 * 已查看水位线：taskId → 用户查看该会话失败的时刻。
 *
 * 失败记录本身**不删**——异常会话恢复与右键菜单都靠它判定，删了就恢复不了。
 * 展示层按「失败时刻 ≤ 水位线」判定为已处理：看过的不再挂红点，之后新失败
 * （时刻更晚）重新提示。
 */
const handledFailures = ref<Record<string, number>>({})

/**
 * 用户主动停止的水位线：taskId → 停止时刻。
 *
 * 主动停止会删掉 running 记录（用户要的停止，不算失败），但会话文件会停在
 * 任意位置（常在 toolResult），启动时的文件兜底无法区分「被强杀」与「用户
 * 刚停止」。这里记下停止时刻，兜底探测遇到「停止时刻 ≥ 文件 mtime」直接用
 * 户主动结束处理，避免把用户自己停掉的会话标成异常。
 */
const userStops = ref<Record<string, number>>({})

/** 失败原因摘要长度上限：侧栏提示是一行文字，不存整段报错 */
const REASON_MAX = 160

export function summarizeReason(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > REASON_MAX ? `${flat.slice(0, REASON_MAX)}…` : flat
}

/** 是否已超过保留期：只有**失败**会过期。
 * 进行中的记录不过期——它要么对应一个正在跑的回合，要么是崩溃残留，
 * 由启动清理（reconcileOnStart）改判为失败，而不是在这里被静默丢弃。 */
export function isExpired(record: SessionRunRecord, now = Date.now()): boolean {
  if (record.status !== 'failed') return false
  return now - record.at >= FAILURE_TTL_MS
}

/* ---------- 持久化 ---------- */

function loadFromStorage(): void {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object') return
    const next: Record<string, SessionRunRecord> = {}
    for (const [taskId, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (!value || typeof value !== 'object') continue
      const item = value as Partial<SessionRunRecord>
      if (item.status !== 'running' && item.status !== 'failed') continue
      next[taskId] = {
        status: item.status,
        at: typeof item.at === 'number' ? item.at : 0,
        code: typeof item.code === 'number' ? item.code : 0,
        reason: typeof item.reason === 'string' ? item.reason : '',
      }
    }
    records.value = next
  } catch {
    // 隐私模式 / 存储被禁：退回内存态
  }
}

function persist(): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(records.value))
  } catch {
    // 写入失败（配额 / 隐私模式）不影响会话本身
  }
}

function loadHandled(): void {
  try {
    const raw = localStorage.getItem(HANDLED_KEY)
    if (!raw) return
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object') return
    const next: Record<string, number> = {}
    for (const [taskId, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value === 'number' && Number.isFinite(value)) next[taskId] = value
    }
    handledFailures.value = next
  } catch {
    // 隐私模式 / 存储被禁：退回内存态
  }
}

function persistHandled(): void {
  try {
    localStorage.setItem(HANDLED_KEY, JSON.stringify(handledFailures.value))
  } catch {
    // 写入失败不影响会话本身
  }
}

function loadUserStops(): void {
  try {
    const raw = localStorage.getItem(STOPS_KEY)
    if (!raw) return
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object') return
    const next: Record<string, number> = {}
    for (const [taskId, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value === 'number' && Number.isFinite(value)) next[taskId] = value
    }
    userStops.value = next
  } catch {
    // 隐私模式 / 存储被禁：退回内存态
  }
}

function persistUserStops(): void {
  try {
    localStorage.setItem(STOPS_KEY, JSON.stringify(userStops.value))
  } catch {
    // 写入失败不影响会话本身
  }
}

loadFromStorage()
loadHandled()
loadUserStops()

/* ---------- 读写 ---------- */

export function getRunRecord(taskId: string): SessionRunRecord | undefined {
  return records.value[taskId]
}

function setRecord(taskId: string, record: SessionRunRecord): void {
  if (!taskId) return
  records.value[taskId] = record
  persist()
}

/** 回合开始：记为进行中（会覆盖上一条失败，红点随之消失） */
export function markRunStarted(taskId: string, now = Date.now()): void {
  setRecord(taskId, { status: 'running', at: now, code: 0, reason: '' })
}

/** 回合失败 / 进程异常退出：记为失败并留下原因 */
export function markRunFailed(taskId: string, code: number, reason: string, now = Date.now()): void {
  const summary = summarizeReason(reason)
  setRecord(taskId, { status: 'failed', at: now, code, reason: summary })
  // 「上次没跑完」的兜底识别复用同一个原因常量，属预期（用户自己关掉应用或停掉会话）；
  // 真实失败（回合报错 / 进程异常退出）仍按 error 落盘
  const log = summary === INTERRUPTED_REASON ? logWarn : logError
  log('session', '会话运行失败', { taskId, code, reason: summary, at: now, action: 'session_failed' })
}

/**
 * 删除记录（回到「无状态」）：回合正常结束、用户打断走这里。
 * 成功不留痕是有意为之——侧栏只该为「需要你回头看一眼」的情况留标记。
 */
export function clearRunRecord(taskId: string): void {
  if (!records.value[taskId]) return
  delete records.value[taskId]
  persist()
}

/**
 * 手动取消异常会话标识：清掉失败记录与已查看水位线，并记入 userStops，
 * 防止下次启动时文件尾部兜底把同一个会话重新判为异常。
 */
export function clearAbnormalMark(taskId: string): void {
  if (!taskId) return
  if (records.value[taskId]) {
    delete records.value[taskId]
    persist()
  }
  if (handledFailures.value[taskId] !== undefined) {
    delete handledFailures.value[taskId]
    persistHandled()
  }
  const now = Date.now()
  userStops.value[taskId] = Math.max(userStops.value[taskId] ?? 0, now)
  persistUserStops()
}

/**
 * 只清「进行中」的痕迹（用户主动结束会话 / 空闲超时退出走这里）。
 *
 * 已判定的失败**保留**：那是上一次执行的真实结果，正是用户要回看的信息；
 * 而「运行中被用户关掉」不是失败，不该在侧栏留红点。
 */
export function clearRunningRecord(taskId: string): void {
  const record = records.value[taskId]
  if (!record || record.status !== 'running') return
  delete records.value[taskId]
  persist()
  // 记下「这是用户主动结束的」：会话文件可能停在 toolResult，启动兜底靠这个
  // 水位线把它和「被强杀」区分开
  const now = Date.now()
  userStops.value[taskId] = Math.max(userStops.value[taskId] ?? 0, now)
  persistUserStops()
}

/**
 * 标记「用户已看过该会话的失败」（水位线 = 查看时刻）。
 *
 * 侧栏红点是「你还没去看」的提醒：人已经点进会话、看到报错了，红点就该撤。
 * 记时刻而不是布尔位：同一会话后来又失败一次（失败时刻更晚）仍要重新提示。
 */
export function markFailureHandled(taskId: string, now = Date.now()): void {
  if (!taskId) return
  const previous = handledFailures.value[taskId]
  if (previous !== undefined && previous >= now) return
  handledFailures.value[taskId] = now
  persistHandled()
}

/**
 * 这次失败是否已经被用户看过（看过就不再挂红点）。
 *
 * 判据是**失败时刻 ≤ 水位线**：水位线之后发生的失败没被看过，必须重新提示。
 */
export function isFailureHandled(taskId: string, failedAt: number): boolean {
  // 失败时刻未知的（如定时任务会话异常退出、还没落记录）：宁多挂一次红点，
  // 也不能被旧水位线误判成已处理——0 会命中任何水位线，必须显式排除。
  if (failedAt <= 0) return false
  const watermark = handledFailures.value[taskId]
  return watermark !== undefined && failedAt <= watermark
}

/** 当前水位线全表（远程端同步用：桌面端看过一次，远程端的红点也要撤）。 */
export function handledFailuresOf(): Record<string, number> {
  return { ...handledFailures.value }
}

/**
 * 合并桌面端下发的「已看过」水位线。
 *
 * 远程端没有桌面那份 localStorage，用户在电脑上点进会话看过失败之后，
 * 手机侧的红点还挂着。取**更晚**的时刻合并而不是覆盖：两边都可能刚看过，
 * 取晚的那个才不会把其中一次误判成「没看过」而让红点复活。
 */
export function injectHandledFailures(source: Record<string, number>): void {
  let changed = false
  for (const [taskId, at] of Object.entries(source)) {
    if (typeof at !== 'number' || !Number.isFinite(at) || at <= 0) continue
    const previous = handledFailures.value[taskId]
    // 已有更晚的水位线：保留本地的（本地那次查看更近）
    if (previous !== undefined && previous >= at) continue
    handledFailures.value[taskId] = at
    changed = true
  }
  if (changed) persistHandled()
}

/**
 * 启动提示用：当前仍「需要用户处理」的失败会话（新→旧）。
 *
 * 口径与侧栏红点完全一致（失败 + 未过期 + 未被查看）：查看过的失败不再打扰，
 * 否则每次开机都被同一批旧失败弹一次。响应式：读的是 records / handledFailures
 * 两个 ref，调用方放进 computed 里会随处理动作自动收敛。
 */
export function failedRunRecords(now = Date.now()): Array<{ taskId: string; record: SessionRunRecord }> {
  return Object.entries(records.value)
    .filter(([taskId, record]) => record.status === 'failed' && !isExpired(record, now) && !isFailureHandled(taskId, record.at))
    .map(([taskId, record]) => ({ taskId, record }))
    .sort((a, b) => b.record.at - a.record.at)
}

/**
 * 启动清理：把上次会话遗留的记录收成最终态。
 *
 * - `running` 残留 = 上次没能跑完（应用被关 / 崩了）：改判为失败并标注异常关闭；
 * - 超过保留期的失败：删除。
 *
 * 返回本次被判定为异常关闭的 taskId（调用方可用于日志 / 提示）。
 */
export function reconcileOnStart(now = Date.now()): string[] {
  const interrupted: string[] = []
  const next: Record<string, SessionRunRecord> = {}
  let changed = false
  let handledChanged = false

  for (const [taskId, record] of Object.entries(records.value)) {
    if (record.status === 'running') {
      interrupted.push(taskId)
      next[taskId] = { status: 'failed', at: now, code: record.code, reason: INTERRUPTED_REASON }
      changed = true
      continue
    }
    if (isExpired(record, now)) {
      changed = true
      // 失败记录过保留期 → 水位线也清（与 pruneExpired 同一条清理链）
      if (handledFailures.value[taskId] !== undefined) {
        delete handledFailures.value[taskId]
        handledChanged = true
      }
      continue
    }
    next[taskId] = record
  }

  if (changed) {
    records.value = next
    persist()
  }
  if (handledChanged) {
    persistHandled()
  }
  if (interrupted.length) {
    logInfo('session', `上次有 ${interrupted.length} 个会话未正常结束，已在侧栏标记为失败`)
  }
  return interrupted
}

/** 已探测过的会话文件（两处启动调用共享，避免重复读同一文件）。 */
const tailProbedFiles = new Set<string>()

export interface TailProbeCandidate {
  id: string
  /** 会话文件绝对路径（`SessionMeta.file`） */
  file: string
  /** 文件 mtime（秒级 epoch，`SessionMeta.modified`） */
  modified: number
}

/**
 * 启动兜底：运行记录（localStorage）可能因应用被强杀 / 更新安装而丢失，
 * 这时用会话文件判断「上次回合没跑完」。
 *
 * omp 正常收尾的会话最后一条 message 是 assistant + 终态 stopReason；被强杀
 * 的停在 toolResult / toolUse。判定在 Rust 侧做（只读文件尾部）。
 *
 * 只探测本次启动**没有运行记录**的会话，最多 `maxItems` 个（按修改时间倒序）；
 * 文件在桌面本机，远程端（浏览器里跑同一份 SPA）跳过。归档过滤交给调用方。
 * 并发调用按文件去重：没有候选时不会白白占位，后到的调用仍能补探测。
 */
export async function reconcileUnfinishedSessions(
  candidates: TailProbeCandidate[],
  maxItems = 10,
): Promise<void> {
  if (!isTauriRuntime()) return
  const targets = candidates
    .filter((item) => {
      if (!item.file || tailProbedFiles.has(item.file)) return false
      const mtimeMs = Math.round(item.modified * 1000)
      const record = records.value[item.id]
      // 进行中残留会在 reconcileOnStart 里改判成失败，不需要文件兜底
      if (record?.status === 'running') return false
      // 已有覆盖这份文件的失败记录（记录时刻不早于最后写入）= 这次已经记过；
      // 早于 mtime 说明文件在之后又被写过（上一回合可能没跑完），仍需探测
      if (record?.status === 'failed' && record.at >= mtimeMs) return false
      // 用户自己停掉的（停止时刻不早于文件最后写入）不算异常
      const stoppedAt = userStops.value[item.id] ?? 0
      return stoppedAt < mtimeMs
    })
    .sort((a, b) => b.modified - a.modified)
    .slice(0, maxItems)
  for (const item of targets) {
    if (tailProbedFiles.has(item.file)) continue
    tailProbedFiles.add(item.file)
    try {
      const incomplete = await getSessionTailState(item.file)
      if (incomplete !== true) continue
      // 失败时刻取文件 mtime：与「已查看」水位线比较的是用户真正看到它的时刻
      const at = Math.round(item.modified * 1000) || Date.now()
      logInfo('session', '文件兜底识别到上次未跑完的回合', { taskId: item.id, file: item.file })
      markRunFailed(item.id, 0, INTERRUPTED_REASON, at)
    } catch {
      // 单个文件读不到不阻塞启动；其余候选继续
    }
  }
}

/**
 * 运行期过期清理：删掉超过保留期的失败记录。
 * 应用长时间开着时由侧栏定时调用（启动那次已由 reconcileOnStart 处理），
 * 否则「最多保留 1 天」只在重启时才生效。返回删除条数。
 */
export function pruneExpired(now = Date.now()): number {
  const next: Record<string, SessionRunRecord> = {}
  let removed = 0
  for (const [taskId, record] of Object.entries(records.value)) {
    if (isExpired(record, now)) {
      removed += 1
      // 对应的水位线一并清掉：失败记录都没了，「看过了」的记号留着没意义，
      // 还会让 localStorage 里的条目只增不减。
      if (handledFailures.value[taskId] !== undefined) {
        delete handledFailures.value[taskId]
      }
      continue
    }
    next[taskId] = record
  }
  if (removed) {
    records.value = next
    persist()
    persistHandled()
  }
  // 主动停止水位线也按保留期清理：它只用于启动兜底，过期后与记录同时失效
  let stopsChanged = false
  for (const [taskId, at] of Object.entries(userStops.value)) {
    if (now - at >= FAILURE_TTL_MS) {
      delete userStops.value[taskId]
      stopsChanged = true
    }
  }
  if (stopsChanged) persistUserStops()
  return removed
}

/* ---------- 挂到会话上 ---------- */

/** 每个会话的记账键（可变：新建会话的 new-<ts> 临时 id 在文件 id 就位后会迁移） */
const runKeys = new WeakMap<object, { id: string }>()


/**
 * 把运行记录的记账键迁移到会话文件 id（openTasks/注册表同批迁移，见 workbench 的 rekey）。
 * 已落盘的记录随键搬家；之后回调按新键记账——侧栏按文件 id 才能命中运行小点。
 */
export function rekeyRunLog(session: object, nextId: string): void {
  const key = runKeys.get(session)
  if (!key || !nextId || key.id === nextId) return
  const record = records.value[key.id]
  if (record && records.value[nextId] === undefined) {
    records.value[nextId] = record
    delete records.value[key.id]
    persist()
  }
  // 已查看水位线跟着搬家：否则新建会话（new-<ts> → 文件 id）迁移后，
  // 「看过了」会被判定成「没看过」，红点又冒出来。
  const watermark = handledFailures.value[key.id]
  if (watermark !== undefined) {
    if (handledFailures.value[nextId] === undefined) {
      handledFailures.value[nextId] = watermark
    }
    // 旧键一定要删：新键已有水位线时也要删，否则同一个失败被两处记账，
    // 旧键成为永久孤儿。
    delete handledFailures.value[key.id]
    persistHandled()
  }
  // 主动停止水位线同理：迁移后兜底探测才能认出「这条是用户自己停的」
  const stoppedAt = userStops.value[key.id]
  if (stoppedAt !== undefined) {
    userStops.value[nextId] = Math.max(userStops.value[nextId] ?? 0, stoppedAt)
    delete userStops.value[key.id]
    persistUserStops()
  }
  key.id = nextId
}

/**
 * 把运行记录挂到会话上（会话创建处调用，须在 attachAutoRetry **之后**）。
 *
 * 会话的回调是单槽位的，这里用链式包装保留先前挂上的回调，不覆盖自动重试引擎的逻辑。
 */
export function attachRunLog(session: OmpSession, taskId: string): void {
  if (!taskId) return
  runKeys.set(session, { id: taskId })

  const keyOf = () => runKeys.get(session)?.id ?? taskId

  const prevTurnStart = session.onTurnStart
  const prevTurnEnd = session.onTurnEnd
  const prevExit = session.onExit

  session.onTurnStart = () => {
    markRunStarted(keyOf())
    prevTurnStart?.()
  }

  session.onTurnEnd = (failed: boolean, terminal?: boolean) => {
    // 引擎内部重试的暂停帧不是回合结束：此刻标红，引擎随后重试成功时记录是错的；
    // 反过来当「跑完了」清记录也不对 —— 回合还在跑。等终态再写。
    if (terminal === false) {
      prevTurnEnd?.(failed, terminal)
      return
    }
    if (failed) {
      const status = session.state.status
      // 记录时刻取**真实失败时刻**（lastFailureAt）而不是此刻：回合收尾可能比
      // 报错晚几十毫秒到几秒，两者混用会让「已查看」的水位线与记录时刻错位——
      // 用户在报错后、收尾前打开会话，水位线落在记录时刻之前，红点又冒出来。
      markRunFailed(
        keyOf(),
        status.lastErrorStatus,
        session.state.lastError || fallbackExitDetail(session.stderrText),
        status.lastFailureAt || Date.now(),
      )
    } else {
      // 正常结束与用户主动打断都算「跑完了」——打断是用户要的结果，不是失败
      clearRunRecord(keyOf())
    }
    prevTurnEnd?.(failed, terminal)
  }

  session.onExit = (code) => {
    // 用户主动关闭不会走到这里（rpc-client 已按 disposed 过滤）：能到这里就是异常退出
    if (code !== null && code !== 0) {
      markRunFailed(keyOf(), session.state.status.lastErrorStatus, fallbackExitDetail(session.stderrText))
    } else {
      // code===0 = 引擎正常收尾。**必须**清掉「进行中」：不写终态就等于把
      // markRunStarted 写下的 running 永久悬空，下次启动 reconcileOnStart 会把它
      // 改判成失败——于是「好好跑完的会话」在重启后全被标红（实测 3 个会话里
      // 2 个 stopReason=stop 正常完成却被记为运行失败）。
      //
      // 用 clearRunningRecord 而非 clearRunRecord：上一回合的**真实失败**要留下，
      // 那正是用户要回看的信息（与 killTaskSession 同一口径）。回合成功时记录早被
      // onTurnEnd 清空，这里是幂等空操作。
      clearRunningRecord(keyOf())
    }
    prevExit?.(code)
  }
}

/** 仅供测试：复位单例状态 */
export function resetRunLogForTest(): void {
  records.value = {}
  handledFailures.value = {}
  userStops.value = {}
  tailProbedFiles.clear()
  try {
    localStorage.removeItem(STORAGE_KEY)
    localStorage.removeItem(HANDLED_KEY)
    localStorage.removeItem(STOPS_KEY)
  } catch {
    // 无存储环境（纯 node）时忽略
  }
}
