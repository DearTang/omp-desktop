/**
 * 会话自动命名：用一个不落盘的临时 omp RPC 会话，
 * 把用户首条消息总结成不超过 AUTO_TITLE_LENGTH 个字的会话标题。
 *
 * 与 prompt-optimizer 同构（start → prompt → 轮询等待 → 取最后一条 assistant → dispose），
 * 但标题是纯 UI 元信息：任何失败都不该影响用户流程，所以这里**不抛错**，
 * 一律返回空字符串，由调用方回落到截取式命名。
 *
 * 必须带 `--no-session`：否则这个一次性会话会和其他会话一样被写成 JSONL，
 * 侧栏扫描时它和真实会话长得一模一样——每个自动命名的会话旁边都会多出一条空会话。
 */
import { i18n } from '@/languages'
import { OmpSession } from './rpc-client'

const POLL_INTERVAL_MS = 200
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

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function lastAssistantOf(session: OmpSession): string {
  for (let index = session.state.messages.length - 1; index >= 0; index -= 1) {
    const message = session.state.messages[index]
    if (message.role === 'assistant' && message.text.trim()) return message.text
  }
  return ''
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

  const session = new OmpSession(`name-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`)
  const deadline = Date.now() + NAME_TIMEOUT_MS
  try {
    await session.start({
      cwd: options.cwd?.trim() || '.',
      model: options.model || undefined,
      thinking: 'minimal',
      // 标题是纯 UI 元信息，落盘只会给侧栏凭空多出一条空会话：
      // omp 默认把每个 RPC 会话写成 JSONL，扫描侧栏时它和真实会话一模一样地被列出来。
      // --no-session 是 omp 自带的 ephemeral 开关；--no-title 关掉 omp 自己的标题生成
      // （那是另一套机制，会另起一个同样落盘的会话），标题由本模块负责。
      cliFlags: ['--no-session', '--no-title'],
    })

    await session.prompt(`${instruction}${text}`)

    let sawStreaming = false
    let completed = false
    while (Date.now() < deadline) {
      await sleep(POLL_INTERVAL_MS)
      const last = lastAssistantOf(session)
      if (session.state.status.streaming) {
        sawStreaming = true
        continue
      }
      if (sawStreaming || last.trim()) {
        completed = true
        break
      }
      if (session.state.status.exited) break
    }
    if (!completed) return ''
    const title = sanitizeTitle(lastAssistantOf(session))
    // 超长说明模型没守住约束：按字符截断，别把整个标题判废（截断后通常仍是有效概括）
    return Array.from(title).slice(0, AUTO_TITLE_LENGTH).join('')
  } catch {
    // 命名失败不影响会话使用：侧栏继续用截取式标题
    return ''
  } finally {
    session.dispose()
  }
}
