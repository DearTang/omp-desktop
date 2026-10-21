/**
 * 极速模式（omp 的 service tier / priority）支持判定。
 *
 * omp 侧只有「带服务层级家族」的模型才能切换 /fast：openai / anthropic / google 三族；
 * 其余模型（Fireworks 自持 tier 开关、GitHub Copilot 拒绝 service_tier 字段、
 * 各类中继服务非 OpenAI 系模型等）没有可切换的服务层级，开启必然失败
 * （omp 会回 `Fast mode is unavailable for the current model.`）。
 *
 * 本模块对齐 omp 内部 serviceTierFamily(model) 的判定规则，供 UI 在展示极速开关前就近判断。
 */

export type ServiceTierFamily = 'openai' | 'anthropic' | 'google'

/** 判定所需的模型元数据（omp get_available_models / get_state 的 Model 子集） */
export interface FastModeModel {
  id?: string
  provider?: string
  /** 线协议：openai-completions / openai-responses / openai-codex-responses / anthropic-messages … */
  api?: string
  /** 身份归一类（identity.class）：openai / anthropic / gemini */
  identityClass?: string
}

/** OpenAI 系线协议 */
const OPENAI_APIS = new Set(['openai-completions', 'openai-responses', 'openai-codex-responses'])

/** 不能按「OpenAI 兼容中继」推断的供应商：Fireworks 有独立 tier 开关，Copilot 拒绝 service_tier */
const OPENAI_TIER_EXCLUDED = new Set(['fireworks', 'github-copilot'])

function text(value: string | undefined): string {
  return (value ?? '').trim().toLowerCase()
}

/** `provider/modelId` 选择器写法：前缀即供应商线索 */
function selectorProvider(id: string): string {
  const slash = id.indexOf('/')
  return slash > 0 ? id.slice(0, slash) : ''
}

/**
 * `provider/vendor/modelId` 选择器的第二段：OpenRouter 这类聚合网关把身份
 * 命名空间放在供应商之后（`openrouter/anthropic/claude-…`），目录未命中时
 * 只能从这里取，对齐 omp 对 model.id 命名空间的判定。
 */
function selectorNamespace(id: string): string {
  const parts = id.split('/')
  return parts.length > 2 ? parts[1] : ''
}

/** 聚合网关（OpenRouter 等）按 id 命名空间归类：anthropic/… · google/… · openai/… */
function selectorIdentity(prefix: string, namespace = ''): string {
  const key = namespace || prefix
  if (key === 'anthropic') return 'anthropic'
  if (key === 'google' || key === 'gemini') return 'google'
  if (key === 'openai') return 'openai'
  return ''
}

/** 模型所属的服务层级家族；undefined = 该模型没有可切换的服务层级 */
export function serviceTierFamily(model: FastModeModel | undefined): ServiceTierFamily | undefined {
  if (!model) return undefined
  const id = text(model.id)
  const prefix = selectorProvider(id)
  const provider = text(model.provider) || prefix
  const api = text(model.api)
  const identity = text(model.identityClass) || selectorIdentity(prefix, selectorNamespace(id))

  if (provider === 'openrouter') {
    if (identity === 'anthropic') return 'anthropic'
    if (identity === 'gemini' || identity === 'google') return 'google'
    if (identity === 'openai') return 'openai'
    return undefined
  }
  if (provider === 'openai' || provider === 'openai-codex') return 'openai'
  if (provider === 'anthropic') return 'anthropic'
  // Bedrock / Vertex 上的 Claude 也归 anthropic 家族（这些供应商要按线协议区分）
  if (api === 'anthropic-messages') return 'anthropic'
  if (provider === 'google' || provider === 'google-vertex') return 'google'
  // OpenAI 兼容中继：仅当确认服务的是 OpenAI 系模型才算（identity 未知时保守判为不支持）
  if (!OPENAI_TIER_EXCLUDED.has(provider) && OPENAI_APIS.has(api) && identity === 'openai') return 'openai'
  return undefined
}

/** 当前模型能否切换极速模式；未知一律按「不支持」处理（宁可不展示，也别让用户开了才报错） */
export function supportsFastMode(model: FastModeModel | undefined): boolean {
  return serviceTierFamily(model) !== undefined
}
