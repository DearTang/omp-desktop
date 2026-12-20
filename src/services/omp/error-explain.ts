/**
 * 已知失败原因 → 用户可读的中文提示（会话流系统行 + 弹窗共用）。
 *
 * 存在的理由：omp 回报的报文是英文原文，像
 * `No endpoints found that support image input` 这类报文**用户无从判断该做什么**
 * ——它既没说是谁的问题（模型？压缩？请求？），也没给出下一步。这里按稳定特征
 * 归类成一句可执行的话，未命中的原样透传（不猜、不改写未知错误）。
 */

import { logWarn } from '../logger'

/** 归类结果：`key` 为 i18n 词条，`params` 供 {…} 插值，null 表示未识别 */
interface ErrorHint {
  key: string
  params: Record<string, string>
}

const RATE_LIMIT_RE = /rate limit|too many requests|\b429\b/i
const IMAGE_INPUT_RE = /no endpoints? (?:found )?that supports? image input|(?:does not|doesn't|cannot|can't) support image|image input (?:is )?not supported|no image input/i
const OVERLOADED_RE = /overloaded|server error|service unavailable|\b5\d\d\b/i
const CONTEXT_RE = /context (?:length|window).*(?:exceed|too long|limit)|maximum context/i
const QUOTA_RE = /quota|usage limit|billing|insufficient credit/i
const CREDENTIAL_RE = /credential|unauthoriz|invalid api key|forbidden|\b401\b|\b403\b/i

/**
 * 上游拒绝 `max_tokens` 的报文，捕获合法区间的上界。
 *
 * 实测形态（智谱 Anthropic 端点 / 第三方中转同款）：
 * `Invalid max_tokens value, the valid range of max_tokens is [1, 393216]`。
 * 这个上界**由上游对该模型声明**，客户端配置里拿不到，只能从报文里读。
 */
const MAX_TOKENS_RANGE_RE = /invalid\s+max_?tokens?\s+value[^[]*\[\s*(\d+)\s*,\s*(\d+)\s*\]/i

/**
 * 解析「max_tokens 超出上游合法区间」的报错，返回其上界。
 *
 * 单独导出（而不是只塞进 {@link explainError}）：自动修复要用这个数字去改写
 * 模型配置，只有拿到了才会动手 —— 猜不出来就不改，避免把用户的配置改坏。
 */
export function parseMaxTokensCeiling(detail: string): number | null {
  const match = MAX_TOKENS_RANGE_RE.exec(detail)
  if (!match) return null
  const ceiling = Number(match[2])
  return Number.isFinite(ceiling) && ceiling > 0 ? Math.trunc(ceiling) : null
}

/**
 * 传输层失败（连接被拒 / 重置 / 超时 / DNS）的报文特征。
 *
 * 为什么单独导出：这类失败没有 HTTP 状态码（`extractErrorStatus` 返回 0），
 * 按状态码匹配的重试清单永远命中不了；自动降级需要它来判定「换模型是解」。
 * 只认明确的传输层措辞，不含裸 `timeout` —— 上游慢响应也带这个词，误判会白切模型。
 */
const NETWORK_FAILURE_RE =
  /ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EPIPE|connection refused|connection reset|socket hang up|fetch failed|Couldn't connect to|connect(?:ion)? timed out|connect timeout|getaddrinfo|network request failed/i

export function isNetworkFailure(detail: string): boolean {
  const text = detail.trim()
  return text ? NETWORK_FAILURE_RE.test(text) : false
}

/** 网关以流内纯文本返回、没有 HTTP 状态码的临时上游故障（实测 magpie/minimax-m4）。 */
const UPSTREAM_SERVICE_FAILURE_RE = /upstream model service is abnormal or unreachable/i

/** 无状态码错误里确定值得重试的临时网关故障；普通连接失败仍只走降级。 */
export function isTransientFailure(detail: string): boolean {
  const text = detail.trim()
  return text ? UPSTREAM_SERVICE_FAILURE_RE.test(text) : false
}

/**
 * 失败报文 → 可读提示。
 *
 * 顺序有讲究：先判「能力不支持」（图片那条在 OpenRouter 上会同时命中 404，
 * 但真正可行动的结论是「换个支持图像的模型」），再判配额/限流，最后才是通用错误码。
 * 识别不了返回 null，调用方透传原文。
 */
export function explainError(detail: string, status: number): ErrorHint | null {
  const text = detail.trim()
  if (!text) return null

  // max_tokens 越界要排在其它判定之前：它会同时命中「credential」这类宽泛规则
  // （报文里带 invalid），但可行动的结论是「这个模型的输出上限配大了」。
  const ceiling = parseMaxTokensCeiling(text)
  if (ceiling !== null) {
    return { key: 'omp.errMaxTokensOutOfRange', params: { limit: ceiling.toLocaleString('en-US') } }
  }
  if (IMAGE_INPUT_RE.test(text)) {
    // 引擎把超长历史压成图片塞回上下文，纯文本模型读不了 —— 换模型才能解开，
    // 重试没有意义（同上下文 + 同模型 = 必然再失败）。
    return { key: 'omp.errImageInputUnsupported', params: { code: String(status || 404) } }
  }
  if (QUOTA_RE.test(text)) return { key: 'omp.errQuotaExhausted', params: {} }
  if (RATE_LIMIT_RE.test(text)) return { key: 'omp.errRateLimited', params: {} }
  if (CREDENTIAL_RE.test(text)) return { key: 'omp.errCredential', params: {} }
  if (CONTEXT_RE.test(text)) return { key: 'omp.errContextOverflow', params: {} }
  if (OVERLOADED_RE.test(text) || UPSTREAM_SERVICE_FAILURE_RE.test(text) || status >= 500) {
    return { key: 'omp.errServiceUnavailable', params: {} }
  }
  // 未命中任何已知句式：上游（provider / 中转）换报文措辞时这里会静默透传，
  // 记一条样本供下次补规则（不猜、不改写未知错误）。warn 档：默认落盘，
  // 用户回传日志即可定位，无需先指导其开 Debug。
  logWarn('error-explain', '失败报文未命中已知句式', { status, text: text.slice(0, 200) })
  return null
}