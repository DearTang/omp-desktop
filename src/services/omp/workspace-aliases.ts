/**
 * 项目路径别名（改路径过户的底层账本）。
 *
 * 「修改项目」里的「修改地址」只改桌面端记账，omp 会话文件里记录的 cwd 仍是旧地址。
 * 在 `listSessions` 扫描出口统一经 `resolveWorkspacePath` 换算后，
 * 侧栏分组、归档过滤、resume 的 `--cwd` 全部看到新路径——历史会话因此跟着搬走。
 *
 * 只做字符串记账，不做文件系统操作；路径归一化依赖选目录 API 返回的规范形态。
 */
const STORAGE_KEY = 'omp-workspace-aliases'

/** 旧路径 → 新路径（值已是终点，不允许链式取值时出现环） */
const aliases: Record<string, string> = readAliases()

function readAliases(): Record<string, string> {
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
    localStorage.setItem(STORAGE_KEY, JSON.stringify(aliases))
  } catch {
    // 隐私模式 / 配额满：退回内存态，本次会话内过户仍然生效
  }
}

/** 沿别名链取终点（带环保护）；空串原样返回 */
export function resolveWorkspacePath(path: string): string {
  let current = path.trim()
  if (!current) return current
  const visited = new Set<string>()
  while (aliases[current] && !visited.has(current)) {
    visited.add(current)
    current = aliases[current]
  }
  return current
}

/**
 * 记一条「项目已从 oldPath 搬到 newPath」。
 * 旧路径若已是其他别名的终点，那些别名直接改指新路径，避免链越结越长。
 */
export function rekeyWorkspacePath(oldPath: string, newPath: string): void {
  const from = oldPath.trim()
  const to = newPath.trim()
  if (!from || !to || from === to) return
  for (const [key, value] of Object.entries(aliases)) {
    if (value === from) aliases[key] = to
  }
  aliases[from] = to
  persist()
}

/**
 * 新项目占用了某个别名源路径：删掉这条别名，让该路径从此指向自己的新项目，
 * 而不是被过户规则劫持到别的项目。
 */
export function forgetWorkspaceAliasSource(path: string): void {
  const key = path.trim()
  if (!key || !aliases[key]) return
  delete aliases[key]
  persist()
}

/** 仅测试使用：清空内存与持久化状态 */
export function resetWorkspaceAliasesForTest(): void {
  for (const key of Object.keys(aliases)) delete aliases[key]
  try {
    localStorage.removeItem(STORAGE_KEY)
  } catch {
    // 忽略
  }
}
