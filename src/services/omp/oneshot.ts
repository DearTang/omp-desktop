/**
 * 一次性 RPC 问答：start → prompt → 轮询流式结束 → dispose。
 *
 * session-namer / prompt-optimizer / branch-name 三处都要「问一个不进会话注册表的
 * 模型问题」，轮询与回收只写一份：漏掉 dispose 就是每个调用漏一个 omp 子进程。
 * 必须带 `--no-session`：否则一次性会话会落盘成 JSONL，被侧栏扫描纳管。
 *
 * 失败语义交给调用方：这里只抛 OneshotError（reason 区分超时 / 进程退出 / 空回复），
 * 命名类调用吞掉回落，优化类调用转成自己的错误文案。
 */
import { OmpSession } from './rpc-client'

const POLL_INTERVAL_MS = 200
const DEFAULT_TIMEOUT_MS = 60_000

export type OneshotFailure = 'timeout' | 'exited' | 'empty'

export class OneshotError extends Error {
  readonly reason: OneshotFailure

  constructor(reason: OneshotFailure) {
    super(`oneshot ${reason}`)
    this.name = 'OneshotError'
    this.reason = reason
  }
}

export interface OneshotOptions {
  cwd?: string
  model?: string
  timeoutMs?: number
  /** 会话 tabId 前缀，只用于日志辨识 */
  prefix?: string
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

/** 问一句、拿最后一条 assistant 文本；失败抛 OneshotError */
export async function askOnce(instruction: string, options: OneshotOptions = {}): Promise<string> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const session = new OmpSession(
    `${options.prefix ?? 'ask'}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
  )
  const deadline = Date.now() + timeoutMs
  try {
    await session.start({
      cwd: options.cwd?.trim() || '.',
      model: options.model || undefined,
      thinking: 'minimal',
      cliFlags: ['--no-session', '--no-title'],
    })
    await session.prompt(instruction)

    // 先看到流式再等它停下：omp 起进程要几秒，字符还没到时把「无回复」当完成会拿到空串
    let sawStreaming = false
    while (Date.now() < deadline) {
      await sleep(POLL_INTERVAL_MS)
      if (session.state.status.streaming) {
        sawStreaming = true
        continue
      }
      const text = lastAssistantOf(session)
      if (sawStreaming || text.trim()) {
        if (!text.trim()) throw new OneshotError('empty')
        return text
      }
      if (session.state.status.exited) throw new OneshotError('exited')
    }
    throw new OneshotError('timeout')
  } finally {
    session.dispose()
  }
}
