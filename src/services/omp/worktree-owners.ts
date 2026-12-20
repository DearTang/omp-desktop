/**
 * 会话级 worktree 的归属账本（worktree 路径 → 源仓库根）。
 *
 * 会话跑在独立工作树里时，omp 记录的 cwd 是 `~/.omp/wt/<slug>-<hash>`。侧栏、项目下拉、
 * 调度/提示词面板都按 cwd 认项目，于是同一个仓库会凭空多出一个项目条目。
 * 这里记住工作树属于哪个源仓库，分组时归并回去；工作树本身仍是会话真实工作目录
 * （路由、文件树、git 面板、终端一律继续用会话 cwd）。
 *
 * 映射是纯视图记账：不写会话文件，也不动项目的 extraDirs。
 * - GUI 创建的 worktree 由调用方直接登记（sourceCwd 来自 Rust 的仓库根）；
 * - 别处创建的（omp CLI 的 `/wt`、旧版本历史会话）在扫盘后用
 *   `git worktree list` 反查补上——路径里的 hash 不可逆，只有 git 知道主检出。
 */
import { reactive, ref } from 'vue'
import { gitWorktreeList } from '@/api/omp/commands'

const STORAGE_KEY = 'omp-worktree-owners'
/** 条目上限：每个会话级 worktree 一条，长期使用会累积；超限按插入序淘汰最旧的 */
const MAX_ENTRIES = 200

/**
 * 路径归一：分隔符、尾斜杠、大小写。
 * Windows 大小写不敏感；Linux 上仅大小写不同的两个目录会被合并，风险可接受。
 */
export function normalizeOwnerPath(path: string): string {
  return path.trim().replaceAll('\\', '/').replace(/\/+$/, '').toLowerCase()
}

/** 两个路径是否同一个目录（吸收分隔符与大小写差异） */
export function sameWorkspacePath(a: string, b: string): boolean {
  const left = normalizeOwnerPath(a)
  return !!left && left === normalizeOwnerPath(b)
}

/** omp 管理的 worktree 目录形态（桌面端与 omp CLI 都落在 ~/.omp/wt 下） */
function looksLikeWorktree(path: string): boolean {
  return /(^|\/)\.omp\/wt\//.test(normalizeOwnerPath(path))
}

/** 原始 worktree 路径 → 源仓库根 */
const owners = reactive<Record<string, string>>(readOwners())
/** 归属表变更代数：worktreeOwnerOf 读取它，新增/移除映射才能触发依赖它的 computed 重算 */
const revision = ref(1)
/** 归一化路径 → owners 的原始键：查找 O(1)，原始形态保留给记忆/显示用 */
const index = new Map<string, string>()
/** 反查过的路径：worktree 已删除 / 不是仓库时不重复跑 git */
const attempted = new Set<string>()

function rebuildIndex(): void {
  index.clear()
  for (const key of Object.keys(owners)) index.set(normalizeOwnerPath(key), key)
}
rebuildIndex()

function readOwners(): Record<string, string> {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw) as Record<string, unknown>
    const out: Record<string, string> = {}
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === 'string' && value.trim() && key.trim()) out[key.trim()] = value.trim()
    }
    return out
  } catch {
    return {}
  }
}

function persist(): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(owners))
  } catch {
    // 隐私模式 / 配额满：退回内存态，本次运行内归并仍然生效
  }
}

function trimToLimit(): void {
  const keys = Object.keys(owners)
  if (keys.length <= MAX_ENTRIES) return
  for (const key of keys.slice(0, keys.length - MAX_ENTRIES)) {
    index.delete(normalizeOwnerPath(key))
    delete owners[key]
  }
}

/** 写一条归属（不落盘）；返回是否真的新增/变更 */
function setOwner(worktreePath: string, sourceCwd: string): boolean {
  const raw = worktreePath.trim()
  const norm = normalizeOwnerPath(raw)
  const source = sourceCwd.trim()
  if (!norm || !source || norm === normalizeOwnerPath(source)) return false
  const existing = index.get(norm)
  if (existing && owners[existing] === source) return false
  if (existing) delete owners[existing]
  owners[raw] = source
  index.set(norm, raw)
  revision.value += 1
  return true
}

/** 会话 cwd 的归属项目路径；不是已知 worktree 时返回空串 */
export function worktreeOwnerOf(path: string): string {
  if (!revision.value || !path.trim()) return ''
  const raw = index.get(normalizeOwnerPath(path))
  return raw ? owners[raw] ?? '' : ''
}

/** 会话配置归属：worktree 用源项目，普通目录用自身。 */
export function projectConfigPathOf(path: string): string {
  return worktreeOwnerOf(path) || path.trim()
}

/** 账本快照：随远程侧栏账本下发，远端据此把 worktree 会话归到源项目 */
export function worktreeOwnerEntries(): Record<string, string> {
  return { ...owners }
}

/**
 * 用桌面下发的归属表整体替换本地账本（远程端 applySidebar 调用）。
 * 缺失的映射同步删除；内容没变则不触发响应式更新与 localStorage 写入。
 */
export function hydrateWorktreeOwners(entries: Record<string, string> | undefined | null): void {
  if (!entries || typeof entries !== 'object') return
  const next: Record<string, string> = {}
  for (const [key, value] of Object.entries(entries)) {
    const worktree = key.trim()
    const source = typeof value === 'string' ? value.trim() : ''
    if (!worktree || !source || sameWorkspacePath(worktree, source)) continue
    next[worktree] = source
  }
  let changed = false
  for (const key of Object.keys(owners)) {
    if (next[key] !== undefined) continue
    delete owners[key]
    changed = true
  }
  for (const [key, value] of Object.entries(next)) {
    if (owners[key] === value) continue
    owners[key] = value
    changed = true
  }
  if (!changed) return
  trimToLimit()
  rebuildIndex()
  revision.value += 1
  persist()
}

/** 该路径是否属于某个工作树（已知归属，或形态上就是 omp 的 worktree 目录） */
export function isWorktreeWorkspace(path: string): boolean {
  return looksLikeWorktree(path) || !!worktreeOwnerOf(path)
}

/** 登记一条归属（GUI 建完 worktree 立刻可用，不必等下一轮扫盘反查） */
export function rememberWorktreeOwner(worktreePath: string, sourceCwd: string): void {
  if (!setOwner(worktreePath, sourceCwd)) return
  trimToLimit()
  persist()
}

/**
 * 为扫描到的会话 cwd 补全归属：只对形态像 omp worktree、且尚未登记的路径跑
 * `git worktree list`（每个工作树一次，失败静默——worktree 已删除或不是仓库时
 * 退回「独立项目」的旧表现，不会把会话弄丢）。
 */
export async function resolveWorktreeOwners(paths: Iterable<string>): Promise<void> {
  const pending = new Map<string, string>()
  for (const path of paths) {
    const norm = normalizeOwnerPath(path)
    if (!norm || index.has(norm) || attempted.has(norm) || !looksLikeWorktree(norm)) continue
    pending.set(norm, path.trim())
  }
  if (!pending.size) return
  let changed = false
  for (const [norm, original] of pending) {
    attempted.add(norm)
    const list = await gitWorktreeList(original).catch(() => null)
    const main = list?.find((entry) => entry.isMain)?.path
    if (!main || sameWorkspacePath(main, original)) continue
    if (setOwner(original, main)) changed = true
  }
  if (!changed) return
  trimToLimit()
  persist()
}

/** 归属到该项目的全部工作树目录（项目被彻底删除时用来一并清账） */
export function worktreePathsOwnedBy(projectPath: string): string[] {
  const target = normalizeOwnerPath(projectPath)
  if (!target) return []
  return Object.entries(owners)
    .filter(([, source]) => normalizeOwnerPath(source) === target)
    .map(([worktree]) => worktree)
}

/** 源项目改地址：指向它的归属记录跟着过户，避免工作树会话被甩回独立项目 */
export function rekeyWorktreeOwners(oldPath: string, newPath: string): void {
  const from = normalizeOwnerPath(oldPath)
  const to = newPath.trim()
  if (!from || !to || from === normalizeOwnerPath(to)) return
  let changed = false
  for (const [key, value] of Object.entries(owners)) {
    if (normalizeOwnerPath(value) !== from) continue
    owners[key] = to
    changed = true
  }
  if (changed) {
    revision.value += 1
    persist()
  }
}

/** 仅测试使用：清空内存与持久化状态 */
export function resetWorktreeOwnersForTest(): void {
  for (const key of Object.keys(owners)) delete owners[key]
  index.clear()
  attempted.clear()
  revision.value += 1
  try {
    localStorage.removeItem(STORAGE_KEY)
  } catch {
    // 忽略
  }
}
