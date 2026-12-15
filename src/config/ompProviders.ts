/**
 * 供应商预设（「快捷导入」用，参考 cc-switch 的模型管理界面）。
 *
 * 每个预设提供四类信息：
 * 1. 供应商身份：`id`（models.yml 的键，也是模型选择器前缀，如 `deepseek/deepseek-chat`）、显示名；
 * 2. 连接配置：`baseUrl` / 线协议 `api` / 是否注入 Bearer；
 * 3. 密钥申请入口 `consoleUrl`（导入后照着去建 key）；
 * 4. 预置模型 `models`：**只是起点**，导入后可直接编辑；更推荐点「拉取模型」从
 *    供应商的 `GET {baseUrl}/models` 真实读回清单（模型名变动频繁，预设难免滞后）。
 *
 * 维护约定：新增供应商只加一条；`id` 一经发布不要改（用户配置里已经用它做前缀）。
 */
import type { OmpCustomModel, OmpCustomProvider } from '@/api/omp/types'

/**
 * 模型级 `api` 可选值 = 模型管理里的「输出类型」下拉。
 *
 * provider 级 `api` 只能是对话协议（omp schema 枚举），生图 / 语音 / 向量 / 重排
 * 只能逐模型覆盖：omp 按这个值把目录条目标成 image / tts / stt / embedding / rerank。
 * 空串 = 跟随供应商（对话模型）。
 *
 * 不含视频：omp 19.0.1 有 `openrouter-video` 协议但没有 generate_video 工具，
 * 桌面端也没有视频结果渲染，加进下拉只会产出一个永远用不上的条目。
 */
export const OMP_MODEL_OUTPUT_APIS = [
  '',
  'openai-images',
  'openrouter-images',
  'openai-speech',
  'openai-transcriptions',
  'openai-embeddings',
  'openrouter-rerank',
] as const

/** 非对话模型级协议：这些模型不能进会话模型选择器 */
const NON_CHAT_MODEL_APIS: ReadonlySet<string> = new Set(OMP_MODEL_OUTPUT_APIS.filter(Boolean))

/**
 * 该模型级协议是否仍属对话模型。
 *
 * 会话选择器只认对话模型：生图 / 语音模型混进选择器后会被当成对话模型发请求，
 * 上游直接 400。目录快照按 `kind` 过滤，声明清单（models.yml）没有 kind，只能按
 * 模型级 `api` 判定——两条通道口径必须一致。
 */
export function isChatModelApi(api?: string | null): boolean {
  const value = api?.trim()
  return !value || !NON_CHAT_MODEL_APIS.has(value)
}

/** 预置模型的简写形态（缺失字段按默认值补齐） */
export interface OmpPresetModel {
  id: string
  /** 别名（缺省 = id） */
  alias?: string
  name?: string
  /** 上下文窗口（token）；未知留空 */
  contextWindow?: number
  /** 最大输出（token）；未知留空 */
  maxTokens?: number
  reasoning?: boolean
  /** 支持图片输入 */
  image?: boolean
}

export interface OmpProviderPreset {
  id: string
  /** 别名（缺省 = id；为空时导入自动填 id） */
  alias?: string
  /** 品牌名（专有名词，不翻译） */
  name: string
  baseUrl: string
  /** 线协议（须在 OMP_WIRE_APIS 内） */
  api: string
  /** apiKey 以 Authorization: Bearer 注入（OpenAI 兼容端点显式声明更稳） */
  authHeader: boolean
  /** 控制台 / 密钥申请地址 */
  consoleUrl: string
  /** 部署区域：国内直连 / 国际 / 本地部署（列表上做筛选与徽标） */
  region: 'cn' | 'global' | 'local'
  /** 免 API Key（本地部署等） */
  keyless?: boolean
  /** 补充说明的 i18n key（可选）。字面量联合防拼错——拼错的键 typecheck 直接红 */
  noteKey?:
    | 'omp.presetNotePull'
    | 'omp.presetNoteLocal'
    | 'omp.presetNoteGateway'
    | 'omp.presetNoteZcodePlan'
    | 'omp.presetNoteMinimaxCode'
  models: OmpPresetModel[]
}

export const OMP_PROVIDER_PRESETS: OmpProviderPreset[] = [
  {
    id: 'zhipu',
    name: '智谱 GLM',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    api: 'openai-completions',
    authHeader: true,
    consoleUrl: 'https://open.bigmodel.cn/usercenter/apikeys',
    region: 'cn',
    models: [
      { id: 'glm-4.6', name: 'GLM-4.6', contextWindow: 200_000, maxTokens: 98_304, reasoning: true },
      { id: 'glm-4.5', name: 'GLM-4.5', contextWindow: 131_072, maxTokens: 98_304, reasoning: true },
      { id: 'glm-4.5-air', name: 'GLM-4.5 Air', contextWindow: 131_072, maxTokens: 98_304, reasoning: true },
    ],
  },
  {
    /**
     * ZCode 套餐通道（Coding Plan / 体验套餐）。
     *
     * 走 zcode.z.ai 自家网关的 ultra 路径——这是 ZCode 客户端实际调用的通道，
     * 额度记在套餐平面（含 0.67 系数活动），实测只需 x-api-key 即可调用。
     * 填的是 Coding Plan 的 API Key（形如 `{id}.{secret}` 两段式）。
     */
    id: 'zcode-plan',
    name: 'ZCode 套餐通道（GLM）',
    baseUrl: 'https://zcode.z.ai/api/v1/ultra/anthropic',
    api: 'anthropic-messages',
    authHeader: false,
    consoleUrl: 'https://zcode.z.ai',
    region: 'cn',
    noteKey: 'omp.presetNoteZcodePlan',
    models: [
      { id: 'glm-5.3', name: 'GLM-5.3', contextWindow: 1_310_720, maxTokens: 131_072, reasoning: true },
      { id: 'glm-5.3-flash', name: 'GLM-5.3 Flash', contextWindow: 1_310_720, maxTokens: 131_072, reasoning: true },
    ],
  },
  {
    /**
     * MiniMax Code 通道（模拟客户端调用）。
     *
     * 保存时 baseUrl 会被改写成本地转发器地址（`/{id}/minimax-code`），鉴权由
     * 转发器取用应用内自建 OAuth 登录态（见 `minimax_code_auth`）——这里不放任何 Key。
     * 模型清单与客户端默认档一致；额度记在该账号下。
     */
    id: 'minimax-code-proxy',
    name: 'MiniMax Code（自建登录通道）',
    baseUrl: 'https://agent.minimax.cn/mavis/api/v1/llm',
    api: 'anthropic-messages',
    authHeader: false,
    consoleUrl: 'https://platform.minimaxi.com',
    region: 'cn',
    keyless: true,
    noteKey: 'omp.presetNoteMinimaxCode',
    models: [
      { id: 'MiniMax-M3', name: 'MiniMax M3', contextWindow: 1_000_000, maxTokens: 128_000, reasoning: true, image: true },
      { id: 'MiniMax-M2.7', name: 'MiniMax M2.7', contextWindow: 204_800, maxTokens: 131_072, reasoning: true },
      { id: 'MiniMax-M2.7-highspeed', name: 'MiniMax M2.7 Highspeed', contextWindow: 204_800, maxTokens: 131_072, reasoning: true },
    ],
  },
  {
    id: 'deepseek',
    name: 'DeepSeek',
    baseUrl: 'https://api.deepseek.com/v1',
    api: 'openai-completions',
    authHeader: true,
    consoleUrl: 'https://platform.deepseek.com/api_keys',
    region: 'cn',
    models: [
      { id: 'deepseek-chat', name: 'DeepSeek Chat', contextWindow: 128_000, maxTokens: 8_192 },
      { id: 'deepseek-reasoner', name: 'DeepSeek Reasoner', contextWindow: 128_000, maxTokens: 65_536, reasoning: true },
    ],
  },
  {
    id: 'moonshot',
    name: 'Kimi（月之暗面）',
    baseUrl: 'https://api.moonshot.cn/v1',
    api: 'openai-completions',
    authHeader: true,
    consoleUrl: 'https://platform.moonshot.cn/console/api-keys',
    region: 'cn',
    models: [
      { id: 'kimi-k2-turbo-preview', name: 'Kimi K2 Turbo', contextWindow: 262_144, maxTokens: 32_768 },
      { id: 'moonshot-v1-128k', name: 'Moonshot v1 128k', contextWindow: 131_072, maxTokens: 8_192 },
    ],
  },
  {
    id: 'dashscope',
    name: '阿里云百炼（通义千问）',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    api: 'openai-completions',
    authHeader: true,
    consoleUrl: 'https://bailian.console.aliyun.com/?apiKey=1',
    region: 'cn',
    models: [
      { id: 'qwen3-coder-plus', name: 'Qwen3 Coder Plus', contextWindow: 1_000_000, maxTokens: 65_536 },
      { id: 'qwen-max', name: 'Qwen Max', contextWindow: 131_072, maxTokens: 32_768 },
    ],
  },
  {
    id: 'siliconflow',
    name: '硅基流动 SiliconFlow',
    baseUrl: 'https://api.siliconflow.cn/v1',
    api: 'openai-completions',
    authHeader: true,
    consoleUrl: 'https://cloud.siliconflow.cn/account/ak',
    region: 'cn',
    noteKey: 'omp.presetNotePull',
    models: [],
  },
  {
    id: 'openrouter',
    name: 'OpenRouter',
    baseUrl: 'https://openrouter.ai/api/v1',
    api: 'openai-completions',
    authHeader: true,
    consoleUrl: 'https://openrouter.ai/keys',
    region: 'global',
    noteKey: 'omp.presetNotePull',
    models: [],
  },
  {
    id: 'anthropic',
    name: 'Anthropic Claude',
    baseUrl: 'https://api.anthropic.com/v1',
    api: 'anthropic-messages',
    authHeader: false,
    consoleUrl: 'https://console.anthropic.com/settings/keys',
    region: 'global',
    models: [
      { id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6', contextWindow: 200_000, maxTokens: 64_000, reasoning: true, image: true },
      { id: 'claude-haiku-4-5', name: 'Claude Haiku 4.5', contextWindow: 200_000, maxTokens: 64_000, reasoning: true, image: true },
    ],
  },
  {
    id: 'openai',
    name: 'OpenAI',
    baseUrl: 'https://api.openai.com/v1',
    api: 'openai-completions',
    authHeader: true,
    consoleUrl: 'https://platform.openai.com/api-keys',
    region: 'global',
    models: [
      { id: 'gpt-5', name: 'GPT-5', contextWindow: 400_000, maxTokens: 128_000, reasoning: true, image: true },
      { id: 'gpt-5-mini', name: 'GPT-5 mini', contextWindow: 400_000, maxTokens: 128_000, reasoning: true, image: true },
    ],
  },
  {
    id: 'gemini',
    name: 'Google Gemini',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    api: 'openai-completions',
    authHeader: true,
    consoleUrl: 'https://aistudio.google.com/app/apikey',
    region: 'global',
    noteKey: 'omp.presetNotePull',
    models: [],
  },
  {
    id: 'xai',
    name: 'xAI Grok',
    baseUrl: 'https://api.x.ai/v1',
    api: 'openai-completions',
    authHeader: true,
    consoleUrl: 'https://console.x.ai/',
    region: 'global',
    noteKey: 'omp.presetNotePull',
    models: [],
  },
  {
    id: 'groq',
    name: 'Groq',
    baseUrl: 'https://api.groq.com/openai/v1',
    api: 'openai-completions',
    authHeader: true,
    consoleUrl: 'https://console.groq.com/keys',
    region: 'global',
    noteKey: 'omp.presetNotePull',
    models: [],
  },
  {
    id: 'ollama',
    name: 'Ollama（本地）',
    baseUrl: 'http://localhost:11434/v1',
    api: 'openai-completions',
    authHeader: false,
    consoleUrl: 'https://ollama.com/download',
    region: 'local',
    keyless: true,
    noteKey: 'omp.presetNoteLocal',
    models: [],
  },
  {
    id: 'local',
    name: 'OpenAI 兼容网关（自建）',
    baseUrl: 'http://localhost:8000/v1',
    api: 'openai-completions',
    authHeader: true,
    consoleUrl: '',
    region: 'local',
    noteKey: 'omp.presetNoteGateway',
    models: [],
  },
]

/** 模型上下文窗口缺省值：拿不到真实窗口时按 200k 计（自动压缩判定/占比展示都要用） */
export const DEFAULT_CONTEXT_WINDOW = 200_000

/**
 * 输出上限相对上下文窗口的收敛系数。
 *
 * 上游只接受「不超过自己的输出上限」的 `max_tokens`，超了直接 400（实测报错形如
 * `Invalid max_tokens value, the valid range of max_tokens is [1, 393216]`）。
 * 而 `max_tokens` 不可能超过模型的上下文窗口 —— 一个模型再怎么声明，单次输出
 * 也塞不进比总窗口更多的 token。所以把「上下文窗口的 1/3」当参考上界：真实的
 * 输出上限（64k / 128k / 131072）都在这个比例之内，而把上下文窗口本身误填进
 * 输出上限的错误值（如 1048576）会被这条拦住。
 */
const OUTPUT_TO_CONTEXT_RATIO = 3

/**
 * 把输出上限收敛进「不会触发上游 400」的区间，返回收敛后的值。
 *
 * 三条规则，按顺序取最小值：
 * 1. 不小于 0（负值无意义，0 = 交给 omp 用目录缺省）；
 * 2. 不超过上下文窗口的 1/3（见 {@link OUTPUT_TO_CONTEXT_RATIO}）；
 * 3. 不超过 `ceiling`（OpenRouter 目录声明的输出上限，拿不到就不限）。
 *
 * **不静默改用户已保存的值**：此函数只用于「元数据回填」与「编辑框校验」，
 * 用户在 models.yml 里手写的值原样保留——他要真想试一个越界值，我们不该替他决定。
 */
export function clampOutputTokens(value: number, contextWindow: number, ceiling?: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0
  const byContext = contextWindow > 0 ? Math.floor(contextWindow / OUTPUT_TO_CONTEXT_RATIO) : Number.POSITIVE_INFINITY
  const limit = Math.min(byContext, ceiling && ceiling > 0 ? ceiling : Number.POSITIVE_INFINITY)
  return Math.min(Math.floor(value), Number.isFinite(limit) ? limit : Math.floor(value))
}

/** 输出上限是否越界（供编辑框告警；0 = 未设置，不算越界） */
export function outputTokensOutOfRange(value: number, contextWindow: number, ceiling?: number): boolean {
  if (!Number.isFinite(value) || value <= 0) return false
  return value > clampOutputTokens(value, contextWindow, ceiling)
}

/** 预设模型 → models.yml 的模型条目（缺省值：文本输入、支持工具调用、窗口缺省 200k） */
export function presetModelToCustom(model: OmpPresetModel): OmpCustomModel {
  return {
    id: model.id,
    alias: model.alias?.trim() || model.id,
    name: model.name?.trim() || model.id,
    contextWindow: model.contextWindow && model.contextWindow > 0 ? model.contextWindow : DEFAULT_CONTEXT_WINDOW,
    maxTokens: model.maxTokens ?? 0,
    reasoning: model.reasoning ?? false,
    input: model.image ? ['text', 'image'] : ['text'],
    supportsTools: true,
  }
}

/** 预设 → 供应商草稿 */
export function presetToProvider(preset: OmpProviderPreset): OmpCustomProvider {
  return {
    id: preset.id,
    alias: preset.alias?.trim() || preset.id,
    baseUrl: preset.baseUrl,
    apiKey: '',
    api: preset.api,
    authHeader: preset.authHeader,
    models: preset.models.map(presetModelToCustom),
  }
}

/**
 * 把预设模型合并进既有供应商：只补缺失的模型 id，已有条目一律不动
 * （用户改过的上下文长度 / 能力标记不能被预设覆盖），返回新增条数。
 */
export function mergePresetModels(provider: OmpCustomProvider, preset: OmpProviderPreset): number {
  const existing = new Set(provider.models.map((model) => model.id))
  let added = 0
  for (const model of preset.models) {
    if (existing.has(model.id)) continue
    provider.models.push(presetModelToCustom(model))
    added += 1
  }
  return added
}

/** 拉取到的模型 id（来自 GET {baseUrl}/models）合并进供应商，返回新增条数 */
export function mergeModelIds(provider: OmpCustomProvider, ids: string[]): number {
  const existing = new Set(provider.models.map((model) => model.id))
  let added = 0
  for (const id of ids) {
    const trimmed = id.trim()
    if (!trimmed || existing.has(trimmed)) continue
    provider.models.push(presetModelToCustom({ id: trimmed }))
    existing.add(trimmed)
    added += 1
  }
  return added
}

/**
 * 按 models.yml 的声明清单收紧模型选择器候选。
 *
 * omp 合并语义（《覆盖内置 Provider》）：同名 provider 带 `models` 时是
 * 「同名 id 替换、其余内置模型保留」。于是模型管理里只配 2 个智谱模型，
 * 选择器却列出目录追加的十几个——用户没要的那些。这里对**声明了 models
 * 的自定义 provider** 只保留声明的 id；未自定义 / models 为空（纯 baseUrl
 * 覆盖或 discovery 型）的 provider 不过滤，内置与订阅供应商照旧全量。
 */
export function filterDeclaredModels<T extends { provider?: string; id: string }>(
  models: T[],
  providers: ReadonlyArray<{ id: string; models: ReadonlyArray<{ id: string }> }>,
): T[] {
  const declared = new Map<string, Set<string>>()
  for (const provider of providers) {
    if (provider.models.length === 0) continue
    declared.set(provider.id, new Set(provider.models.map((model) => model.id)))
  }
  if (declared.size === 0) return models
  return models.filter(
    (model) => !model.provider || (declared.get(model.provider)?.has(model.id) ?? true),
  )
}

/**
 * 把声明清单里已有、但 omp 会话清单还没上报的模型并进去（增量的补齐，不重排）。
 *
 * 背景（2026-10-15 实测）：模型管理保存供应商只改 models.yml，而**在跑的 omp 会话
 * 不会重读该文件**——`get_available_models` 只等后台发现任务、从不触发电机目录重载
 * （registry 的 `refreshIfStale` 在 RPC 路径无人调用，探针实证落盘后清单原样返回）。
 * 于是「模型管理里新增的模型，会话选择器里没有，重启应用才出现」。
 *
 * 修法：声明清单本来就是过滤真源，把「声明了但 omp 没报」的模型以最小信息（id +
 * provider，名字用别名）并到清单末尾；等 omp 重启后它的上报自然覆盖这些占位
 * （届时同 selector 的条目带完整元数据，并集不重复）。只补声明了 models 的自定义
 * provider——与 filterDeclaredModels 的作用域一致。
 */
export function mergeDeclaredMissing<T extends { provider?: string; id: string }>(
  models: T[],
  providers: ReadonlyArray<{
    id: string
    alias?: string
    models: ReadonlyArray<{ id: string; alias?: string; name?: string; api?: string | null }>
  }>,
  /** 缺失模型的构造器：调用方按自己的条目形状补齐其余字段（如 OmpModelInfo 的能力字段） */
  create: (seed: { id: string; provider: string; name: string }) => T,
): T[] {
  const reported = new Set(models.map((model) => `${model.provider ?? ''}/${model.id}`))
  const missing: T[] = []
  for (const provider of providers) {
    for (const model of provider.models) {
      const id = model.id.trim()
      if (!id) continue
      // 非对话模型（生图 / 语音 / 向量）不进选择器：补进来就成了「能选、但一发就 400」的项
      if (!isChatModelApi(model.api)) continue
      const selector = `${provider.id}/${id}`
      if (reported.has(selector)) continue
      missing.push(create({ id, provider: provider.id, name: model.alias?.trim() || model.name?.trim() || id }))
    }
  }
  return missing.length > 0 ? [...models, ...missing] : models
}

/**
 * 去掉被禁用供应商名下的模型。
 *
 * provider 缺失的条目无法判定归属，一律保留——与 filterDeclaredModels 同款保守口径：
 * 宁可多列一个也不要把能用的模型藏掉。
 */
export function filterDisabledModels<T extends { provider?: string }>(
  models: T[],
  disabled: ReadonlyArray<string>,
): T[] {
  const off = new Set(disabled.map((id) => id.trim()).filter(Boolean))
  if (off.size === 0) return models
  return models.filter((model) => !model.provider || !off.has(model.provider))
}

/**
 * 去掉属于被禁用供应商的 `provider/id` 选择器。
 *
 * 只认带斜杠的完整选择器：裸 id（ompid 与 provider 同名）无从判断归属，保留。
 */
export function filterDisabledSelectors(
  selectors: string[],
  disabled: ReadonlyArray<string>,
): string[] {
  const off = new Set(disabled.map((id) => id.trim()).filter(Boolean))
  if (off.size === 0) return selectors
  return selectors.filter((selector) => {
    const slash = selector.indexOf('/')
    return slash <= 0 || !off.has(selector.slice(0, slash))
  })
}

/* ---------- 引用可用性判据（两层） ----------
 * 「下拉里列什么」由上面的 filter* 管；「真正下发什么」由这里的判据管。
 * 两层失效来源不同，判据必须分开：
 * - 层 1 `provider-disabled`：供应商被模型管理里的电源开关关掉（localStorage）；
 * - 层 2 `model-missing`：选择器在 omp 目录里查不到（删了模型 / 改名 / 供应商整个没了）。
 * 层 2 依赖目录快照，**快照为空时一律跳过**——冷启动尚未拉目录时判「不存在」会把
 * 所有引用误判成失效（与 usableRecordedModel 同款保守口径）。
 */

/** 选择器可用性：ok = 可用；其余两种即失效原因 */
export type SelectorState = 'ok' | 'provider-disabled' | 'model-missing'

/** `provider/id[:level]` 的供应商段；裸 id 返回空串（无从判断归属） */
export function selectorProvider(selector: string): string {
  const trimmed = selector.trim()
  const slash = trimmed.indexOf('/')
  return slash > 0 ? trimmed.slice(0, slash) : ''
}

/** 选择器所属供应商是否在禁用名单里（裸 id / 空串放行，与 filterDisabledSelectors 同口径） */
export function isSelectorProviderDisabled(
  selector: string,
  disabled: ReadonlyArray<string>,
): boolean {
  const provider = selectorProvider(selector)
  if (!provider) return false
  return disabled.some((id) => id.trim() === provider)
}

/** 带思考档位后缀时，目录里可能只登记了裸 id（`:high` 是否属于 id 因供应商而异，两种都认） */
function matchesKnownSelector(selector: string, known: ReadonlyArray<string>): boolean {
  const lower = selector.toLowerCase()
  if (known.some((item) => item.toLowerCase() === lower)) return true
  const colon = lower.lastIndexOf(':')
  if (colon <= lower.indexOf('/')) return false
  const bare = lower.slice(0, colon)
  return known.some((item) => item.toLowerCase() === bare)
}

export interface SelectorStateInput {
  /** 被禁用的供应商 id（settings.disabledProviders） */
  disabled: ReadonlyArray<string>
  /** 可用模型选择器（settings.modelCatalog[].selector）；空 = 目录未加载，跳过缺失判定 */
  knownSelectors: ReadonlyArray<string>
}

/**
 * 判定一个模型选择器现在还能不能用。
 *
 * 裸 id（无 provider 段）返回 ok：归属不明时保守放行，与 filterDisabled* 同口径。
 */
export function selectorState(selector: string, input: SelectorStateInput): SelectorState {
  const trimmed = selector.trim()
  if (!trimmed) return 'ok'
  const provider = selectorProvider(trimmed)
  if (!provider) return 'ok'
  if (isSelectorProviderDisabled(trimmed, input.disabled)) return 'provider-disabled'
  const known = input.knownSelectors.filter((item) => item.trim())
  if (known.length === 0) return 'ok'
  return matchesKnownSelector(trimmed, known) ? 'ok' : 'model-missing'
}

export interface ProviderUsableInput {
  /** 被禁用的供应商 id */
  disabled: ReadonlyArray<string>
  /** 当前真实存在的供应商 id（自定义清单 ∪ 目录快照）；空 = 清单未加载，跳过「不存在」判定 */
  liveProviders: ReadonlyArray<string>
}

/**
 * 供应商层面的可用性（配额球 / 面板 / 托盘用它筛源）。
 *
 * 与 selectorState 的差别：这里只问「这家还能不能用」，不关心具体模型。
 * 配额按供应商记账，模型被删不影响这家还剩多少额度。
 */
export function isProviderUsable(providerId: string, input: ProviderUsableInput): boolean {
  const id = providerId.trim()
  if (!id) return false
  if (input.disabled.some((item) => item.trim() === id)) return false
  const live = input.liveProviders.filter((item) => item.trim())
  if (live.length === 0) return true
  return live.includes(id)
}

/** 判定供应商是否存在所需的两个清单（结构化入参：只依赖用到的那两个字段） */
export interface ProviderSources {
  providers: ReadonlyArray<{ id?: string }>
  modelCatalog: ReadonlyArray<{ provider?: string }>
  /** models.yml 清单是否已加载（false = 未加载，跳过「不存在」判定）；缺省按已加载处理 */
  providersLoaded?: boolean
  /** 目录快照是否已加载；缺省按 modelCatalog 非空判断 */
  modelCatalogLoaded?: boolean
}

/**
 * 当前真实存在的供应商 id（自定义清单 ∪ 目录快照）。
 * 任一清单未加载时返回空数组：部分加载状态下「不在清单里」不等于「已删除」，
 * 不能据此隐藏配额源或误报失效引用（只判禁用）。
 */
export function liveProviderIds(sources: ProviderSources): string[] {
  if (sources.providersLoaded === false) return []
  const catalogReady = sources.modelCatalogLoaded ?? sources.modelCatalog.length > 0
  if (!catalogReady) return []
  const ids = new Set<string>()
  for (const provider of sources.providers) {
    const id = provider.id?.trim()
    if (id) ids.add(id)
  }
  for (const row of sources.modelCatalog) {
    const id = row.provider?.trim()
    if (id) ids.add(id)
  }
  return [...ids]
}

/* ---------- 智谱 Coding Plan 的「调用通道」三态 ----------
 * 智谱系端点有三种调法：标准 Coding Plan 模型端点（openai-completions）、同 host
 * 的 Anthropic 兼容端点（ZCode 桌面版 2026-10-03 取证的同款形态，思考参数
 * effort=max vs budget_tokens）、ZCode 网关套餐通道（ultra 路径，额度记在套餐平面）。
 * 这里提供纯函数：识别当前通道 + 三个方向的完整切换，UI（ModelsPanel）只调它们，
 * 规则不散进组件。
 */

/** Coding Plan 的模型调用端点路径（国内 bigmodel / 国际 z.ai 同构） */
const CODING_PLAN_MODEL_PATH = '/api/coding/paas/v4'
/** 对应的 Anthropic 兼容端点（同 host 换路径） */
const ANTHROPIC_ENDPOINT_PATH = '/api/anthropic'
/**
 * ZCode 自家网关的 ultra 通道——**本地转发器不可用时的直连 fallback**。
 *
 * 「按 ZCode 模式调用」的主路线是本地转发器（Rust `zcode_proxy`）：直连智谱
 * 官方客户端同款端点 `open.bigmodel.cn/api/anthropic` 并附 Client Request
 * Signing V4（Ed25519 + PoW，`zcode_signing`）——这是限时 150% 配额活动
 * （额度按 0.67 系数折算，官方 `codingPlanBillingDiscount` 文案）判定
 * 「在 ZCode 中调用」的凭据。转发器起不来时才回落到这里：ultra 路径
 * 只需 `x-api-key` + `content-type` + `anthropic-version` 即可 200（实测
 * 2026-10-04，不需验证码也不需签名），额度记在套餐平面但按标准系数扣减。
 */
const ZCODE_ULTRA_ENDPOINT_PATH = '/api/v1/ultra/anthropic'
/** 国际站同构路径（api.z.ai 侧的 ultra） */
const ZCODE_ULTRA_ZAI_ENDPOINT_PATH = '/api/v1/ultra-zai/anthropic'
/** Anthropic 端点对 max_tokens 的硬上限（超了 400 code 1210，实测） */
export const ZHIPU_ANTHROPIC_MAX_TOKENS_CAP = 131_072

/** ZCode 的静态客户端标识头（逐请求生成的 id 头无法复刻，不在此列）。
 *  取值对齐 2026-10-11 官方客户端真实流量抓包：LLM 平面 x-release-channel=production
 *  （zcode2api 实证的 stable 属 billing 控制平面，两平面取值不同）。 */
const ZCODE_PARITY_HEADERS: Record<string, string> = {
  'http-referer': 'https://zcode.z.ai',
  'x-title': 'Z Code@electron',
  'x-zcode-app-version': '3.14.5',
  'x-zcode-agent': 'glm',
  'x-release-channel': 'production',
  'x-client-language': 'zh-CN',
  'x-client-timezone': 'Asia/Shanghai',
  'x-platform': 'win32-x64',
  'x-os-category': 'windows',
  'x-os-version': '10.0.26300',
}

/** ZCode 同款思考参数：adaptive 模式发 output_config.effort（不带 budget_tokens/display）。
 *  efforts/defaultLevel 是 omp 校验必填项，缺了整条 thinking 会被拒绝。 */
const ZCODE_PARITY_THINKING: Record<string, unknown> = {
  mode: 'anthropic-adaptive',
  efforts: ['low', 'medium', 'high', 'max'],
  defaultLevel: 'max',
}

/** 取 URL 的路径并去掉尾斜杠：手写配置常见 `/api/anthropic/` 带尾斜杠，
 *  不归一会让开关在这类配置上直接消失（判不出端点、也无法切回）。 */
function normalizedPath(url: string): string | null {
  try {
    return new URL(url.trim()).pathname.replace(/\/+$/, '')
  } catch {
    return null
  }
}

/** 该供应商是否走 ZCode 自家网关的套餐通道（ultra 路径或本地转发器） */
export function isZcodePlanChannel(provider: Pick<OmpCustomProvider, 'baseUrl'>): boolean {
  if (isProxyPlanBaseUrl(provider.baseUrl)) return true
  const path = normalizedPath(provider.baseUrl)
  return path === ZCODE_ULTRA_ENDPOINT_PATH || path === ZCODE_ULTRA_ZAI_ENDPOINT_PATH
}

/**
 * 智谱供应商的「调用通道」三态：
 * - `standard`：Coding Plan 标准端点（`/api/coding/paas/v4`，openai-completions）
 * - `anthropic`：同 host 的 Anthropic 兼容端点（`/api/anthropic`）
 * - `plan`：ZCode 自家网关套餐通道（`zcode.z.ai/api/v1/ultra/anthropic`）——按 ZCode
 *   模式调用，额度记在套餐平面（0.67 系数活动所在处）
 */
export type ZhipuChannel = 'standard' | 'anthropic' | 'plan'

/** 当前供应商落在哪条通道；判不出（自定义端点）时返回 null */
export function zhipuChannelOf(
  provider: Pick<OmpCustomProvider, 'baseUrl' | 'api'>,
): ZhipuChannel | null {
  if (isZcodePlanChannel(provider)) return 'plan'
  const path = normalizedPath(provider.baseUrl)
  // 标准端点必须按端点判而不能先看协议，否则「当前是标准通道」会被判成 null
  // （重复设置就成了有操作）；手改协议造出的半态也在这一步被认出
  if (path === CODING_PLAN_MODEL_PATH) return 'standard'
  if (provider.api === 'anthropic-messages' && path === ANTHROPIC_ENDPOINT_PATH) {
    return 'anthropic'
  }
  return null
}

/** 该供应商是否适用「调用通道」选择。判定集合与 {@link zhipuChannelOf} 严格一致：
 *  anthropic 路径必须配 anthropic-messages 协议，手改协议造出的「半态」不显示下拉
 *  （否则回退显示的「标准端点」会与输入框里的真实端点矛盾）。 */
export function supportsZcodeParity(provider: Pick<OmpCustomProvider, 'baseUrl' | 'api'>): boolean {
  return zhipuChannelOf(provider) !== null
}

/** 套餐通道的固定端点（zcode.z.ai 网关；与 zcode-plan 预设的 baseUrl 同源，漂移由测试钉住） */
const ZCODE_PLAN_BASE_URL = `https://zcode.z.ai${ZCODE_ULTRA_ENDPOINT_PATH}`

/** 智谱 Coding Plan 官方域（国内站）：标准/兼容端点只在官方站点存在，判不出时回落这里 */
const ZHIPU_CODING_ORIGIN = 'https://open.bigmodel.cn'
/** 智谱 Coding Plan 官方域（国际站）：账号与 API Key 不跨站通用，必须单独保留 */
const ZHIPU_ZAI_ORIGIN = 'https://api.z.ai'

/**
 * 该 URL 是否落在智谱 Coding Plan 官方站点，是则返回其 origin。
 *
 * 两站同构（`/api/coding/paas/v4`、`/api/anthropic` 路径一致）但账号与 API Key
 * **不跨站通用**，所以「当前在哪一站」必须保留，不能一律归一成一个域名。
 *
 * `zcode.z.ai` 是 ZCode 自家网关，不提供标准/兼容端点（实测 2026-11-10：
 * `/api/coding/paas/v4` 与 `/api/anthropic` 均返回 `404 page not found`，
 * 而 `open.bigmodel.cn` 与 `api.z.ai` 的同样路径返回 401 = 路径存在），
 * 本地转发器是 loopback——两者都不能当官方 host 沿用，返回 null 由调用方回落。
 */
function zhipuOfficialOrigin(url: string): string | null {
  let host: string
  try {
    host = new URL(url.trim()).hostname.toLowerCase()
  } catch {
    return null
  }
  if (host === 'api.z.ai') return ZHIPU_ZAI_ORIGIN
  if (host === 'open.bigmodel.cn' || host.endsWith('.bigmodel.cn')) return ZHIPU_CODING_ORIGIN
  return null
}

/**
 * 本地转发器令牌头（Rust `zcode_proxy::TOKEN_HEADER` 必须同值）。
 * models.yml 里带这个头的供应商 = 套餐通道走本地转发器——这也是 Rust 侧
 * 端口漂移后重写 baseUrl 的识别标志。
 */
export const PROXY_TOKEN_HEADER = 'x-zcode-proxy-token'

/** 本地转发器信息（Rust `zcode_proxy_info` 命令返回） */
export interface ZcodeProxyInfo {
  port: number
  token: string
}

const PROXY_HOSTS = new Set(['127.0.0.1', 'localhost'])

/* ---------- MiniMax 的「调用通道」两态 ----------
 * - `standard`：MiniMax 官方 OpenAI 兼容端点，用自己的 API Key；
 * - `code`：MiniMax Code 客户端的同款上游（`agent.minimax.cn/mavis/api/v1/llm`，
 *   Anthropic Messages 协议），鉴权用应用内自建 OAuth 登录态——只能经本地转发器走，
 *   配置里不留真实 key。
 *
 * 识别按端点而不是 provider id：同名 provider 换 baseUrl 也要能切回来。
 */

/** MiniMax Code 通道的路径段（Rust `zcode_proxy::MINIMAX_CODE_CHANNEL_SEGMENT` 同值） */
const MINIMAX_CODE_PROXY_SEGMENT = 'minimax-code'

/** 直连标记地址：选中 code 通道、尚未保存时草稿里的值；保存时替换为转发器 URL */
const MINIMAX_CODE_DIRECT_BASE = 'https://agent.minimax.cn/mavis/api/v1/llm'

/** 标准端点：MiniMax 官方 OpenAI 兼容端点（与 omp 内置 minimax 供应商同源） */
const MINIMAX_STANDARD_BASE_URL = 'https://api.minimaxi.com/v1'

/** MiniMax 官方域名（标准端点所在站） */
const MINIMAX_HOST_SUFFIXES = ['minimaxi.com', 'minimax.cn', 'minimax.io', 'minimax.chat']

export type MinimaxChannel = 'standard' | 'code'

/** baseUrl 是否指向本地转发器的 MiniMax Code 通道（loopback + `/{id}/minimax-code`） */
export function isMinimaxCodeProxyUrl(url: string): boolean {
  try {
    const parsed = new URL(url.trim())
    if (parsed.protocol !== 'http:' || !PROXY_HOSTS.has(parsed.hostname)) return false
    const segments = parsed.pathname.replace(/\/+$/, '').split('/').filter(Boolean)
    return segments.length === 2 && segments[1] === MINIMAX_CODE_PROXY_SEGMENT
  } catch {
    return false
  }
}

/** 当前供应商落在 MiniMax 的哪条通道；不是 MiniMax 端点时返回 null */
export function minimaxChannelOf(
  provider: Pick<OmpCustomProvider, 'baseUrl'>,
): MinimaxChannel | null {
  if (isMinimaxCodeProxyUrl(provider.baseUrl)) return 'code'
  let url: URL
  try {
    url = new URL(provider.baseUrl.trim())
  } catch {
    return null
  }
  const host = url.hostname.toLowerCase()
  // `agent.minimax.*` 是客户端网关（`/mavis/api/v1/llm`），只认客户端登录态；
  // 手写成直连地址时同样判为 code 通道，保存时会被换成转发器 URL。
  // （`agent.minimaxi.com` 是客户端历史域名，一并识别。）
  if (/^agent\.minimax[a-z]*\.(cn|io|com)$/.test(host)) return 'code'
  if (MINIMAX_HOST_SUFFIXES.some((suffix) => host === suffix || host.endsWith(`.${suffix}`))) {
    return 'standard'
  }
  return null
}

/** 该供应商是否适用「调用通道」选择（只对 MiniMax 端点显示） */
export function supportsMinimaxChannel(provider: Pick<OmpCustomProvider, 'baseUrl'>): boolean {
  return minimaxChannelOf(provider) !== null
}

/** 本地转发器上的 MiniMax Code 通道 baseUrl（omp 会在其后拼 `/v1/messages`） */
export function minimaxCodeProxyBaseUrl(proxy: ZcodeProxyInfo, providerId: string): string {
  const id = encodeURIComponent(providerId.trim() || 'minimax')
  return `http://127.0.0.1:${proxy.port}/${id}/${MINIMAX_CODE_PROXY_SEGMENT}`
}

/**
 * 切换 MiniMax 调用通道（就地修改草稿）：
 * - `code`：切到客户端同款上游、Anthropic 协议；鉴权由转发器用应用内自建登录态，
 *   所以本地配置走 `auth: none`（keyless，omp 不发鉴权头）。
 * - `standard`：回到官方 OpenAI 兼容端点，恢复自填 Key 的 Bearer 注入。
 *
 * 返回是否发生变化。
 */
export function applyMinimaxChannel(provider: OmpCustomProvider, channel: MinimaxChannel): boolean {
  if (!supportsMinimaxChannel(provider)) return false
  if (minimaxChannelOf(provider) === channel) return false
  delete provider.headers
  if (channel === 'code') {
    provider.baseUrl = MINIMAX_CODE_DIRECT_BASE
    provider.api = 'anthropic-messages'
    provider.authHeader = false
    // 显式 none：缺省 auth 在 anthropic-messages 下会被 omp 当成 OAuth 形态
    // （?beta=true + Claude Code 头 + 工具名前缀），把请求形状改坏。
    provider.auth = 'none'
    provider.apiKey = ''
    return true
  }
  provider.baseUrl = MINIMAX_STANDARD_BASE_URL
  provider.api = 'openai-completions'
  provider.authHeader = true
  delete provider.auth
  return true
}

/**
 * 保存前的 MiniMax Code 改写（就地修改）。返回 false 表示通道不可用（调用方应中止保存）：
 * - 转发器可得 → baseUrl 指向转发器、请求头只留令牌头；
 * - 转发器不可得但已是转发器 URL → 原样保留（端口漂移由 Rust 启动时同步）；
 * - 转发器不可得且是直连标记 → 拒绝保存（直连没有客户端登录态，必然 401）。
 */
export function canonicalizeMinimaxForSave(
  provider: OmpCustomProvider,
  proxy: ZcodeProxyInfo | null,
): boolean {
  if (minimaxChannelOf(provider) !== 'code') return true
  // 落盘必须显式 none：缺省 auth 在 anthropic-messages 下会被 omp 当成 OAuth
  provider.auth = 'none'
  provider.apiKey = ''
  if (proxy) {
    provider.baseUrl = minimaxCodeProxyBaseUrl(proxy, provider.id)
    provider.authHeader = false
    provider.headers = { [PROXY_TOKEN_HEADER]: proxy.token }
    return true
  }
  return isMinimaxCodeProxyUrl(provider.baseUrl)
}

/** baseUrl 是否指向本地转发器（loopback + `/{providerId}/anthropic`） */
export function isProxyPlanBaseUrl(url: string): boolean {
  try {
    const parsed = new URL(url.trim())
    if (parsed.protocol !== 'http:' || !PROXY_HOSTS.has(parsed.hostname)) return false
    const segments = parsed.pathname.replace(/\/+$/, '').split('/').filter(Boolean)
    return segments.length === 2 && segments[1] === 'anthropic'
  } catch {
    return false
  }
}

/** 本地转发器上的套餐通道 baseUrl（omp 会在其后拼 /v1/messages） */
export function planProxyBaseUrl(proxy: ZcodeProxyInfo, providerId: string): string {
  const id = encodeURIComponent(providerId.trim() || 'plan')
  return `http://127.0.0.1:${proxy.port}/${id}/anthropic`
}

/**
 * 保存前的套餐通道改写（就地修改，ModelsPanel 落盘前调用）：
 * - 转发器可得 → baseUrl 指向本地转发器、请求头只留令牌头（客户端同款
 *   attribution/双鉴权/UA 由转发器每请求补齐，配置里不再冗余）；
 * - 转发器不可得但已是本地 URL → 原样保留（端口漂移由 Rust 启动时同步）；
 * - 其余（直连 fallback）→ 远端 ultra + 客户端同款静态身份头（旧行为）。
 */
export function canonicalizePlanForSave(provider: OmpCustomProvider, proxy: ZcodeProxyInfo | null): void {
  if (zhipuChannelOf(provider) !== 'plan') return
  if (proxy) {
    provider.baseUrl = planProxyBaseUrl(proxy, provider.id)
    provider.authHeader = false
    provider.headers = { [PROXY_TOKEN_HEADER]: proxy.token }
    return
  }
  if (isProxyPlanBaseUrl(provider.baseUrl)) return
  provider.baseUrl = ZCODE_PLAN_BASE_URL
  provider.headers = { ...ZCODE_PARITY_HEADERS }
}

/** 目标通道的 baseUrl：套餐通道换到 ZCode 网关，另两条落在传入的官方站点 origin 上 */
function channelBaseUrl(channel: ZhipuChannel, origin: string): string {
  if (channel === 'plan') return ZCODE_PLAN_BASE_URL
  if (channel === 'anthropic') return `${origin}${ANTHROPIC_ENDPOINT_PATH}`
  return `${origin}/api/coding/paas/v4`
}

/** 按通道写协议/鉴权/头/思考参数（`standard` 即还原） */
function applyChannelFields(provider: OmpCustomProvider, channel: ZhipuChannel): void {
  if (channel === 'standard') {
    provider.api = 'openai-completions'
    provider.authHeader = true
    delete provider.headers
    for (const model of provider.models) delete model.thinking
    return
  }
  provider.api = 'anthropic-messages'
  // Anthropic 客户端自带 Bearer；套餐通道同样只用 x-api-key，不再叠加 Authorization
  provider.authHeader = false
  provider.headers = { ...ZCODE_PARITY_HEADERS }
  for (const model of provider.models) {
    model.thinking = { ...ZCODE_PARITY_THINKING }
    if (model.maxTokens > ZHIPU_ANTHROPIC_MAX_TOKENS_CAP) {
      model.maxTokens = ZHIPU_ANTHROPIC_MAX_TOKENS_CAP
    }
  }
}

/**
 * 切换到指定调用通道。**就地修改**传入的供应商（草稿）：
 * - `standard`：还原 Coding Plan 模型端点与 openai-completions，清掉头与思考参数
 *   （maxTokens 保持现值——原始值没留档，用户可自行改回）。
 * - `anthropic` / `plan`：写入 Anthropic 协议、ZCode 标识头与 anthropic-adaptive
 *   思考参数，并把超上限的 maxTokens 压到 131072。
 *
 * `plan` 是 ZCode 网关的绝对地址（换 host），另两条**必须落在智谱官方站点**：
 * 标准/兼容端点只存在于 open.bigmodel.cn（国内）与 api.z.ai（国际），从套餐网关
 * （zcode.z.ai 实测 404）或本地转发器（loopback）切回时按国内站回落；当前已在官方
 * 站点的沿用该站，国际站用户切来切去不会被搬回国内。
 * 返回是否发生了变化（状态未变或端点不适用时不动任何字段）。
 */
export function applyZcodeChannel(provider: OmpCustomProvider, channel: ZhipuChannel): boolean {
  if (!supportsZcodeParity(provider)) return false
  if (zhipuChannelOf(provider) === channel) return false

  const current = zhipuOfficialOrigin(provider.baseUrl)
  // 官方站点（国内/国际）沿用；套餐网关、本地转发器与判不出的地址按国内站回落，
  // 但套餐的国际路径（ultra-zai）是唯一的站点线索，落 api.z.ai 而不是国内站
  let origin = current ?? ZHIPU_CODING_ORIGIN
  if (current === null && normalizedPath(provider.baseUrl) === ZCODE_ULTRA_ZAI_ENDPOINT_PATH) {
    origin = ZHIPU_ZAI_ORIGIN
  }
  provider.baseUrl = channelBaseUrl(channel, origin)
  applyChannelFields(provider, channel)
  return true
}
