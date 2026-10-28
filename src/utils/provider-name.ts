/**
 * 供应商展示名的**唯一口径**。
 *
 * 之前同一家的名字在各处不一样：模型选择器一级用 models.yml 的 alias、
 * 触发按钮用 provider id、用量面板用品牌名、模型管理页卡片用 alias。
 * 根因是「alias 在哪算」没有定死，各组件各写一份兜底。
 *
 * 现在的口径（一处判定，全应用复用）：
 * 1. **alias 优先**：models.yml 里用户自己起的名字（`minimax-wu` → `minimax-code-wu`），
 *    同一家的模型选择器、触发按钮、用量统计、设置页卡片都显示它；
 * 2. **品牌名其次**：已知的 omp 内置 / 派生 provider
 *    （`openRouter` → `OpenRouter`、`zhipu-coding-plan` → `智谱 GLM Coding Plan`），
 *    品牌专有名词不翻译；
 * 3. **原始 id 兜底**：自建但没起名的网关（`wu-gateway`）。
 *
 * 两条细则（都是被真实数据逼出来的）：
 * - **alias 与 id 相同 = 没起别名**（Rust 落盘时空 alias 会补成 id，
 *   见 `models.rs` 的 `alias 缺省 = id`）。当成别名会让内置供应商永远停在裸 id。
 * - **用户自己的供应商不套品牌名**：它在 models.yml 里却没起别名时原样显示 id，
 *   不能按前缀猜成别家（`zhipu-wu` 不是「智谱 GLM」，`my-openai-proxy` 更不是「OpenAI」）。
 */
import { OMP_PROVIDER_PRESETS } from '@/config/ompProviders'

/**
 * omp 内置 / 派生 provider 的品牌名（品牌专有名词，不翻译）。
 * 预设表（`OMP_PROVIDER_PRESETS`）里有的走预设的 `name`，这里只补预设没收录的。
 */
const BRAND_NAMES: Record<string, string> = {
  'zhipu-coding-plan': '智谱 GLM Coding Plan',
  'zhipu-anthropic': '智谱 GLM',
  'anthropic-oauth': 'Anthropic Claude',
  'openai-codex': 'OpenAI Codex',
  'openai-responses': 'OpenAI',
  'google-vertex': 'Google Vertex AI',
  'amazon-bedrock': 'Amazon Bedrock',
  'github-copilot': 'GitHub Copilot',
  'opencode-zen': 'OpenCode Zen',
  'azure-openai': 'Azure OpenAI',
  'kimi': 'Kimi（月之暗面）',
  'qwen': '阿里云百炼（通义千问）',
  'minimax': 'MiniMax',
  'minimax-code': 'MiniMax Code',
  'stepfun': 'StepFun',
  'openrouter': 'OpenRouter',
}

/** provider id 小写 → 品牌名。内置 id 大小写不统一（`openRouter` / `openrouter`），一律忽略大小写匹配。 */
const BRAND_INDEX: Map<string, string> = new Map(
  Object.entries(BRAND_NAMES).map(([id, name]) => [id.toLowerCase(), name]),
)

/** 预设 id 小写 → 品牌名（预设的 `name` 就是品牌名）。 */
const PRESET_INDEX: Map<string, string> = new Map(
  OMP_PROVIDER_PRESETS.map((preset) => [preset.id.toLowerCase(), preset.name]),
)

/**
 * 品牌名：精确匹配 → 前缀归属（`deepseek-v3` → `DeepSeek`）。
 * 认不出来时返回空串（调用方决定回落成 id 还是空）。
 */
export function providerBrandName(provider: string): string {
  const id = provider.trim()
  if (id === '' || id.toLowerCase() === 'unknown') return ''
  const lower = id.toLowerCase()
  const exact = BRAND_INDEX.get(lower) ?? PRESET_INDEX.get(lower)
  if (exact) return exact
  // 前缀归属：取**最长**的匹配前缀，`minimax-code` 不会被 `minimax` 抢走
  let bestKey = ''
  for (const key of [...BRAND_INDEX.keys(), ...PRESET_INDEX.keys()]) {
    if (lower.length > key.length && lower.startsWith(key) && key.length > bestKey.length) {
      bestKey = key
    }
  }
  if (!bestKey) return ''
  return BRAND_INDEX.get(bestKey) ?? PRESET_INDEX.get(bestKey) ?? ''
}

/**
 * 供应商展示名（全应用唯一口径）。
 *
 * @param provider provider id（models.yml 的键 / omp 内置目录的 id）
 * @param aliases id → 名字映射（`settings.providerAliasMap`：models.yml 里的
 *                 alias，缺省补 id）。命中即用，不再回落品牌名。
 */
export function providerDisplayName(provider: string, aliases?: Record<string, string>): string {
  const id = provider.trim()
  if (id === '' || id.toLowerCase() === 'unknown') return ''
  const alias = aliases?.[id]?.trim()
  // alias 与 id 相同 = 没起别名（Rust 落盘时的补全），按未起名处理
  if (alias && alias !== id) return alias
  const exact = BRAND_INDEX.get(id.toLowerCase()) ?? PRESET_INDEX.get(id.toLowerCase())
  if (exact) return exact
  // 用户自己的供应商（models.yml 里有）没起别名：原样显示 id，不按前缀猜成别家
  if (aliases && Object.hasOwn(aliases, id)) return id
  return providerBrandName(id) || id
}

/**
 * 选择器（`provider/id`）→ 展示用的「供应商/模型」文本。
 * 只有供应商段换成展示名，模型段原样（模型另有自己的展示名规则）。
 */
export function selectorDisplayName(selector: string, aliases?: Record<string, string>): string {
  const trimmed = selector.trim()
  const slash = trimmed.indexOf('/')
  if (slash <= 0) return trimmed
  const provider = trimmed.slice(0, slash)
  const model = trimmed.slice(slash + 1)
  const name = providerDisplayName(provider, aliases)
  return name ? `${name}/${model}` : trimmed
}
