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
  const allow = guardAllowListFor(sessionId, projectPath)
  if (allow.length === 0) return { prompt: '', spawnArg: undefined }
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
