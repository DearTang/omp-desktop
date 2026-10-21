/**
 * 会话进程异常退出的原因归类。
 *
 * omp 的 stderr 会混进运行时源码片段（Bun 定位报错时会打印 `Bun.stdin` 的实现
 * 首行），直接把首行当「退出原因」展示给用户会出现
 * 「1 | (function (stream, autoAllocateChunkSize)...」这种天书。这里把已知故障
 * 模式识别成稳定的分类键，由调用方翻成 i18n 文案；识别不到时回落到 stderr 首行。
 */

/** 已识别的退出原因分类。未命中的场景返回 null，由调用方决定回落策略。 */
export type OmpExitReasonKind =
  /** 子进程 stdin 不可用：omp 在 rpc 模式启动即读 stdin 并 fatal（历史故障源是本仓的句柄继承代码，已修） */
  | 'stdin-disconnected'
  /** 默认模型在当前 omp 版本不存在 */
  | 'model-not-found'
  /**
   * `--resume` 时 omp 无法恢复会话记录的模型（该供应商/模型已被删或改名）。
   *
   * 与 model-not-found 区分：那个说的是「请求里给的 --model 不存在」，这个是
   * 「会话文件里记的模型不存在」——恢复会话时不传 --model 才会遇到，兜底方式也不同
   * （前者清掉本地默认模型，后者用当前默认模型重开一次）。
   */
  | 'session-model-missing'
  /** --resume 指向的会话已被删除或移动 */
  | 'session-not-found'

/**
 * 识别退出原因。返回 null 表示 stderr 里没有已知模式，调用方应回落到首行摘要。
 *
 * 判定顺序即特异度顺序：ENOTCONN 要压过 model/session 未找到——这类失败是在读
 * stdin 时就抛了，模型与会话参数根本没被解析到。
 */
export function classifyOmpExit(stderr: string): OmpExitReasonKind | null {
  if (!stderr) return null
  // readPipedInput 是 PI_DEBUG_STARTUP 日志里的内部 phase 名；
  // "Reading prompt from piped stdin" 是无 debug 环境下用户可见的那行诊断。
  if (/ENOTCONN|socket is not connected|readPipedInput|piped stdin/.test(stderr)) {
    return 'stdin-disconnected'
  }
  if (/Model ".+" not found/.test(stderr)) return 'model-not-found'
  // 实测（omp 18.10.3）：`error: Could not restore model <provider>/<id>` 后进程退出。
  // 排在 model-not-found 之后：两者不会同时出现，但先匹配更具体的那个更稳。
  if (/Could not restore model/.test(stderr)) return 'session-model-missing'
  if (/Session ".+" not found/.test(stderr)) return 'session-not-found'
  return null
}

/** 取首行非空文本作原因摘要（omp 的报错常带整段堆栈，只留最有用的一行） */
export function firstLine(text: string): string {
  return text.split('\n').map((line) => line.trim()).find(Boolean) ?? ''
}

/**
 * 兜底摘要：首行可能是运行时源码（无空格的长标识符、裸函数头等），这类内容对用户
 * 毫无意义，超过长度也一并截断。
 */
export function fallbackExitDetail(stderr: string, limit = 200): string {
  const line = firstLine(stderr)
  if (!line) return ''
  return line.length > limit ? `${line.slice(0, limit)}…` : line
}
