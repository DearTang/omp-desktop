/**
 * 会话进程异常退出的原因归类。
 *
 * omp 的 stderr 会混进运行时源码片段（Bun 定位报错时会打印 `Bun.stdin` 的实现
 * 首行），直接把首行当「退出原因」展示给用户会出现
 * 「1 | (function (stream, autoAllocateChunkSize)...」这种天书。这里把已知故障
 * 模式识别成稳定的分类键，由调用方翻成 i18n 文案；识别不到时回落到 stderr 首行。
 */

import { logWarn } from '../logger'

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
  /** PATH 上没有 omp（cmd 报「不是内部或外部命令 / not recognized」），需要安装引导 */
  | 'omp-not-installed'
  /** omp 已装但运行时自检失败（Bun 低于 omp 的 engines 要求），需要修复引导 */
  | 'runtime-outdated'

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
  // 环境故障（未装 / bun 过旧）压过模型与会话类：进程根本没跑到参数解析，
  // 解法是安装/修复引导，不是换模型重试。
  // 中文文案依赖 Rust 侧 decode_child_output 的 GBK 解码（cmd 报错是本地代码页字节）。
  if (/Bun runtime must be >=/.test(stderr)) return 'runtime-outdated'
  // 只认 cmd 的「命令找不到」原话：`not found` 与 `command` 之间不允许跨文本
  // （用 `.*` 会把「模型 not found … command」这类无关报错也匹配进来）。
  if (
    /not recognized as an internal or external command/i.test(stderr) ||
    /不是内部或外部命令/.test(stderr) ||
    /不是可运行的程序/.test(stderr)
  ) {
    return 'omp-not-installed'
  }
  if (/Model ".+" not found/.test(stderr)) return 'model-not-found'
  // 实测（omp 18.10.3）：`error: Could not restore model <provider>/<id>` 后进程退出。
  // 排在 model-not-found 之后：两者不会同时出现，但先匹配更具体的那个更稳。
  if (/Could not restore model/.test(stderr)) return 'session-model-missing'
  if (/Session ".+" not found/.test(stderr)) return 'session-not-found'
  // 未命中已知故障模式：omp 换报错措辞时调用方只能回落 stderr 首行（可能带
  // Bun 源码定位片段）。记一条样本，下次补模式有原文可对照。warn 档：默认落盘，
  // 用户回传日志即可定位，无需先指导其开 Debug。
  logWarn('session-exit', 'stderr 未命中已知退出模式', { text: stderr.slice(0, 200) })
  return null
}

/**
 * 从 `Could not restore model <provider>/<id>` 里取回模型名。
 *
 * omp 18.12.x 会对「models.yml 里有、CLI --model 也认」的模型报 restore 失败
 * （实测 stepFun/step-5-preview：`--resume <id>` 必退，带同一个 `--model` 正常
 * 起 RPC）。此时会话文件里记的模型名依然有效，只是 omp 的还原路径自己走不通
 * ——把它显式塞回 --model 即可绕过。取不到（stderr 被截断/别的失败形态）返回
 * 空串，调用方照旧走全局默认。
 *
 * 模型名限定 `provider/id` 形态（id 允许再带 `/`，openrouter 的模型 id 就是
 * `inclusionai/ling-3.1-flash`）：防的是把堆栈/路径残片当成模型名。
 * **不能**靠正则判断「尾行被 64KB 截断」——`stepFun/step-5-prev` 与完整名
 * 形态相同。那一层校验在调用方做：拿到的名字要在模型目录里真的存在才用
 * （见 workbench 的 session-model-missing 分支）。
 *
 * **注意大小写**：这个名字是会话文件里的**原始记录值**，可能与当前 models.yml
 * 的 provider key 不一致（2026-10-23 实测：自定义 `stepFun` 与内置 `stepfun`
 * 撞名时，引擎 provider 索引按小写归一使该模型在索引里撞成歧义，`--resume` 必退）。
 * 调用方把它塞进 `--model` 前应先按模型目录归一大小写
 * （见 `session-start-args.ts` 的 `normalizeRecordedSelector`）——原样传会落到
 * 内置 provider 的端点上，而不是用户自己配的那个。
 */
const MODEL_SELECTOR = /Could not restore model ([\w.-]+(?:\/[\w.-]+)+)/

export function restoreFailedModel(stderr: string): string {
  const match = stderr.match(MODEL_SELECTOR)
  return match ? match[1] : ''
}

/**
 * 「会话记录的模型已失效」时选重试用哪个模型。
 *
 * 优先级：用户明确要求的 pending（自动切换登记）→ 全局默认 → stderr 里报出来的
 * 那个模型（omp 自己认它，见 restoreFailedModel）。
 *
 * pending 与 recorded 相同时**跳过 pending**：那正是本次 restore 失败报出来的
 * 模型，原样再试一次必再失败（omp 的 restore 路径对配置里在、CLI 也认的模型
 * 也抛这个错）。此时优先全局默认，其次才轮到 pending。
 *
 * 纯函数：三个入参都由调用方从 store / options / stderr 取好，逻辑可单测。
 */
export function pickRetryModel(input: {
  pendingModel?: string
  fallback: string
  recorded: string
}): string {
  const pending = input.pendingModel && input.pendingModel !== input.recorded ? input.pendingModel : ''
  return pending || input.fallback || input.recorded
}

/**
 * 启动失败后的回退决策。
 *
 * 三种回退各自独立、各只该触发一次；「能不能触发」看的是**本次打开链**已经用过哪些
 * ——不是 taskId：按 taskId 永久记会让同一会话第二次被打开时不再尝试回退，
 * 模型还原失败就此变成死路（实测：重开 01a162e5 始终 exit 1，而显式 --model
 * 同款立刻就能起）。链内记账则防住无限重启。
 */
export type SessionFallbackKind = 'model' | 'session-model' | 'resume'

/**
 * 这次启动失败该走哪个回退；null 表示没有可用回退（直接报错给用户）。
 *
 * `tried` 是本次打开链已用过的回退。`usableRecorded` 是 stderr 里报出来的那个模型
 * 经目录校验后确实可用（见 restoreFailedModel 的说明：不能只靠正则）。
 */
export function pickSessionFallback(input: {
  reason: OmpExitReasonKind | null
  /** 链内已用过的回退 */
  tried: ReadonlySet<SessionFallbackKind>
  /** 全局默认模型（空 = 没有可回退的默认模型） */
  fallbackModel: string
  /** stderr 里报出来的模型，经目录校验后确实存在 */
  usableRecorded: string
}): SessionFallbackKind | null {
  if (input.reason === 'model-not-found') return input.tried.has('model') ? null : 'model'
  if (input.reason === 'session-model-missing') {
    if (input.tried.has('session-model')) return null
    return input.fallbackModel || input.usableRecorded ? 'session-model' : null
  }
  if (input.reason === 'session-not-found') return input.tried.has('resume') ? null : 'resume'
  return null
}

/** Bun 打在出错位置的源码帧：`<行号> | <源码原文>`。 */
const SOURCE_FRAME = /^\d+\s*\|/

/**
 * 取首个非空行作原因摘要（omp 的报错常带整段堆栈，只留最有用的一行）。
 * 仅供 fallbackExitDetail 在找不到 error 行时兜底。
 */
export function firstLine(text: string): string {
  return text.split('\n').map((line) => line.trim()).find(Boolean) ?? ''
}

/**
 * hook / 扩展用 console.error 打的信息行（如 `[mem0-bridge] recall 注入 4 条`）。
 *
 * omp 的 stdout 是 RPC 协议通道，扩展只能往 stderr 打日志，所以 stderr 里混着
 * 这类**与退出原因无关**的状态行。omp 在 stderr 没有任何错误时也会退出（例如
 * RPC 输出 spool 超过 128MiB 上限后 process.exit(1)），此时把它们当成退出原因
 * 展示，用户看到的是「会话进程已退出（code 1）：[mem0-bridge] recall 注入 4 条」。
 */
const HOOK_LOG_LINE = /^\[[a-z0-9][a-z0-9._-]*\]\s/i
const HOOK_ERROR_MARKER = /\w*(?:error|exception)\b|\b(?:warn|failed|failure|fatal|panic|timeout|refused|denied|econn[a-z]+)\b|rejection|错误|失败|异常|拒绝|超时/i

/**
 * MCP 服务器启动失败只是 omp 的非致命日志（会话照常运行），不是进程退出原因。
 * 实测 omp 19.8.11 因 RPC 输出 spool 溢出 exit(1) 时 stderr 里只有这条 MCP 报错
 * （连同服务器打印的 STARTUP_FAILED 诊断块），把它当退出原因展示会掩盖真正的死因。
 */
const MCP_LOAD_FAILURE_LINE =
  /^(?:MCP tool load failed\b|[\w.-]+-mcp: error \[|(?:Problem|Detected|Fix|More help):|Review the detected error\b|Run the same vault configuration\b)/i

/** 跳过源码帧与 hook 信息行后的首个非空行：回落路径也不能把运行时源码当退出原因。 */
function firstMeaningfulLine(stderr: string): string {
  return (
    stderr
      .split('\n')
      .map((line) => line.trim())
      .find(
        (line) =>
          line &&
          !SOURCE_FRAME.test(line) &&
          !MCP_LOAD_FAILURE_LINE.test(line) &&
          (!HOOK_LOG_LINE.test(line) || HOOK_ERROR_MARKER.test(line)),
      ) ?? ''
  )
}

/**
 * 从 stderr 里取出 omp 真正的错误行。
 *
 * 为什么不能直接取首行：Bun 抛出 Error 时先打印出错位置的源码帧
 * （`34242 | del _make_archive` + 若干行 `34243 | \`;var ...`），真正的
 * `error: Could not restore model ...` 排在**最后**。按首行展示就是把一段
 * 运行时源码当成退出原因。
 *
 * 回落也不回到裸首行：源码帧一律跳过，否则换个 omp 版本把错误行改成不带
 * `error:` 前缀的形态时，用户看到的又是一段 JS。
 *
 * 只剩 hook 信息行时返回空串（调用方回落通用文案）：那些行说不了进程为什么死。
 */
export function errorLine(stderr: string): string {
  const lines = stderr
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => !MCP_LOAD_FAILURE_LINE.test(line))
  const error = lines.find((line) => /^error:\s*\S/.test(line))
  if (error) return error.replace(/^error:\s*/, '')
  return firstMeaningfulLine(stderr)
}

/** 兜底摘要：取真正的错误行（找不到才回落首行），超长截断。 */
export function fallbackExitDetail(stderr: string, limit = 200): string {
  const line = errorLine(stderr)
  if (!line) return ''
  return line.length > limit ? `${line.slice(0, limit)}…` : line
}
