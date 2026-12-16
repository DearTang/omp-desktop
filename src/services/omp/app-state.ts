/**
 * 应用状态文件同步（定时任务 / 项目元数据 / 流程库编目）。
 *
 * 桌面端（Tauri）下这三个域不再写 localStorage：启动时把旧 localStorage 原始值
 * 一次性交给 Rust 迁移成状态文件，之后 store 从文件加载、订阅 `app-state-changed`
 * 刷新；本地修改去抖后整表写回文件。浏览器预览与测试没有 Tauri 运行时，仍走
 * 原 pinia persistedstate，行为不变。
 *
 * 迁移失败 / 只读锁（另一版本正在使用）时退回旧 localStorage 继续工作，
 * 通过 `appStateRuntime` 暴露当前真相来源给设置页展示，不静默丢数据。
 */
import { reactive } from 'vue'
import { invokeCommand, isTauriRuntime, listenChannel } from '@/api/omp/bridge'
import { logWarn } from '@/services/logger'
import { useOmpSchedulesStore } from '@/stores/modules/omp-schedules'
import { useOmpProjectsStore } from '@/stores/modules/omp-projects'
import { useOmpFlowLibraryStore } from '@/stores/modules/omp-flow-library'

export type AppStateDomain = 'schedules' | 'projects' | 'flow-library'

export const LEGACY_STATE_KEYS: Record<AppStateDomain, string> = {
  schedules: 'ompdesktop-schedules',
  projects: 'ompdesktop-projects',
  'flow-library': 'ompdesktop-flow-library',
}

const SAVE_DEBOUNCE_MS: Record<AppStateDomain, number> = {
  schedules: 800,
  projects: 500,
  'flow-library': 500,
}

export const appStateRuntime = reactive({
  ready: false,
  /** 文件 = Rust 状态文件；legacy = 迁移失败/只读时退回的旧 localStorage；none = 尚未初始化 */
  source: 'none' as 'file' | 'legacy' | 'none',
  readOnly: false,
  lastError: '',
})

interface MigrationReport {
  migrated: string[]
  skipped: string[]
  readOnly: boolean
  errors: string[]
}

export function parseLegacyValue(raw: string | null): unknown | null {
  if (!raw) return null
  try {
    const parsed: unknown = JSON.parse(raw)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null
  } catch {
    return null
  }
}

export function readLegacyLocalState(): Record<AppStateDomain, unknown | null> {
  const out = {} as Record<AppStateDomain, unknown | null>
  if (typeof localStorage === 'undefined') {
    for (const domain of Object.keys(LEGACY_STATE_KEYS) as AppStateDomain[]) out[domain] = null
    return out
  }
  for (const domain of Object.keys(LEGACY_STATE_KEYS) as AppStateDomain[]) {
    out[domain] = parseLegacyValue(localStorage.getItem(LEGACY_STATE_KEYS[domain]))
  }
  return out
}

/** 按 store 现有字段挑出持久化数据（多出来的旧字段不写回文件） */
export function pickStateForDomain(
  domain: AppStateDomain,
  state: Record<string, unknown>,
): Record<string, unknown> {
  if (domain === 'schedules') {
    return { tasks: Array.isArray(state.tasks) ? state.tasks : [], runs: Array.isArray(state.runs) ? state.runs : [] }
  }
  if (domain === 'flow-library') {
    return {
      entries: Array.isArray(state.entries) ? state.entries : [],
      dismissed: Array.isArray(state.dismissed) ? state.dismissed : [],
      pendingDrafts: Array.isArray(state.pendingDrafts) ? state.pendingDrafts : [],
    }
  }
  const { runRequest: _ignored, ...rest } = state as Record<string, unknown>
  return rest
}

let started = false
const hydrating = new Set<AppStateDomain>()
const pendingTimers = new Map<AppStateDomain, ReturnType<typeof setTimeout>>()
const lastLocalSaveAt = new Map<AppStateDomain, number>()

function currentSnapshot(domain: AppStateDomain): Record<string, unknown> {
  if (domain === 'schedules') {
    return pickStateForDomain(domain, useOmpSchedulesStore().$state as unknown as Record<string, unknown>)
  }
  if (domain === 'projects') {
    return pickStateForDomain(domain, useOmpProjectsStore().$state as unknown as Record<string, unknown>)
  }
  return pickStateForDomain(domain, useOmpFlowLibraryStore().$state as unknown as Record<string, unknown>)
}

async function saveNow(domain: AppStateDomain): Promise<void> {
  const snapshot = currentSnapshot(domain)
  try {
    if (appStateRuntime.source === 'legacy') {
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem(LEGACY_STATE_KEYS[domain], JSON.stringify(snapshot))
      }
      return
    }
    await invokeCommand('app_state_save', { domain, data: snapshot })
    lastLocalSaveAt.set(domain, Date.now())
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    appStateRuntime.lastError = message
    logWarn('appState', `状态文件保存失败（${domain}）`, { message })
  }
}

function scheduleSave(domain: AppStateDomain): void {
  const previous = pendingTimers.get(domain)
  if (previous) clearTimeout(previous)
  const timer = setTimeout(() => {
    pendingTimers.delete(domain)
    void saveNow(domain)
  }, SAVE_DEBOUNCE_MS[domain])
  pendingTimers.set(domain, timer)
}

function applyLoaded(domain: AppStateDomain, loaded: Record<string, unknown>): void {
  hydrating.add(domain)
  try {
    if (domain === 'schedules') {
      const store = useOmpSchedulesStore()
      const patch: Record<string, unknown> = {
        tasks: Array.isArray(loaded.tasks) ? loaded.tasks : store.tasks,
        runs: Array.isArray(loaded.runs) ? loaded.runs : store.runs,
      }
      store.$patch((state) => {
        Object.assign(state, patch)
      })
    } else if (domain === 'projects') {
      const store = useOmpProjectsStore()
      const patch: Record<string, unknown> = {}
      for (const key of Object.keys(store.$state)) {
        if (key in loaded) patch[key] = loaded[key]
      }
      store.$patch((state) => {
        Object.assign(state, patch)
      })
    } else {
      const store = useOmpFlowLibraryStore()
      const patch: Record<string, unknown> = {
        entries: Array.isArray(loaded.entries) ? loaded.entries : store.entries,
        dismissed: Array.isArray(loaded.dismissed) ? loaded.dismissed : store.dismissed,
        pendingDrafts: Array.isArray(loaded.pendingDrafts) ? loaded.pendingDrafts : store.pendingDrafts,
      }
      store.$patch((state) => {
        Object.assign(state, patch)
      })
    }
  } finally {
    setTimeout(() => hydrating.delete(domain), 60)
  }
}

function applyLegacyFallback(domain: AppStateDomain, legacy: unknown): boolean {
  if (!legacy || typeof legacy !== 'object') return false
  applyLoaded(domain, legacy as Record<string, unknown>)
  return true
}

function wireSubscriptions(): void {
  const watch = (domain: AppStateDomain, store: { $subscribe: (cb: () => void, opts: { detached: boolean }) => void }) => {
    store.$subscribe(
      () => {
        if (hydrating.has(domain)) return
        scheduleSave(domain)
      },
      { detached: true },
    )
  }
  watch('schedules', useOmpSchedulesStore())
  watch('projects', useOmpProjectsStore())
  watch('flow-library', useOmpFlowLibraryStore())
}

async function handleExternalChange(raw: Record<string, unknown>): Promise<void> {
  const domain = raw.domain
  if (domain !== 'schedules' && domain !== 'projects' && domain !== 'flow-library') return
  // 自己刚写盘触发的回环事件忽略（外部写入与本机写入相距很近时宁可少刷一次）
  const last = lastLocalSaveAt.get(domain) ?? 0
  if (Date.now() - last < 400) return
  // 外部（模型动作等）刚改了文件：取消本域待执行的去抖保存，避免旧整表快照回覆盖新数据
  const pending = pendingTimers.get(domain)
  if (pending) {
    clearTimeout(pending)
    pendingTimers.delete(domain)
  }
  try {
    const loaded = await invokeCommand<Record<string, unknown> | null>('app_state_load', { domain })
    if (loaded && typeof loaded === 'object') applyLoaded(domain, loaded)
  } catch (error) {
    appStateRuntime.lastError = error instanceof Error ? error.message : String(error)
  }
}

/** 主窗启动时调用一次：迁移、加载、订阅；浏览器预览直接返回。 */
export async function bootstrapAppState(): Promise<void> {
  if (started || !isTauriRuntime()) return
  started = true
  const legacy = readLegacyLocalState()
  let report: MigrationReport | null = null
  try {
    report = await invokeCommand<MigrationReport>('app_state_migrate_legacy', {
      legacy: {
        schedules: legacy.schedules,
        projects: legacy.projects,
        flowLibrary: legacy['flow-library'],
      },
    })
    if (report.errors.length) {
      logWarn('appState', '旧状态迁移存在错误', { errors: report.errors })
    }
  } catch (error) {
    appStateRuntime.lastError = error instanceof Error ? error.message : String(error)
    logWarn('appState', '旧状态迁移失败', { message: appStateRuntime.lastError })
  }
  appStateRuntime.readOnly = report?.readOnly === true
  let fileDomainCount = 0
  let legacyFallbackUsed = false
  for (const domain of Object.keys(LEGACY_STATE_KEYS) as AppStateDomain[]) {
    let loaded: Record<string, unknown> | null = null
    try {
      const value = await invokeCommand<Record<string, unknown> | null>('app_state_load', { domain })
      if (value && typeof value === 'object') loaded = value
    } catch (error) {
      appStateRuntime.lastError = error instanceof Error ? error.message : String(error)
    }
    if (loaded) {
      fileDomainCount += 1
      applyLoaded(domain, loaded)
    } else if (applyLegacyFallback(domain, legacy[domain])) {
      legacyFallbackUsed = true
    }
  }
  if (appStateRuntime.readOnly) {
    // 只读锁（另一版本正在使用状态文件）时写文件必被 Rust 拒绝：退回旧 localStorage，
    // 否则用户改动既不落文件也不落 localStorage，静默丢失。
    appStateRuntime.source = 'legacy'
  } else if (fileDomainCount > 0) {
    appStateRuntime.source = 'file'
  } else if (legacyFallbackUsed) {
    appStateRuntime.source = 'legacy'
  } else {
    appStateRuntime.source = 'none'
  }
  wireSubscriptions()
  try {
    await listenChannel('app-state-changed', (payload) => {
      void handleExternalChange(payload)
    })
  } catch {
    // 订阅失败只影响自动刷新，本地保存仍生效
  }
  appStateRuntime.ready = true
}

/** 设置页手动刷新状态（只读、锁持有者、错误原因）。 */
export async function refreshAppStateStatus(): Promise<void> {
  if (!isTauriRuntime()) return
  try {
    const status = await invokeCommand<{
      readOnly: boolean
      lastError: string | null
    }>('app_state_status')
    appStateRuntime.readOnly = status.readOnly
    if (status.lastError) appStateRuntime.lastError = status.lastError
  } catch {
    // 状态查询失败不覆盖已有信息
  }
}
