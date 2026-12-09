/**
 * 会话自动命名：用一个不落盘的临时 omp RPC 会话，
 * 把用户首条消息总结成不超过 AUTO_TITLE_LENGTH 个字的会话标题。
 *
 * 问答过程见 oneshot.askOnce（start → prompt → 轮询 → dispose），
 * 标题是纯 UI 元信息：任何失败都不该影响用户流程，所以这里**不抛错**，
 * 一律返回空字符串，由调用方回落到截取式命名。
 *
 * 一次性会话必须不落盘（`--no-session`），理由见 oneshot。
 */
import { i18n } from '@/languages'
import { askOnce } from './oneshot'

const NAME_TIMEOUT_MS = 60_000

/**
 * 标题长度上限（**唯一真源**）。
 *
 * 三处必须同口径，改这一个常量即可（提示词与截取式兜底都从它取数）：
 * - 送给模型的提示词（`{n}` 插值，见下）；
 * - 模型没守住约束时的字符截断兜底；
 * - 总结失败时由调用方执行的截取式命名（workbench 的 titleFromText）。
 *
 * 20 字：10 字常常说不清任务（「修复侧栏红点」这类短标题碰到多要点任务只能塞关键字），
 * 侧栏标题是 CSS 省略号截断的，长一点只是超宽时省略，不会撑坏布局。
 */
export const AUTO_TITLE_LENGTH = 20

export interface SessionNamerOptions {
  cwd?: string
  model?: string
}

/** 去掉模型偶尔加的代码块/引号包裹与换行，标题必须是一行 */
function sanitizeTitle(text: string): string {
  const trimmed = text.trim()
  const fence = /^```[\w-]*\r?\n([\s\S]*?)\r?\n?```$/.exec(trimmed)
  const body = fence ? fence[1] : trimmed
  const unwrapped =
    body.length > 1 && /^["“'「『](.*)["”'」』]$/s.test(body) ? body.slice(1, -1).trim() : body.trim()
  // 标题只能是一行：模型常用换行折行输出，逐行拼接后再统一折叠空白
  return unwrapped
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * 生成会话标题；失败/超时/空结果一律返回 ''（调用方回落截取式命名，不弹出提示）。
 * raw：用户首条消息正文（调用方已确认非斜杠命令）。
 */
export async function nameSessionTitle(raw: string, options: SessionNamerOptions = {}): Promise<string> {
  const text = raw.trim()
  if (!text) return ''

  // 长度从常量插值：提示词里写死数字时，改 AUTO_TITLE_LENGTH 会与送给模型的约束不一致
  const instruction = i18n.global.t('omp.sessionNameInstruction', { n: AUTO_TITLE_LENGTH })

  try {
    const answer = await askOnce(`${instruction}${text}`, {
      cwd: options.cwd,
      model: options.model,
      timeoutMs: NAME_TIMEOUT_MS,
      prefix: 'name',
      // 只采用终态回合的完整回答：中途「首次静止」可能是 1 个字符的残片（实测标题落成 "o"）
      awaitTurnEnd: true,
      // 命名不需要任何工具：白名单只留 read，触发 oneshot 的 restricted 路径（--no-tools，
      // 禁 MCP/扩展/记忆；ask 不在名单内，模型不会反过来向用户提问）
      allowedTools: ['read'],
      // 不带项目上下文/规则/技能/扩展：否则模型会被 AGENTS.md 与插件指令带跑，答非所问
      cliFlags: ['--no-context-files', '--no-rules', '--no-skills', '--no-extensions', '--no-lsp'],
    })
    const title = sanitizeTitle(answer)
    // 单字符残片（如首帧 "o"）不是标题：宁可回落截取式命名，也不把无语义字母写进会话文件
    if (Array.from(title).length < 2) return ''
    // 超长说明模型没守住约束：按字符截断，别把整个标题判废（截断后通常仍是有效概括）
    return Array.from(title).slice(0, AUTO_TITLE_LENGTH).join('')
  } catch {
    // 命名失败不影响会话使用：侧栏继续用截取式标题
    return ''
  }
}
