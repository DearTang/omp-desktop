/**
 * 欢迎页草稿的持久化：按工作区分开存 localStorage。
 *
 * ## 为什么抽出来
 *
 * `workbench/index.vue` 原本 3700 行，混合了会话生命周期、路由意图、护栏装配、
 * 草稿持久化、终端管理、统计面板等九类职责。草稿这块是**纯逻辑**（无模板
 * 响应式、无 store 依赖），单独成文件后：
 * - 工作台主文件少一块与「会话」无关的职责；
 * - 草稿的键规则（按工作区分开）有一处权威实现，不会各处复制。
 *
 * 键规则：**按工作区绝对路径**分桶。同一台机器上不同项目的欢迎草稿互不干扰；
 * 切项目时各自取回自己的草稿。
 */
const WELCOME_DRAFT_PREFIX = 'omp.welcome-draft:'
const WELCOME_GOAL_PREFIX = 'omp.welcome-goal:'

export interface WelcomeDraftScope {
  hostId?: string
  backend?: 'omp' | 'hermes'
}

function draftKey(cwd: string, scope?: WelcomeDraftScope): string {
  if (!scope?.hostId) return WELCOME_DRAFT_PREFIX + cwd
  return `${WELCOME_DRAFT_PREFIX}remote:${scope.hostId}:${scope.backend ?? 'omp'}:${cwd}`
}

/**
 * 取某项目存留的欢迎页草稿；空串 = 没有存留。
 *
 * 读失败（隐私模式、配额满）按「没有草稿」处理：草稿是便利功能，
 * 取不到不该挡住用户开始新会话。
 */
export function loadWelcomeDraft(cwd: string, scope?: WelcomeDraftScope): string {
  if (!cwd) return ''
  try {
    return localStorage.getItem(draftKey(cwd, scope)) ?? ''
  } catch {
    return ''
  }
}

/**
 * 存某项目的欢迎页草稿；空串 = 清除。
 *
 * 写失败（配额满、隐私模式）不影响输入本身：草稿退化为纯内存，
 * 刷新后丢失——这比弹一个错误框打断输入更合适。
 */
export function saveWelcomeDraft(cwd: string, text: string, scope?: WelcomeDraftScope): void {
  if (!cwd) return
  try {
    const key = draftKey(cwd, scope)
    if (text) localStorage.setItem(key, text)
    else localStorage.removeItem(key)
  } catch {
    // 配额 / 隐私模式写失败不影响输入本身，草稿退化为纯内存
  }
}

/**
 * 欢迎态预选的目标：新会话起来后由 use-workbench-welcome 主动 `goal create` 登记。
 * 与草稿同一个作用域分桶（本机 / 远程主机 / 后端），切项目不会把目标带到别的项目。
 */
export interface WelcomeGoalDraft {
  objective: string
  tokenBudget?: number
}

function goalKey(cwd: string, scope?: WelcomeDraftScope): string {
  if (!scope?.hostId) return WELCOME_GOAL_PREFIX + cwd
  return `${WELCOME_GOAL_PREFIX}remote:${scope.hostId}:${scope.backend ?? 'omp'}:${cwd}`
}

/** 取某项目预存的目标；没有 / 内容坏了都按「无目标」处理。 */
export function loadWelcomeGoal(cwd: string, scope?: WelcomeDraftScope): WelcomeGoalDraft | null {
  if (!cwd) return null
  try {
    const raw = localStorage.getItem(goalKey(cwd, scope))
    if (!raw) return null
    const parsed = JSON.parse(raw) as Partial<WelcomeGoalDraft>
    const objective = typeof parsed?.objective === 'string' ? parsed.objective.trim() : ''
    if (!objective) return null
    const budget = Number(parsed?.tokenBudget)
    return Number.isSafeInteger(budget) && budget > 0 ? { objective, tokenBudget: budget } : { objective }
  } catch {
    return null
  }
}

/** 存某项目预存的目标；objective 为空 = 清除。写失败退化为纯内存。 */
export function saveWelcomeGoal(cwd: string, goal: WelcomeGoalDraft | null, scope?: WelcomeDraftScope): void {
  if (!cwd) return
  const objective = goal?.objective.trim() ?? ''
  const budget = goal?.tokenBudget ?? 0
  try {
    const key = goalKey(cwd, scope)
    if (!objective) localStorage.removeItem(key)
    else localStorage.setItem(key, JSON.stringify(budget > 0 ? { objective, tokenBudget: budget } : { objective }))
  } catch {
    // 配额 / 隐私模式写失败不影响目标本身，退化为纯内存
  }
}
