/**
 * 提示词「自动回车」语法。
 *
 * 提示词内容里**单独一行**写 enter（不分大小写、前后可有空格）即表示「按下回车发送」：
 *
 *   1
 *   enter
 *   2
 *   enter
 *   3
 *   enter
 *
 * 读作：点击这条提示词后，第 1 段直接发出；第 2、3 段按顺序排进待提交队列，
 * 上一段回合结束后再发下一段（顺序不变，用户可在队列里继续调整/删除）。
 *
 * 约定：
 * - 分隔行只认「整行 trim 后等于 enter」，`按下 enter 继续` 这类正文不会被误切；
 * - 分段是相邻分隔行之间的全部内容（可以多行），首尾空白与空段一律丢掉
 *   （示例里结尾多写的那个 enter 因此不产生空消息）。
 * - 内容里没有 enter 行 → autoSend=false，调用方按原样回填草稿（点击只回填，不发送）。
 */

/** 分隔行：整行（trim 后）就是 enter，大小写不敏感 */
const ENTER_LINE = /^enter$/i

export interface PromptSequence {
  /** 非空分段，按出现顺序（首段先发，其余入队） */
  segments: string[]
  /** 内容里出现过 enter 分隔行 → 点击即自动发送；无分隔行或全为空段时为 false */
  autoSend: boolean
}

/** 解析提示词内容里的 enter 分隔（纯函数，可单测） */
export function parsePromptSequence(text: string): PromptSequence {
  const segments: string[] = []
  let buffer: string[] = []
  let sawSeparator = false

  const flush = (): void => {
    const body = buffer.join('\n').trim()
    if (body) segments.push(body)
    buffer = []
  }

  for (const line of String(text ?? '').split(/\r\n|\r|\n/)) {
    if (ENTER_LINE.test(line.trim())) {
      sawSeparator = true
      flush()
      continue
    }
    buffer.push(line)
  }
  flush()

  return { segments, autoSend: sawSeparator && segments.length > 0 }
}
