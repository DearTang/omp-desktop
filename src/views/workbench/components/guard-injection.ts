/**
 * 工作台的「规则与护栏」装配：会话记忆 + 路径护栏 → 注入文本与 spawn 入参。
 *
 * ## 为什么抽出来
 *
 * `workbench/index.vue` 原本 3700 行，混合了会话生命周期、路由意图、护栏装配、
 * 草稿持久化、终端管理、统计面板等九类职责。护栏这一块尤其值得单列：
 * 它同时影响**提示词**（让模型事先知道边界）与**进程参数**（omp 进程内的
 * 扩展真拦），两侧判据必须一致，混在一个大文件里改一边忘另一边就会
 * 「提示词说能改、实际被拦」或反之。
 *
 * 纯逻辑 + store 依赖，无模板响应式，因此放在 `.ts` 而不是 `.vue`——
 * 与同目录 `session-ui-state.ts` / `task-hud.ts` 的做法一致。
 */
import { guardAllowListFor, guardrailIdsOf, memoryIdsOf } from '@/services/omp/session-memories'
import { useOmpProjectsStore } from '@/stores/modules/omp-projects'

export interface GuardInjection {
  /**
   * 注入到会话的提示词文本（让模型事先知道可写范围）。
   * 空串 = 本会话没有挂护栏。
   */
  prompt: string
  /**
   * 传给 Rust 的 `guardPaths` 入参（JSON 数组）。
   * `undefined` = 没有护栏 —— Rust 侧据此**不挂**扩展、也不设 env，
   * 护栏不会凭空生效。
   */
  spawnArg: string | undefined
}

/**
 * 某会话的护栏注入物。
 *
 * @param sessionId 会话 id（`PENDING_SESSION_ID` 表示欢迎态）
 * @param projectPath 项目目录
 * @param label 护栏的界面标签（i18n 词条，来自调用方）
 */
export function guardInjectionFor(
  sessionId: string,
  projectPath: string,
  label: string,
): GuardInjection {
  const guardAllow = guardAllowListFor(sessionId, projectPath)
  // 没有挂护栏时直接返回：**不能**把附加目录算进「有没有护栏」的判据。
  //
  // 护栏扩展一旦挂上就是 fail-closed（允许列表之外一律拦），只放行附加目录
  // 等于把「没配护栏的会话」变成「只准写附加目录」的会话——cwd 内的正常
  // 写入全部被拦，是本功能的直接回归。
  if (guardAllow.length === 0) return { prompt: '', spawnArg: undefined }

  // 项目的附加工作区目录（omp `--add-dir` 的根）并进允许列表。
  //
  // 它们是用户显式授权 agent 访问的目录，而护栏只认「相对 cwd 的模式」——
  // 不并进来，这些目录里的每一次写都会被 fail-closed 拦掉，报错还看不出
  // 真实原因（模式不匹配）。护栏扩展对绝对路径模式单独走一条比对通道
  // （见 ompdesktop_path_guard.js 的 matchesAllowList）。
  //
  // 放在 guardAllowListFor 之外：那个函数属于 session-memories 模块，
  // 不该为这一条去依赖 projects store。
  const allow = [...guardAllow]
  for (const dir of useOmpProjectsStore().projectExtraDirsOf(projectPath)) {
    if (!allow.includes(dir)) allow.push(dir)
  }
  return {
    prompt: `${label}：${allow.join('、')}`,
    spawnArg: JSON.stringify(allow),
  }
}

/**
 * 规则角标：记忆条数 + 护栏条数（本会话挂载的 / 欢迎态预选的）。
 */
export function ruleCountFor(sessionId: string): number {
  return memoryIdsOf(sessionId).length + guardrailIdsOf(sessionId).length
}
