<script setup lang="ts">
/**
 * 模型管理：供应商 + 多模型（参考 ZCode 模型设置 / cc-switch 模型管理，落盘 omp 原生 `~/.omp/agent/models.yml`）。
 *
 * - 左侧：**统一供应商列表**（自定义 = models.yml；内置 = `omp models --json` 目录），
 *   两者都是「供应商」的一种，同一份顺序、都能拖动重排；内置条目删不掉，用「移除」本地隐藏；
 * - 右侧：供应商详情——连接配置（baseUrl / apiKey / 线协议）、模型列表（上下文长度、
 *   最大输出、类型能力）与「设为默认」；
 * - 内置供应商可「转为自定义」：把目录里的模型照搬进自定义草稿，补上地址与 Key 保存后
 *   即可自由增删改（omp 内置目录本身是只读的）；
 * - **快捷导入**：从预设供应商目录（智谱 / DeepSeek / Kimi / 百炼 / Anthropic / OpenAI /
 *   OpenRouter / Ollama …）一键带出 id、地址、线协议与预置模型，粘贴 API Key 即可保存；
 * - **拉取模型**：GET {baseUrl}/models 从供应商真实读回模型清单（预设模型名会滞后）；
 * - 目录快照落 localStorage：进面板立刻有清单，只有超过 TTL 或订阅登录刷新等场景才
 *   spawn omp（冷启动秒级，不该每次都等）。
 */
import { computed, onBeforeUnmount, onDeactivated, onMounted, ref, watch } from 'vue'
import { onBeforeRouteLeave, useRouter } from 'vue-router'
import { useLocale } from '@/composables/useLocale'
import { MyButton, MyDialog, MyDraggableList, MyEmpty, MyIcon, confirmDialog, confirmDialogAction, notify, toast } from '@/components/MyUI'
import { collectReferenceConflicts, confirmProviderDisable, describeConflicts, applyReferenceRepair } from '@/services/omp/reference-repair'
import type { ReferenceConflict } from '@/services/omp/reference-audit'
import type { SelectOption } from '@/components/MyUI'
import {
  deleteModelsProvider,
  exportModelsConfig,
  importProviderConfig,
  listProviderModels,
  lookupModelMetadata,
  openExternalUrl,
  pickConfigFile,
  readModelsConfig,
  saveModelsProvider,
  testProviderConnection,
  zaiAuthStatus,
  zaiOauthStart,
  zaiOauthPoll,
  zcodeProxyInfo,
} from '@/api/omp/commands'
import { useZaiOauth } from '@/composables/useZaiOauth'
import { useMinimaxOauth } from '@/composables/useMinimaxOauth'
import { useAccountLogin } from '@/composables/useAccountLogin'
import { dropThresholdsForProvider, ensureThresholdsForModels, resolveCompactTiers } from '@/composables/useCompactThresholds'
import { canInvokeCommands, isTauriRuntime, listenChannel } from '@/api/omp/bridge'
import type {
  ImportedProviderInfo,
  ModelMetadataEntry,
  OmpCatalogModel,
  OmpCustomModel,
  OmpCustomProvider,
  OmpLoginProvider,
  OmpThinkingSpec,
  ZaiAuthStatus,
  } from '@/api/omp/types'
import type { ZaiSite } from '@/composables/useZaiOauth'
import { formatTokenCount } from '@/utils/format'
import { providerDisplayName, selectorDisplayName } from '@/utils/provider-name'
import {
  DEFAULT_CONTEXT_WINDOW,
  OMP_MODEL_OUTPUT_APIS,
  OMP_PROVIDER_PRESETS,
  applyMinimaxChannel,
  applyZcodeChannel,
  canonicalizeMinimaxForSave,
  canonicalizePlanForSave,
  clampOutputTokens,
  filterDisabledModels,
  isChatModelApi,
  isProxyPlanBaseUrl,
  mergePresetModels,
  minimaxChannelOf,
  outputTokensOutOfRange,
  presetModelToCustom,
  presetToProvider,
  supportsMinimaxChannel,
  supportsZcodeParity,
  zhipuChannelOf,
  type MinimaxChannel,
  type OmpProviderPreset,
  type ZcodeProxyInfo,
  type ZhipuChannel,
} from '@/config/ompProviders'
import {
  OMP_WIRE_APIS,
  providerKey,
  useOmpSettingsStore,
  type ModelProfile,
  type ThinkingLevel,
} from '@/stores/modules/omp-settings'
import { thinkingLevelsForSpec } from '@/services/omp/thinking-levels'
import { parseThinkingSpec } from '@/services/omp/transcript'
import { orderProviders, mergeVisibleOrder } from './models-order'
import ProviderLoginDialog from './ProviderLoginDialog.vue'
import QuotaQueryDialog from './QuotaQueryDialog.vue'
import CompactThresholdDialog from './CompactThresholdDialog.vue'
import ZaiLoginDialog from './ZaiLoginDialog.vue'
import { ensureModelCatalogFresh, MODEL_CATALOG_TTL_MS } from '@/services/omp/model-catalog'
import { refreshAllSessionModels, runningSessionCount } from '@/services/omp/session-registry'
import { pushModelsQuietly } from '@/services/omp/model-sync'
import { blankQuotaSource, useQuotaStore } from '@/stores/modules/quota'
import type { QuotaSource } from '@/api/omp/types'

defineOptions({ name: 'ModelsPanel' })

const { t } = useLocale()
const settings = useOmpSettingsStore()

const loading = ref(false)
const saving = ref(false)
const errorText = ref('')
const configPath = ref('')
const loginOpen = ref(false)

/* ---------- 供应商栏宽度（可拖拽，偏好存 localStorage） ---------- */

const PROVIDER_LIST_DEFAULT_WIDTH = 246
const PROVIDER_LIST_MIN_WIDTH = 200
const PROVIDER_LIST_MAX_WIDTH = 420
const PROVIDER_LIST_WIDTH_KEY = 'ompdesktop-models-provider-width'

function loadProviderListWidth(): number {
  try {
    const raw = Number(localStorage.getItem(PROVIDER_LIST_WIDTH_KEY))
    if (!Number.isFinite(raw) || raw <= 0) return PROVIDER_LIST_DEFAULT_WIDTH
    return Math.min(PROVIDER_LIST_MAX_WIDTH, Math.max(PROVIDER_LIST_MIN_WIDTH, Math.round(raw)))
  } catch {
    return PROVIDER_LIST_DEFAULT_WIDTH
  }
}

const providerListWidth = ref(loadProviderListWidth())

function setProviderListWidth(next: number): void {
  const clamped = Math.min(PROVIDER_LIST_MAX_WIDTH, Math.max(PROVIDER_LIST_MIN_WIDTH, Math.round(next)))
  providerListWidth.value = clamped
  try {
    localStorage.setItem(PROVIDER_LIST_WIDTH_KEY, String(clamped))
  } catch {
    // 隐私模式：宽度只在本次会话生效
  }
}

/** 拖拽中的解绑函数：重入前先解掉上一次，避免两套监听同时改宽度 */
let stopProviderResize: (() => void) | null = null

function startProviderResize(event: MouseEvent): void {
  stopProviderResize?.()
  const startX = event.clientX
  const startWidth = providerListWidth.value
  // 拖拽期间压掉全局光标与选中：指针移出热区后光标会变回箭头，快速拖动还会选中卡片文字
  const body = document.body
  const prevCursor = body.style.cursor
  const prevSelect = body.style.userSelect
  body.style.cursor = 'col-resize'
  body.style.userSelect = 'none'

  const onMove = (moveEvent: MouseEvent) => setProviderListWidth(startWidth + (moveEvent.clientX - startX))
  const onUp = () => {
    body.style.cursor = prevCursor
    body.style.userSelect = prevSelect
    window.removeEventListener('mousemove', onMove)
    window.removeEventListener('mouseup', onUp)
    window.removeEventListener('blur', onUp)
    stopProviderResize = null
  }

  stopProviderResize = onUp
  window.addEventListener('mousemove', onMove)
  window.addEventListener('mouseup', onUp)
  // 指针在窗口外松开时 mouseup 会丢，blur 兜底解绑
  window.addEventListener('blur', onUp, { once: true })
}

/** 键盘调整：← 收窄、→ 放宽；Home/End 直达两界（与 AppShell 侧栏同一套 ARIA 惯例） */
function onProviderResizerKeydown(event: KeyboardEvent): void {
  const step = event.shiftKey ? 20 : 8
  let next: number | null = null
  if (event.key === 'ArrowLeft') next = providerListWidth.value - step
  else if (event.key === 'ArrowRight') next = providerListWidth.value + step
  else if (event.key === 'Home') next = PROVIDER_LIST_MIN_WIDTH
  else if (event.key === 'End') next = PROVIDER_LIST_MAX_WIDTH
  if (next === null) return
  event.preventDefault()
  setProviderListWidth(next)
}

function resetProviderWidth(): void {
  setProviderListWidth(PROVIDER_LIST_DEFAULT_WIDTH)
}

/* ---------- 压缩阈值管理（写 omp compaction.modelThresholds） ---------- */

const compactOpen = ref(false)

/**
 * 待管理模型集合：models.yml 自定义供应商 + omp 目录快照合并去重。
 *
 * 两边都要：目录快照里有内置供应商（omp login 登录来的），models.yml 里只有
 * 自定义供应商——漏一边就会出现「登录拿到的模型没有阈值」。
 *
 * 被禁用的供应商剔除：这里列的模型即「可以设阈值的候选」，禁用家的模型在
 * 任何选择界面都不该出现（已写入的阈值原样保留，重新启用即恢复）。
 */
const compactTargets = computed(() => {
  const disabled = settings.disabledProviders
  const merged = new Map<string, { provider: string; modelId: string; contextWindow?: number }>()
  for (const provider of settings.providers) {
    const id = provider.id?.trim()
    if (!id) continue
    for (const model of provider.models ?? []) {
      const modelId = model.id?.trim()
      if (!modelId) continue
      // 生图 / 语音模型没有上下文阈值可言：它们不进会话，压缩阈值也用不上
      if (!isChatModelApi(model.api)) continue
      merged.set(`${id}/${modelId}`, {
        provider: id,
        modelId,
        contextWindow: model.contextWindow && model.contextWindow > 0 ? model.contextWindow : undefined,
      })
    }
  }
  for (const row of settings.modelCatalog) {
    const provider = row.provider?.trim()
    const modelId = row.id?.trim()
    if (!provider || !modelId) continue
    // 同上：只有对话模型才谈得上上下文阈值
    if (row.kind && row.kind !== 'chat') continue
    const key = `${provider}/${modelId}`
    if (merged.has(key)) continue
    merged.set(key, {
      provider,
      modelId,
      contextWindow: row.contextWindow && row.contextWindow > 0 ? row.contextWindow : undefined,
    })
  }
  return filterDisabledModels([...merged.values()], disabled)
})

/** 供应商展示名：列表用别名，弹窗里跟列表保持一致（与模型选择器同一张表） */
const compactProviderLabels = computed<Record<string, string>>(() => settings.providerAliasMap)

function openCompactDialog(): void {
  compactOpen.value = true
}

/**
 * 保存兜底：供应商落盘后给新模型补阈值。
 *
 * 放在这里而不是每个入口各写一遍——模型集合的变更最终都汇到 saveModelsProvider，
 * 由唯一出口保证「新增模型必有阈值」。补失败不阻断保存（阈值是增强，不是硬依赖），
 * 弹窗打开时的对账会把它摆出来。
 */
async function ensureCompactThresholds(payload: OmpCustomProvider): Promise<void> {
  if (!canInvokeCommands()) return
  const targets = (payload.models ?? [])
    .filter((model) => model.id?.trim())
    .map((model) => ({
      provider: payload.id.trim(),
      modelId: model.id.trim(),
      contextWindow: model.contextWindow && model.contextWindow > 0 ? model.contextWindow : undefined,
    }))
  if (targets.length === 0) return
  try {
    // 用用户在弹窗里调过的分档（未调过则内置默认）——写死默认值会让用户的分档调整白费
    await ensureThresholdsForModels(targets, resolveCompactTiers(settings.compactTiers))
  } catch {
    // 补阈值失败不阻断供应商保存：用户下次打开弹窗会看到未覆盖告警
  }
}

/**
 * 落盘成功后的「需重启会话」提醒：omp 子进程启动后不重读 models.yml，
 * 运行中的会话仍持旧目录（切新模型报 Model not found、改 Key 后继续用
 * 旧鉴权请求）。没有运行中会话就不打扰——新会话本来就读新配置。
 */
function notifyConfigUpdatedIfRunning(): void {
  const running = runningSessionCount()
  if (running === 0) return
  notify({
    title: t('omp.modelsUpdatedNotifyTitle'),
    message: t('omp.modelsUpdatedNotifyBody', { n: running }),
    type: 'warning',
  })
}

/* ---------- 配额查询（每个供应商一条配置，托盘/悬浮球/面板都读它） ---------- */

const quotaStore = useQuotaStore()
const quotaOpen = ref(false)
/** 正在配置的供应商：null = 对话框未打开 */
const quotaTarget = ref<QuotaSource | null>(null)

/** 该供应商是否已开启配额（卡片上给个角标，不用点进去才知道） */
function quotaEnabled(providerId: string): boolean {
  return quotaStore.sources.some((source) => source.providerId === providerId && source.enabled)
}

/**
 * 该供应商是不是「生效中的默认供应商」（星星点亮态）。
 *
 * 判定交给配额 store：用户显式点过星就用它，否则回落到第一个启用的源——
 * 面板这里不重复实现回退规则，免得出现「星星说 A 是默认、球却显示 B」。
 */
function isPrimaryQuotaProvider(providerId: string): boolean {
  return quotaStore.primaryProviderId === providerId
}

/** 星星的两态路径（Element Plus 官方 Star / StarFilled）：实心 = 默认供应商，空心 = 可设未设 */
const STAR_OUTLINE_PATH =
  'm512 747.84 228.16 119.936a6.4 6.4 0 0 0 9.28-6.72l-43.52-254.08 184.512-179.904a6.4 6.4 0 0 0-3.52-10.88l-255.104-37.12L517.76 147.904a6.4 6.4 0 0 0-11.52 0L392.192 379.072l-255.104 37.12a6.4 6.4 0 0 0-3.52 10.88L318.08 606.976l-43.584 254.08a6.4 6.4 0 0 0 9.28 6.72zM313.6 924.48a70.4 70.4 0 0 1-102.144-74.24l37.888-220.928L88.96 472.96A70.4 70.4 0 0 1 128 352.896l221.76-32.256 99.2-200.96a70.4 70.4 0 0 1 126.208 0l99.2 200.96 221.824 32.256a70.4 70.4 0 0 1 39.04 120.064L774.72 629.376l37.888 220.928a70.4 70.4 0 0 1-102.144 74.24L512 820.096l-198.4 104.32z'
const STAR_FILLED_PATH =
  'M313.6 924.48a70.4 70.4 0 0 1-74.152-5.365 70.4 70.4 0 0 1-27.992-68.875l37.888-220.928L88.96 472.96a70.4 70.4 0 0 1 3.788-104.225A70.4 70.4 0 0 1 128 352.896l221.76-32.256 99.2-200.96a70.4 70.4 0 0 1 100.246-28.595 70.4 70.4 0 0 1 25.962 28.595l99.2 200.96 221.824 32.256a70.4 70.4 0 0 1 39.04 120.064L774.72 629.376l37.888 220.928a70.4 70.4 0 0 1-102.144 74.24L512 820.096l-198.4 104.32z'

function starPath(providerId: string): string {
  return isPrimaryQuotaProvider(providerId) ? STAR_FILLED_PATH : STAR_OUTLINE_PATH
}

/** 星星的可访问名称：带上供应商名，多个按钮才区分得开 */
function primaryActionLabel(entry: ProviderEntry): string {
  const action = isPrimaryQuotaProvider(entry.id) ? t('omp.quotaPrimaryIsDefault') : t('omp.quotaPrimarySet')
  return `${action}: ${entry.alias}`
}

/**
 * 量杯按钮的可访问名称：说「这家开了没开配额查询」。
 *
 * 名称说状态、提示说动作，与电源按钮同一口径（名称随状态变会让读屏用户失去参照）。
 */
function quotaActionLabel(entry: ProviderEntry): string {
  // 名称只报「这家是谁」+「是否已接入配额查询」；未接入时不说「未开启」，
  // 因为按钮点开就是配置入口，说成否定状态会让读屏用户以为是禁用项。
  const state = quotaEnabled(entry.id) ? t('omp.quotaOnBadge') : t('omp.quotaQuery')
  return `${entry.alias}：${state}`
}

/** 量杯按钮的悬停提示：下一步动作（打开这家供应商的配额管理对话框） */
function quotaActionHint(entry: ProviderEntry): string {
  return `${t('omp.quotaQuery')}: ${entry.alias}`
}

/**
 * 点亮默认供应商。
 *
 * - 未开启配额查询的供应商不可设（星星置灰）——它根本不会出现在球和面板里，
 *   设了也只会让球显示「无数据」；
 * - 只设不撤：一个启用的源都没有时球才该空着，而那时本来也没有可点的星星。
 *   未显式指定时按「第一个启用的源」回退，所以第一个供应商标星本来就是亮的，
 *   再点它只是把它**钉住**（之后即使前面又启用了别家也不会被顶掉）；
 * - 立刻重播一次配额广播，球 / 面板 / 托盘不用等下一轮轮询才换人。
 */
function setPrimaryQuotaProvider(entry: ProviderEntry): void {
  if (!quotaEnabled(entry.id)) {
    toast(t('omp.quotaPrimaryNeedQuota'), { type: 'warning' })
    return
  }
  if (settings.defaultQuotaProvider === entry.id) return
  settings.setDefaultQuotaProvider(entry.id)
  quotaStore.broadcast()
  toast(t('omp.quotaPrimaryDone', { name: entry.alias }), { type: 'success' })
}

/** 打开配置：已配过就带出已有配置，没配过给一条空壳（凭据默认沿用该供应商自己的 Key） */
function openQuotaDialog(providerId: string, providerName: string): void {
  const existing = quotaStore.sources.find((source) => source.providerId === providerId)
  // 新配置默认 enabled=false：用户要先选好模板、试查询通过，再自己打开开关；
  // 模板按供应商 baseUrl 预选（MiniMax / 智谱的站点能自动认出来）
  const entry = allEntries.value.find((item) => item.id === providerId)
  quotaTarget.value = existing
    ? { ...existing }
    : blankQuotaSource(providerId, providerName, entry?.baseUrl ?? '')
  quotaOpen.value = true
}

/** 保存：整体覆盖配置（凭据落应用私有目录），并立刻按新配置重排轮询 */
async function saveQuotaSource(source: QuotaSource): Promise<void> {
  const next = quotaStore.sources.filter((item) => item.providerId !== source.providerId)
  next.push(source)
  try {
    await quotaStore.saveSources(next)
    // 关掉配额查询会让「默认供应商」回落到别人：星星的可用态与球/面板的展示
    // 都依赖这次广播后的 primary，不能等下一轮轮询
    quotaStore.broadcast()
    toast(t('omp.quotaSaved'), { type: 'success' })
  } catch (error) {
    toast(error instanceof Error ? error.message : t('omp.quotaFailed'), { type: 'warning' })
  }
}

type Selection = { kind: 'custom' | 'omp'; id: string }
const selection = ref<Selection>({ kind: 'custom', id: '' })

/**
 * 模型管理里可展示的目录类型。
 *
 * 搜索 / 小模型 / 评审类（search / tiny / judge）没有模型管理能表达的字段，
 * 列出来只会是一堆不可编辑的卡片；对话与各类生成模型保留。
 */
const MANAGEABLE_KINDS: ReadonlySet<string> = new Set([
  'chat',
  'image',
  'tts',
  'stt',
  'embedding',
  'rerank',
])

/** 目录 kind → 徽标文案（未知类型原样显示，便于 omp 新增类型时自行暴露） */
const KIND_LABEL_KEYS: Record<string, string> = {
  chat: 'omp.modelKindChat',
  image: 'omp.modelKindImage',
  tts: 'omp.modelKindTts',
  stt: 'omp.modelKindStt',
  embedding: 'omp.modelKindEmbedding',
  rerank: 'omp.modelKindRerank',
}
function blankProvider(): OmpCustomProvider {
  return { id: '', alias: '', baseUrl: '', apiKey: '', api: OMP_WIRE_APIS[0], authHeader: false, models: [] }
}

function blankModel(): OmpCustomModel {
  return { id: '', alias: '', name: '', contextWindow: DEFAULT_CONTEXT_WINDOW, maxTokens: 0, reasoning: false, input: ['text'], supportsTools: true }
}

/** 右侧编辑用的供应商草稿（保存时整体写入 models.yml） */
const draft = ref<OmpCustomProvider>(blankProvider())

/**
 * 智谱「调用通道」选择（仅智谱 Coding Plan 系端点显示）。
 *
 * 三态：标准端点（openai-completions）/ 同 host 的 Anthropic 兼容端点 /
 * ZCode 网关套餐通道（ultra 路径，按 ZCode 模式调用、额度记在套餐平面）。
 * 状态由草稿推导，切换时 applyZcodeChannel 就地改写端点/协议/请求头/思考参数。
 */
const showZcodeParity = computed(() => supportsZcodeParity(draft.value))

/**
 * 切到 Coding Plan 通道时**必须先登录**。
 *
 * 该通道的额度在 z.ai/bigmodel 的 billing 平面，只有该平面下的 `zcode-api-key`
 * 才能参与系数类活动；没有这把 key 时通道等于不可用。所以 setter 先把端点等字段
 * 改好（用户能立刻看到切过来了），再弹登录向导；拿不到 key 就弹回原通道，
 * 不留「切过来了但不可用」的半状态。
 */
const zaiLoginOpen = ref(false)
const zcodeChannel = computed<ZhipuChannel>({
  get: () => zhipuChannelOf(draft.value) ?? 'standard',
  set: (value: ZhipuChannel) => {
    const previous = zhipuChannelOf(draft.value) ?? 'standard'
    if (value === previous) return
    applyZcodeChannel(draft.value, value)
    // 切到 Coding Plan 先探一次登录态：已认证就静默放行（不再每次弹窗打扰），
    // 从未登录或已失效才弹向导。探活失败按「需要登录」处理——宁可多问一次，
    // 也不能让用户切到一个不可用的通道还以为能跑。
    if (value === 'plan') {
      void recheckZaiAuth().then((ok) => {
        if (!ok) zaiLoginOpen.value = true
      })
    }
  },
})

/* ---------- MiniMax「调用通道」选择 + 自建登录 ----------
 * 两态：标准端点（官方 OpenAI 兼容端点 + 自己的 API Key）/ MiniMax Code
 * （客户端同款 Anthropic 上游，鉴权用我们自建的 OAuth 登录态，只经本地转发器）。
 * 与智谱的通道选择相互独立：识别集合不重叠。
 */
const showMinimaxChannel = computed(() => supportsMinimaxChannel(draft.value))
const minimaxChannel = computed<MinimaxChannel>({
  get: () => minimaxChannelOf(draft.value) ?? 'standard',
  set: (value: MinimaxChannel) => {
    if (minimaxChannelOf(draft.value) === value) return
    applyMinimaxChannel(draft.value, value)
  },
})

/**
 * MiniMax Code 登录会话（自建 OAuth 设备码流程）。
 *
 * 凭据由 Rust 侧落在应用私有目录并自行刷新；前端只持有状态与到期时间，
 * 看不到 token 明文。
 */
const minimaxOauth = useMinimaxOauth(
  () => {
    toast(t('omp.minimaxLoginDone'), { type: 'success' })
  },
  (reason) => {
    toast(reason === 'timeout' ? t('omp.minimaxLoginTimeout') : reason, { type: 'warning' })
  },
  () => draft.value.id.trim(),
)

const minimaxLogin = computed(() => ({
  state: minimaxOauth.state.value,
  expiresAtMs: minimaxOauth.expiresAtMs.value,
}))

const minimaxLoginLabel = computed(() => {
  switch (minimaxLogin.value.state) {
    case 'valid':
      return t('omp.minimaxLoginValid')
    case 'expired':
      return t('omp.minimaxLoginExpired')
    default:
      return t('omp.minimaxLoginNone')
  }
})

/** 登录态到期时间（本地可读） */
const minimaxLoginExpiryText = computed(() => {
  const stamp = minimaxLogin.value.expiresAtMs
  if (!stamp) return ''
  return new Date(stamp).toLocaleString()
})

/** 发起登录：打开浏览器授权页并轮询结果 */
async function startMinimaxLogin(): Promise<void> {
  await minimaxOauth.start('cn')
}

/* ---------- z.ai 登录态（常驻展示 + 启动检查） ---------- */
const zaiAuth = ref<ZaiAuthStatus>({ state: 'none', account: '', capturedAt: '', plans: 0 })
const zaiAuthChecking = ref(false)

const zaiAuthLabel = computed(() => {
  if (zaiAuthChecking.value) return t('omp.zaiAuthChecking')
  switch (zaiAuth.value.state) {
    case 'valid':
      return zaiAuth.value.plans > 0
        ? t('omp.zaiAuthValidWithPlans', { n: zaiAuth.value.plans })
        : t('omp.zaiAuthValid')
    case 'expired':
      return t('omp.zaiAuthExpired')
    default:
      return t('omp.zaiAuthNone')
  }
})

/** 登录时刻的本地可读形式（跨天带上日期） */
const zaiAuthTimeText = computed(() => {
  const raw = zaiAuth.value.capturedAt
  if (!raw) return ''
  const date = new Date(raw)
  if (Number.isNaN(date.getTime())) return ''
  const hh = String(date.getHours()).padStart(2, '0')
  const mi = String(date.getMinutes()).padStart(2, '0')
  const sameDay = date.toDateString() === new Date().toDateString()
  return sameDay ? `${hh}:${mi}` : `${date.getMonth() + 1}-${date.getDate()} ${hh}:${mi}`
})

/**
 * 探一次登录态。返回 true 表示「可用」。
 *
 * `silent` = 启动时的静默检查（不弹错误）；用户在设置页手动点「重新检查」时
 * 要把结果说明白，所以后者会 toast。
 *
 * 结果按供应商归属：切换供应商的瞬间，上一家还在飞的探活可能后到，
 * 用序号把它丢掉，否则徽标会显示成上一家的结论（这正是本次缺陷的形态）。
 */
let zaiAuthProbeSeq = 0

async function recheckZaiAuth(manual = false): Promise<boolean> {
  if (!canInvokeCommands()) return false
  const providerId = draft.value.id.trim()
  // 供应商 id 还没填：没有档案可读，直接按未登录展示（不打扰、不发网络请求）
  if (!providerId) {
    zaiAuth.value = { state: 'none', account: '', capturedAt: '', plans: 0 }
    return false
  }
  const seq = ++zaiAuthProbeSeq
  zaiAuthChecking.value = true
  try {
    const status = await zaiAuthStatus(providerId)
    // 已经切到别的供应商：这次结果不属于当前界面，整个丢掉（含 toast）
    if (seq !== zaiAuthProbeSeq) return status.state === 'valid'
    zaiAuth.value = status
    if (manual) {
      const message =
        status.state === 'valid'
          ? t('omp.zaiAuthValid')
          : status.state === 'expired'
            ? t('omp.zaiAuthExpired')
            : t('omp.zaiAuthNone')
      toast(message, { type: status.state === 'valid' ? 'success' : 'info' })
    }
    return status.state === 'valid'
  } catch (error) {
    if (seq !== zaiAuthProbeSeq) return zaiAuth.value.state === 'valid'
    // 探活本身失败（网络断等）：不当成「未登录」，保持上一次的状态显示
    if (manual) {
      toast(t('omp.zaiAuthCheckFailed', { reason: error instanceof Error ? error.message : String(error) }), {
        type: 'warning',
      })
    }
    return zaiAuth.value.state === 'valid'
  } finally {
    if (seq === zaiAuthProbeSeq) zaiAuthChecking.value = false
  }
}

/** 登录向导拿到 key：写进草稿。站点仅用于日志排查，不改变已写好的端点。 */
function handleZaiLoginGranted(apiKey: string, site: ZaiSite): void {
  draft.value.apiKey = apiKey
  zaiLoginOpen.value = false
  console.info(`[models-panel] z.ai 登录完成（站点 ${site}），key 已填入草稿`)
  // 登录后顺手刷新状态行：用户立刻看到「已认证」而不是还挂着旧状态
  void recheckZaiAuth()
}

/* ---------- 控制台账号登录（配额 / 积分 / 重置券的凭据） ----------
 * 与上面的「模型调用」登录是两套凭据：配额数据读的是登录抓取得到的控制台会话
 * （`auth_capture` 的 `_token` Cookie），既不等于 API Key，也不等于 Coding Plan
 * 的 z.ai OAuth。此前这个入口只在悬浮面板取数失败时出现——账号登错但数据读得
 * 通的状态下，界面里没有任何地方能重新登录（2026-11-28 用户实测）。
 */
const accountLogin = useAccountLogin(
  () => draft.value,
  (reason) => toast(t('omp.accountLoginFailed', { reason }), { type: 'warning' }),
)
const accountLoginPreset = accountLogin.preset
const accountLoginState = accountLogin.state
const accountLoginAccount = accountLogin.account
const accountLoginCapturedAt = accountLogin.capturedAt
const accountLoginBusy = accountLogin.busy
let stopAccountLoginEvents: (() => void) | null = null
/** 事件监听在卸载后才落地时立即释放（listenChannel 的 unlisten 是异步回传的） */
let accountLoginEventsDisposed = false

async function startAccountLogin(): Promise<void> {
  if (await accountLogin.start()) {
    toast(t('omp.accountLoginWindowOpened'), { type: 'info' })
  }
}

/**
 * 换供应商就重探两条通道的登录态。
 *
 * 登录态是**按供应商**的（各自绑一个账号档案），切过去不重查就会把上一家的
 * 结论留在徽标上——「没登录却显示登录态可用」就是这么来的。
 *
 * 两种情况分开处理：
 * - 首次拿到 id（配置加载/新建供应商后填了 id）：直接探活，不必先清空；
 * - 真正的切换（id 从 A 变 B）：**立刻**清掉旧结论，再防抖去查——id 输入框
 *   逐字触发时不必每敲一个字符打一次网络。
 */
let authProbeTimer: ReturnType<typeof setTimeout> | null = null
watch(
  () => draft.value.id.trim(),
  (nextId, previousId) => {
    if (!nextId) return
    if (!previousId) {
      void recheckZaiAuth()
      void minimaxOauth.refresh()
      void accountLogin.refresh()
      return
    }
    // 立刻失效旧结论：等网络返回的这段时间也不能显示别家的状态
    zaiAuth.value = { state: 'none', account: '', capturedAt: '', plans: 0 }
    minimaxOauth.state.value = 'none'
    minimaxOauth.expiresAtMs.value = 0
    accountLogin.reset()
    if (authProbeTimer) clearTimeout(authProbeTimer)
    authProbeTimer = setTimeout(() => {
      authProbeTimer = null
      void recheckZaiAuth()
      void minimaxOauth.refresh()
      void accountLogin.refresh()
    }, 400)
  },
)

/** 通道/端点变化会改变供应商归属（MiniMax ↔ 智谱），账号档案跟着换 */
watch(
  () => accountLoginPreset.value,
  () => {
    if (draft.value.id.trim()) void accountLogin.refresh()
  },
)

/**
 * 未保存修改检测：保存成功后写入 `originalSnapshot`，`selectProvider` /
 * `startNewProvider` / 路由切换 / 窗口关闭前都先比对，避免误覆盖用户已编辑的内容。
 * 用 JSON 序列化做比较——draft 是浅克隆对象，字段顺序与 settings 项不一致也能命中差异。
 */
const originalSnapshot = ref<string>(JSON.stringify(draft.value))
const draftSnapshot = computed(() => JSON.stringify(draft.value))
const isDirty = computed(() => draftSnapshot.value !== originalSnapshot.value)

/**
 * 基准与草稿必须成对更新：基准得是「磁盘上的状态」，否则脏判定失真——
 * 留空串会让空表单也自判为有改动（进面板即弹确认，且永远弹不完）。
 */
function markClean(): void {
  originalSnapshot.value = JSON.stringify(draft.value)
}

/**
 * 显式指定基准：用于草稿内容本身就**应当**算未保存改动的场景
 * （导入/转自定义只是把内容填进编辑器，落盘要等用户点保存）。
 * 传「磁盘上的状态」——新建场景就是空供应商——脏标记才是真实差异比较。
 */
function markBaseline(persisted: OmpCustomProvider): void {
  originalSnapshot.value = JSON.stringify(persisted)
}

/** 复位为「新建供应商」空草稿并同步基准（空草稿也是合法编辑目标，只是内容为空） */
function resetDraft(): void {
  draft.value = blankProvider()
  markClean()
}

/** router 可能未挂载（外部预览 / 测试），安全兜底 */
const router = useRouter()
const routeGuardEnabled = computed(() => Boolean(router?.currentRoute.value))

/**
 * 未保存离开确认：保存 / 不保存由用户决定（两个按钮都继续，区别只在是否落盘）。
 * 「保存」= 先落盘草稿再继续（校验或落盘失败则留在原地）；「不保存」= 丢弃草稿继续；
 * ESC / 点关闭 / 点遮罩 = 留在原地——非破坏性手势不绑破坏性结果（手滑不该丢草稿）。
 * 其余设置页的基础配置走 store 即时持久化，不存在此确认——只有模型管理有草稿语义。
 */
async function ensureSavedOrConfirmed(): Promise<boolean> {
  if (!isDirty.value) return true
  const action = await confirmDialogAction({
    title: t('omp.unsavedTitle'),
    message: t('omp.unsavedMessage'),
    type: 'warning',
    confirmButtonText: t('common.save'),
    cancelButtonText: t('omp.unsavedDiscard'),
  })
  if (action === 'close') return false
  if (action === 'cancel') return true
  return saveProvider()
}

/** 浏览器关闭 / 刷新提示 */
function beforeUnloadHandler(event: BeforeUnloadEvent): void {
  if (!isDirty.value) return
  event.preventDefault()
  event.returnValue = ''
}

/** omp 侧供应商（按 provider 分组，来自目录快照）；与自定义撞 id 的去重（自定义优先） */
const ompProviders = computed(() => {
  const customIds = new Set(settings.providers.map((provider) => provider.id))
  const groups = new Map<string, OmpCatalogModel[]>()
  for (const model of settings.modelCatalog) {
    // 只列模型管理能表达的类型：搜索 / 小模型 / 评审类条目没有可编辑字段，
    // 混进来会凭空冒出 `web` 的 25 个搜索模型、`local` 的 8 个 tiny 模型卡片。
    if (!MANAGEABLE_KINDS.has(model.kind ?? 'chat')) continue
    // models.yml 里的供应商同样会出现在 omp 目录中：已在自定义列表里的不再重复成卡
    if (customIds.has(model.provider)) continue
    const list = groups.get(model.provider) ?? []
    list.push(model)
    groups.set(model.provider, list)
  }
  return [...groups.entries()]
    .map(([id, models]) => ({ id, models: models.sort((a, b) => a.id.localeCompare(b.id)) }))
    .sort((a, b) => a.id.localeCompare(b.id))
})

/**
 * omp 目录按 provider 分组（原始快照，**不过滤**自定义同 id 的部分）。
 * `ompProviders` 会把与自定义撞 id 的目录条目整个藏起来，但 omp 侧并不会：
 * models.yml 的自定义模型是按 provider+id **合并**进目录的（同名替换、其余保留），
 * 所以「列表里只留 2 个、会话选择器里却有十多个」是 omp 的真实行为，不是本面板丢了数据。
 * 目录快照要留着，才能把「列表外仍可选」的模型如实显示出来。
 */
const catalogByProvider = computed(() => {
  const groups = new Map<string, OmpCatalogModel[]>()
  for (const model of settings.modelCatalog) {
    const list = groups.get(model.provider) ?? []
    list.push(model)
    groups.set(model.provider, list)
  }
  return groups
})

/**
 * 同 id 供应商里「目录还有、列表没有」的模型。
 *
 * models.yml 的自定义模型是按 provider+id **合并**进 omp 内置目录的：撞名的供应商
 * 会把目录模型一并并入可用清单，列表里没写的模型在会话的模型选择器里照样能选。
 * 这里返回的模型只用于卡片计数如实展示 omp 的实际供给（ProviderEntry.builtinCount），
 * 界面上不再逐条列出——要往列表里加模型走「从 OMP 拉取」的候选弹窗。
 */
function builtinExtrasFor(providerId: string, configuredIds: Iterable<string>): OmpCatalogModel[] {
  const id = providerId.trim()
  if (!id) return []
  const configured = new Set<string>()
  for (const item of configuredIds) {
    const trimmed = item.trim()
    if (trimmed) configured.add(trimmed)
  }
  return (catalogByProvider.value.get(id) ?? [])
    .filter((model) => !configured.has(model.id))
    .sort((a, b) => a.id.localeCompare(b.id))
}

/** 统一供应商条目：自定义与内置同列（kind 只影响可编辑能力与删除语义） */
interface ProviderEntry {
  key: string
  kind: 'custom' | 'omp'
  id: string
  /** 展示名（models.yml 的 alias 优先，其次品牌名，最后 id；口径见 utils/provider-name.ts） */
  alias: string
  baseUrl: string
  api: string
  modelCount: number
  /** 自定义供应商在 models.yml 里显式声明的模型数（modelCount = 该值 + builtinCount） */
  customCount: number
  /** 同 id 的 omp 目录另外提供的模型数（会话里同样可选，删列表条目不会消失） */
  builtinCount: number
  hidden: boolean
  /** 已禁用：模型选择界面不再列出它，但卡片仍在（否则无法重新启用） */
  disabled: boolean
}

function providerActive(entry: ProviderEntry): boolean {
  return selection.value.kind === entry.kind && selection.value.id === entry.id
}

/** 图标按钮只显示垃圾桶时，用供应商名称补足可访问名称，避免多个删除按钮同名。 */
function providerActionLabel(entry: ProviderEntry): string {
  const action = entry.kind === 'custom' ? t('omp.providerDelete') : t('omp.providerRemoveLocal')
  return `${action}: ${entry.alias}`
}

/**
 * 电源按钮的无障碍名称与提示。
 *
 * 名称说「当前状态」（稳定不变，屏幕阅读器读出来是事实），
 * 提示说「点一下会怎样」（动作），两者不能混：名称随状态变会让读屏用户失去参照。
 */
function providerToggleLabel(entry: ProviderEntry): string {
  const state = entry.disabled ? t('omp.providerDisabledBadge') : t('omp.providerEnabledBadge')
  return `${entry.alias}：${state}`
}

/** 悬停提示：下一步动作 */
function providerToggleHint(entry: ProviderEntry): string {
  const action = entry.disabled ? t('omp.providerEnable') : t('omp.providerDisable')
  return `${action}: ${entry.alias}`
}

/**
 * 切换供应商启停。
 *
 * 只翻桌面端的 localStorage 标记（不写 omp 配置）：所有模型选择界面即时过滤。
 * 面板卡片照常留在列表里——禁用的供应商也必须能在这里点回来。
 *
 * **禁用前先查引用**：默认模型 / 模型角色 / 定时任务 / 自动切换规则 / 子代理 /
 * 降级链 / 配额源可能还指着这家。有失效引用时弹三态确认：清理并禁用 / 仅禁用 /
 * 取消。用户选「仅禁用」也照常禁用——引用留着，执行点会各自跳过它们
 * （不拦下发就只是把问题藏起来）。
 */
async function toggleProvider(entry: ProviderEntry): Promise<void> {
  // 电源按钮是「切换」：当前是启用的（disabled=false），点一下就变成禁用。
  const enabled = entry.disabled
  if (providerToggling.value) return
  providerToggling.value = true
  try {
    if (!enabled) {
      // 扫描子代理要 spawn，可能数秒：不加锁时连点会叠出多个确认弹窗。
      // 名单里要带上「即将被禁用的这一家」，否则查不到它名下的引用。
      const conflicts = await collectReferenceConflicts({
        withSubagents: true,
        disabledProviders: [...settings.disabledProviders, entry.id],
      }).catch(() => [])
      if (!(await confirmProviderDisable(conflicts))) return
    }
    settings.setProviderEnabled(entry.id, enabled)
    // 禁用 / 启用改变的是配额展示名单：立刻重播快照，球 / 面板 / 托盘不用等下一轮轮询
    quotaStore.broadcast()
    const name = entry.alias
    toast(enabled ? t('omp.providerEnabled', { name }) : t('omp.providerDisabled', { name }), { type: 'info' })
    // 刚刚清理过的引用不该还挂在提示条上
    void refreshReferenceConflicts()
  } finally {
    providerToggling.value = false
  }
}

/* ---------- 失效引用提示条 ----------
 * 禁用供应商是显式动作（有弹窗），模型被删是异步发生的（改 models.yml / omp 升级
 * 改名），所以还要一条常驻提示：面板打开时扫一次，有失效引用就摆在顶部。
 */
const referenceConflicts = ref<ReferenceConflict[]>([])
const referenceChecking = ref(false)
/** 启停流程进行中：扫描 + 确认弹窗期间挡住重复点击 */
const providerToggling = ref(false)

/** 扫描进行中又收到刷新请求：结束后补扫一次，不丢最后一次触发 */
let referenceRefreshQueued = false

/** 扫一次失效引用（面板挂载与保存供应商后调用；扫描失败静默，不打断面板） */
async function refreshReferenceConflicts(): Promise<void> {
  if (referenceChecking.value) {
    referenceRefreshQueued = true
    return
  }
  referenceChecking.value = true
  try {
    referenceConflicts.value = await collectReferenceConflicts({ withSubagents: true })
  } catch {
    referenceConflicts.value = []
  } finally {
    referenceChecking.value = false
  }
  if (referenceRefreshQueued) {
    referenceRefreshQueued = false
    await refreshReferenceConflicts()
  }
}

/** 供应商/模型保存或删除后：先重拉目录快照，再重扫失效引用（避免用旧目录误判） */
async function refreshReferenceConflictsAfterCatalogChange(): Promise<void> {
  await ensureModelCatalogFresh({ force: true }).catch(() => undefined)
  await refreshReferenceConflicts()
}

/** 提示条点击：先看清单再决定清理（与禁用时的三态弹窗同一份文案） */
async function openReferenceRepair(): Promise<void> {
  const conflicts = referenceConflicts.value
  if (conflicts.length === 0) return
  const action = await confirmDialogAction({
    title: t('omp.refConflictTitle'),
    message: `${t('omp.refConflictBody', { n: conflicts.length })} ${describeConflicts(conflicts)}`,
    type: 'warning',
    confirmButtonText: t('omp.refConflictRepair'),
    cancelButtonText: t('omp.refConflictKeep'),
  })
  if (action !== 'confirm') return
  const done = await applyReferenceRepair(conflicts)
  toast(t('omp.refConflictRepaired', { n: done }), { type: 'success' })
  await refreshReferenceConflicts()
}

const allEntries = computed<ProviderEntry[]>(() => {
  const hidden = new Set(settings.hiddenProviders)
  const disabled = new Set(settings.disabledProviders)
  const customs: ProviderEntry[] = settings.providers.map((provider) => {
    // 卡片计数给「omp 实际会供出来的总数」= 列表里的 + 同 id 目录另外提供的
    const builtin = builtinExtrasFor(provider.id, provider.models.map((model) => model.id))
    return {
      key: providerKey('custom', provider.id),
      kind: 'custom',
      id: provider.id,
      alias: providerDisplayName(provider.id, settings.providerAliasMap),
      baseUrl: provider.baseUrl,
      api: provider.api,
      modelCount: provider.models.length + builtin.length,
      customCount: provider.models.length,
      builtinCount: builtin.length,
      hidden: hidden.has(providerKey('custom', provider.id)),
      disabled: disabled.has(provider.id),
    }
  })
  const builtins: ProviderEntry[] = ompProviders.value.map((provider) => ({
    key: providerKey('omp', provider.id),
    kind: 'omp',
    id: provider.id,
    // 内置供应商没有 models.yml 的 alias：用品牌名（`openRouter` → `OpenRouter`），
    // 与模型选择器一级、用量统计同一口径
    alias: providerDisplayName(provider.id, settings.providerAliasMap),
    baseUrl: '',
    api: '',
    modelCount: provider.models.length,
    customCount: 0,
    builtinCount: 0,
    hidden: hidden.has(providerKey('omp', provider.id)),
    disabled: disabled.has(provider.id),
  }))
  return [...customs, ...builtins]
})

/**
 * 展示顺序：优先持久化顺序，新出现的条目追加到末尾（自定义在前）。
 * 排好序的内置供应商下次打开还在原位，不会被目录顺序顶回去。
 */
const orderedEntries = computed<ProviderEntry[]>(() =>
  orderProviders(allEntries.value, settings.providerOrder),
)

const visibleEntries = computed(() => orderedEntries.value.filter((entry) => !entry.hidden))
const hiddenCount = computed(() => orderedEntries.value.filter((entry) => entry.hidden).length)

/* ---------- 拖动重排：供应商卡片（MyUI v0.20.0 MyDraggableList） ---------- */

/**
 * 拖动只发生在**可见**卡片之间，但持久化的 `providerOrder` 是含隐藏项的完整顺序
 * （见 `mergeVisibleOrder` 注释里的同一约束）。所以这里把可见项的新顺序合并回去，
 * 隐藏项留在原位——否则「恢复全部」后顺序会乱。
 */
function onProviderReorder(items: ProviderEntry[]): void {
  const visibleKeys = items.map((entry) => entry.key)
  settings.setProviderOrder(mergeVisibleOrder(orderedEntries.value, visibleKeys, (entry) => !entry.hidden))
}

/* ---------- 拖动重排：模型表格行（MyUI v0.20.0 MyDraggableList） ---------- */

/**
 * 模型行的拖拽键：**不能直接用 `id`** —— 新增行的 id 是空串，多行会撞键让拖拽错乱；
 * 而用户正在编辑时 id 也会逐字变化。用「id + 当前位置」组合保证唯一且稳定。
 */
function modelRowKey(model: OmpCustomModel, index: number): string {
  return `${model.id || 'new'}@${index}`
}

/** 表格行拖动：只对自定义供应商生效（内置目录只读，顺序由 omp 决定） */
function onModelReorder(items: OmpCustomModel[]): void {
  draft.value.models = items
}

/* ---------- 能力列：图标方块代替文字标签 ---------- */

/**
 * 能力图标：沿用 myui 白名单（与模型选择器同一套图标语义）。
 * 文字标签在 150px 的能力列里放不下三行，会折行把行高撑开一倍。
 */
const CAP_ICONS = {
  reasoning: 'Thinking',
  image: 'Picture',
  tools: 'Tools',
} as const

/** 能力来源：自定义模型与目录模型的公共字段（后者没有 supportsTools） */
interface CapSource {
  reasoning?: boolean
  input?: string[]
  supportsTools?: boolean
}

/** 一个能力都没有时显示破折号，与同表其它空列（上下文/最大输出）保持一致 */
function hasCaps(model: CapSource): boolean {
  return Boolean(model.reasoning || model.input?.includes('image') || model.supportsTools)
}

/** 模型级协议 → i18n 键（与下拉选项共用一张表） */
const MODEL_API_LABEL_KEYS: Record<string, string> = {
  'openai-images': 'omp.modelApi_openai_images',
  'openrouter-images': 'omp.modelApi_openrouter_images',
  'openai-speech': 'omp.modelApi_openai_speech',
  'openai-transcriptions': 'omp.modelApi_openai_transcriptions',
  'openai-embeddings': 'omp.modelApi_openai_embeddings',
  'openrouter-rerank': 'omp.modelApi_openrouter_rerank',
}

/**
 * 输出类型徽标文案：`kind`（目录行）或模型级 `api`（草稿行）→ 展示文本。
 * 对话模型返回空串（不显示徽标——默认类型不需要占位）。
 *
 * 只给**短类型词**（生图 / 语音合成 …）：能力列只有 150px，写全「生图 · OpenRouter」
 * 会把操作列挤到重叠。完整协议名进 title。
 */
function kindBadge(kind?: string, api?: string | null): string {
  const key = kind?.trim() || ''
  if (key && key !== 'chat') {
    const labelKey = KIND_LABEL_KEYS[key]
    return labelKey ? t(labelKey) : key
  }
  const value = api?.trim()
  if (!value) return ''
  const short = MODEL_API_KIND[value]
  return short ? t(short) : value
}

/** 模型级协议 → 短类型词 i18n 键（徽标用；完整协议名见 MODEL_API_LABEL_KEYS） */
const MODEL_API_KIND: Record<string, string> = {
  'openai-images': 'omp.modelKindImage',
  'openrouter-images': 'omp.modelKindImage',
  'openai-speech': 'omp.modelKindTts',
  'openai-transcriptions': 'omp.modelKindStt',
  'openai-embeddings': 'omp.modelKindEmbedding',
  'openrouter-rerank': 'omp.modelKindRerank',
}

/** 模型级协议 → 完整展示名（徽标 title 用） */
function apiLabel(api?: string | null): string {
  const value = api?.trim()
  if (!value) return ''
  const labelKey = MODEL_API_LABEL_KEYS[value]
  return labelKey ? t(labelKey) : value
}

/**
 * 移除：自定义真删 models.yml；内置目录删不掉，退化为本地隐藏。
 *
 * 两条路都要二次确认：删除按钮是常显的（不再靠悬停才出现），点一下就直接生效
 * 太容易误触——真删不可逆，本地隐藏虽可从列表底部「恢复全部」找回，但卡片已经
 * 从眼前消失，用户第一反应是「我删掉了什么」。
 */
async function removeEntry(entry: ProviderEntry): Promise<void> {
  if (entry.kind === 'custom') {
    // 删除当前正在编辑的自定义供应商前若还有未保存改动，先确认
    if (selection.value.kind === 'custom' && selection.value.id === entry.id && isDirty.value) {
      const confirmed = await ensureSavedOrConfirmed()
      if (!confirmed) return
    }
    await removeProvider(entry.id)
    return
  }
  const confirmed = await confirmDialog({
    title: t('omp.providerRemoveLocal'),
    message: t('omp.providerRemoveLocalConfirm', { name: entry.alias }),
    type: 'warning',
  })
  if (!confirmed) return
  settings.hideProvider(entry.key)
  if (selection.value.kind === 'omp' && selection.value.id === entry.id) {
    selection.value = { kind: 'custom', id: '' }
    resetDraft()
  }
  toast(t('omp.providerHidden', { name: entry.alias }), { type: 'info' })
}

/** 恢复展示被本地移除的供应商 */
function restoreHidden(): void {
  settings.restoreProviders()
  toast(t('omp.providerRestored'), { type: 'info' })
}

/**
 * 内置供应商 → 自定义草稿：omp 内置目录是只读的（改不了也删不了），
 * 转成自定义后补上地址与 Key 保存，模型清单就能随便增删改。
 * 地址/线协议优先取同名预设（anthropic / openai / deepseek …），取不到则由用户填。
 */
function convertToCustom(providerId: string): void {
  const preset = OMP_PROVIDER_PRESETS.find((item) => item.id === providerId)
  const models = (ompProviders.value.find((item) => item.id === providerId)?.models ?? []).map((model) => ({
    id: model.id,
    alias: model.id,
    name: model.name || model.id,
    contextWindow: model.contextWindow,
    maxTokens: model.maxTokens,
    reasoning: model.reasoning,
    input: model.input,
    supportsTools: true,
  }))
  draft.value = {
    id: providerId,
    alias: providerId,
    baseUrl: preset?.baseUrl ?? '',
    apiKey: '',
    api: preset?.api ?? OMP_WIRE_APIS[0],
    authHeader: preset?.authHeader ?? false,
    models,
  }
  selection.value = { kind: 'custom', id: '' }
  // 转出的内容还没写进 models.yml：基准留空，脏标记如实反映「有待保存的改动」
  markBaseline(blankProvider())
  toast(t('omp.providerConverted', { name: providerDisplayName(providerId, settings.providerAliasMap), n: models.length }), { type: 'info' })
}

const selectedCustom = computed(() => settings.providers.find((item) => item.id === selection.value.id) ?? null)
const selectedOmp = computed(() => ompProviders.value.find((item) => item.id === selection.value.id) ?? null)
/** 当前选中供应商的 **id**（拼选择器、查模型档案用——不是展示名） */
const activeProviderId = computed(() => {
  if (selection.value.kind === 'custom') return selectedCustom.value?.id ?? ''
  return selectedOmp.value?.id ?? ''
})
/** 当前选中供应商的**展示名**（详情标题、提示文案用） */
const activeProviderName = computed(() =>
  activeProviderId.value
    ? providerDisplayName(activeProviderId.value, settings.providerAliasMap)
    : '',
)

const selectorOf = (providerId: string, modelId: string) => `${providerId}/${modelId}`

/** 卡片「默认」徽标：当前默认选择器属于该供应商 */
function isDefaultProvider(providerId: string): boolean {
  return settings.activeSelector.startsWith(`${providerId}/`)
}

/** 读取模型档案（缺失时给出默认：不打折、跟随 omp） */
function profileOf(providerId: string, modelId: string): ModelProfile {
  const key = selectorOf(providerId, modelId)
  return (
    settings.modelProfiles[key] ?? {
      modelId,
      contextWindow: 0,
      maxTokens: 0,
      reasoning: false,
      images: false,
      tools: true,
    }
  )
}

type DraftModelRow = { id: string; contextWindow?: number; maxTokens?: number; reasoning?: boolean; input?: string[] }

/** 表格行统一读取：自定义供应商走草稿行（随保存落盘 models.yml），omp 目录行走档案 store */
function rowProfile(row: DraftModelRow): ModelProfile {
  if (selection.value.kind === 'custom') {
    return {
      modelId: row.id,
      contextWindow: row.contextWindow ?? 0,
      maxTokens: row.maxTokens ?? 0,
      reasoning: row.reasoning ?? false,
      images: row.input ? row.input.includes('image') : false,
      tools: true,
    }
  }
  return profileOf(activeProviderId.value, row.id)
}

function isActive(providerId: string, modelId: string): boolean {
  return settings.activeSelector === selectorOf(providerId, modelId)
}

function setActive(providerId: string, modelId: string, profile?: Partial<ModelProfile>): void {
  if (profile) settings.setModelProfile(selectorOf(providerId, modelId), { modelId, ...profile })
  settings.setActiveSelector(selectorOf(providerId, modelId))
  toast(t('omp.defaultModelSet', { model: selectorDisplayName(selectorOf(providerId, modelId), settings.providerAliasMap) }), { type: 'success' })
}

/* ---------- 模型编辑对话框（全字段：id / 名称 / 上下文 / 最大输出 / 能力 / 设为默认） ---------- */

interface ModelEditForm {
  open: boolean
  index: number
  id: string
  name: string
  contextWindow: number
  maxTokens: number
  reasoning: boolean
  images: boolean
  tools: boolean
  setDefault: boolean
  /** 该模型的默认思考强度（空串 = 不指定，沿用「支持的最高档」策略） */
  thinkingLevel: string
  /** 输出类型 = 模型级 `api`（空串 = 跟随供应商，即对话模型） */
  outputApi: string
}

const modelEdit = ref<ModelEditForm>({
  open: false,
  index: -1,
  id: '',
  name: '',
  contextWindow: DEFAULT_CONTEXT_WINDOW,
  maxTokens: 0,
  reasoning: false,
  images: false,
  tools: true,
  setDefault: false,
  thinkingLevel: '',
  outputApi: '',
})

/**
 * 编辑框里的「默认思考强度」可选项：按**该模型自己的**上报清单收敛
 * （编辑模型 id 时清单随之变，避免给出该模型不接受的档）。
 * 行内没有思考规格（models.yml 自定义行通常不带 `thinking`）时用全量兜底。
 */
const modelEditThinkingOptions = computed<SelectOption[]>(() => {
  const spec = thinkingSpecForModelId(modelEdit.value.id)
  const levels = thinkingLevelsForSpec(modelEdit.value.reasoning, spec)
  return [
    { value: '', label: t('omp.modelThinkingAuto') },
    ...levels.map((level) => ({ value: level, label: level })),
  ]
})

/**
 * 取某个模型 id 的上报思考规格（模型管理里没有 OmpModelInfo，只有原始字段）。
 * 目录里的 `thinking` 是**未归一**的原始形态（CLI 通道是裸数组、RPC 是对象），
 * 所以经 `parseThinkingSpec` 过一道；取不到返回 undefined → 由调用方全量兜底。
 */
function thinkingSpecForModelId(modelId: string): OmpThinkingSpec | undefined {
  const id = modelId.trim()
  if (!id) return undefined
  return parseThinkingSpec(settings.modelCatalog.find((model) => model.id === id)?.thinking)
}

/* ---------- 内置供应商的「默认思考强度」 ----------
 * 内置目录只读，但默认档是桌面端偏好（存 modelProfiles），所以目录行也能设。
 * 档案键用该行所属供应商的 selector，与输入栏读 `settings.modelProfiles[selector]` 一致。
 */

/** 目录行对应的 selector（内置供应商的 provider id 就是它的 id） */
function catalogSelector(row: OmpCatalogModel): string {
  const provider = row.provider || activeProviderId.value
  return provider ? `${provider}/${row.id}` : row.id
}

/** 目录行当前配置的默认档（空串 = 跟随 omp） */
function catalogThinkingLevel(row: OmpCatalogModel): string {
  return settings.modelProfiles[catalogSelector(row)]?.thinkingLevel ?? ''
}

/** 目录行的可选档位：按该行上报的 thinking 规格收敛 */
function catalogThinkingOptions(row: OmpCatalogModel): SelectOption[] {
  const levels = thinkingLevelsForSpec(row.reasoning, parseThinkingSpec(row.thinking))
  return [
    { value: '', label: t('omp.modelThinkingAuto') },
    ...levels.map((level) => ({ value: level, label: level })),
  ]
}

function setCatalogThinkingLevel(row: OmpCatalogModel, value: unknown): void {
  const level = String(value ?? '').trim()
  settings.setModelProfile(catalogSelector(row), {
    modelId: row.id,
    thinkingLevel: level ? (level as ThinkingLevel) : undefined,
  })
}

function openModelEdit(index: number): void {
  if (selection.value.kind !== 'custom') return
  const row = draft.value.models[index]
  if (!row) return
  const profile = rowProfile(row as unknown as DraftModelRow)
  modelEdit.value = {
    open: true,
    index,
    id: row.id,
    name: row.name,
    contextWindow: profile.contextWindow || DEFAULT_CONTEXT_WINDOW,
    maxTokens: profile.maxTokens,
    reasoning: profile.reasoning,
    images: profile.images,
    tools: profile.tools,
    setDefault: isActive(activeProviderId.value, row.id),
    thinkingLevel: profile.thinkingLevel ?? '',
    outputApi: row.api?.trim() ?? '',
  }
}

function saveModelEdit(): void {
  const form = modelEdit.value
  const row = draft.value.models[form.index]
  if (!row) return
  const id = form.id.trim()
  if (!id) {
    toast(t('omp.modelFormIncomplete'), { type: 'warning' })
    return
  }
  row.id = id
  // 别名已不在 GUI 暴露编辑，但 models.yml 仍需要它（CLI 侧展示用），
  // 这里保留原值、只在为空时兜底 id —— 别因为 GUI 少了输入框就抹掉既有配置。
  row.alias = row.alias?.trim() || id
  row.name = form.name.trim()
  row.contextWindow = form.contextWindow > 0 ? form.contextWindow : DEFAULT_CONTEXT_WINDOW
  // 越界值不拦（用户有权试），但要当场说清后果：omp 会原样发 max_tokens，
  // 上游直接 400，且失败发生在每次请求上、与对话长短无关。
  if (outputTokensOutOfRange(form.maxTokens, row.contextWindow)) {
    toast(
      t('omp.modelMaxOutputOutOfRange', {
        value: formatTokenCount(form.maxTokens),
        limit: formatTokenCount(clampOutputTokens(form.maxTokens, row.contextWindow)),
      }),
      { type: 'warning' },
    )
  }
  row.maxTokens = form.maxTokens
  row.reasoning = form.reasoning
  row.input = form.images ? ['text', 'image'] : ['text']
  row.supportsTools = form.tools
  // 输出类型 = 模型级 api：非对话模型（生图/语音/向量/重排）全靠它，空值删键
  const outputApi = form.outputApi.trim()
  if (outputApi) row.api = outputApi
  else delete row.api
  // 归属供应商要取「即将落盘的那个 id」：新建供应商时 selection.id 还是空串，
  // activeProviderId 会返回 ''，setActive('', id) 会把 selector 写成 `/<model>`，
  // 之后所有新会话都带着这个畸形 selector 启动。
  const ownerId = draft.value.id.trim() || activeProviderId.value
  // 默认思考强度是桌面端偏好（存 modelProfiles，不写 models.yml）：
  // 编辑时模型 id 可能被改，档案按新 id 落，旧 id 的档案留给 removeProvider/清空逻辑。
  // 留空 / 取消勾选「推理」时写 undefined：JSON 序列化会丢掉该键，回到「跟随 omp 最高档」。
  if (ownerId) {
    const level = form.reasoning ? form.thinkingLevel.trim() : ''
    settings.setModelProfile(selectorOf(ownerId, id), {
      modelId: id,
      thinkingLevel: level ? (level as ThinkingLevel) : undefined,
    })
  }
  if (form.setDefault && ownerId && !isActive(ownerId, id)) {
    setActive(ownerId, id)
  }
  modelEdit.value.open = false
}

/* ---------- 快捷导入（预设供应商目录） ---------- */

const presetOpen = ref(false)
const presetKeyword = ref('')
const presetRegion = ref<'all' | 'cn' | 'global' | 'local'>('all')

const presetRegions = computed(() => [
  { value: 'all' as const, label: t('omp.presetRegionAll') },
  { value: 'cn' as const, label: t('omp.presetRegionCn') },
  { value: 'global' as const, label: t('omp.presetRegionGlobal') },
  { value: 'local' as const, label: t('omp.presetRegionLocal') },
])

/** 预设列表：按区域筛选 + 关键字匹配 id / 名称 / 地址 */
const presetList = computed(() => {
  const keyword = presetKeyword.value.trim().toLowerCase()
  return OMP_PROVIDER_PRESETS.filter((preset) => {
    if (presetRegion.value !== 'all' && preset.region !== presetRegion.value) return false
    if (!keyword) return true
    return `${preset.id} ${preset.name} ${preset.baseUrl}`.toLowerCase().includes(keyword)
  })
})

/** 该预设是否已存在于本地配置（按钮文案：导入 / 合并模型） */
function presetInstalled(id: string): boolean {
  return settings.providers.some((provider) => provider.id === id)
}

function openPresetDialog(): void {
  presetKeyword.value = ''
  presetOpen.value = true
}

/**
 * 导入预设：
 * - 未安装 → 预填到右侧编辑器（**不直接落盘**：omp 的供应商缺 apiKey 不可用，
 *   等用户粘贴 Key 后再保存）；
 * - 已安装 → 只补缺失的预置模型并立即落盘（保留用户改过的条目与已有 Key）。
 */
async function importPreset(preset: OmpProviderPreset): Promise<void> {
  const existing = settings.providers.find((provider) => provider.id === preset.id)
  if (!existing) {
    draft.value = presetToProvider(preset)
    selection.value = { kind: 'custom', id: '' }
    presetOpen.value = false
    // 预填草稿但**不落盘**：这份内容是待保存的编辑（用户还要粘 Key），基准留空保持脏状态
    markBaseline(blankProvider())
    toast(preset.keyless ? t('omp.presetImportedKeyless', { name: preset.name }) : t('omp.presetImported', { name: preset.name }), {
      type: 'success',
    })
    return
  }
  const merged: OmpCustomProvider = JSON.parse(JSON.stringify(existing))
  const added = mergePresetModels(merged, preset)
  draft.value = merged
  selection.value = { kind: 'custom', id: existing.id }
  presetOpen.value = false
  if (added === 0) {
    // 没补进任何模型 = 草稿仍等于已落盘内容，不能留下假的「未保存」标记
    markClean()
    toast(t('omp.presetNoNewModels'), { type: 'info' })
    return
  }
  try {
    await saveModelsProvider(merged)
    // 必须存独立副本：draft.value 就是 merged 的同一引用，store 存引用后
    // 表单每次按键都会写穿到 store/localStorage，「不保存」彻底失效
    settings.upsertProvider(JSON.parse(JSON.stringify(merged)))
    markClean()
    // 预设补进来的模型同样改了 models.yml，共享目录快照标脏
    settings.invalidateModelCatalog()
    void refreshReferenceConflictsAfterCatalogChange()
    void refreshAllSessionModels()
    notifyConfigUpdatedIfRunning()
    // 预设带入的新模型也要有压缩阈值
    void ensureCompactThresholds(merged)
    toast(t('omp.presetMerged', { n: added }), { type: 'success' })
  } catch (error) {
    errorText.value = error instanceof Error ? error.message : t('omp.providerSaveFailed')
  }
}

/** 打开预设的密钥申请页（系统浏览器） */
async function openConsole(preset: OmpProviderPreset): Promise<void> {
  if (!preset.consoleUrl) return
  try {
    await openExternalUrl(preset.consoleUrl)
  } catch (error) {
    toast(error instanceof Error ? error.message : t('omp.appOpenFailed'), { type: 'warning' })
  }
}

/** 「导入配置」入口：从其它工具（ClaudeCode / OpenCode / ZCode / OMP / Qoder / WorkBuddy）导入 */
function openImportDialog(): void {
  // 每次开窗都清空候选：不复位的话会残留上一次导入的结果，
  // 用户在没重新导入的情况下就能直接「采用」到上次的供应商
  importCandidates.value = []
  importOpen.value = true
}

/* ---------- 供应商操作 ---------- */

async function selectProvider(kind: 'custom' | 'omp', id: string): Promise<void> {
  // 切换前若还有未保存改动，先确认
  if (isDirty.value) {
    const ok = await ensureSavedOrConfirmed()
    if (!ok) return
  }
  selection.value = { kind, id }
  if (kind === 'custom') {
    const found = settings.providers.find((item) => item.id === id)
    const next = found ? JSON.parse(JSON.stringify(found)) : blankProvider()
    // 老配置兼容：alias 缺失/空 → 兜底 id（localStorage 里持久化的老数据没有 alias 字段）
    if (!next.alias?.trim() && next.id) next.alias = next.id
    next.models = next.models.map((m: OmpCustomModel) => ({ ...m, alias: m.alias || m.id }))
    draft.value = next
    markClean()
  } else {
    // 内置供应商不参与编辑，draft 复位
    resetDraft()
  }
}

async function startNewProvider(): Promise<void> {
  if (isDirty.value) {
    const ok = await ensureSavedOrConfirmed()
    if (!ok) return
  }
  selection.value = { kind: 'custom', id: '' }
  resetDraft()
}

function addDraftModel() {
  draft.value.models.push(blankModel())
}

function removeDraftModel(index: number) {
  draft.value.models.splice(index, 1)
}

/** 保存当前草稿（校验 + 落盘 + 同步会话目录）；返回是否成功（离开确认据此决定去留） */
async function saveProvider(): Promise<boolean> {
  const provider = draft.value
  if (!provider.id.trim() || !provider.baseUrl.trim() || !provider.api) {
    toast(t('omp.providerFormIncomplete'), { type: 'warning' })
    return false
  }
  // Coding Plan 通道的 Key 只能由登录换取：没有它就存下去只会得到一个不可用的供应商
  // （该通道的额度在 billing 平面，普通 bigmodel key 不被那条链路接受）。
  if (zhipuChannelOf(provider) === 'plan' && !provider.apiKey.trim()) {
    toast(t('omp.zaiAuthNeededForSave'), { type: 'warning' })
    zaiLoginOpen.value = true
    return false
  }
  if (provider.models.some((model) => !model.id.trim())) {
    toast(t('omp.modelFormIncomplete'), { type: 'warning' })
    return false
  }
  const id = provider.id.trim()
  // alias 兜底：缺省 = id（满足「没有的也用供应商 id 补全」约定）；?. 兼容老数据 undefined
  const alias = provider.alias?.trim() || id
  const payload: OmpCustomProvider = {
    ...provider,
    id,
    alias,
    baseUrl: provider.baseUrl.trim(),
    apiKey: provider.apiKey.trim(),
    models: provider.models.map((model) => {
      const mid = model.id.trim()
      return {
        ...model,
        id: mid,
        alias: model.alias?.trim() || mid,
        name: model.name.trim(),
      }
    }),
  }
  // ZCode 套餐通道走本地转发器：落盘前按转发器可用性改写 baseUrl 与请求头
  // （转发器在 → 127.0.0.1 + 令牌头；不在 → 远端 ultra 直连 fallback）。
  if (zhipuChannelOf(payload) === 'plan') {
    const wasProxied = isProxyPlanBaseUrl(payload.baseUrl)
    let proxy: ZcodeProxyInfo | null = null
    try {
      proxy = await zcodeProxyInfo()
    } catch {
      proxy = null
    }
    canonicalizePlanForSave(payload, proxy)
    if (!proxy && !wasProxied) toast(t('omp.planProxyFallback'), { type: 'info' })
  }
  // MiniMax Code 通道只能经本地转发器（鉴权走应用内自建登录态）：
  // 转发器不可用时拒绝保存，而不是落一个必然 401 的配置。
  if (minimaxChannelOf(payload) === 'code') {
    let proxy: ZcodeProxyInfo | null = null
    try {
      proxy = await zcodeProxyInfo()
    } catch {
      proxy = null
    }
    if (!canonicalizeMinimaxForSave(payload, proxy)) {
      toast(t('omp.minimaxCodeProxyUnavailable'), { type: 'warning' })
      return false
    }
  }
  saving.value = true
  errorText.value = ''
  try {
    // 浏览器预览下由 mock 层拦截（不落盘）
    await saveModelsProvider(payload)
    settings.upsertProvider(payload)
    // 落盘成功后补压缩阈值：新增模型按分档规则补上，已存在的键不动
    void ensureCompactThresholds(payload)
    selection.value = { kind: 'custom', id: payload.id }
    draft.value = JSON.parse(JSON.stringify(payload))
    markClean()
    // 落盘后通知所有在册 omp 会话重拉目录，让对话窗口的 ModelPicker 立刻看到新模型
    void refreshAllSessionModels()
    notifyConfigUpdatedIfRunning()
    // 共享目录快照（欢迎页 / 设置页默认模型）也标脏：否则回欢迎页仍是旧清单
    settings.invalidateModelCatalog()
    void refreshReferenceConflictsAfterCatalogChange()
    // 模型配置同步开着就把这次的改动推给同组其他电脑。
    // 失败只记日志不弹窗：同步是增强，不是保存的前置条件，用户不该被它打断。
    void pushModelsQuietly()
    toast(t('omp.providerSaved'), { type: 'success' })
    return true
  } catch (error) {
    errorText.value = error instanceof Error ? error.message : t('omp.providerSaveFailed')
    return false
  } finally {
    saving.value = false
  }
}

async function removeProvider(id: string) {
  // 如果删的就是当前编辑的供应商，且还有未保存修改，先确认
  if (selection.value.kind === 'custom' && selection.value.id === id && isDirty.value) {
    const ok = await ensureSavedOrConfirmed()
    if (!ok) return
  }
  const confirmed = await confirmDialog({
    title: t('omp.providerDelete'),
    message: t('omp.providerDeleteConfirm', { name: providerDisplayName(id, settings.providerAliasMap) }),
    type: 'warning',
  })
  if (!confirmed) return
  errorText.value = ''
  try {
    await deleteModelsProvider(id)
    settings.removeProvider(id)
    // 配额源配置独立于模型配置存在：不一起清掉的话，下一次刷新配额仍会查它并广播，
    // 已删的供应商就在悬浮面板 / 悬浮球上重新冒出来
    if (quotaStore.sources.some((item) => item.providerId === id)) {
      try {
        await quotaStore.saveSources(quotaStore.sources.filter((item) => item.providerId !== id))
      } catch (error) {
        console.warn('[models] 清理已删供应商的配额源失败', error)
      }
    }
    // 立刻重播过滤后的快照（同时刷新托盘 last_quota 缓存），不等下一轮轮询才摘掉这家
    quotaStore.broadcast()
    selection.value = { kind: 'custom', id: '' }
    resetDraft()
    void refreshAllSessionModels()
    notifyConfigUpdatedIfRunning()
    // 删掉的供应商可能还在共享目录快照里：标脏，回欢迎页/设置页时重拉
    settings.invalidateModelCatalog()
    void refreshReferenceConflictsAfterCatalogChange()
    // 同步开着就把删除也推出去（按 id 覆盖合并语义下，其他电脑上那份仍在，
    // 但共享桶里的这份已不含它）
    void pushModelsQuietly()
    // 孤儿阈值清理：把它在 compaction.modelThresholds 里的键一并删掉，
    // 否则以后重新导入同名供应商会凭空继承一条用户没设过的规则
    if (canInvokeCommands()) {
      try {
        await dropThresholdsForProvider(id)
      } catch {
        // 清理失败不影响删除本身；残留键只会在弹窗里显示为多余条目
      }
    }
    toast(t('omp.providerDeleted'), { type: 'info' })
  } catch (error) {
    errorText.value = error instanceof Error ? error.message : t('omp.providerSaveFailed')
  }
}

/* ---------- 连接测试 / 导入导出 ---------- */

const testing = ref(false)

/** 供应商连通性测试：GET {baseUrl}/models，成功显示延迟 */
async function testConnection(): Promise<void> {
  const base = draft.value.baseUrl.trim()
  if (!base) {
    toast(t('omp.providerFormIncomplete'), { type: 'warning' })
    return
  }
  testing.value = true
  try {
    const result = await testProviderConnection(base, draft.value.apiKey || undefined)
    if (result.ok) toast(`${t('omp.testOk')} · ${result.latencyMs}ms`, { type: 'success' })
    else toast(`${t('omp.testFail')}：${result.message}`, { type: 'warning' })
  } catch (error) {
    toast(error instanceof Error ? error.message : t('omp.testFail'), { type: 'warning' })
  } finally {
    testing.value = false
  }
}

const pulling = ref(false)

/**
 * 从 OpenRouter 目录批量补全元数据（上下文长度 / 输出上限 / 图片 / 推理）。
 * 供应商 `GET /models` 只回 id 清单，能力字段只能靠这一步；目录不可用时返回空映射，
 * 调用方回落默认值即可（不阻断导入）。
 */
async function metadataFor(ids: string[]): Promise<Map<string, ModelMetadataEntry>> {
  const map = new Map<string, ModelMetadataEntry>()
  if (!ids.length) return map
  try {
    const result = await lookupModelMetadata(ids)
    for (const [id, entry] of result.models) {
      if (entry.matched) map.set(id, entry)
    }
  } catch (error) {
    // 目录拉取失败不该挡住导入：退化为默认值，仅记录原因
    console.warn('[omp] OpenRouter 元数据查询失败', error)
  }
  return map
}

/** 元数据命中项 → models.yml 模型条目（未命中的字段回落缺省值） */
function modelFromMetadata(id: string, entry?: ModelMetadataEntry): OmpCustomModel {
  const base = presetModelToCustom({ id })
  if (!entry) return base
  const contextWindow = entry.contextLength && entry.contextLength > 0 ? entry.contextLength : base.contextWindow
  const outputLength = entry.outputLength && entry.outputLength > 0 ? entry.outputLength : base.maxTokens
  // 生图模型：OpenRouter 目录的 output_modalities 含 image 才是「能生图」（输入含
  // image 只是「能看图」）。协议按供应商端点选：OpenRouter 自己的 /images 走
  // openrouter-images，其余按 OpenAI 兼容的 /images/generations 走 openai-images。
  const outputApi = entry.outputModalities?.includes('image')
    ? openRouterEndpoint()
      ? 'openrouter-images'
      : 'openai-images'
    : undefined
  return {
    ...base,
    contextWindow,
    // OpenRouter 的 `top_provider.max_completion_tokens` 描述的是**它自己路由的上游**；
    // 用户填的 baseUrl 可能是另一家网关，上限未必一致。照抄会把越界值写进
    // models.yml，之后每次请求都吃上游 400（实测 `Invalid max_tokens value …
    // [1, 393216]`），所以按上下文窗口与目录声明双向收敛。
    maxTokens: clampOutputTokens(outputLength, contextWindow, entry.outputLength),
    reasoning: entry.reasoning ?? base.reasoning,
    input: entry.images ? ['text', 'image'] : base.input,
    ...(outputApi ? { api: outputApi } : {}),
  }
}

/** 当前草稿的 baseUrl 是否指向 OpenRouter（决定生图协议用 openrouter-images 还是 openai-images） */
function openRouterEndpoint(): boolean {
  return draft.value.baseUrl.toLowerCase().includes('openrouter.ai')
}

/**
 * 「获取模型列表」：GET {baseUrl}/models 读回真实清单后**弹出选择对话框**，
 * 默认勾选尚未导入的模型（已导入的不出现在候选里），确认后才写进草稿。
 * 候选的上下文 / 能力来自 OpenRouter 目录（拉取时一并查好，对话框里直接展示）。
 */
async function pullModels(): Promise<void> {
  const base = draft.value.baseUrl.trim()
  if (!base) {
    toast(t('omp.providerFormIncomplete'), { type: 'warning' })
    return
  }
  pulling.value = true
  try {
    const result = await listProviderModels(base, draft.value.apiKey || undefined, draft.value.api)
    if (!result.ok) {
      toast(t('omp.pullModelsFailed', { detail: result.message }), { type: 'warning' })
      return
    }
    const existing = new Set(draft.value.models.map((model) => model.id))
    const fresh = result.models.filter((id) => !existing.has(id))
    if (fresh.length === 0) {
      toast(t('omp.pullModelsEmpty', { n: result.models.length }), { type: 'info' })
      return
    }
    pullMeta.value = await metadataFor(fresh)
    // 生图端点补充来的模型：元数据查不到（它们不在 /models 目录里），但类型是确定的
    pullImageIds.value = new Set(result.imageModels ?? [])
    pullOptions.value = fresh
    // 默认取消全选：避免「整批全勾」误导入已知保留前缀的模型，用户手动勾自己想要的
    pullSelected.value = []
    pullQuery.value = ''
    pullOpen.value = true
  } catch (error) {
    toast(t('omp.pullModelsFailed', { detail: error instanceof Error ? error.message : '' }), { type: 'warning' })
  } finally {
    pulling.value = false
  }
}

/* ---------- 拉取结果选择导入 ---------- */

const pullOpen = ref(false)
const pullOptions = ref<string[]>([])
const pullSelected = ref<string[]>([])
/** 候选模型的目录元数据（拉取时查好；未命中的 id 不在表里 → 显示为「默认值」） */
const pullMeta = ref<Map<string, ModelMetadataEntry>>(new Map())
/** 来自 OpenRouter `/images/models` 的生图模型 id：元数据查不到，但类型确定 */
const pullImageIds = ref<Set<string>>(new Set())
/** 搜索关键字：部分供应商的 `/models` 会返回上百个条目，边搜边勾才选得动 */
const pullQuery = ref('')

/**
 * 过滤后的候选。供应商接口只回 id，所以匹配面就是 id 子串；
 * 全选与计数都基于这一份，勾选结果**跨过滤保留**（搜下一个词不必重勾一遍）。
 */
const pullVisible = computed(() => {
  const keyword = pullQuery.value.trim().toLowerCase()
  if (!keyword) return pullOptions.value
  return pullOptions.value.filter((id) => id.toLowerCase().includes(keyword))
})

const pullSelectedSet = computed(() => new Set(pullSelected.value))
const pullAllVisibleSelected = computed(
  () => pullVisible.value.length > 0 && pullVisible.value.every((id) => pullSelectedSet.value.has(id)),
)
const pullSomeVisibleSelected = computed(
  () => !pullAllVisibleSelected.value && pullVisible.value.some((id) => pullSelectedSet.value.has(id)),
)

/** 全选只作用于当前可见项：取消时也只摘掉可见的那些，不动其它过滤结果下的勾选 */
function togglePullVisible(checked: boolean): void {
  const next = new Set(pullSelected.value)
  for (const id of pullVisible.value) {
    if (checked) next.add(id)
    else next.delete(id)
  }
  pullSelected.value = [...next]
}

/** 候选行的一行说明：命中的显示真实规格，未命中的明说按默认值填入 */
function pullHint(id: string): string {
  // 生图端点补充来的模型：没有目录元数据，但类型确定，直接说明
  if (pullImageIds.value.has(id)) {
    return `${t('omp.modelKindImage')} · ${t('omp.pullMetaMiss')}`
  }
  const entry = pullMeta.value.get(id)
  if (!entry) return t('omp.pullMetaMiss')
  const parts: string[] = []
  if (entry.contextLength) parts.push(`${t('omp.modelContextWindow')} ${formatTokenCount(entry.contextLength)}`)
  if (entry.outputLength) parts.push(`${t('omp.modelMaxOutput')} ${formatTokenCount(entry.outputLength)}`)
  if (entry.reasoning) parts.push(t('omp.modelReasoning'))
  if (entry.images) parts.push(t('omp.modelImages'))
  if (entry.outputModalities?.includes('image')) parts.push(t('omp.modelKindImage'))
  return parts.join(' · ')
}

/** 元数据命中数：对话框标题下给出「已识别 n/m」，未命中的需要用户自己确认（口径 = 当前可见项） */
const pullMatchedCount = computed(
  () => pullVisible.value.filter((id) => pullMeta.value.has(id) || pullImageIds.value.has(id)).length,
)

function importPulledModels(): void {
  for (const id of pullSelected.value) {
    const entry = pullMeta.value.get(id)
    const model = modelFromMetadata(id, entry)
    // 生图端点来的模型（元数据查不到）也要落生图协议，否则会当对话模型写进 models.yml
    if (!model.api && pullImageIds.value.has(id)) {
      model.api = openRouterEndpoint() ? 'openrouter-images' : 'openai-images'
    }
    draft.value.models.push(model)
  }
  pullOpen.value = false
  toast(t('omp.pullModelsDone', { n: pullSelected.value.length }), { type: 'success' })
}

/* ---------- 从其它工具导入（ClaudeCode / OpenCode / ZCode / OMP / Qoder / WorkBuddy） ---------- */

const importOpen = ref(false)
const importingTool = ref('')
const importCandidates = ref<ImportedProviderInfo[]>([])

/** 导入来源清单（omp 与本应用共用 models.yml，只允许手动选文件避免覆盖自身配置） */
const IMPORT_SOURCES = [
  { source: 'claudecode', labelKey: 'omp.importSrcClaudecode', fileOnly: false },
  { source: 'opencode', labelKey: 'omp.importSrcOpencode', fileOnly: false },
  { source: 'zcode', labelKey: 'omp.importSrcZcode', fileOnly: false },
  { source: 'omp', labelKey: 'omp.importSrcOmp', fileOnly: true },
  { source: 'qoder', labelKey: 'omp.importSrcQoder', fileOnly: false },
  { source: 'workbuddy', labelKey: 'omp.importSrcWorkbuddy', fileOnly: false },
] as const

async function runToolImport(source: string, fileOnly: boolean): Promise<void> {
  let picked: string | undefined
  if (fileOnly) {
    picked = (await pickConfigFile(t('omp.importPickFile'))) ?? undefined
    if (!picked) return
  }
  importingTool.value = source
  try {
    importCandidates.value = await importProviderConfig(source, picked)
  } catch (error) {
    // 失败时也要清空：留着上一次的候选，用户会以为这次导入出了这些供应商
    importCandidates.value = []
    toast(error instanceof Error ? error.message : t('omp.importFailed'), { type: 'warning' })
    return
  } finally {
    importingTool.value = ''
  }
}

/** 候选供应商 → 右侧编辑草稿（与预设导入同款流程：补上 Key 后自行保存） */
async function adoptImported(provider: ImportedProviderInfo): Promise<void> {
  const meta = await metadataFor(provider.models)
  const existing = settings.providers.find((item) => item.id === provider.id)
  if (existing) {
    // 已有同名供应商：只补缺失的模型 id，保留已有条目与 Key
    const merged: OmpCustomProvider = JSON.parse(JSON.stringify(existing))
    const ids = new Set(merged.models.map((model) => model.id))
    let added = 0
    for (const id of provider.models) {
      if (ids.has(id)) continue
      merged.models.push(modelFromMetadata(id, meta.get(id)))
      added += 1
    }
    draft.value = merged
    selection.value = { kind: 'custom', id: existing.id }
    // 基准 = 磁盘上那份：补进了新模型才是真脏，没补进就不该留下假标记
    markBaseline(existing)
    toast(added > 0 ? t('omp.pullModelsDone', { n: added }) : t('omp.presetNoNewModels'), { type: 'info' })
  } else {
    draft.value = {
      id: provider.id,
      alias: provider.id,
      baseUrl: provider.baseUrl,
      apiKey: provider.apiKey,
      api: OMP_WIRE_APIS[0],
      // authHeader 只影响 omp 是否**额外**补一个 Authorization 头，对智谱端点与本地
      // 转发器都不起作用（后者只认 x-api-key），UI 已不再暴露该项，这里跟随 omp 默认。
      authHeader: false,
      models: provider.models.map((id) => modelFromMetadata(id, meta.get(id))),
    }
    selection.value = { kind: 'custom', id: '' }
    // 同样只是填进编辑器待用户补 Key，未落盘 → 基准留空
    markBaseline(blankProvider())
    toast(t('omp.importAdopted', { name: provider.id }), { type: 'success' })
  }
  importOpen.value = false
}

/**
 * 「补全元数据」：把当前草稿里仍是默认值的模型按 OpenRouter 目录重填
 * （上下文 200k / maxTokens 0 / 无图片能力 = 大概率从没匹配过）。
 * 用户已手改过的条目不动——只补缺，不覆盖。
 */
const enriching = ref(false)

async function enrichDraftModels(): Promise<void> {
  const targets = draft.value.models.filter(
    (model) => model.id.trim() && (!model.maxTokens || model.contextWindow === DEFAULT_CONTEXT_WINDOW),
  )
  if (!targets.length) {
    toast(t('omp.enrichNoTargets'), { type: 'info' })
    return
  }
  enriching.value = true
  try {
    const meta = await metadataFor(targets.map((model) => model.id.trim()))
    let filled = 0
    for (const model of draft.value.models) {
      const entry = meta.get(model.id.trim())
      if (!entry) continue
      const needsContext = !model.maxTokens || model.contextWindow === DEFAULT_CONTEXT_WINDOW
      if (!needsContext) continue
      if (entry.contextLength && entry.contextLength > 0) model.contextWindow = entry.contextLength
      // 与 modelFromMetadata 同一条收敛：目录值只当参考上界，不能越过上下文窗口
      if (entry.outputLength && entry.outputLength > 0) {
        model.maxTokens = clampOutputTokens(entry.outputLength, model.contextWindow, entry.outputLength)
      }
      model.reasoning = entry.reasoning ?? model.reasoning
      if (entry.images) model.input = ['text', 'image']
      // 生图能力同样只补缺：用户手填过模型级 api 的条目不动
      if (!model.api?.trim() && entry.outputModalities?.includes('image')) {
        model.api = openRouterEndpoint() ? 'openrouter-images' : 'openai-images'
      }
      filled += 1
    }
    toast(filled > 0 ? t('omp.enrichDone', { n: filled }) : t('omp.enrichNoMatch'), {
      type: filled > 0 ? 'success' : 'info',
    })
  } finally {
    enriching.value = false
  }
}

/* ---------- 导出配置 ---------- */

async function exportConfig(): Promise<void> {
  if (!isTauriRuntime()) {
    toast(t('omp.previewBanner'), { type: 'warning' })
    return
  }
  try {
    const { save } = await import('@tauri-apps/plugin-dialog')
    const path = await save({
      defaultPath: 'models.yml',
      filters: [{ name: 'models config', extensions: ['yml', 'yaml', 'json'] }],
    })
    if (!path) return
    await exportModelsConfig(path)
    toast(t('omp.exportDone'), { type: 'success' })
  } catch (error) {
    toast(error instanceof Error ? error.message : t('omp.exportFailed'), { type: 'warning' })
  }
}

/* ---------- 自动获取 ---------- */

async function loadConfig() {
  loading.value = true
  try {
    const snapshot = await readModelsConfig()
    configPath.value = snapshot.path
    for (const provider of snapshot.providers) settings.upsertProvider(provider)
    if (!selection.value.id && snapshot.providers.length > 0) selectProvider('custom', snapshot.providers[0].id)
  } catch (error) {
    errorText.value = error instanceof Error ? error.message : t('omp.detectFail')
  } finally {
    loading.value = false
  }
}

/**
 * 拉取目录并缓存：silent = 后台静默（已有缓存时用），不转圈、不弹提示、失败不报红。
 * 订阅登录等明确刷新场景传 silent = false，给出成功/失败反馈。
 *
 * 取数走共享的 ensureModelCatalogFresh（TTL/工作区判定与 single-flight 都收口在那里），
 * 这里只补面板自己的副作用：默认选中项回填与提示。
 */
async function fetchModelMeta(options: { silent?: boolean; force?: boolean } = {}): Promise<void> {
  const silent = options.silent === true
  if (!silent) errorText.value = ''
  try {
    const models = await ensureModelCatalogFresh({ force: options.force })
    if (!selection.value.id && models.length > 0) selectProvider('omp', models[0].provider)
    if (!silent) toast(t('omp.modelMetaFetched', { n: models.length }), { type: 'success' })
    // 目录刚刷新过：「模型还在不在」的判据变了，失效引用要重扫一遍
    void refreshReferenceConflicts()
  } catch (error) {
    if (!silent) errorText.value = error instanceof Error ? error.message : t('omp.detectFail')
  }
}

async function handleProviderAuthenticated(_provider: OmpLoginProvider): Promise<void> {
  await Promise.allSettled([
    fetchModelMeta({ force: true }),
    refreshAllSessionModels(),
  ])
}

onMounted(() => {
  void loadConfig()
  // 失效引用体检：目录快照就位后才判得准「模型还在不在」，这里先跑一次，
  // 目录刷新完成后再补一次（fetchModelMeta 的调用方各自触发，这里兜首帧）
  void refreshReferenceConflicts()
  // 有缓存就先渲染（进面板不再等 omp 冷启动）；缓存为空或过期才去拉，且有过期缓存时静默补
  const stale =
    Date.now() - settings.modelCatalogAt > MODEL_CATALOG_TTL_MS ||
    settings.modelCatalogWorkspace !== settings.activeWorkspace
  if (settings.modelCatalog.length === 0 || stale) {
    void fetchModelMeta({ silent: settings.modelCatalog.length > 0 })
  }
  // z.ai 登录态体检：每次进设置都探一次，让「Coding Plan 还能不能用」这一条
  // 在用户看到通道选择之前就是最新结论（失效时通道行会显示需重新登录）。
  // 静默进行：失败不弹错，顶多是状态行显示上一次的结论。
  void recheckZaiAuth()
  // MiniMax Code 登录态同理：进设置先探一次，通道行给出的状态才是当下结论。
  void minimaxOauth.refresh()
  // 控制台账号（配额 / 积分 / 重置券）：常驻状态行，进设置即刷新
  void accountLogin.refresh()
  // 登录窗口抓到 token 后刷新状态行：用户不必手动「重新检查」
  void listenChannel('auth://token-captured', () => {
    void accountLogin.refresh()
  }).then((off) => {
    if (accountLoginEventsDisposed) {
      off()
      return
    }
    stopAccountLoginEvents = off
  })
  // 登录抓 token：状态与捕获事件都由管理对话框自持，这里不再挂钩子
  // 关闭窗口 / 刷新浏览器：未保存时弹原生确认
  window.addEventListener('beforeunload', beforeUnloadHandler)
})

onDeactivated(() => {
  loginOpen.value = false
})

onBeforeUnmount(() => {
  accountLoginEventsDisposed = true
  window.removeEventListener('beforeunload', beforeUnloadHandler)
  if (authProbeTimer) clearTimeout(authProbeTimer)
  stopAccountLoginEvents?.()
  stopAccountLoginEvents = null
  stopProviderResize?.()
  stopProviderResize = null
})

/**
 * 路由切换守卫：跳到其它页面前若还有未保存修改，弹确认。
 * `to === from` 时 vue-router 不会调用守卫，可放心用在跳转场景。
 */
onBeforeRouteLeave(async () => {
  if (!routeGuardEnabled.value) return true
  return ensureSavedOrConfirmed()
})
</script>

<template>
  <div class="models-panel">
    <div class="panel-toolbar">
      <div class="toolbar-meta">
        <span class="toolbar-title">{{ t('omp.modelProviders') }}</span>
        <span v-if="configPath" class="toolbar-path" :title="configPath">{{ t('omp.modelsConfigPath') }}：{{ configPath }}</span>
      </div>
      <div class="toolbar-actions">
        <MyButton variant="primary" size="small" @click="openImportDialog">
          <template #prefix><MyIcon name="Download" /></template>
          {{ t('omp.importModelsTitle') }}
        </MyButton>
        <MyButton variant="secondary" size="small" @click="exportConfig">
          {{ t('omp.modelExport') }}
        </MyButton>
        <MyButton variant="secondary" size="small" @click="loginOpen = true">
          {{ t('omp.settingsLogin') }}
        </MyButton>
        <!-- 配额查询入口：作用于右侧当前选中的供应商（含 omp 内置供应商，如智谱）；登录抓取在配额对话框内 -->
        <MyButton
          variant="secondary"
          size="small"
          :disabled="!selection.id"
          :title="t('omp.quotaQuery')"
          @click="openQuotaDialog(selection.id, activeProviderName || selection.id)"
        >
          <template #prefix><MyIcon name="Odometer" /></template>
          {{ t('omp.quotaQuery') }}
        </MyButton>
        <!-- 压缩阈值管理：作用于全部模型（不随选中供应商变化），写入 omp 引擎配置 -->
        <MyButton variant="secondary" size="small" @click="openCompactDialog">
          <template #prefix><MyIcon name="Sliders" /></template>
          {{ t('omp.compactManage') }}
        </MyButton>
        <MyButton variant="secondary" size="small" @click="startNewProvider">
          <template #prefix><MyIcon name="Plus" /></template>
          {{ t('omp.providerAdd') }}
        </MyButton>
      </div>
    </div>

    <!-- 失效引用提示条：模型被删 / 供应商被禁用后，既有引用还指着它。
         常驻在这里而不是弹窗——这是「需要用户决定」而非「操作结果」。 -->
    <div v-if="referenceConflicts.length > 0" class="ref-conflict-bar">
      <MyIcon name="Warning" :size="15" decorative />
      <!-- role=status 只包播报文本：live region 里塞按钮会让读屏把操作项当状态播出来 -->
      <span class="ref-conflict-text" role="status">{{ t('omp.refConflictBar', { n: referenceConflicts.length }) }}</span>
      <span class="detail-flex" />
      <MyButton size="small" variant="secondary" @click="openReferenceRepair">
        {{ t('omp.refConflictReview') }}
      </MyButton>
    </div>

    <p v-if="errorText" class="panel-error" role="alert">{{ errorText }}</p>

    <div class="panel-body">
      <!-- 统一供应商列表：自定义（models.yml）与内置（omp 目录）同列，可排序 / 移除 -->
      <aside class="provider-list" :aria-busy="loading" v-loading="loading" :style="{ '--pl-width': `${providerListWidth}px` }">
        <div class="list-group-title">
          {{ t('omp.modelProviders') }}
          <span class="list-count">{{ visibleEntries.length }}</span>
        </div>
        <!-- 两个入口钉在顶部（不随列表滚动）：原先在底部，会话一多就得先滚到底才能新建 -->
        <div class="provider-add-row">
          <!-- 原快捷导入（13 家预设）并入自定义区：快捷引入 + 新建自定义供应商 -->
          <button type="button" class="provider-add" @click="openPresetDialog">
            <MyIcon name="Download" />
            {{ t('omp.quickImportPresets') }}
          </button>
          <button type="button" class="provider-add" @click="startNewProvider">
            <MyIcon name="Plus" />
            {{ t('omp.providerAdd') }}
          </button>
        </div>
        <!-- 只有卡片列表滚动（.provider-cards 自带 overflow）：标题与两个入口固定在上方 -->
        <!-- 拖动重排：MyUI v0.20.0 通用原语；handleOnly 让整卡仍可点击选中 -->
        <MyDraggableList
          :model-value="visibleEntries"
          item-key="key"
          handle-only
          class="provider-cards"
          @update:model-value="onProviderReorder"
        >
          <template #default="{ item: entry, dragging, handleProps }">
            <article
              class="provider-card"
              :class="{
                active: providerActive(entry),
                'is-dragging': dragging,
                'is-off': entry.disabled,
              }"
              @click="selectProvider(entry.kind, entry.id)"
            >
              <button
                type="button"
                class="provider-card-main"
                :aria-current="providerActive(entry) ? 'true' : undefined"
                :aria-label="entry.alias"
                @click.stop="selectProvider(entry.kind, entry.id)"
              >
                <span class="pc-head">
                  <!-- 拖动手柄：只有按住它才起拖，卡片主体仍可点击选中 -->
                  <span class="drag-grip" :title="t('omp.dragToReorder')" v-bind="handleProps" />
                  <!-- 自定义供应商不带 Connection 图标（用户反馈「无意义」），给 URL 文字腾空间；内置保留 Cpu 区分来源 -->
                  <MyIcon v-if="entry.kind === 'omp'" name="Cpu" class="pc-icon" />
                  <span class="pc-name" :title="entry.alias">{{ entry.alias }}</span>
                  <span v-if="isDefaultProvider(entry.id)" class="pc-badge">{{ t('omp.modelDefaultProvider') }}</span>
                  <span class="pc-flex" />
                  <!-- 计数 = omp 实际供出来的总数（同 id 的目录模型也算），悬停说明构成 -->
                  <span
                    class="pc-count"
                    :title="entry.builtinCount > 0 ? t('omp.providerCountHint', { custom: entry.customCount, builtin: entry.builtinCount }) : undefined"
                  >
                    {{ entry.modelCount }}
                  </span>
                </span>
                <span class="pc-meta">
                  <span class="pc-meta-text" :title="entry.baseUrl || entry.id">
                    {{
                      entry.kind === 'custom'
                        ? `${entry.baseUrl || '—'} · ${entry.api}`
                        : t('omp.providerBuiltinMeta', { n: entry.modelCount })
                    }}
                  </span>
                  <!-- 「已禁用」徽标放第二行：放第一行会把供应商名挤成首字母（卡片只有 236px 宽） -->
                  <span v-if="entry.disabled" class="pc-badge off-badge">{{ t('omp.providerDisabledBadge') }}</span>
                </span>
              </button>
              <!-- 上排右侧：只放默认供应商星标（常显，它是「谁是默认」的唯一指示） -->
              <div class="pc-actions-top">
                <button
                  type="button"
                  class="pc-action primary"
                  :class="{ 'is-primary': isPrimaryQuotaProvider(entry.id), 'is-disabled': !quotaEnabled(entry.id) }"
                  :aria-disabled="!quotaEnabled(entry.id)"
                  :aria-current="isPrimaryQuotaProvider(entry.id) ? 'true' : undefined"
                  :aria-label="primaryActionLabel(entry)"
                  :title="quotaEnabled(entry.id) ? primaryActionLabel(entry) : t('omp.quotaPrimaryNeedQuota')"
                  @click.stop="setPrimaryQuotaProvider(entry)"
                >
                  <svg width="14" height="14" viewBox="0 0 1024 1024" aria-hidden="true">
                    <!-- 实心 = 默认供应商，空心 = 可设但未选中（Element Plus 官方星形路径） -->
                    <path fill="currentColor" :d="starPath(entry.id)" />
                  </svg>
                </button>
              </div>
              <!-- 下排右侧：用量查询（量杯）+ 启用开关 + 删除，全靠右 -->
              <div class="pc-actions">
                <!-- 用量查询：量杯（MeasureCup 是 myui v1.6.0 起的库内图标） -->
                <button
                  type="button"
                  class="pc-action quota"
                  :class="{ 'is-on': quotaEnabled(entry.id) }"
                  :aria-label="quotaActionLabel(entry)"
                  :title="quotaActionHint(entry)"
                  @click.stop="openQuotaDialog(entry.id, entry.alias)"
                >
                  <MyIcon name="MeasureCup" :size="16" decorative />
                </button>
                <!-- 启用/禁用：常显（禁用态一眼可辨，且要能点回来）；不靠悬停 -->
                <button
                  type="button"
                  class="pc-action power"
                  :class="{ 'is-off': entry.disabled }"
                  :aria-pressed="entry.disabled ? 'false' : 'true'"
                  :aria-label="providerToggleLabel(entry)"
                  :title="providerToggleHint(entry)"
                  @click.stop="toggleProvider(entry)"
                >
                  <MyIcon name="Power" />
                </button>
                <!-- 删除：常显（破坏性操作，但它有二次确认弹窗兜底，藏起来反而让人
                     不知道它在哪；自定义=真删，内置=本地隐藏可恢复） -->
                <button
                  type="button"
                  class="pc-action danger"
                  :aria-label="providerActionLabel(entry)"
                  :title="entry.kind === 'custom' ? t('omp.providerDelete') : t('omp.providerRemoveLocal')"
                  @click.stop="removeEntry(entry)"
                >
                  <MyIcon name="Trash" />
                </button>
              </div>
            </article>
          </template>
        </MyDraggableList>
        <MyEmpty v-if="!loading && !errorText && visibleEntries.length === 0" compact :description="t('omp.noProviders')" :image-size="40" />
        <!-- 配额查询的入口在每个供应商卡片上（📊），不再有账户级全局卡片 -->
        <!-- 被本地移除的内置供应商可恢复（omp 目录本身删不掉，只能隐藏） -->
        <button v-if="hiddenCount > 0" type="button" class="list-hidden" @click="restoreHidden">
          {{ t('omp.providerHiddenCount', { n: hiddenCount }) }} · {{ t('omp.providerRestoreAll') }}
        </button>
      </aside>
      <!-- 供应商栏可拖宽：右侧竖条热区，双击回到默认宽度 -->
      <div
        class="provider-resizer"
        role="separator"
        aria-orientation="vertical"
        :aria-label="t('omp.providerListResize')"
        :aria-valuenow="providerListWidth"
        :aria-valuemin="PROVIDER_LIST_MIN_WIDTH"
        :aria-valuemax="PROVIDER_LIST_MAX_WIDTH"
        tabindex="0"
        @mousedown.prevent="startProviderResize"
        @keydown="onProviderResizerKeydown"
        @dblclick="resetProviderWidth"
      />

      <!-- 供应商详情（新建供应商时 draft.id 为空是正常态：直接渲染表单，不能用空态挡住） -->
      <section class="provider-detail">
        <MyEmpty v-if="selection.kind === 'omp' && !selectedOmp" :description="t('omp.selectProviderHint')" :image-size="60" />

        <template v-else>
          <header class="detail-head">
            <span class="detail-title">{{ activeProviderName || t('omp.providerAdd') }}</span>
            <el-tag size="small" effect="plain" type="info">
              {{ selection.kind === 'custom' ? t('omp.customProviders') : t('omp.ompModels') }}
            </el-tag>
            <span class="detail-flex" />
            <MyButton
              v-if="selection.kind === 'custom' && draft.baseUrl.trim()"
              variant="secondary"
              size="small"
              :loading="testing"
              @click="testConnection"
            >
              {{ t('omp.modelTest') }}
            </MyButton>
            <!-- 补全元数据：草稿里还是默认值的模型按 OpenRouter 目录重填（不覆盖手改项） -->
            <MyButton
              v-if="selection.kind === 'custom' && draft.models.length"
              variant="secondary"
              size="small"
              :loading="enriching"
              @click="enrichDraftModels"
            >
              <template #prefix><MyIcon name="MagicStick" /></template>
              {{ t('omp.enrichModels') }}
            </MyButton>
            <!-- 内置供应商：omp 目录只读 → 转为自定义后可自由增删改模型 -->
            <MyButton
              v-if="selection.kind === 'omp' && activeProviderId"
              variant="secondary"
              size="small"
              @click="convertToCustom(activeProviderId)"
            >
              <template #prefix><MyIcon name="Swap" /></template>
              {{ t('omp.providerConvert') }}
            </MyButton>
            <el-button v-if="selection.kind === 'custom' && activeProviderId" size="small" text type="danger" @click="removeProvider(activeProviderId)">
              {{ t('omp.remove') }}
            </el-button>
          </header>

          <!-- 自定义供应商：连接配置 -->
          <section v-if="selection.kind === 'custom'" class="detail-section connection-section">
            <div class="section-head">
              <div class="section-heading connection-heading">
                <span class="section-title">{{ t('omp.providerConnectionTitle') }}</span>
                <span class="section-hint">{{ t('omp.providerConnectionHint') }}</span>
              </div>
            </div>
            <div class="detail-form">
              <label class="field">
                <span class="field-label">
                  {{ t('omp.providerId') }}
                  <span class="field-required" aria-hidden="true">*</span>
                </span>
                <el-input
                  v-model="draft.id"
                  size="small"
                  required
                  :aria-required="true"
                  :aria-label="t('omp.providerId')"
                  placeholder="my-gateway"
                  :disabled="Boolean(selectedCustom)"
                />
              </label>
              <label class="field">
                <span class="field-label">
                  {{ t('omp.providerAlias') }}
                  <span class="field-optional">{{ t('omp.optional') }}</span>
                </span>
                <el-input
                  v-model="draft.alias"
                  size="small"
                  :aria-label="t('omp.providerAlias')"
                  :placeholder="t('omp.providerAliasHint')"
                />
              </label>
              <label class="field">
                <span class="field-label">
                  {{ t('omp.providerApi') }}
                  <span class="field-required" aria-hidden="true">*</span>
                </span>
                <div class="field-select" role="group" :aria-label="t('omp.providerApi')" aria-required="true">
                  <el-select
                    v-model="draft.api"
                    size="small"
                    :aria-label="t('omp.providerApi')"
                    class="field-control"
                  >
                    <el-option v-for="api in OMP_WIRE_APIS" :key="api" :label="api" :value="api" />
                  </el-select>
                </div>
              </label>
              <label class="field">
                <span class="field-label">
                  {{ t('omp.providerBaseUrl') }}
                  <span class="field-required" aria-hidden="true">*</span>
                </span>
                <el-input
                  v-model="draft.baseUrl"
                  size="small"
                  required
                  :aria-required="true"
                  :aria-label="t('omp.providerBaseUrl')"
                  placeholder="https://api.example.com/v1"
                />
              </label>
              <!--
                Coding Plan 通道的 Key 由登录换取，不让手填：用户手填一把 bigmodel 的
                普通 key 会静默覆盖自动换来的 zcode-api-key，而后者才是参与系数类活动的
                那把。MiniMax Code 通道同理（鉴权走应用内自建登录，key 只是占位）。
                其余通道保留手填（标准端点的 Key 必须自己填）。
              -->
              <label v-if="(zcodeChannel !== 'plan' || !showZcodeParity) && (minimaxChannel !== 'code' || !showMinimaxChannel)" class="field">
                <span class="field-label">
                  {{ t('omp.providerApiKey') }}
                  <span class="field-optional">{{ t('omp.optional') }}</span>
                </span>
                <el-input
                  v-model="draft.apiKey"
                  size="small"
                  type="password"
                  show-password
                  :aria-label="t('omp.providerApiKey')"
                  :placeholder="t('omp.providerApiKeyHint')"
                />
              </label>
              <!-- 智谱专属：按端点识别显示，切换后 baseUrl/api 随之变化（输入框里可见） -->
              <label v-if="showZcodeParity" class="field">
                <span class="field-label">{{ t('omp.zcodeChannelLabel') }}</span>
                <div class="field-select" role="group" :aria-label="t('omp.zcodeChannelLabel')">
                  <el-select
                    v-model="zcodeChannel"
                    size="small"
                    :aria-label="t('omp.zcodeChannelLabel')"
                    class="field-control"
                  >
                    <el-option :label="t('omp.zcodeChannelStandard')" value="standard" />
                    <el-option :label="t('omp.zcodeChannelAnthropic')" value="anthropic" />
                    <el-option :label="t('omp.zcodeChannelPlan')" value="plan" />
                  </el-select>
                </div>
              </label>
              <!--
                MiniMax 专属：标准端点（自己的 API Key）或 MiniMax Code（借用桌面
                客户端登录态，经本地转发器）。识别按端点，不按 provider id。
              -->
              <label v-if="showMinimaxChannel" class="field">
                <span class="field-label">{{ t('omp.zcodeChannelLabel') }}</span>
                <div class="field-select" role="group" :aria-label="t('omp.zcodeChannelLabel')">
                  <el-select
                    v-model="minimaxChannel"
                    size="small"
                    :aria-label="t('omp.zcodeChannelLabel')"
                    class="field-control"
                  >
                    <el-option :label="t('omp.minimaxChannelStandard')" value="standard" />
                    <el-option :label="t('omp.minimaxChannelCode')" value="code" />
                  </el-select>
                </div>
                <p v-if="minimaxChannel === 'code'" class="field-hint">
                  {{ t('omp.minimaxChannelCodeHint') }}
                </p>
              </label>
              <!--
                MiniMax Code 通道的登录态常驻行：自建 OAuth（设备码）登录，凭据由
                Rust 侧落在应用私有目录。这里只显示状态与操作入口，不显示 token。
              -->
              <div v-if="showMinimaxChannel && minimaxChannel === 'code'" class="field-inline zai-auth-row">
                <span class="zai-auth-badge" :class="`is-${minimaxLogin.state}`" role="status">
                  {{ minimaxLoginLabel }}
                </span>
                <span v-if="minimaxLogin.expiresAtMs" class="zai-auth-time">
                  {{ minimaxLoginExpiryText }}
                </span>
                <span v-if="minimaxOauth.userCode.value" class="zai-auth-account">
                  {{ t('omp.minimaxLoginUserCode', { code: minimaxOauth.userCode.value }) }}
                </span>
                <span class="detail-flex" />
                <MyButton variant="secondary" size="small" :loading="minimaxOauth.busy.value" @click="startMinimaxLogin">
                  <MyIcon name="Key" :size="13" decorative />
                  {{ minimaxLogin.state === 'none' ? t('omp.minimaxLogin') : t('omp.minimaxLoginAgain') }}
                </MyButton>
                <MyButton variant="secondary" size="small" @click="minimaxOauth.refresh()">
                  <MyIcon name="Refresh" :size="13" decorative />
                  {{ t('omp.minimaxLoginRecheck') }}
                </MyButton>
              </div>
              <!--
                Coding Plan 通道的认证状态常驻行：切过来之后用户随时能看到
                「当前是已认证 / 需重新登录 / 从未登录」，以及登录的是哪个账号、
                什么时候登的。不藏在弹窗里——弹窗关了就再也看不到状态。
              -->
              <div v-if="zcodeChannel === 'plan'" class="field-inline zai-auth-row">
                <span class="zai-auth-badge" :class="`is-${zaiAuth.state}`" role="status">
                  {{ zaiAuthLabel }}
                </span>
                <span v-if="zaiAuth.account" class="zai-auth-account">{{ zaiAuth.account }}</span>
                <span v-if="zaiAuth.capturedAt" class="zai-auth-time">{{ zaiAuthTimeText }}</span>
                <!-- Key 是否已就位：该通道下输入框不显示，用这枚标记让用户知道能不能直接保存 -->
                <span v-if="draft.apiKey.trim()" class="zai-auth-key-ok">{{ t('omp.zaiAuthKeyReady') }}</span>
                <span v-else class="zai-auth-key-missing">{{ t('omp.zaiAuthKeyMissing') }}</span>
                <span class="detail-flex" />
                <MyButton variant="secondary" size="small" :loading="zaiAuthChecking" @click="recheckZaiAuth(true)">
                  <MyIcon name="Refresh" :size="13" decorative />
                  {{ t('omp.zaiAuthRecheck') }}
                </MyButton>
                <MyButton variant="primary" size="small" @click="zaiLoginOpen = true">
                  <MyIcon name="Key" :size="13" decorative />
                  {{ t('omp.zaiAuthLogin') }}
                </MyButton>
              </div>
              <!--
                控制台账号：配额 / 积分 / 重置券读的是这套会话（auth_capture 抓的
                `_token` Cookie），与上面的模型调用凭据（API Key / z.ai OAuth /
                MiniMax Code OAuth）是两套东西。常驻显示，登错账号时直接重登覆盖。
              -->
              <div v-if="accountLoginPreset" class="field-inline account-login-row">
                <span class="account-login-badge" :class="`is-${accountLoginState}`" role="status">
                  {{ accountLoginState === 'valid' ? t('omp.accountLoginStateValid') : t('omp.accountLoginStateNone') }}
                </span>
                <span v-if="accountLoginAccount" class="zai-auth-account">{{ accountLoginAccount }}</span>
                <span v-if="accountLoginCapturedAt" class="zai-auth-time">
                  {{ t('omp.accountLoginCapturedAt', { time: accountLoginCapturedAt }) }}
                </span>
                <span class="detail-flex" />
                <MyButton variant="secondary" size="small" :loading="accountLoginBusy" @click="startAccountLogin">
                  <MyIcon name="Key" :size="13" decorative />
                  {{ accountLoginState === 'valid' ? t('omp.accountLoginAgain') : t('omp.accountLogin') }}
                </MyButton>
              </div>
              <p v-if="accountLoginPreset" class="field-hint">{{ t('omp.accountLoginHint') }}</p>
            </div>
          </section>
          <section v-else class="detail-section connection-section readonly-section">
            <div class="section-head">
              <div class="section-heading">
                <span class="section-title">{{ t('omp.providerConnectionTitle') }}</span>
              </div>
            </div>
            <p class="detail-hint">{{ t('omp.ompProviderHint') }}</p>
          </section>

          <!-- 模型列表 -->
          <section class="detail-section models-section">
            <div class="model-head">
              <span class="model-head-title">{{ t('omp.modelListTitle') }}</span>
              <span class="detail-flex" />
              <!-- 获取模型列表：从供应商真实读回清单（与「添加模型」同属对这张表的操作） -->
              <MyButton
                v-if="selection.kind === 'custom' && draft.baseUrl.trim()"
                variant="secondary"
                size="small"
                :loading="pulling"
                @click="pullModels"
              >
                <template #prefix><MyIcon name="Download" /></template>
                {{ t('omp.pullModels') }}
              </MyButton>
              <MyButton v-if="selection.kind === 'custom'" variant="secondary" size="small" @click="addDraftModel">
                <template #prefix><MyIcon name="Plus" /></template>
                {{ t('omp.modelAdd') }}
              </MyButton>
              <MyButton v-if="selection.kind === 'custom'" variant="primary" size="small" :loading="saving" @click="saveProvider">
                {{ t('common.save') }}
              </MyButton>
            </div>

          <div class="model-table-wrap" :class="{ 'is-custom-scroll': selection.kind === 'custom' }">
            <!-- 表头：与行共用列宽类（mr-id / mr-name / ...），操作列 sticky 钉右 -->
            <div v-if="selection.kind === 'custom'" class="model-table-head">
              <span class="drag-grip-head" />
              <span class="mr-id-head">{{ t('omp.modelIdLabel') }}</span>
              <span class="mr-name-head">{{ t('omp.modelName') }}</span>
              <span class="mr-ctx-head">{{ t('omp.modelContextWindow') }}</span>
              <span class="mr-max-head">{{ t('omp.modelMaxOutput') }}</span>
              <span class="mr-caps-head">{{ t('omp.modelCaps') }}</span>
              <span class="mr-actions-head">{{ t('omp.modelActions') }}</span>
            </div>
            <!-- 自定义供应商：可拖动重排的行列表（MyUI v0.20.0 原语）。
                 不用 el-table：表格行由组件内部渲染，无法接入统一的拖拽手柄语义。 -->
            <MyDraggableList
              v-if="selection.kind === 'custom'"
              :model-value="draft.models"
              :item-key="modelRowKey"
              handle-only
              class="model-rows"
              @update:model-value="onModelReorder"
            >
              <template #default="{ item: row, index, dragging, handleProps }">
                <div class="model-row" :class="{ 'is-dragging': dragging }">
                  <span class="drag-grip" :title="t('omp.dragToReorder')" v-bind="handleProps" />
                  <el-input
                    v-model="row.id"
                    size="small"
                    :aria-label="t('omp.modelIdLabel')"
                    placeholder="glm-5.3-flash"
                    class="mr-id"
                  />
                  <el-input
                    v-model="row.name"
                    size="small"
                    :aria-label="t('omp.modelName')"
                    :placeholder="row.id || t('omp.modelNamePlaceholder')"
                    class="mr-name"
                  />
                  <el-input-number
                    :model-value="row.contextWindow"
                    size="small"
                    :min="0"
                    :step="1000"
                    controls-position="right"
                    :aria-label="t('omp.modelContextWindow')"
                    class="num-input mr-ctx"
                    @change="(value: number | undefined) => { row.contextWindow = value ?? 0 }"
                  />
                  <el-input-number
                    :model-value="row.maxTokens"
                    size="small"
                    :min="0"
                    :step="1000"
                    controls-position="right"
                    :aria-label="t('omp.modelMaxOutput')"
                    class="num-input mr-max"
                    @change="(value: number | undefined) => { row.maxTokens = value ?? 0 }"
                  />
                  <div class="caps mr-caps">
                    <span v-if="kindBadge(undefined, row.api)" class="cap-chip is-kind" :title="apiLabel(row.api)">
                      {{ kindBadge(undefined, row.api) }}
                    </span>
                    <span
                      v-if="row.reasoning"
                      class="cap-chip is-reasoning"
                      role="img"
                      :title="t('omp.modelReasoning')"
                      :aria-label="t('omp.modelReasoning')"
                    >
                      <MyIcon :name="CAP_ICONS.reasoning" :size="13" decorative />
                    </span>
                    <span
                      v-if="row.input?.includes('image')"
                      class="cap-chip is-image"
                      role="img"
                      :title="t('omp.modelImages')"
                      :aria-label="t('omp.modelImages')"
                    >
                      <MyIcon :name="CAP_ICONS.image" :size="13" decorative />
                    </span>
                    <span
                      v-if="row.supportsTools"
                      class="cap-chip is-tools"
                      role="img"
                      :title="t('omp.modelTools')"
                      :aria-label="t('omp.modelTools')"
                    >
                      <MyIcon :name="CAP_ICONS.tools" :size="13" decorative />
                    </span>
                    <span v-if="!hasCaps(row)" class="cap-empty">—</span>
                  </div>
                  <div class="mr-actions">
                    <el-button size="small" text type="primary" @click="openModelEdit(index)">{{ t('omp.modelEdit') }}</el-button>
                    <el-button size="small" text type="danger" @click="removeDraftModel(index)">{{ t('omp.remove') }}</el-button>
                  </div>
                </div>
              </template>
            </MyDraggableList>

            <!-- 内置供应商：omp 目录只读，顺序由 omp 决定，沿用表格 -->
            <el-table
              v-else
              :data="(selectedOmp?.models ?? []) as unknown as OmpCatalogModel[]"
              size="small"
              height="100%"
              class="model-table"
            >
            <el-table-column :label="t('omp.modelIdLabel')" min-width="180">
              <template #default="{ row }">
                <span class="model-id-cell">{{ row.id }}</span>
              </template>
            </el-table-column>

            <el-table-column :label="t('omp.modelName')" min-width="150">
              <template #default="{ row }">
                <span>{{ row.name || row.id }}</span>
              </template>
            </el-table-column>

            <el-table-column :label="t('omp.modelContextWindow')" width="140">
              <template #default="{ row }">
                <span>{{ row.contextWindow ? formatTokenCount(row.contextWindow) : '—' }}</span>
              </template>
            </el-table-column>

            <el-table-column :label="t('omp.modelMaxOutput')" width="130">
              <template #default="{ row }">
                <span v-if="!row.maxTokens">—</span>
                <!-- 越界值悬停说明后果：omp 原样发出，上游 400 -->
                <el-tooltip v-else-if="outputTokensOutOfRange(row.maxTokens, row.contextWindow)" :content="t('omp.modelMaxOutputOversize')" placement="top">
                  <span class="model-oversize">{{ formatTokenCount(row.maxTokens) }}</span>
                </el-tooltip>
                <span v-else>{{ formatTokenCount(row.maxTokens) }}</span>
              </template>
            </el-table-column>

            <el-table-column :label="t('omp.modelCaps')" width="190">
              <template #default="{ row }">
                <div class="caps">
                  <span v-if="kindBadge(row.kind)" class="cap-chip is-kind" :title="kindBadge(row.kind)">
                    {{ kindBadge(row.kind) }}
                  </span>
                  <span
                    v-if="row.reasoning"
                    class="cap-chip is-reasoning"
                    role="img"
                    :title="t('omp.modelReasoning')"
                    :aria-label="t('omp.modelReasoning')"
                  >
                    <MyIcon :name="CAP_ICONS.reasoning" :size="13" decorative />
                  </span>
                  <span
                    v-if="row.input?.includes('image')"
                    class="cap-chip is-image"
                    role="img"
                    :title="t('omp.modelImages')"
                    :aria-label="t('omp.modelImages')"
                  >
                    <MyIcon :name="CAP_ICONS.image" :size="13" decorative />
                  </span>
                  <span v-if="!hasCaps(row)" class="cap-empty">—</span>
                </div>
              </template>
            </el-table-column>

            <!-- 默认思考强度：内置供应商的模型只读（omp 目录改不了），但「默认档」
                 是桌面端偏好（存 modelProfiles），所以照样能在这里设 -->
            <el-table-column :label="t('omp.modelThinkingDefault')" width="180">
              <template #default="{ row }">
                <el-select
                  v-if="row.reasoning"
                  :model-value="catalogThinkingLevel(row)"
                  size="small"
                  class="catalog-thinking-select"
                  :aria-label="t('omp.modelThinkingDefault')"
                  @update:model-value="(value: unknown) => setCatalogThinkingLevel(row, value)"
                >
                  <el-option
                    v-for="option in catalogThinkingOptions(row)"
                    :key="option.value || 'auto'"
                    :label="option.label"
                    :value="option.value"
                  />
                </el-select>
                <span v-else class="cap-empty">—</span>
              </template>
            </el-table-column>
          </el-table>
          </div>
          </section>
        </template>
      </section>
    </div>

    <ProviderLoginDialog v-model="loginOpen" @authenticated="handleProviderAuthenticated" />

    <!-- 切到 Coding Plan 通道时的强制登录向导：拿不到 key 就不算切完 -->
    <ZaiLoginDialog v-model="zaiLoginOpen" :provider-id="draft.id.trim()" @granted="handleZaiLoginGranted" />

    <!-- 单个供应商的配额查询配置：凭据落应用私有配置目录（不在 localStorage） -->
    <QuotaQueryDialog
      v-if="quotaTarget"
      v-model="quotaOpen"
      :source="quotaTarget"
      @save="saveQuotaSource"
    />

    <!-- 压缩阈值管理：写 omp compaction.modelThresholds，作用于全部模型 -->
    <CompactThresholdDialog
      v-model="compactOpen"
      :targets="compactTargets"
      :provider-labels="compactProviderLabels"
    />

    <!-- 快捷导入：预设供应商目录（参考 cc-switch 模型管理界面） -->
    <MyDialog
      v-model="presetOpen"
      :title="t('omp.presetsTitle')"
      size="lg"
      hide-footer
      dismissable
    >
      <!-- 搜索 / 区域筛选冻结在顶部：只有下面的列表滚动（否则翻两页就找不到搜索框了） -->
      <div class="preset-toolbar">
        <el-input
          v-model="presetKeyword"
          size="small"
          clearable
          :placeholder="t('omp.presetsSearch')"
          :aria-label="t('omp.presetsSearch')"
          class="preset-search"
        />
        <div class="preset-regions">
          <button
            v-for="item in presetRegions"
            :key="item.value"
            type="button"
            class="preset-region"
            :class="{ active: presetRegion === item.value }"
            @click="presetRegion = item.value"
          >
            {{ item.label }}
          </button>
        </div>
      </div>

      <div class="preset-list">
        <article v-for="preset in presetList" :key="preset.id" class="preset-card">
          <header class="preset-head">
            <span class="preset-name">{{ preset.name }}</span>
            <span class="preset-id">{{ preset.id }}</span>
            <span v-if="preset.keyless" class="preset-tag">{{ t('omp.presetKeyless') }}</span>
            <span class="preset-flex" />
            <MyButton
              size="small"
              :variant="presetInstalled(preset.id) ? 'secondary' : 'primary'"
              @click="importPreset(preset)"
            >
              {{ presetInstalled(preset.id) ? t('omp.presetMerge') : t('omp.presetImport') }}
            </MyButton>
          </header>
          <p class="preset-meta" :title="preset.baseUrl">{{ preset.baseUrl }} · {{ preset.api }}</p>
          <p class="preset-models">
            <span>{{ preset.models.length ? t('omp.presetsModels', { n: preset.models.length }) : t('omp.presetsNoModels') }}</span>
            <button
              v-if="preset.consoleUrl"
              type="button"
              class="preset-link"
              @click="openConsole(preset)"
            >
              {{ t('omp.presetsConsole') }}
            </button>
          </p>
          <p v-if="preset.noteKey" class="preset-note">{{ t(preset.noteKey) }}</p>
        </article>
        <p v-if="presetList.length === 0" class="list-hint">{{ t('omp.presetsEmpty') }}</p>
      </div>
    </MyDialog>

    <!-- 导入配置：从其它工具的配置文件识别供应商 -->
    <MyDialog v-model="importOpen" :title="t('omp.importModelsTitle')" size="md" hide-footer dismissable>
      <p class="import-hint">{{ t('omp.importModelsHint') }}</p>
      <div class="import-sources">
        <article v-for="item in IMPORT_SOURCES" :key="item.source" class="import-source">
          <span class="import-name">{{ t(item.labelKey) }}</span>
          <span v-if="item.fileOnly" class="import-fileonly">{{ t('omp.importFileOnly') }}</span>
          <span class="import-flex" />
          <MyButton
            size="small"
            variant="secondary"
            :loading="importingTool === item.source"
            @click="runToolImport(item.source, item.fileOnly)"
          >
            {{ t('omp.importDirect') }}
          </MyButton>
          <MyButton size="small" variant="secondary" :disabled="importingTool === item.source" @click="runToolImport(item.source, true)">
            {{ t('omp.importPickFile') }}
          </MyButton>
        </article>
      </div>
      <template v-if="importCandidates.length > 0">
        <h4 class="import-result-title">{{ t('omp.importFound', { n: importCandidates.length }) }}</h4>
        <article v-for="provider in importCandidates" :key="provider.id" class="import-candidate">
          <div class="import-cand-main">
            <span class="import-cand-id">{{ provider.id }}</span>
            <span class="import-cand-meta" :title="provider.baseUrl">{{ provider.baseUrl || '—' }}</span>
          </div>
          <span class="import-cand-models">{{ t('omp.presetsModels', { n: provider.models.length }) }}</span>
          <MyButton size="small" variant="primary" @click="adoptImported(provider)">
            {{ t('omp.importAdopt') }}
          </MyButton>
        </article>
      </template>
    </MyDialog>

    <!-- 拉取结果选择导入（默认全选未导入的模型；规格来自 OpenRouter 目录） -->
    <MyDialog v-model="pullOpen" :title="t('omp.pullSelectTitle')" size="md" dismissable>
      <div class="pull-body">
        <p class="pull-hint">{{ t('omp.pullMetaHint', { matched: pullMatchedCount, total: pullVisible.length }) }}</p>
        <!-- 搜索与全选冻结在顶部：候选上百条时，只有下面的列表滚动 -->
        <div class="pull-toolbar">
          <el-input
            v-model="pullQuery"
            size="small"
            clearable
            :placeholder="t('omp.pullSearch')"
            :aria-label="t('omp.pullSearch')"
            class="pull-search"
          >
            <template #prefix><MyIcon name="Search" /></template>
          </el-input>
          <el-checkbox
            :model-value="pullAllVisibleSelected"
            :indeterminate="pullSomeVisibleSelected"
            @change="(checked: boolean | string | number) => togglePullVisible(Boolean(checked))"
          >
            {{ t('omp.pullSelectAll') }}
          </el-checkbox>
        </div>
        <p v-if="pullQuery.trim()" class="pull-count">
          {{ t('omp.pullFilteredCount', { shown: pullVisible.length, total: pullOptions.length }) }}
        </p>
        <el-checkbox-group v-model="pullSelected" class="pull-list">
          <el-checkbox v-for="id in pullVisible" :key="id" :value="id" :label="id">
            <span class="pull-item">
              <span class="pull-item-id">{{ id }}</span>
              <span class="pull-item-hint" :class="{ 'is-miss': !pullMeta.has(id) && !pullImageIds.has(id) }">{{ pullHint(id) }}</span>
            </span>
          </el-checkbox>
        </el-checkbox-group>
        <p v-if="pullVisible.length === 0" class="pull-empty">{{ t('omp.pullNoMatch') }}</p>
      </div>
      <template #footer>
        <MyButton variant="secondary" @click="pullOpen = false">{{ t('common.cancel') }}</MyButton>
        <MyButton variant="primary" :disabled="pullSelected.length === 0" @click="importPulledModels">
          {{ t('omp.pullImportSelected', { n: pullSelected.length }) }}
        </MyButton>
      </template>
    </MyDialog>

    <!-- 模型编辑：全字段（id / 名称 / 上下文 / 最大输出 / 能力 / 设为默认） -->
    <MyDialog v-model="modelEdit.open" :title="t('omp.modelEditTitle')" size="sm" dismissable>
      <div class="model-edit-form">
        <label class="edit-field">
          <span class="edit-label">{{ t('omp.modelIdLabel') }}</span>
          <el-input v-model="modelEdit.id" size="small" placeholder="glm-5.3-flash" />
        </label>
        <label class="edit-field">
          <span class="edit-label">{{ t('omp.modelName') }}</span>
          <el-input v-model="modelEdit.name" size="small" :placeholder="modelEdit.id || t('omp.modelNamePlaceholder')" />
        </label>
        <label class="edit-field">
          <span class="edit-label">{{ t('omp.modelContextWindow') }}</span>
          <el-input-number v-model="modelEdit.contextWindow" size="small" :min="0" :step="1000" controls-position="right" class="edit-num" />
        </label>
        <label class="edit-field">
          <span class="edit-label">{{ t('omp.modelMaxOutput') }}</span>
          <el-input-number v-model="modelEdit.maxTokens" size="small" :min="0" :step="1000" controls-position="right" class="edit-num" />
        </label>
        <label class="edit-field">
          <span class="edit-label">{{ t('omp.modelOutputType') }}</span>
          <el-select
            v-model="modelEdit.outputApi"
            size="small"
            :aria-label="t('omp.modelOutputType')"
            class="edit-select"
          >
            <el-option
              v-for="api in OMP_MODEL_OUTPUT_APIS"
              :key="api || 'chat'"
              :label="api ? t(`omp.modelApi_${api.replace(/-/g, '_')}`) : t('omp.modelApiChat')"
              :value="api"
            />
          </el-select>
        </label>
        <p class="edit-hint">{{ t('omp.modelOutputTypeHint') }}</p>
        <div class="edit-checks">
          <el-checkbox v-model="modelEdit.reasoning" size="small">{{ t('omp.modelReasoning') }}</el-checkbox>
          <el-checkbox v-model="modelEdit.images" size="small">{{ t('omp.modelImages') }}</el-checkbox>
          <el-checkbox v-model="modelEdit.tools" size="small">{{ t('omp.modelTools') }}</el-checkbox>
          <el-checkbox v-model="modelEdit.setDefault" size="small">{{ t('omp.modelSetDefault') }}</el-checkbox>
        </div>
        <!-- 默认思考强度：只在勾了「推理」时有意义（不支持思考的模型没有档位可选） -->
        <label v-if="modelEdit.reasoning" class="edit-field">
          <span class="edit-label">{{ t('omp.modelThinkingDefault') }}</span>
          <el-select
            v-model="modelEdit.thinkingLevel"
            size="small"
            :aria-label="t('omp.modelThinkingDefault')"
            class="edit-select"
          >
            <el-option
              v-for="option in modelEditThinkingOptions"
              :key="option.value || 'auto'"
              :label="option.label"
              :value="option.value"
            />
          </el-select>
        </label>
      </div>
      <template #footer>
        <MyButton variant="secondary" @click="modelEdit.open = false">{{ t('common.cancel') }}</MyButton>
        <MyButton variant="primary" @click="saveModelEdit">{{ t('common.save') }}</MyButton>
      </template>
    </MyDialog>
  </div>
</template>

<style scoped lang="scss">
.models-panel {
  // 撑满设置内容区可视高度：工具栏和左右工作台保持独立，模型表格内部滚动
  height: 100%;
  min-height: 0;
  display: flex;
  flex-direction: column;
  gap: $space-4;
}

.panel-toolbar {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: $space-3;
  padding: $space-3 $space-4;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-lg;
  background: var(--glass-bg);
  box-shadow: var(--shadow-sm);
}

.toolbar-meta {
  flex: 1 1 220px;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: $space-1;
}

.toolbar-title {
  font-size: $fs-xl;
  font-weight: 700;
  color: var(--text-primary);
}

.toolbar-path {
  font-family: $font-mono;
  font-size: $fs-xs;
  color: var(--text-disabled);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.toolbar-actions {
  display: flex;
  flex: 0 1 auto;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: $space-2;
}

.panel-error {
  flex-shrink: 0;
  margin: 0;
  font-size: $fs-xs;
  color: var(--danger);
}

/* 失效引用提示条：与错误条同一行高，但用警示色而非危险色（不是失败，是待处理） */
.ref-conflict-bar {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  gap: $space-2;
  margin: 0 $space-3 $space-2;
  padding: $space-2 $space-3;
  border: 1px solid var(--border-strong);
  border-radius: $radius-sm;
  background: var(--bg-elevated);
  color: var(--warning);
  font-size: $fs-xs;
}

.ref-conflict-text {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.panel-body {
  flex: 1;
  min-height: 0;
  display: flex;
  gap: $space-4;
}

.provider-list {
  flex-shrink: 0;
  min-height: 0;
  width: var(--pl-width, 246px);
  display: flex;
  flex-direction: column;
  gap: $space-2;
  box-sizing: border-box;
  padding: $space-3;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-lg;
  background: var(--glass-bg);
  box-shadow: var(--shadow-sm);
  /* 自身不滚：只有内部列表滚（见 .provider-cards），标题与两个入口常驻顶部 */
  overflow: hidden;
}

/* 供应商栏右缘拖拽手柄：与 AppShell / 工作台侧栏同一套交互。
   热区比可见线宽（10px 命中、2px 线），视觉上不压两栏之间的留白。 */
.provider-resizer {
  position: relative;
  flex: 0 0 10px;
  align-self: stretch;
  margin-inline: -5px;
  cursor: col-resize;

  &::after {
    position: absolute;
    inset-block: 0;
    left: 50%;
    width: 2px;
    border-radius: $radius-full;
    background: transparent;
    content: '';
    transform: translateX(-50%);
    transition: background $duration-fast $ease-out;
  }

  &:hover::after,
  &:focus-visible::after {
    background: var(--accent);
  }

  &:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 2px;
  }
}

.list-group-title {
  display: flex;
  align-items: center;
  gap: $space-2;
  margin: $space-1 0 $space-2;
  padding: 0 $space-1;
  font-size: $fs-xs;
  font-weight: 600;
  color: var(--text-tertiary);
}

.list-count {
  margin-left: auto;
  font-family: $font-mono;
  font-weight: 400;
  color: var(--text-disabled);
}

.list-hint {
  margin: 0;
  padding: 0 $space-1;
  font-size: $fs-xs;
  color: var(--text-disabled);
}

/* 被本地移除的内置供应商的恢复入口（只在有隐藏项时出现） */
.list-hidden {
  margin-top: $space-1;
  padding: 0 $space-1;
  border: none;
  background: transparent;
  color: var(--text-disabled);
  font-size: $fs-xs;
  text-align: left;
  cursor: pointer;

  &:hover {
    color: var(--accent);
  }
}

/* 卡片式供应商（对齐 zcode-assistant 模型管理）。
   滚动只发生在这里：标题与两个入口在 aside 里固定，列表再长也不用先滚到底才能新建。 */
.provider-cards {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  overflow-x: hidden;
  overscroll-behavior: contain;
  display: flex;
  flex-direction: column;
  gap: $space-2;
  margin-bottom: $space-1;
}

.provider-card {
  /* 删除按钮绝对定位在右上角，主选择入口仍覆盖整张卡片。 */
  position: relative;
  padding: 0;
  overflow: hidden;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-md;
  background: var(--surface-translucent);
  transition: border-color $duration-base $ease-out, background $duration-base $ease-out,
    box-shadow $duration-base $ease-out, transform $duration-base $ease-out;

  &:hover {
    border-color: var(--border-base);
    background: var(--surface-translucent-hover);
    transform: translateY(-1px);
  }

  &.active {
    border-color: var(--accent);
    background: var(--accent-subtle);
    box-shadow: inset 3px 0 0 var(--accent);
  }
}

.provider-card-main {
  display: flex;
  flex-direction: column;
  gap: $space-1;
  width: 100%;
  padding: $space-3;
  border: none;
  border-radius: inherit;
  background: transparent;
  color: inherit;
  font: inherit;
  text-align: left;
  cursor: pointer;

  &:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: -2px;
  }
}

.pc-head {
  display: flex;
  align-items: center;
  gap: $space-2;
  /* 上排右侧让出星标位（24px 按钮 + 2px 贴边） */
  padding-right: 26px;
}

.pc-icon {
  display: inline-flex;
  color: var(--text-tertiary);
}

.pc-name {
  flex: 0 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: $fs-xs;
  font-weight: 600;
  color: var(--text-primary);
}

/* 禁用态：供应商名与地址走 disabled 色（卡片本身保留边框，便于点回来启用） */
.provider-card.is-off .pc-name {
  color: var(--text-disabled);
}

.provider-card.is-off .pc-meta {
  color: var(--text-disabled);
}

.pc-badge {
  flex-shrink: 0;
  padding: 0 $space-1;
  border: 1px solid var(--accent);
  border-radius: $radius-full;
  font-size: $fs-xs;
  line-height: 15px;
  color: var(--accent);
}

/* 「已禁用」徽标：与默认/配额角标同形状，用中性色而非 accent，避免误读成选中态 */
.pc-badge.off-badge {
  color: var(--text-disabled);
  border-color: var(--border-base);
}

.pc-flex {
  flex: 1;
}

.pc-count {
  flex-shrink: 0;
  font-family: $font-mono;
  font-size: $fs-xs;
  color: var(--text-disabled);
}

/* 拖动中原位占位：半透明提示「它正在被移动」。
   插入线由 MyDraggableList 自己渲染（.my-draggable-list__indicator），无需这里再画。 */
.provider-card.is-dragging {
  opacity: 0.4;
}

/* ---------- 模型行（MyDraggableList） ---------- */

/* MyDraggableList 自带 flex 纵向布局（display:flex / flex-direction:column / gap:8px），
   这里只补它不管的两件事：撑满可用高度、保留拖拽列表的内容尺寸。
   自定义模型的真实滚动由外层 .model-table-wrap 负责，表头和行共用同一个滚动区域。 */
.model-rows {
  flex: 1 1 auto;
  min-height: 0;
  height: auto;
  overflow-y: auto;
  overflow-x: auto;
  gap: $space-2;
  padding: $space-1;
}

/* 自定义模型：表头与行共用外层滚动容器，避免表头被裁掉或与行错位。 */
.model-table-wrap.is-custom-scroll {
  max-height: 100%;
  overflow: auto;
  overscroll-behavior: contain;
}

.model-table-wrap.is-custom-scroll .model-table-head {
  position: sticky;
  top: 0;
  z-index: 2;
}

.model-table-wrap.is-custom-scroll .model-rows {
  flex: 0 0 auto;
  min-height: 0;
  overflow: visible;
}

/* 每项外面还有一层 .my-draggable-list__item（块级），
   不显式撑满会让内部的 flex 行宽塌缩。
   min-width = 列轨道合计（18+132+108+130+96+96+120+104 = 804）+ 7 个 4px 间距 + 2 个 8px 内边距
   = 848px：低于这个值 grid 轨道塞不进容器，操作列会被挤出/裁掉。窗口不够宽时横向滚动。 */
.model-rows :deep(.my-draggable-list__item) {
  flex-shrink: 0;
  width: 100%;
  min-width: 848px;         /* 列轨道放得下的最小宽度，窄窗口再横向滚动 */
}

.model-row {
  display: grid;
  grid-template-columns: 18px 132px 108px minmax(130px, 1fr) 96px 96px 120px 104px;
  align-items: center;
  gap: $space-1;
  padding: $space-2;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-md;
  background: var(--surface-translucent);
  transition: border-color $duration-fast $ease-out, background $duration-fast $ease-out;

  &:hover {
    border-color: var(--border-base);
    background: var(--surface-translucent-hover);
  }

  &.is-dragging {
    opacity: 0.4;
  }
}

.model-row > *,
.model-table-head > * {
  min-width: 0;
}

/* 表头行：与 .model-row 列宽一一对应，操作列 sticky 钉右 */
.model-table-head {
  display: grid;
  grid-template-columns: 18px 132px 108px minmax(130px, 1fr) 96px 96px 120px 104px;
  align-items: center;
  gap: $space-1;
  padding: $space-2;
  border-bottom: 1px solid var(--border-base);
  font-size: $fs-xs;
  font-weight: 600;
  color: var(--text-tertiary);
  /* sticky 表头必须实底：半透明时下方滚过去的行会透上来，与列标题叠成一片 */
  background: var(--bg-surface);
  min-width: 848px;
}

// 表头拖手柄空槽（与行 drag-grip 同宽，避免错位）
.drag-grip-head {
  flex: 0 0 20px;
  flex-shrink: 0;
}

/* 列宽与表头对齐（表头和行共用同名宽度） */
.mr-id,
.mr-id-head {
  flex: 0 0 150px;
  min-width: 0;
  padding-right: $space-2;
  border-right: 1px solid var(--border-subtle);
}

.mr-name,
.mr-name-head {
  flex: 1 1 160px;
  min-width: 0;
  padding-right: $space-2;
  border-right: 1px solid var(--border-subtle);
}

.mr-ctx,
.mr-ctx-head {
  flex: 0 0 100px;
  min-width: 0;
  padding-right: $space-2;
  border-right: 1px solid var(--border-subtle);
}

.mr-max,
.mr-max-head {
  flex: 0 0 100px;
  min-width: 0;
  padding-right: $space-2;
  border-right: 1px solid var(--border-subtle);
}

.mr-caps,
.mr-caps-head {
  flex: 0 0 150px;
  min-width: 0;
  padding-right: $space-2;
  border-right: 1px solid var(--border-subtle);
}

/* 操作列 sticky 冻结：水平滚动时钉在右侧，背景盖住滑动的内容 */
.mr-actions,
.mr-actions-head {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  justify-content: flex-start;
  gap: $space-2;
  min-width: 0;
  background: transparent;
  border-left: 1px solid var(--border-subtle);
  padding-left: $space-1;
}

.mr-actions-head {
  color: var(--text-tertiary);
  font-weight: 600;
}

.mr-actions {
  min-width: 0;
  overflow: hidden;
}

.mr-actions :deep(.el-button) {
  padding-inline: $space-1;
}

.mr-actions :deep(.el-button + .el-button) {
  margin-left: 0;
}

/* 上排右侧：默认供应商星标（绝对定位，不改变卡片高度）；
   6px 偏移让星标与第一行文字视觉同高 */
.pc-actions-top {
  position: absolute;
  top: 6px;
  right: 2px;
  display: inline-flex;
  align-items: center;
  gap: 2px;
  flex-shrink: 0;
}

/* 下排右侧：用量查询 + 启用开关 + 删除（绝对定位，不改变卡片高度）；
   8px 偏移让图标与第二行地址文字视觉同高。
   删除按钮仅用 opacity 隐藏，键盘焦点仍可进入。 */
.pc-actions {
  position: absolute;
  right: 2px;
  bottom: 8px;
  display: inline-flex;
  align-items: center;
  gap: 2px;
  flex-shrink: 0;
}

.pc-action {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  padding: 0;
  border: none;
  border-radius: $radius-sm;
  background: transparent;
  color: var(--text-tertiary);
  font-size: 12px;
  cursor: pointer;
  opacity: 0;
  pointer-events: none;
  transition: opacity 0.15s ease, background 0.15s ease, color 0.15s ease;

  &:hover {
    background: var(--bg-surface);
    color: var(--text-primary);
  }

  &.danger:hover {
    color: var(--danger);
  }

  /* 默认供应商星标：点亮用警示黄，未点亮时是空心描边 */
  &.primary:hover {
    color: var(--warning);
  }

  &.primary.is-primary {
    color: var(--warning);
  }

  /* 未开启配额查询：置灰但仍可点（点击弹说明），用 aria-disabled 而非 disabled
     保留键盘可达与解释机会 */
  &.primary.is-disabled {
    color: var(--text-disabled);
    cursor: not-allowed;
  }

  /* 启用开关：常显（与星标同规则）——禁用态必须一眼可辨，且要能点回来。
     关闭态用警示色，与「删除」同为破坏性操作的视觉邻域但语义不同（可恢复）。 */
  &.power {
    opacity: 1;
    pointer-events: auto;
  }

  &.power:hover,
  &.power.is-off {
    color: var(--warning);
  }

  /* 用量查询（量杯）：常显——它是「这家开没开配额查询」的唯一指示兼入口。
     已开启走 accent 高亮，未开启置灰但仍可点（点开即配置入口）。 */
  &.quota {
    opacity: 1;
    pointer-events: auto;
  }

  /* 删除：常显。它是破坏性操作，藏起来反而让人找不着；误触风险由二次确认弹窗
     兜住（自定义真删、内置本地隐藏都先 confirmDialog）。 */
  &.danger {
    opacity: 1;
    pointer-events: auto;
  }

  &.quota.is-on {
    color: var(--accent);
  }

  &.quota:hover {
    color: var(--accent-hover);
  }

  &:focus-visible {
    opacity: 1;
    pointer-events: auto;
    outline: 2px solid var(--accent);
    outline-offset: 1px;
  }
}

.provider-card:hover .pc-action,
.provider-card:focus-within .pc-action {
  opacity: 1;
  pointer-events: auto;
}

/* 星标常显：它既是「谁是默认供应商」的唯一指示，也是这项功能的唯一入口，
   只在悬停时才出现等于没有指示、也难被发现。删除按钮仍保持悬停才显。 */
.provider-card .pc-action.primary {
  opacity: 1;
  pointer-events: auto;
}

.pc-meta {
  display: flex;
  align-items: center;
  gap: $space-2;
  margin: $space-1 0 0;
  /* 下排右侧让出三个 24px 图标按钮（量杯 + 开关 + 删除）+ 2px 间距 + 2px 贴边 */
  padding-right: 78px;
  font-family: $font-mono;
  font-size: $fs-xs;
  color: var(--text-tertiary);
  overflow: hidden;
  white-space: nowrap;
}

/* 第二行文本自己承担省略：徽标是 flex 项，不能一起被 ellipsis 裁掉 */
.pc-meta-text {
  flex: 0 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.provider-item {
  display: flex;
  align-items: center;
  gap: $space-2;
  width: 100%;
  padding: 0 $space-2;
  height: 30px;
  border: none;
  border-radius: $radius-sm;
  background: transparent;
  color: var(--text-secondary);
  font-size: $fs-xs;
  cursor: pointer;
  text-align: left;

  &:hover {
    background: var(--bg-elevated);
    color: var(--text-primary);
  }

  &.active {
    background: var(--accent-subtle);
    color: var(--accent);
  }
}

.provider-icon {
  flex-shrink: 0;
  color: var(--text-disabled);
}

.provider-name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.provider-count {
  font-family: $font-mono;
  color: var(--text-disabled);
}

.provider-add {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: $space-1;
  width: 100%;
  min-height: 34px;
  padding: 0 $space-2;
  border: 1px dashed var(--border-base);
  border-radius: $radius-md;
  background: transparent;
  color: var(--text-secondary);
  font-size: $fs-xs;
  cursor: pointer;
  transition: border-color $duration-fast $ease-out, color $duration-fast $ease-out,
    background $duration-fast $ease-out;

  &:hover {
    border-color: var(--accent);
    background: var(--accent-subtle);
    color: var(--accent);
  }
}

/* 侧栏底部两个入口：快捷导入 / 新建供应商 */
.provider-add-row {
  display: flex;
  gap: $space-2;
}

/* ---------- 快捷导入对话框 ---------- */

.preset-toolbar {
  display: flex;
  align-items: center;
  gap: $space-2;
  margin-bottom: $space-3;
}

.preset-search {
  flex: 1;
  min-width: 0;
}

.preset-regions {
  flex-shrink: 0;
  display: flex;
  gap: 2px;
}

.preset-region {
  padding: 0 $space-2;
  height: 24px;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-full;
  background: transparent;
  color: var(--text-tertiary);
  font-size: $fs-xs;
  cursor: pointer;

  &:hover {
    color: var(--text-primary);
  }

  &.active {
    border-color: var(--accent);
    background: var(--accent-subtle);
    color: var(--accent);
  }
}

/* 只让列表滚动：工具栏（搜索 + 区域筛选）留在原地，翻页也找得到 */
.preset-list {
  display: flex;
  flex-direction: column;
  gap: $space-2;
  max-height: 420px;
  overflow-y: auto;
  padding-right: 2px;
}

.preset-card {
  padding: $space-2 $space-3;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-md;
  background: var(--bg-surface);

  &:hover {
    border-color: var(--border-base);
    background: var(--bg-elevated);
  }
}

.preset-head {
  display: flex;
  align-items: center;
  gap: $space-2;
}

.preset-name {
  font-size: $fs-sm;
  font-weight: 600;
  color: var(--text-primary);
}

.preset-id {
  font-family: $font-mono;
  font-size: $fs-xs;
  color: var(--text-disabled);
}

.preset-tag {
  padding: 0 $space-1;
  border: 1px solid var(--success);
  border-radius: $radius-full;
  font-size: $fs-xs;
  line-height: 15px;
  color: var(--success);
}

.preset-flex {
  flex: 1;
}

.preset-meta {
  margin: 4px 0 0;
  font-family: $font-mono;
  font-size: $fs-xs;
  color: var(--text-tertiary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.preset-models {
  display: flex;
  align-items: center;
  gap: $space-2;
  margin: 4px 0 0;
  font-size: $fs-xs;
  color: var(--text-secondary);
}

.preset-link {
  border: none;
  background: transparent;
  padding: 0;
  color: var(--accent);
  font-size: $fs-xs;
  cursor: pointer;

  &:hover {
    text-decoration: underline;
  }
}

.preset-note {
  margin: 4px 0 0;
  font-size: $fs-xs;
  color: var(--text-disabled);
}

.provider-detail {
  flex: 1;
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
  gap: $space-3;
  padding: $space-4;
  overflow-x: hidden;
  overflow-y: auto;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-lg;
  background: var(--glass-bg);
  box-shadow: var(--shadow-sm);
}

.detail-head {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: $space-2;
  padding-bottom: $space-3;
  border-bottom: 1px solid var(--border-subtle);
}

.detail-title {
  font-size: $fs-lg;
  font-weight: 700;
  color: var(--text-primary);
}

.detail-flex {
  flex: 1;
}

.model-flex {
  flex: 1;
}

.detail-section {
  min-height: 0;
  display: flex;
  flex-direction: column;
  gap: $space-2;
  padding: $space-3;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-lg;
  background: var(--surface-translucent);
}

.connection-section {
  flex: 0 0 auto;
  min-height: 0;
  overflow-y: auto;
}

.readonly-section {
  background: var(--surface-translucent);
}

.models-section {
  /* grow 填满余量、shrink 0 不压缩：压缩会把模型表压到只剩表头（看着像表头与行重叠）。
     装不下时由 .provider-detail 自己滚，两节都不再被挤扁。 */
  flex: 1 0 auto;
  min-width: 0;
  min-height: 220px;
  overflow: hidden;
}

.section-head {
  flex-shrink: 0;
}

.section-heading {
  display: flex;
  flex-direction: row;
  align-items: baseline;
  flex-wrap: wrap;
  gap: $space-2;
}

.section-title {
  font-size: $fs-sm;
  font-weight: 600;
  color: var(--text-primary);
}

.section-hint {
  font-size: $fs-xs;
  color: var(--text-tertiary);
}

.detail-form {
  flex-shrink: 0;
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: $space-3;
}

.field {
  display: grid;
  grid-template-columns: 96px minmax(0, 1fr);
  align-items: center;
  gap: $space-2;
  min-width: 0;
}

.field-inline {
  grid-column: 2;
  display: flex;
  align-items: center;
  justify-content: flex-start;
  gap: $space-2;
  min-height: $control-height-md;
  padding-bottom: 0;
}

/* 登录站点下拉：与旁边的按钮同高，宽度按内容收 */
.zai-site-select {
  width: 168px;
  flex-shrink: 0;
}

/* z.ai 登录态行 / 控制台账号行：视觉同一套，语义各自独立（测试与样式都按语义定位） */
.zai-auth-row,
.account-login-row {
  gap: $space-2;
  flex-wrap: wrap;
}

.zai-auth-badge,
.account-login-badge {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 1px 8px;
  border-radius: 999px;
  border: 1px solid var(--border-subtle);
  font-size: $fs-xs;
  white-space: nowrap;
}

.zai-auth-badge.is-valid,
.account-login-badge.is-valid {
  color: var(--success);
  border-color: var(--success);
}

.zai-auth-badge.is-expired {
  color: var(--warning, #f0a020);
  border-color: var(--warning, #f0a020);
}

.zai-auth-badge.is-none,
.account-login-badge.is-none {
  color: var(--text-tertiary);
}

.zai-auth-account,
.zai-auth-time {
  font-size: $fs-xs;
  color: var(--text-tertiary);
  white-space: nowrap;
}

/* Key 就位标记：该通道下输入框隐藏，用这两枚标记说明能不能直接保存 */
.zai-auth-key-ok,
.zai-auth-key-missing {
  font-size: $fs-xs;
  white-space: nowrap;
}

.zai-auth-key-ok {
  color: var(--success);
}

.zai-auth-key-missing {
  color: var(--warning, #f0a020);
}

.field-label {
  display: flex;
  align-items: center;
  gap: $space-1;
  min-width: 0;
  white-space: nowrap;
  font-size: $fs-xs;
  font-weight: 600;
  color: var(--text-tertiary);
}

.field > .el-input,
.field > .field-select {
  width: 100%;
  min-width: 0;
}

.field-required {
  color: var(--danger);
  font-weight: 700;
}

.field-optional {
  padding: 1px $space-1;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-full;
  color: var(--text-disabled);
  font-size: $fs-xs;
  font-weight: 400;
  line-height: 1.2;
}

/* 别名 / API Key 输入下方的辅助说明 */
.field-hint {
  font-size: $fs-xs;
  line-height: 1.5;
  color: var(--text-disabled);
}

.field-select {
  width: 100%;
}

.field-control {
  width: 100%;
}

.model-head {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  gap: $space-2;
  flex-wrap: wrap;
  padding-bottom: $space-3;
  border-bottom: 1px solid var(--border-subtle);
}

.model-head-title {
  font-size: $fs-sm;
  font-weight: 600;
  color: var(--text-primary);
}

.model-table-wrap {
  flex: 1 1 0;
  min-width: 0;
  /* 列表的最小可用高度：表头 + 两行。压到 0 时表头还留着（半透明底，行的内容从下面透上来，
     看着像重叠），行却一条都看不见——同节里的提示行与「目录附加模型」块一挤压就会发生。 */
  min-height: 168px;
  max-width: 100%;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-lg;
  background: var(--surface-translucent);
}

.model-table {
  flex: 1 1 auto;
  min-height: 0;
  width: 100%;
}

/* 内置目录行里的「默认思考强度」下拉：整格宽，与其它列的文本对齐 */
.catalog-thinking-select {
  width: 100%;
}

.detail-hint {
  flex-shrink: 0;
  margin: 0;
  font-size: $fs-xs;
  line-height: 1.6;
  color: var(--text-tertiary);
}

.model-id-cell {
  font-family: $font-mono;
  font-size: $fs-xs;
  color: var(--text-secondary);
}

/* 越界输出上限：只做提示不拦截，颜色提示「这个值会被上游拒」 */
.model-oversize {
  color: var(--warning, #e6a23c);
  text-decoration: underline dotted;
  cursor: help;
}

.num-input {
  width: 100%;
}

/* 能力列：图标方块 + title 提示。绝不换行——文字标签折行会把行高撑成两倍 */
.caps {
  display: flex;
  align-items: center;
  gap: $space-1;
  flex-wrap: nowrap;
}

.cap-chip {
  display: inline-flex;
  flex-shrink: 0;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 20px;
  border-radius: $radius-sm;
  background: var(--bg-elevated);
  color: var(--text-secondary);
}

.cap-chip.is-reasoning {
  background: var(--accent-subtle);
  color: var(--accent);
}

.cap-chip.is-image {
  color: var(--success);
}

/* 输出类型徽标：文字而非图标（image / tts / stt … 没有对应图标，且类型名要能读） */
.cap-chip.is-kind {
  width: auto;
  padding: 0 $space-1;
  font-size: $fs-xs;
  line-height: 1.6;
  background: var(--bg-elevated);
  color: var(--text-secondary);
  border: 1px solid var(--border-subtle);
}

.edit-hint {
  margin: 0;
  font-size: $fs-xs;
  color: var(--text-tertiary);
  line-height: 1.5;
}

.cap-empty {
  color: var(--text-tertiary);
}

/* ---------- 导入配置（外部工具）对话框 ---------- */

.import-hint {
  margin: 0 0 $space-2;
  font-size: $fs-xs;
  color: var(--text-tertiary);
}

.import-sources {
  display: flex;
  flex-direction: column;
  gap: $space-1;
}

.import-source {
  display: flex;
  align-items: center;
  gap: $space-2;
  padding: $space-1 $space-2;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-md;
  background: var(--bg-surface);
}

.import-name {
  font-size: $fs-xs;
  font-weight: 600;
  color: var(--text-primary);
}

.import-fileonly {
  padding: 0 $space-1;
  border: 1px solid var(--warning);
  border-radius: $radius-full;
  font-size: $fs-xs;
  line-height: 15px;
  color: var(--warning);
}

.import-flex {
  flex: 1;
}

.import-result-title {
  margin: $space-3 0 $space-1;
  font-size: $fs-xs;
  font-weight: 600;
  color: var(--text-secondary);
}

.import-candidate {
  display: flex;
  align-items: center;
  gap: $space-2;
  padding: $space-1 $space-2;
  margin-bottom: $space-1;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-md;
  background: var(--bg-surface);
}

.import-cand-main {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
}

.import-cand-id {
  font-size: $fs-xs;
  font-weight: 600;
  color: var(--text-primary);
}

.import-cand-meta {
  font-family: $font-mono;
  font-size: $fs-xs;
  color: var(--text-disabled);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.import-cand-models {
  flex-shrink: 0;
  font-size: $fs-xs;
  color: var(--text-tertiary);
}

/* ---------- 拉取结果选择 / 模型编辑对话框 ---------- */

.pull-body {
  display: flex;
  flex-direction: column;
  gap: $space-1;
  max-height: min(56vh, 460px);
}

.pull-hint {
  margin: 0 0 $space-1;
  font-size: $fs-xs;
  color: var(--text-tertiary);
}

/* 搜索 + 全选冻结在顶部：候选上百条时翻页也找得到搜索框 */
.pull-toolbar {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  gap: $space-3;
  margin-bottom: $space-1;
}

.pull-search {
  flex: 1;
  min-width: 0;
}

.pull-count {
  flex-shrink: 0;
  margin: 0;
  font-size: $fs-xs;
  color: var(--text-tertiary);
}

.pull-list {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding-left: $space-4;
}

.pull-empty {
  flex-shrink: 0;
  margin: 0;
  padding: $space-3 0;
  font-size: $fs-xs;
  text-align: center;
  color: var(--text-disabled);
}

/* 候选行：模型 id + 目录规格（未命中标灰，提示会按默认值填入） */
.pull-item {
  display: inline-flex;
  align-items: baseline;
  gap: $space-2;
}

.pull-item-id {
  font-family: $font-mono;
  font-size: $fs-xs;
}

.pull-item-hint {
  font-size: $fs-xs;
  color: var(--text-tertiary);

  &.is-miss {
    color: var(--text-disabled);
    font-style: italic;
  }
}

.model-edit-form {
  display: flex;
  flex-direction: column;
  gap: $space-2;
}

.edit-field {
  display: flex;
  align-items: center;
  gap: $space-2;
}

.edit-label {
  flex-shrink: 0;
  width: 76px;
  font-size: $fs-xs;
  color: var(--text-tertiary);
}

.edit-num {
  width: 100%;
}

.edit-select {
  width: 100%;
}

.edit-checks {
  display: flex;
  flex-wrap: wrap;
  gap: $space-1 $space-3;
}

@media (max-width: 720px) {
  .detail-form {
    grid-template-columns: minmax(0, 1fr);
  }

  .connection-heading {
    align-items: flex-start;
  }
}

@media (max-width: 1100px) {
  .panel-toolbar {
    align-items: flex-start;
  }

  .toolbar-actions {
    flex-basis: 100%;
    justify-content: flex-start;
  }

  .provider-list {
    /* 窄窗口封顶：拖宽的偏好值不该把详情区挤没（230 = 220 默认 + 用户要求的 10px） */
    width: min(var(--pl-width, 246px), 230px);
  }

  .provider-detail {
    padding: $space-3;
  }
}

@media (prefers-reduced-motion: reduce) {
  .provider-card,
  .model-row,
  .provider-add {
    transition: none;
  }

  .provider-card:hover {
    transform: none;
  }
}
</style>
