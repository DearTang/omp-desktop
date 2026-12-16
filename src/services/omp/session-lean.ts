/**
 * 会话级「精简模式」启动参数与注入裁剪规则（纯函数，便于单测）。
 *
 * 设计约束：
 * - 不传 `--no-tools`：它会跳过显式 `--extension=` 的路径护栏/应用控制扩展；
 *   改用 `--tools` 白名单 + `--no-skills`/`--no-extensions`/`--no-lsp` + MCP 全关。
 * - 思考档初值按模型归一化到 medium（不支持时就近下落；明确不支持思考的模型不下发）。
 * - 跳过引用 `ask` 工具的桌面端注入段（精简会话白名单里没有 `ask`）。
 */
import type { OmpModelInfo } from '@/api/omp/types'
import type { ThinkingLevel } from '@/stores/modules/omp-settings'
import { leanDefaultThinkingOf } from './thinking-levels'

export const LEAN_CLI_FLAGS = ['--no-skills', '--no-extensions', '--no-lsp'] as const

/** 固定 6 个基础工具：前缀最省、兼容旧版 omp，且不含 `ask`/`todo`/`task` 等重型工具。 */
export const LEAN_ALLOWED_TOOLS = ['read', 'edit', 'write', 'bash', 'grep', 'glob'] as const

/** 精简会话下要跳过的桌面端注入段（两段都要求模型调用 `ask` 工具）。 */
export const LEAN_SKIPPED_INJECTION_SEGMENTS: readonly string[] = ['askTool', 'challengeGate']

export interface LeanSessionArgs {
  /** 新建会话的思考档初值；undefined = 模型明确不支持思考，不下发 `--thinking` */
  thinking?: ThinkingLevel
  cliFlags: string[]
  allowedTools: string[]
  mcpAllowed: string[]
}

export function resolveLeanSessionArgs(model?: OmpModelInfo | null): LeanSessionArgs {
  const thinking = leanDefaultThinkingOf(model)
  return {
    ...(thinking ? { thinking } : {}),
    cliFlags: [...LEAN_CLI_FLAGS],
    allowedTools: [...LEAN_ALLOWED_TOOLS],
    mcpAllowed: [],
  }
}

export function isLeanSkippedInjection(name: string): boolean {
  return LEAN_SKIPPED_INJECTION_SEGMENTS.includes(name)
}
