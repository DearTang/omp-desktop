/**
 * 共享模型配置同步引擎：多台电脑共用同一套供应商与模型配置。
 *
 * ## 同步什么
 *
 * `models.yml` 的 `providers` 子树，**原样**同步（含 baseUrl、apiKey、模型元数据）。
 * 不走桌面端的类型化结构（`CustomProviderEntry` 只描述托管键），否则用户手写的
 * `compat` / `cost` 等键会在 A 机推、B 机拉之后被静默抹平——Rust 侧
 * `models_sync.rs` 因此直接搬运 YAML 子树。
 *
 * ## 安全边界
 *
 * - **客户端加密**：推送前用同步密钥（用户口令）经 scrypt 派生 AES-256-GCM 密钥，
 *   relay 只存密文。它被攻破的后果从「密钥泄露」降级为「知道某组配置有多大」。
 * - **按注册码分桶**：relay 从设备记录取 `enrollId` 决定桶，不同码之间不可见。
 * - **乐观锁**：推送带 baseRevision，冲突时 relay 不覆盖，由用户确认后 force。
 *
 * ## 触发时机
 *
 * - **每日首次启动**：形态逐字照抄 `persona-market-engine.ts`——启动延迟 + 日期戳
 *   + 失败静默且不标记日期 + 跨天不补跑。不轮询：模型配置不是高频数据。
 * - **收到广播**：同组其他机器推送后 relay 发 `models_updated`，这里带去抖地拉一次。
 * - **手动**：远程面板的「拉取 / 推送」按钮（见 RemoteControlPanel）。
 *
 * ## 为什么拉取会自动执行而推送要人点
 *
 * 拉取只影响本机 models.yml，且内容来自用户自己那组；推送会把本机配置覆盖到
 * 全组，影响别人。自动拉 + 手动推是破坏半径最小的组合。
 */
import { listenChannel, isTauriRuntime } from '@/api/omp/bridge'
import { remoteModelsPull, remoteModelsPush, remoteSnapshot } from '@/api/omp/commands'
import type { ModelsConflictInfo, ModelsPullReport, ModelsPushReport } from '@/api/omp/types'
import { useOmpSettingsStore } from '@/stores/modules/omp-settings'
import { logError, logInfo } from '@/services/logger'
import { refreshAllSessionModels } from './session-registry'

/** 启动后延迟：别和首屏渲染、会话恢复、模型目录预热抢 IO */
const STARTUP_DELAY_MS = 45_000

/** 日期戳 key：值与 persona-market / evolution 同族（YYYY-MM-DD，本地时区） */
const LAST_PULL_KEY = 'ompdesktop-model-sync-last-pull'
/** 版本记账 key。推送时作 baseRevision，拉取成功后更新。 */
const REVISION_KEY = 'ompdesktop-model-sync-revision'

/** 广播去抖：多台机器同时推时只拉一回 */
const BROADCAST_DEBOUNCE_MS = 2_000

interface RevisionRecord {
  revision: number
  at: number
}

function today(): string {
  const now = new Date()
  const month = String(now.getMonth() + 1).padStart(2, '0')
  const day = String(now.getDate()).padStart(2, '0')
  return `${now.getFullYear()}-${month}-${day}`
}

function lastPullDate(): string {
  try {
    return localStorage.getItem(LAST_PULL_KEY) ?? ''
  } catch {
    return ''
  }
}

function markPulledToday(): void {
  try {
    localStorage.setItem(LAST_PULL_KEY, today())
  } catch {
    // 写不进去（隐私模式）时下次启动会再拉一次，多拉无害
  }
}

function readRevision(): RevisionRecord {
  try {
    const raw = JSON.parse(localStorage.getItem(REVISION_KEY) ?? 'null') as RevisionRecord | null
    if (raw && Number.isFinite(raw.revision)) return { revision: raw.revision, at: raw.at ?? 0 }
  } catch {
    /* 坏值当没有 */
  }
  return { revision: 0, at: 0 }
}

function writeRevision(record: RevisionRecord): void {
  try {
    localStorage.setItem(REVISION_KEY, JSON.stringify(record))
  } catch {
    /* 隐私模式：本次会话内行为不变，只是不记忆 */
  }
}

/** 本地记账的版本号。推送时作 baseRevision。 */
export function localRevision(): number {
  return readRevision().revision
}

const engine = {
  started: false,
  timer: null as number | null,
  /** 广播去抖用的定时器 */
  debounce: null as number | null,
  unlisten: null as (() => void) | null,
}

/**
 * 拉一次共享配置并写进本机 models.yml。
 *
 * 失败原样抛给调用方：解密失败（密钥不匹配 / 数据损坏）是硬错误，
 * 静默跳过会让用户以为同步成功而本机配置没变。
 */
export async function pullModels(): Promise<ModelsPullReport> {
  const report = await remoteModelsPull()
  writeRevision({ revision: report.revision, at: report.updatedAt })
  return report
}

/**
 * 推一次本机配置。
 *
 * 撞乐观锁时**不抛异常**，而是把 conflict 带在返回值里——调用方（远程面板）
 * 据此弹确认框；后台路径（保存供应商后自动推）只记日志，不打断用户。
 */
export async function pushModels(force = false): Promise<ModelsPushReport> {
  const report = await remoteModelsPush(localRevision(), force)
  if (!report.conflict) {
    writeRevision({ revision: report.revision, at: report.at })
  }
  return report
}

/** 冲突信息提取：供调用方决定是否弹确认框。 */
export function conflictOf(report: ModelsPushReport): ModelsConflictInfo | null {
  return report.conflict ?? null
}

/**
 * 后台静默推一次。撞乐观锁时**不弹窗**——只记一条日志，
 * 冲突的处置交给远程面板（那里有「拉取 / 推送」按钮与确认框）。
 *
 * 保存供应商后自动推走的就是这条路径：用户刚做完一次保存，
 * 不该被一个「别人也改了」的确认框打断。
 */
export async function pushModelsQuietly(): Promise<void> {
  try {
    const snapshot = await remoteSnapshot()
    if (!snapshot.config.modelsSyncEnabled || snapshot.phase !== 'active') return
    const report = await pushModels(false)
    if (report.conflict) {
      logInfo('model-sync', '共享配置已被其他电脑更新，待用户在远程面板确认')
      return
    }
    logInfo('model-sync', `已推送（版本 ${report.revision}）`)
  } catch (error) {
    logError('model-sync', `推送失败：${error instanceof Error ? error.message : String(error)}`, { operation: 'push' })
  }
}

/** 后台静默拉一次。失败只记日志，不标记日期（下次启动重试）。 */
async function pullQuietly(): Promise<void> {
  try {
    const snapshot = await remoteSnapshot()
    // 同步没开或远程没连时不做任何事：这是常态，不该刷日志
    if (!snapshot.config.modelsSyncEnabled || snapshot.phase !== 'active') return
    const report = await pullModels()
    if (report.imported > 0) {
      logInfo('model-sync', `合并 ${report.imported} 个供应商`)
      // 重读 providers（models.yml 刚被 Rust 改过）+ 让在跑会话拿到新清单。
      // 目录快照置为过期而不立即重拉：`omp models --json` 冷启动约 14.5 秒，
      // 不该在同步回来时同步阻塞；下一个用到目录的页面自己会刷新。
      useOmpSettingsStore().invalidateModelCatalog()
      await refreshAllSessionModels()
    }
  } catch (error) {
    logError('model-sync', `拉取失败：${error instanceof Error ? error.message : String(error)}`, { operation: 'pull' })
  }
}

/** 启动引擎（幂等）：到期则延迟一次执行 */
export function startModelSyncEngine(): void {
  if (engine.started || !isTauriRuntime()) return
  engine.started = true
  // 今天已拉过就不排这一次：跨天不补跑，开着过午夜的应用不会在零点突然写盘
  if (lastPullDate() !== today()) {
    engine.timer = window.setTimeout(() => {
      engine.timer = null
      markPulledToday()
      void pullQuietly()
    }, STARTUP_DELAY_MS)
  }
  // 同组其他机器推送后 relay 广播，这里带去抖地拉一次
  void listenChannel('remote://models-updated', () => {
    if (engine.debounce !== null) window.clearTimeout(engine.debounce)
    engine.debounce = window.setTimeout(() => {
      engine.debounce = null
      void pullQuietly()
    }, BROADCAST_DEBOUNCE_MS)
  }).then((unlisten) => {
    engine.unlisten = unlisten
  }).catch(() => {
    /* 监听失败不影响其它路径 */
  })
}

export function stopModelSyncEngine(): void {
  if (engine.timer !== null) window.clearTimeout(engine.timer)
  engine.timer = null
  if (engine.debounce !== null) window.clearTimeout(engine.debounce)
  engine.debounce = null
  engine.unlisten?.()
  engine.unlisten = null
  engine.started = false
}

/** 仅供测试：复位日期戳、记账与引擎态 */
export function resetModelSyncEngineForTest(): void {
  try {
    localStorage.removeItem(LAST_PULL_KEY)
    localStorage.removeItem(REVISION_KEY)
  } catch {
    /* 无存储环境时忽略 */
  }
  stopModelSyncEngine()
}
