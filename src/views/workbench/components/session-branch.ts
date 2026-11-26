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
}

export interface ResolveBranchInput {
  /** git_branches 的结果；空仓库（尚无提交）为空数组 */
  branches: Array<Pick<GitBranchEntry, 'name' | 'isCurrent'>>
  /** git_status.branch；无提交的仓库 git 仍会给出初始分支名 */
  currentBranch: string | null
  /** 项目上次选择（ProjectMeta.lastBranch） */
  stored: string
  /** 已被其他 worktree 检出的分支：不能再被新 worktree 检出 */
  occupied: string[]
}

function choiceOf(
  name: string,
  branches: Array<Pick<GitBranchEntry, 'name' | 'isCurrent'>>,
  currentBranch: string | null,
): NewSessionBranchChoice {
  const branch = branches.find((item) => item.name === name)
  return { name, isNew: false, isCurrent: branch ? branch.isCurrent : name === currentBranch }
}

/**
 * 默认分支优先级：
 * 1. 上次显式选择（仍存在且未被其他 worktree 占用）；
 * 2. 本地 master；
 * 3. 本地 main；
 * 4. 当前分支（含尚无提交时 git 报出的初始分支）；
 * 5. 第一个本地分支。
 *
 * 返回 null 表示仓库里没有任何可用分支（例如空仓库且拿不到 currentBranch）。
 */
export function resolveNewSessionBranch(input: ResolveBranchInput): NewSessionBranchChoice | null {
  const occupied = new Set(input.occupied.map((name) => name.trim()).filter(Boolean))
  const available = input.branches.filter(
    (branch) => !occupied.has(branch.name) || branch.isCurrent,
  )

  const stored = input.stored.trim()
  if (stored && available.some((branch) => branch.name === stored)) {
    return choiceOf(stored, input.branches, input.currentBranch)
  }
  for (const preferred of ['master', 'main']) {
    if (available.some((branch) => branch.name === preferred)) {
      return choiceOf(preferred, input.branches, input.currentBranch)
    }
  }
  if (input.currentBranch) {
    const current = available.find((branch) => branch.isCurrent)
    if (current) return choiceOf(current.name, input.branches, input.currentBranch)
    // 空仓库：for-each-ref 还没有任何分支，但 git 已经给出初始分支名
    if (!input.branches.length) return choiceOf(input.currentBranch, [], input.currentBranch)
  }
  const first = available[0]
  return first ? choiceOf(first.name, input.branches, input.currentBranch) : null
}

export function sameBranchChoice(
  left: NewSessionBranchChoice | null,
  right: NewSessionBranchChoice | null,
): boolean {
  if (!left || !right) return left === right
  return left.name === right.name && left.isNew === right.isNew && left.isCurrent === right.isCurrent
}
