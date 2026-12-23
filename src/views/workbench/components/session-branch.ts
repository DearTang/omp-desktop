/**
 * 新会话分支选择的纯逻辑：默认分支解析与“选择是否变了”的比较。
 *
 * 抽成独立模块而不是塞进组件：默认分支的优先级（上次选择 → master → main →
 * 当前分支）会被欢迎页与单测同时消费，放在 SFC 里只能挂载后间接验证。
 */
import type { GitBranchEntry } from '@/api/omp/types'

export interface NewSessionBranchChoice {
  name: string
  /** true = 会话启动时新建并检出，而不是检出已有分支 */
  isNew: boolean
  /** 与主检出的当前分支相同：不选 worktree 时直接在项目目录开会话 */
  isCurrent: boolean
  /** 分支已在其他 worktree 中检出：会话直接在该工作树目录进行，不再新建 */
  worktreePath?: string
}

export interface ResolveBranchInput {
  /** git_branches 的结果；空仓库（尚无提交）为空数组 */
  branches: Array<Pick<GitBranchEntry, 'name' | 'isCurrent'>>
  /** git_status.branch；无提交的仓库 git 仍会给出初始分支名 */
  currentBranch: string | null
  /** 项目上次选择（ProjectMeta.lastBranch） */
  stored: string
  /** 已被其他 worktree 检出的分支及其工作树路径：选中即复用该工作树；broken = 工作树目录已丢失 */
  occupied: Array<{ name: string; path: string; broken?: boolean }>
}

interface OccupiedWorktree {
  path: string
  /** 工作树目录已丢失（git 报 prunable）：不能复用，否则会话会落进不存在的目录 */
  broken: boolean
}

function choiceOf(
  name: string,
  branches: Array<Pick<GitBranchEntry, 'name' | 'isCurrent'>>,
  currentBranch: string | null,
  occupied: Map<string, OccupiedWorktree>,
): NewSessionBranchChoice {
  const branch = branches.find((item) => item.name === name)
  const isCurrent = branch ? branch.isCurrent : name === currentBranch
  // 当前分支属于主检出，不算占用；其余被检出的分支带上工作树路径供建会话复用
  const worktree = isCurrent ? undefined : occupied.get(name)
  // 目录已丢失的工作树不能复用：带上路径只会把会话指向不存在的目录
  const worktreePath = worktree && !worktree.broken ? worktree.path : undefined
  return { name, isNew: false, isCurrent, ...(worktreePath ? { worktreePath } : {}) }
}

/**
 * 默认分支优先级：
 * 1. 上次显式选择（仍然存在且工作树未丢失；已被其他 worktree 检出时复用那个工作树）；
 * 2. 本地 master（未在其他 worktree 检出）；
 * 3. 本地 main（未在其他 worktree 检出）；
 * 4. 当前分支（含尚无提交时 git 报出的初始分支）；
 * 5. 第一个本地分支（都被检出时复用第一个未丢失的工作树）。
 *
 * 返回 null 表示仓库里没有任何分支（例如空仓库且拿不到 currentBranch）。
 */
export function resolveNewSessionBranch(input: ResolveBranchInput): NewSessionBranchChoice | null {
  const occupied = new Map<string, OccupiedWorktree>()
  for (const entry of input.occupied) {
    const name = entry.name.trim()
    const path = entry.path.trim()
    if (name && path) occupied.set(name, { path, broken: !!entry.broken })
  }
  // 已被其他 worktree 检出的分支照样能选：会话直接在该工作树目录里进行，
  // 因此只有「默认挑一个没被占的」这一步需要躲开占用；目录已丢失的工作树不可选。
  const stored = input.stored.trim()
  if (stored && !occupied.get(stored)?.broken && input.branches.some((branch) => branch.name === stored)) {
    return choiceOf(stored, input.branches, input.currentBranch, occupied)
  }
  for (const preferred of ['master', 'main']) {
    if (input.branches.some((branch) => branch.name === preferred && (branch.isCurrent || !occupied.has(branch.name)))) {
      return choiceOf(preferred, input.branches, input.currentBranch, occupied)
    }
  }
  if (input.currentBranch) {
    const current = input.branches.find((branch) => branch.isCurrent)
    if (current) return choiceOf(current.name, input.branches, input.currentBranch, occupied)
    // 空仓库：for-each-ref 还没有任何分支，但 git 已经给出初始分支名
    if (!input.branches.length) return choiceOf(input.currentBranch, [], input.currentBranch, occupied)
  }
  const first =
    input.branches.find((branch) => branch.isCurrent || !occupied.has(branch.name)) ??
    input.branches.find((branch) => !occupied.get(branch.name)?.broken) ??
    input.branches[0]
  return first ? choiceOf(first.name, input.branches, input.currentBranch, occupied) : null
}

export function sameBranchChoice(
  left: NewSessionBranchChoice | null,
  right: NewSessionBranchChoice | null,
): boolean {
  if (!left || !right) return left === right
  return (
    left.name === right.name &&
    left.isNew === right.isNew &&
    left.isCurrent === right.isCurrent &&
    left.worktreePath === right.worktreePath
  )
}
