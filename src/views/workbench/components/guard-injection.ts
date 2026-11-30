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
   *
   * 恒有值：没挂自定义护栏时是默认围栏（`["**", ...附加目录]`），Rust 据此
   * 挂扩展并设 env——护栏默认就生效。`undefined` 只在允许列表为空时出现
   * （当前不可达），语义是「不装扩展」。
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
  const custom = guardAllowListFor(sessionId, projectPath)
  // 没有挂自定义护栏时启用**默认围栏**：项目目录内全部可写（`**` 是相对
  // cwd 的全放行），cwd 之外只有项目的附加工作区目录放行。
  //
  // 为什么默认就要拦：护栏原本是 opt-in，没配 = `spawnArg: undefined` =
  // 不挂扩展 = 会话可以写任意绝对路径。在 a 项目里改 b 项目零提示，
  // 「项目」这个边界对 agent 完全不存在。默认围栏让边界至少先存在，
  // 越界时弹窗问过再写。
  //
  // 注意 `**` 只走相对通道（见 matchesAllowList 的 outsideCwd 分支）：
  // 它放行 cwd 内的一切，但**不会**放行 cwd 外的绝对路径——那必须由
  // 下面的绝对模式（项目根 / 附加目录）显式列出，否则默认围栏会被
  // `f:/other/proj/x.ts` 这类路径整个绕过。
  const extraDirs = useOmpProjectsStore().projectExtraDirsOf(projectPath)
  const allow = custom.length > 0 ? [...custom] : ['**']
  for (const dir of extraDirs) {
    if (!allow.includes(dir)) allow.push(dir)
  }
  // 合并后的列表不可能为空（默认围栏至少含 `**`），保留该分支只是契约完整性：
  // 万一未来默认围栏被关掉，这里仍保证「空列表 = 不装扩展」。
  if (allow.length === 0) return { prompt: '', spawnArg: undefined }

  return {
    prompt: custom.length > 0
      ? `${label}：${allow.join('、')}`
      : `${label}（默认：仅本项目目录${extraDirs.length ? '与附加工作区目录' : ''}）：${allow.join('、')}`,
    spawnArg: JSON.stringify(allow),
  }
}

/**
 * 规则角标：记忆条数 + 护栏条数（本会话挂载的 / 欢迎态预选的）。
 */
export function ruleCountFor(sessionId: string): number {
  return memoryIdsOf(sessionId).length + guardrailIdsOf(sessionId).length
}
