/**
 * 文件树 / 文件预览共用的 git 状态换算层。
 *
 * `git_status`（Rust git.rs）给的是**仓库根相对**路径；文件树与预览活在
 * 会话 workspace 里——workspace 可能是仓库子目录，也可能是会话级 worktree
 * （worktree 场景 `--show-toplevel` 即 worktree 根，与 workspace 重合）。
 * 这里把 changes 换算成 workspace 相对并预聚合目录计数，树与预览直接查表。
 *
 * 跨组件联动事件也定义在此：
 * - GIT_WORKSPACE_CHANGED_EVENT：写操作（暂存/提交/切分支…）成功后广播，
 *   树与分支条立即重拉，不等轮询；
 * - GIT_PANEL_OPEN_EVENT：预览「变更」页等处「去 Git 面板」的入口——
 *   副窗口 tab 开关（sessionUi.sideTab）在 workbench/index.vue 手里，走 window
 *   事件送达（与 FILE_TREE_OPEN_EVENT 同一惯例）。
 */
import type { GitChangeKind, GitChangeSection, GitStatus } from '@/api/omp/types'

/** 写操作成功后的联动刷新事件（GitPanel / 树上切分支后广播） */
export const GIT_WORKSPACE_CHANGED_EVENT = 'omp:git-workspace-changed'

/** 请求打开 Git 面板（workbench/index.vue 监听，无载荷） */
export const GIT_PANEL_OPEN_EVENT = 'omp:open-git-panel'

/**
 * worktree 增删后广播：新建任务的分支选择器要靠它重算「已被其他工作树检出」。
 * 与 GIT_WORKSPACE_CHANGED_EVENT 分开是因为后者覆盖暂存/提交等高频写操作，
 * 让选择器跟着每次暂存重载会重置用户已选的分支。
 */
export const WORKTREE_CHANGED_EVENT = 'omp:worktree-changed'

/** workspace 相对路径的变更条目（树标记 / 预览变更页共用） */
export interface WorkspaceChange {
  path: string
  kind: GitChangeKind
  /** 同文件多段改动里最要紧的一段（冲突 > 未暂存 > 未跟踪 > 已暂存） */
  section: GitChangeSection
  added: number
  removed: number
}

export interface WorkspaceGitStatus {
  isRepository: boolean
  branch: string | null
  detached: boolean
  ahead: number
  behind: number
  /** merge/rebase/cherry-pick 进行中；非空时树上应拦下切分支 */
  operation: string | null
  /** workspace 相对 path → 变更（同文件多段已并成一条） */
  changes: Map<string, WorkspaceChange>
  /** 目录 path → 递归变更文件数（不含根；树目录角标用） */
  dirCounts: Map<string, number>
}

/** 归一成 `/` 分隔、去尾斜杠；Windows 分隔符与尾斜杠差异都靠它吸收 */
function normalize(p: string): string {
  return p.replaceAll('\\', '/').replace(/\/+$/, '')
}

/**
 * workspace 相对仓库根的路径段（`packages/app`；workspace 即仓库根或与
 * worktree 根重合时为空串）。workspace 不在仓库内返回 null（防御：
 * repoRoot 与 cwd 不属同一检出时不该出现，出现即静默放弃标记）。
 */
function workspacePrefixOf(repoRoot: string, workspace: string): string | null {
  const root = normalize(repoRoot)
  const ws = normalize(workspace)
  if (!root || !ws) return null
  const wsLower = ws.toLowerCase()
  const rootLower = root.toLowerCase()
  if (wsLower === rootLower) return ''
  if (!wsLower.startsWith(`${rootLower}/`)) return null
  return ws.slice(root.length + 1)
}

/** 仓库相对 → workspace 相对；不在 workspace 内（兄弟目录等）返回 null */
export function toWorkspaceRelative(
  repoRoot: string,
  workspace: string,
  repoRelative: string,
): string | null {
  const prefix = workspacePrefixOf(repoRoot, workspace)
  if (prefix === null) return null
  const rel = normalize(repoRelative)
  if (!rel) return null
  if (!prefix) return rel
  // 大小写不敏感前缀匹配，但 slice 用原串保大小写（与 GitPanel.toRepoRelative 同理）
  return rel.toLowerCase().startsWith(`${prefix.toLowerCase()}/`)
    ? rel.slice(prefix.length + 1)
    : null
}

/** workspace 相对 → 仓库相对（git_diff 等命令吃仓库根相对路径） */
export function toRepoRelativePath(
  repoRoot: string,
  workspace: string,
  wsRelative: string,
): string {
  const prefix = workspacePrefixOf(repoRoot, workspace) ?? ''
  const rel = normalize(wsRelative)
  return prefix ? `${prefix}/${rel}` : rel
}

/** 同文件多段改动的展示优先级：冲突最要紧，其次工作区态，已暂存垫底 */
const SECTION_PRIORITY: Record<GitChangeSection, number> = {
  conflicted: 0,
  unstaged: 1,
  untracked: 2,
  staged: 3,
  branch: 4,
}

/** 目录 → 递归变更文件数。输入须已按 path 去重（同文件多段先并成一条） */
export function buildDirCounts(paths: Iterable<string>): Map<string, number> {
  const counts = new Map<string, number>()
  for (const path of paths) {
    let slash = path.lastIndexOf('/')
    while (slash > 0) {
      const dir = path.slice(0, slash)
      counts.set(dir, (counts.get(dir) ?? 0) + 1)
      slash = path.lastIndexOf('/', slash - 1)
    }
  }
  return counts
}

/** git_status 快照 → workspace 视角（路径换算 + 同文件并段 + 目录聚合） */
export function workspaceStatusOf(status: GitStatus, workspace: string): WorkspaceGitStatus {
  const changes = new Map<string, WorkspaceChange>()
  for (const change of status.changes) {
    const path = toWorkspaceRelative(status.repoRoot, workspace, change.path)
    if (path === null) continue
    const next: WorkspaceChange = {
      path,
      kind: change.kind,
      section: change.section,
      added: change.added,
      removed: change.removed,
    }
    const prev = changes.get(path)
    // MM（已暂存+未暂存同文件）会来两条：并成一条，取更要紧的一段与其 ± 行数
    if (!prev || SECTION_PRIORITY[next.section] < SECTION_PRIORITY[prev.section]) {
      changes.set(path, next)
    }
  }
  return {
    isRepository: status.isRepository,
    branch: status.branch,
    detached: status.detached,
    ahead: status.ahead,
    behind: status.behind,
    operation: status.operation,
    changes,
    dirCounts: buildDirCounts(changes.keys()),
  }
}
