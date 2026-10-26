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

/**
 * 取某项目存留的欢迎页草稿；空串 = 没有存留。
 *
 * 读失败（隐私模式、配额满）按「没有草稿」处理：草稿是便利功能，
 * 取不到不该挡住用户开始新会话。
 */
export function loadWelcomeDraft(cwd: string): string {
  if (!cwd) return ''
  try {
    return localStorage.getItem(WELCOME_DRAFT_PREFIX + cwd) ?? ''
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
export function saveWelcomeDraft(cwd: string, text: string): void {
  if (!cwd) return
  try {
    if (text) localStorage.setItem(WELCOME_DRAFT_PREFIX + cwd, text)
    else localStorage.removeItem(WELCOME_DRAFT_PREFIX + cwd)
  } catch {
    // 配额 / 隐私模式写失败不影响输入本身，草稿退化为纯内存
  }
}
