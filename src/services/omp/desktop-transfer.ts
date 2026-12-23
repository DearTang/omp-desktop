import { getActivePinia } from 'pinia'
import { useOmpPromptsStore } from '@/stores/modules/omp-prompts'
import type { DesktopTransferReport } from '@/api/omp/commands'

const KEYS = {
  prompts: 'ompdesktop-prompts',
  personas: 'ompdesktop-personas',
  memories: 'ompdesktop-session-memories',
  worktreeOwners: 'omp-worktree-owners',
} as const

type JsonObject = Record<string, unknown>

function readObject(key: string): JsonObject {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(key) ?? '{}')
    return value && typeof value === 'object' && !Array.isArray(value) ? value as JsonObject : {}
  } catch {
    return {}
  }
}

function writeObject(key: string, value: JsonObject): void {
  localStorage.setItem(key, JSON.stringify(value))
}

function welcomeDrafts(): JsonObject {
  const projects: JsonObject = {}
  try {
    for (let index = 0; index < localStorage.length; index += 1) {
      const key = localStorage.key(index)
      if (!key?.startsWith('omp.welcome-draft:')) continue
      const cwd = key.slice('omp.welcome-draft:'.length)
      if (!cwd || cwd.startsWith('remote:')) continue
      const text = localStorage.getItem(key) ?? ''
      if (!text) continue
      const goal = readGoal(cwd)
      projects[cwd] = {
        text,
        ...(goal ? { objective: goal.objective, maxCost: goal.tokenBudget } : {}),
      }
    }
  } catch {
    // 隐私模式或存储被禁时返回空快照，不阻断桌面端使用。
  }
  return { projects }
}

function readGoal(cwd: string): { objective: string; tokenBudget?: number } | null {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(`omp.welcome-goal:${cwd}`) ?? 'null')
    if (!value || typeof value !== 'object') return null
    const goal = value as { objective?: unknown; tokenBudget?: unknown }
    if (typeof goal.objective !== 'string' || !goal.objective.trim()) return null
    return {
      objective: goal.objective,
      ...(typeof goal.tokenBudget === 'number' && Number.isFinite(goal.tokenBudget) ? { tokenBudget: goal.tokenBudget } : {}),
    }
  } catch {
    return null
  }
}

/** 收集旧版真实存储；本地欢迎草稿不混入远程主机分桶。 */
export function collectDesktopTransferSnapshot() {
  const pinia = getActivePinia()
  return {
    prompts: pinia ? { ...useOmpPromptsStore(pinia).$state } : readObject(KEYS.prompts),
    personas: readObject(KEYS.personas),
    memories: readObject(KEYS.memories),
    worktreeOwners: readObject(KEYS.worktreeOwners),
    welcomeDrafts: welcomeDrafts(),
  }
}

/** 仅回写 Rust 报告确认导入的数据；已有欢迎草稿保持不动。 */
export function applyDesktopTransferImport(
  payload: unknown,
  report: DesktopTransferReport,
): void {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return
  const source = payload as JsonObject
  const imported = new Set(report.imported)
  for (const field of ['prompts', 'personas', 'memories', 'worktreeOwners'] as const) {
    if (!imported.has(field)) continue
    const value = source[field]
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue
    const existing = readObject(KEYS[field])
    writeObject(KEYS[field], { ...existing, ...value as JsonObject })
  }
  if (imported.has('welcomeDrafts')) {
    const drafts = (source.welcomeDrafts ?? source.gpuiWelcomeDrafts) as JsonObject | undefined
    const projects = drafts?.projects
    if (!projects || typeof projects !== 'object' || Array.isArray(projects)) return
    for (const [cwd, raw] of Object.entries(projects)) {
      if (!cwd || cwd.startsWith('remote:') || !raw || typeof raw !== 'object' || Array.isArray(raw)) continue
      const key = `omp.welcome-draft:${cwd}`
      if (localStorage.getItem(key)) continue
      const draft = raw as { text?: unknown; objective?: unknown; maxCost?: unknown }
      if (typeof draft.text === 'string' && draft.text) localStorage.setItem(key, draft.text)
      if (typeof draft.objective === 'string' && draft.objective.trim()) {
        localStorage.setItem(`omp.welcome-goal:${cwd}`, JSON.stringify({
          objective: draft.objective,
          ...(typeof draft.maxCost === 'number' && Number.isFinite(draft.maxCost) ? { tokenBudget: draft.maxCost } : {}),
        }))
      }
    }
  }
}
