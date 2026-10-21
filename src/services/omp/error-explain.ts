/**
 * 已知失败原因 → 用户可读的中文提示（会话流系统行 + 弹窗共用）。
 *
 * 存在的理由：omp 回报的报文是英文原文，像
 * `No endpoints found that support image input` 这类报文**用户无从判断该做什么**
 * ——它既没说是谁的问题（模型？压缩？请求？），也没给出下一步。这里按稳定特征
 * 归类成一句可执行的话，未命中的原样透传（不猜、不改写未知错误）。
 */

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
 * 失败报文 → 可读提示。
 *
 * 顺序有讲究：先判「能力不支持」（图片那条在 OpenRouter 上会同时命中 404，
 * 但真正可行动的结论是「换个支持图像的模型」），再判配额/限流，最后才是通用错误码。
 * 识别不了返回 null，调用方透传原文。
 */
export function explainError(detail: string, status: number): ErrorHint | null {
  const text = detail.trim()
  if (!text) return null

  if (IMAGE_INPUT_RE.test(text)) {
    // 引擎把超长历史压成图片塞回上下文，纯文本模型读不了 —— 换模型才能解开，
    // 重试没有意义（同上下文 + 同模型 = 必然再失败）。
    return { key: 'omp.errImageInputUnsupported', params: { code: String(status || 404) } }
  }
  if (QUOTA_RE.test(text)) return { key: 'omp.errQuotaExhausted', params: {} }
  if (RATE_LIMIT_RE.test(text)) return { key: 'omp.errRateLimited', params: {} }
  if (CREDENTIAL_RE.test(text)) return { key: 'omp.errCredential', params: {} }
  if (CONTEXT_RE.test(text)) return { key: 'omp.errContextOverflow', params: {} }
  if (OVERLOADED_RE.test(text) || status >= 500) return { key: 'omp.errServiceUnavailable', params: {} }
  return null
}