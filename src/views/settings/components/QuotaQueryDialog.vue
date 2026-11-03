<script setup lang="ts">
/**
 * 单个供应商的「配额管理」对话框（设置 → 模型管理 → 供应商卡片 📊）。
 *
 * 布局对齐 cc-switch 的用量查询配置面板：顶部启用开关卡片（关闭时收起全部
 * 配置、试查询按钮禁用）→ 查询模板 chip 按钮组 + 模板专属参数 → 凭据 →
 * 通用配置 → 声明式请求与字段映射（仅声明式模板显示）→ 试查询结果。
 *
 * 与 cc-switch 的差异（我们的功能多出的部分，都保留）：
 * - 不跑用户 JS：提取器脚本换成「声明式请求 + 点路径候选表」，Rust 零执行面；
 * - 凭据三模式：沿用供应商 Key / 登录抓取的官网 token / 单独填写；
 * - 适配器模板（智谱 / MiniMax）带国内、国际双站点开关；
 * - 试查询结果就地列出全部档位，而不是只弹一条 toast 摘要。
 *
 * 职责边界：这里**只配置**，不写 store；保存时把草稿交回 ModelsPanel 统一落盘。
 * 「试查询」直接调 Rust 的 quota_query_test，不落盘——用户要先确认路径填对，
 * 再决定要不要为这个供应商开启常驻轮询。
 */
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { useLocale } from '@/composables/useLocale'
import { MyButton, MyDialog, MyIcon } from '@/components/MyUI'
import type { QuotaMetricSpec, QuotaPathSpec, QuotaSnapshot, QuotaSource } from '@/api/omp/types'
import { metricLabel, metricValueText, snapshotTitle } from '@/utils/quota'
import { useQuotaStore, quotaDisplayMode } from '@/stores/modules/quota'
import { accountTokenStatus, openLoginCapture, quotaLoginProfile } from '@/api/omp/commands'
import { canInvokeCommands, isTauriRuntime, listenChannel } from '@/api/omp/bridge'

defineOptions({ name: 'QuotaQueryDialog' })

const props = defineProps<{
  modelValue: boolean
  /** 已有配置（没有则由父组件给一条 blank）；对话框内全程改它的副本 */
  source: QuotaSource
}>()

const emit = defineEmits<{
  'update:modelValue': [boolean]
  save: [QuotaSource]
}>()

const { t } = useLocale()
const quotaStore = useQuotaStore()

/**
 * 深拷贝草稿源。props.source 由父组件 `{ ...existing }` 浅拷贝 store 得来，
 * 嵌套属性仍是 reactive Proxy——structuredClone 碰到 Proxy 会抛 DataCloneError，
 * 对话框直接打不开；QuotaSource 是纯 JSON 数据，走 JSON 通道先脱壳再克隆。
 *
 * 顺手补齐 `request.supplements`：存量配置（该字段是后加的）读进来是 undefined，
 * 而模板要 `v-for` 遍历它——不补的话老配置一打开编辑器就白屏。
 */
function cloneSource(source: QuotaSource): QuotaSource {
  const copy = JSON.parse(JSON.stringify(source)) as QuotaSource
  copy.request.supplements ??= []
  return copy
}

/** 编辑中的草稿：改的是副本，取消不影响已有配置 */
const draft = ref<QuotaSource>(cloneSource(props.source))
watch(
  () => [props.modelValue, props.source] as const,
  ([open]) => {
    if (open) draft.value = cloneSource(props.source)
  },
  { immediate: true },
)

const testing = ref(false)
const tested = ref<QuotaSnapshot | null>(null)
const testError = ref('')

/* ---------- 登录 token 模式：抓取入口 + 已捕获状态 ---------- */

/** 该供应商已捕获的登录 token 来源（空 = 未捕获） */
const tokenCaptured = ref('')
let captureUnlisten: (() => void) | null = null

async function refreshTokenStatus(): Promise<void> {
  if (!canInvokeCommands()) return
  try {
    // 凭据落在**账号档案**键下（同一家第二个账号另起档案），不是 provider id：
    // 拿 provider id 去查，第二个账号永远显示「未捕获」
    const profile = await resolveLoginProfile()
    const status = await accountTokenStatus()
    const meta = profile ? status?.[profile] : undefined
    tokenCaptured.value = meta?.source ?? ''
  } catch {
    tokenCaptured.value = ''
  }
}

/** 该草稿的账号档案 id（Rust 算；空 = 没有登录档案的线，如纯 API 中转） */
async function resolveLoginProfile(): Promise<string> {
  if (!draft.value.providerId.trim()) return ''
  try {
    const resolved = await quotaLoginProfile(
      draft.value.preset,
      draft.value.providerId,
      draft.value.accountProfile,
    )
    return resolved.profile
  } catch {
    return ''
  }
}

/**
 * 打开该供应商的登录抓取窗口。
 *
 * 档案与模板都由 Rust 算（`quota_login_profile`）：同一家第二个账号有自己的
 * 档案，登录页则沿用内置模板档案（登录页与取回字段一样，只有账号不同）。
 * 前端不自己算档案：算错就是「按 A 登录、按 B 取数」，登录成功却仍报未登录。
 */
async function openLoginCaptureForProvider(): Promise<void> {
  if (!isTauriRuntime()) return
  const providerId = draft.value.providerId
  if (!providerId) return
  try {
    const resolved = await quotaLoginProfile(
      draft.value.preset,
      providerId,
      draft.value.accountProfile,
    )
    if (!resolved.profile) return
    await openLoginCapture(resolved.profile, resolved.template || undefined)
  } catch {
    // open_login_capture 的 Err 都有明确文案；此处不弹窗是因为登录窗口本身就是响应
  }
}

// 对话框打开时拉一次状态；捕获成功事件实时更新徽标
watch(
  () => [props.modelValue, props.source.providerId] as const,
  ([open]) => {
    if (open) void refreshTokenStatus()
  },
  { immediate: true },
)
void listenChannel('auth://token-captured', async (payload) => {
  const info = payload as { providerId?: string; source?: string } | null
  // 事件带的 providerId 是**账号档案** id（凭据就落在那个键下）
  const profile = await resolveLoginProfile()
  if (profile && info?.providerId === profile) {
    tokenCaptured.value = info.source ?? ''
  }
}).then((off) => {
  captureUnlisten = off
})

/* ---------- 查询模板（chip 按钮组，选中高亮） ---------- */

/** 预置模板：排序对齐 cc-switch——声明式（自定义类）在前、内置适配器在后 */
const PRESET_OPTIONS = [
  { value: 'generic-http', label: 'omp.quotaPresetGeneric', hint: 'omp.quotaPresetHintGenericHttp' },
  { value: 'newapi-balance', label: 'omp.quotaPresetNewApi', hint: 'omp.quotaPresetHintNewapiBalance' },
  { value: 'zhipu-coding-plan', label: 'omp.quotaPresetZhipu', hint: 'omp.quotaPresetHintZhipuCodingPlan' },
  { value: 'minimax-coding-plan', label: 'omp.quotaPresetMinimax', hint: 'omp.quotaPresetHintMinimaxCodingPlan' },
  { value: 'step-plan', label: 'omp.quotaPresetStep', hint: 'omp.quotaPresetHintStepPlan' },
] as const

const presetHint = computed(() => PRESET_OPTIONS.find((item) => item.value === draft.value.preset)?.hint ?? 'omp.quotaPresetHintGenericHttp')

const isZhipu = computed(() => draft.value.preset === 'zhipu-coding-plan')
const isMinimax = computed(() => draft.value.preset === 'minimax-coding-plan')
const isStep = computed(() => draft.value.preset === 'step-plan')
const isNewApi = computed(() => draft.value.preset === 'newapi-balance')
const isGeneric = computed(() => draft.value.preset === 'generic-http')
/** 适配器类模板：请求形状由 Rust 侧适配器固定，无需展示声明式编辑器 */
const showRequestEditor = computed(() => !isZhipu.value && !isMinimax.value && !isStep.value)
/** 适配器模板的国内 / 国际双站点切换：域名与鉴权都不同，文案跟模板走 */
const showInternational = computed(() => isZhipu.value || isMinimax.value || isStep.value)
const internationalLabelKey = computed(() => {
  if (isMinimax.value) return 'omp.quotaInternationalMinimax'
  if (isStep.value) return 'omp.quotaInternationalStep'
  return 'omp.quotaInternational'
})
const internationalHintKey = computed(() => {
  if (isMinimax.value) return 'omp.quotaInternationalHintMinimax'
  if (isStep.value) return 'omp.quotaInternationalHintStep'
  return 'omp.quotaInternationalHint'
})

function applyPreset(value: string): void {
  draft.value.preset = value
  // New API 预置需要 userId 才带 New-Api-User 头；其余模板的凭据走「沿用供应商 Key」
  if (value === 'newapi-balance') {
    if (!('userId' in draft.value.extraVars)) draft.value.extraVars.userId = ''
    if (!draft.value.credential) draft.value.credential = 'custom'
  }
  // StepFun 双通道：订阅额度走控制台登录态、账户余额走 API Key，
  // 预选 both 省得用户自己发现要切（只在新配置的默认值上生效，不改已有配置）
  if (value === 'step-plan' && draft.value.credential === 'providerKey') {
    draft.value.credential = 'both'
  }
  tested.value = null
  testError.value = ''
}

function pathSpec(value: string): QuotaPathSpec {
  return { paths: value.split(/[,\n]/).map((item) => item.trim()).filter(Boolean) }
}

function pathsOf(spec: QuotaPathSpec | undefined): string {
  return (spec?.paths ?? []).join(', ')
}

function pathSetter(metric: QuotaMetricSpec, field: keyof QuotaMetricSpec): (value: unknown) => void {
  return (value: unknown) => {
    ;(metric[field] as QuotaPathSpec) = pathSpec(String(value))
  }
}

function removeMetric(index: number): void {
  draft.value.request.metrics.splice(index, 1)
}

/** 新增一档：先给「金额 / 无周期 / 取 data 下的剩余量」这套最常见形态，用户再改路径 */
function addMetric(): void {
  draft.value.request.metrics.push({
    key: '',
    kind: 'amount',
    window: 'none',
    label: '',
    unit: '',
    usedPercent: { paths: [] },
    used: { paths: [] },
    total: { paths: [] },
    remaining: { paths: [] },
    resetsAt: { paths: [] },
  })
}

/* ---------- 补充指标：同一套字段映射，独立分区 ---------- */

function removeSupplement(index: number): void {
  draft.value.request.supplements!.splice(index, 1)
}

/**
 * 新增一条补充指标：默认「次数 / 每月」——最常见的补充形态是月度调用次数
 * （智谱的工具调用、中转站的周/月用量都是这类）。
 *
 * `label` 预填而非留空：补充指标没有 kind → 中文名的兜底推导
 * （`metricLabel` 只对 credits 有专名），留空会显示成「每月」这种读不出是什么的名字。
 */
function addSupplement(): void {
  draft.value.request.supplements!.push({
    key: '',
    kind: 'count',
    window: 'month',
    label: '',
    unit: '次',
    usedPercent: { paths: [] },
    used: { paths: [] },
    total: { paths: [] },
    remaining: { paths: [] },
    resetsAt: { paths: [] },
  })
}

/** 「试查询」：不落盘，拿到快照直接列出来给用户对眼 */
async function runTest(): Promise<void> {
  testing.value = true
  testError.value = ''
  try {
    tested.value = await quotaStore.testSource(draft.value)
    // 主配额与补充指标都空才算「什么都没查到」：只配了补充指标的源
    // （典型是中转站只查周用量）不该被报成空结果
    const supplements = tested.value.supplements ?? []
    if (tested.value.metrics.length === 0 && supplements.length === 0) {
      testError.value = t('omp.quotaTestEmpty')
    }
  } catch (error) {
    tested.value = null
    testError.value = error instanceof Error ? error.message : String(error)
  } finally {
    testing.value = false
  }
}

function save(): void {
  emit('save', { ...draft.value, providerId: props.source.providerId })
  emit('update:modelValue', false)
}

onBeforeUnmount(() => {
  captureUnlisten?.()
  captureUnlisten = null
})
</script>

<template>
  <MyDialog
    :model-value="modelValue"
    :title="t('omp.quotaDialogTitle', { name: source.providerName || source.providerId })"
    size="lg"
    body-scroll
    dismissable
    @update:model-value="emit('update:modelValue', $event)"
  >
    <div class="qm-form">
      <!-- 启用开关：关掉时收起全部配置（对齐 cc-switch），开关本身不落盘、随「保存」生效 -->
      <div class="qm-switch">
        <div class="qm-switch-text">
          <span class="qm-title">{{ t('omp.quotaEnable') }}</span>
          <span class="qd-hint">{{ t('omp.quotaEnableHint') }}</span>
        </div>
        <el-switch v-model="draft.enabled" size="small" :aria-label="t('omp.quotaEnable')" />
      </div>

      <template v-if="draft.enabled">
        <!-- 查询模板：chip 按钮组 + 模板专属参数 -->
        <section class="qm-card">
          <header class="qm-card-head">
            <span class="qm-card-title">{{ t('omp.quotaPreset') }}</span>
          </header>
          <div class="qm-chips" role="radiogroup" :aria-label="t('omp.quotaPreset')">
            <MyButton
              v-for="option in PRESET_OPTIONS"
              :key="option.value"
              size="small"
              :variant="draft.preset === option.value ? 'primary' : 'secondary'"
              :aria-pressed="draft.preset === option.value"
              @click="applyPreset(option.value)"
            >
              {{ t(option.label) }}
            </MyButton>
          </div>
          <p class="qd-hint">{{ t(presetHint) }}</p>

          <!-- 适配器模板：双站点开关 + 可选的接口地址覆盖 -->
          <div v-if="showInternational" class="qm-sub">
            <label class="qd-field">
              <span class="qd-label">{{ t(internationalLabelKey) }}</span>
              <el-checkbox v-model="draft.international" size="small">{{ t(internationalHintKey) }}</el-checkbox>
            </label>
            <label class="qd-field">
              <span class="qd-label">{{ t('omp.quotaBaseUrl') }}</span>
              <el-input v-model="draft.baseUrl" size="small" :placeholder="t('omp.quotaBaseUrlAuto')" />
            </label>
          </div>
          <!-- New API：中转站地址 + 用户 ID（才有 New-Api-User 头） -->
          <div v-else-if="isNewApi" class="qm-sub">
            <label class="qd-field">
              <span class="qd-label">{{ t('omp.quotaBaseUrlNewApi') }}</span>
              <el-input v-model="draft.baseUrl" size="small" :placeholder="t('omp.quotaBaseUrlPlaceholder')" />
            </label>
            <label class="qd-field">
              <span class="qd-label">{{ t('omp.quotaUserId') }}</span>
              <el-input v-model="draft.extraVars.userId" size="small" />
            </label>
          </div>
          <!-- 通用 HTTP：baseUrl 是 {{baseUrl}} 占位符的取值来源 -->
          <div v-else-if="isGeneric" class="qm-sub">
            <label class="qd-field">
              <span class="qd-label">{{ t('omp.quotaBaseUrl') }}</span>
              <el-input v-model="draft.baseUrl" size="small" :placeholder="t('omp.quotaBaseUrlPlaceholder')" />
            </label>
          </div>
        </section>

        <!-- 凭据：默认沿用该供应商 models.yml 里的 Key（不必在 webview 里再抄一份） -->
        <section class="qm-card">
          <header class="qm-card-head">
            <span class="qm-card-title">{{ t('omp.quotaCredential') }}</span>
          </header>
          <el-radio-group v-model="draft.credential" size="small">
            <el-radio value="providerKey">{{ t('omp.quotaCredentialProvider') }}</el-radio>
            <el-radio value="accountToken">{{ t('omp.quotaCredentialAccount') }}</el-radio>
            <el-radio v-if="isStep" value="both">{{ t('omp.quotaCredentialBoth') }}</el-radio>
            <el-radio value="custom">{{ t('omp.quotaCredentialCustom') }}</el-radio>
          </el-radio-group>
          <!-- 登录 token 模式：打开该供应商官网登录窗口抓取，token 自动注入后续查询 -->
          <div v-if="draft.credential === 'accountToken' || (isStep && draft.credential === 'both')" class="qd-account-token">
            <MyButton
              variant="secondary"
              size="small"
              :title="t('omp.authCaptureHint')"
              @click="openLoginCaptureForProvider"
            >
              <template #prefix><MyIcon name="Unlock" /></template>
              {{ t('omp.authCaptureEntry') }}
            </MyButton>
            <span v-if="tokenCaptured" class="qd-token-badge">✓ {{ tokenCaptured }}</span>
            <span v-else class="qd-hint">{{ t('omp.quotaCredentialAccountHint') }}</span>
          </div>
          <p v-if="isStep && draft.credential === 'both'" class="qd-hint">{{ t('omp.quotaCredentialBothHint') }}</p>
          <p v-else-if="isStep" class="qd-hint">{{ t('omp.quotaCredentialStepSingleHint') }}</p>
          <!-- StepFun 没有独立登录页：打开的是用量页，未登录要自己点页面上的登录按钮 -->
          <p v-if="isStep && (draft.credential === 'both' || draft.credential === 'accountToken')" class="qd-hint">
            {{ t('omp.quotaCredentialStepLoginHint') }}
          </p>
          <p v-else-if="isMinimax" class="qd-hint">{{ t('omp.quotaCredentialMinimaxHint') }}</p>
          <el-input
            v-if="draft.credential === 'custom'"
            v-model="draft.customCredential"
            size="small"
            type="password"
            show-password
            :placeholder="t('omp.quotaCredentialPlaceholder')"
          />
        </section>

        <!-- 通用配置：请求超时（声明式模板另有超时，适配器超时固定在 Rust 侧）。
             查询间隔已全局统一 30 秒，不再逐源配置，故本区只剩超时一项。 -->
        <section class="qm-card">
          <header class="qm-card-head">
            <span class="qm-card-title">{{ t('omp.quotaCommonSection') }}</span>
          </header>
          <div class="qm-grid">
            <label v-if="showRequestEditor" class="qd-field">
              <span class="qd-label">{{ t('omp.quotaTimeout') }}</span>
              <el-input-number v-model="draft.request.timeoutSec" :min="1" :max="60" size="small" />
            </label>
          </div>
        </section>

        <!-- 声明式请求与字段映射（适配器模板没有这段） -->
        <section v-if="showRequestEditor" class="qm-card">
          <header class="qm-card-head">
            <span class="qm-card-title">{{ t('omp.quotaRequestSection') }}</span>
          </header>
          <div class="qm-grid">
            <label class="qd-field">
              <span class="qd-label">{{ t('omp.quotaMethod') }}</span>
              <el-select v-model="draft.request.method" size="small">
                <el-option label="GET" value="GET" />
                <el-option label="POST" value="POST" />
              </el-select>
            </label>
            <label class="qd-field">
              <span class="qd-label">{{ t('omp.quotaAuth') }}</span>
              <el-select v-model="draft.request.authHeader" size="small">
                <el-option :label="t('omp.quotaAuthBearer')" value="bearer" />
                <el-option :label="t('omp.quotaAuthRaw')" value="raw" />
                <el-option :label="t('omp.quotaAuthNone')" value="none" />
              </el-select>
            </label>
          </div>

          <label class="qd-field">
            <span class="qd-label">{{ t('omp.quotaUrl') }}</span>
            <el-input v-model="draft.request.url" size="small" placeholder="{{baseUrl}}/api/user/self" />
          </label>

          <!-- 路径映射：逐档声明从响应里取哪个字段；Rust 只做点路径取值，不执行任何脚本 -->
          <section class="qd-metrics">
            <header class="qd-metrics-head">
              <span class="qd-section-title">{{ t('omp.quotaMetricsTitle') }}</span>
              <span class="qd-hint">{{ t('omp.quotaMetricsHint') }}</span>
            </header>
            <div v-for="(metric, index) in draft.request.metrics" :key="index" class="qd-metric">
              <div class="qd-metric-head">
                <el-input v-model="metric.key" size="small" class="qd-metric-key" placeholder="balance" />
                <el-select v-model="metric.kind" size="small" class="qd-metric-kind">
                  <el-option :label="t('omp.quotaKindAmount')" value="amount" />
                  <el-option :label="t('omp.quotaKindCredits')" value="credits" />
                  <el-option :label="t('omp.quotaKindCount')" value="count" />
                  <el-option :label="t('omp.quotaKindPercent')" value="percent" />
                </el-select>
                <el-select v-model="metric.window" size="small" class="qd-metric-window">
                  <el-option :label="t('omp.quotaWindowFiveHour')" value="fiveHour" />
                  <el-option :label="t('omp.quotaWindowWeek')" value="week" />
                  <el-option :label="t('omp.quotaWindowMonth')" value="month" />
                  <el-option :label="t('omp.quotaWindowNone')" value="none" />
                </el-select>
                <el-input v-model="metric.unit" size="small" class="qd-metric-unit" placeholder="USD" />
                <MyButton variant="ghost-danger" size="small" :aria-label="t('omp.quotaMetricRemove')" @click="removeMetric(index)">
                  <template #prefix><MyIcon name="Trash" /></template>
                </MyButton>
              </div>
              <div class="qd-paths">
                <el-input
                  :model-value="pathsOf(metric.remaining)"
                  size="small"
                  :placeholder="t('omp.quotaPathRemaining')"
                  @update:model-value="pathSetter(metric, 'remaining')"
                />
                <el-input
                  :model-value="pathsOf(metric.usedPercent)"
                  size="small"
                  :placeholder="t('omp.quotaPathPercent')"
                  @update:model-value="pathSetter(metric, 'usedPercent')"
                />
                <el-input
                  :model-value="pathsOf(metric.resetsAt)"
                  size="small"
                  :placeholder="t('omp.quotaPathReset')"
                  @update:model-value="pathSetter(metric, 'resetsAt')"
                />
              </div>
            </div>
            <MyButton variant="secondary" size="small" @click="addMetric">
              <template #prefix><MyIcon name="Plus" /></template>
              {{ t('omp.quotaMetricAdd') }}
            </MyButton>
          </section>

          <!-- 补充指标：与主配额同一套字段映射，独立分区存放。
               参考档（工具调用次数、周用量等）不进悬浮球与自动切换，
               所以不该混在主配额里让用户分不清哪个会影响切换。 -->
          <section class="qd-metrics">
            <header class="qd-metrics-head">
              <span class="qd-section-title">{{ t('omp.quotaSupplementsTitle') }}</span>
              <span class="qd-hint">{{ t('omp.quotaSupplementsHint') }}</span>
            </header>
            <div v-for="(metric, index) in draft.request.supplements" :key="index" class="qd-metric">
              <div class="qd-metric-head">
                <el-input v-model="metric.label" size="small" class="qd-metric-key" :placeholder="t('omp.quotaSupplementLabelPlaceholder')" />
                <el-select v-model="metric.kind" size="small" class="qd-metric-kind">
                  <el-option :label="t('omp.quotaKindAmount')" value="amount" />
                  <el-option :label="t('omp.quotaKindCredits')" value="credits" />
                  <el-option :label="t('omp.quotaKindCount')" value="count" />
                  <el-option :label="t('omp.quotaKindPercent')" value="percent" />
                </el-select>
                <el-select v-model="metric.window" size="small" class="qd-metric-window">
                  <el-option :label="t('omp.quotaWindowFiveHour')" value="fiveHour" />
                  <el-option :label="t('omp.quotaWindowWeek')" value="week" />
                  <el-option :label="t('omp.quotaWindowMonth')" value="month" />
                  <el-option :label="t('omp.quotaWindowNone')" value="none" />
                </el-select>
                <el-input v-model="metric.unit" size="small" class="qd-metric-unit" placeholder="USD" />
                <MyButton variant="ghost-danger" size="small" :aria-label="t('omp.quotaSupplementRemove')" @click="removeSupplement(index)">
                  <template #prefix><MyIcon name="Trash" /></template>
                </MyButton>
              </div>
              <div class="qd-paths">
                <el-input
                  :model-value="pathsOf(metric.remaining)"
                  size="small"
                  :placeholder="t('omp.quotaPathRemaining')"
                  @update:model-value="pathSetter(metric, 'remaining')"
                />
                <el-input
                  :model-value="pathsOf(metric.usedPercent)"
                  size="small"
                  :placeholder="t('omp.quotaPathPercent')"
                  @update:model-value="pathSetter(metric, 'usedPercent')"
                />
                <el-input
                  :model-value="pathsOf(metric.resetsAt)"
                  size="small"
                  :placeholder="t('omp.quotaPathReset')"
                  @update:model-value="pathSetter(metric, 'resetsAt')"
                />
              </div>
            </div>
            <MyButton variant="secondary" size="small" @click="addSupplement">
              <template #prefix><MyIcon name="Plus" /></template>
              {{ t('omp.quotaSupplementAdd') }}
            </MyButton>
          </section>
        </section>

        <!-- 试查询结果：直接把解析出的档位列出来，比让用户猜路径对不对可靠得多 -->
        <section v-if="tested || testError" class="qm-card">
          <p v-if="testError" class="qd-test-error">{{ testError }}</p>
          <template v-else-if="tested">
            <p class="qd-test-title">{{ snapshotTitle(tested) }}</p>
            <div v-for="metric in tested.metrics" :key="metric.key" class="qd-test-row">
              <span class="qd-test-label">{{ metricLabel(metric) }}</span>
              <span class="qd-test-value">{{ metricValueText(metric, quotaDisplayMode()) }}</span>
            </div>
            <!-- 补充指标预览：与主配额同一套渲染，用户改完路径立刻能对眼 -->
            <template v-if="(tested.supplements ?? []).length">
              <p class="qd-test-title qd-test-sub">{{ t('omp.quotaSupplementsTitle') }}</p>
              <div v-for="metric in tested.supplements" :key="metric.key" class="qd-test-row">
                <span class="qd-test-label">{{ metricLabel(metric) }}</span>
                <span class="qd-test-value">{{ metricValueText(metric, quotaDisplayMode()) }}</span>
              </div>
            </template>
          </template>
        </section>
      </template>
    </div>

    <template #footer>
      <MyButton variant="secondary" :loading="testing" :disabled="!draft.enabled" @click="runTest">{{ t('omp.quotaTest') }}</MyButton>
      <MyButton @click="save">{{ t('omp.quotaSave') }}</MyButton>
    </template>
  </MyDialog>
</template>

<style scoped lang="scss">
.qm-form {
  display: flex;
  flex-direction: column;
  gap: $space-3;
}

.qm-switch {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: $space-3;
  padding: $space-3 $space-4;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-md;
  background: var(--bg-surface);
}

.qm-switch-text {
  display: flex;
  flex-direction: column;
  gap: $space-1;
}

.qm-title {
  font-size: $fs-md;
  font-weight: 600;
  color: var(--text-primary);
}

.qm-card {
  display: flex;
  flex-direction: column;
  gap: $space-2;
  padding: $space-3;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-md;
}

.qm-card-head {
  display: flex;
  flex-direction: column;
  gap: $space-1;
}

.qm-card-title {
  font-size: $fs-sm;
  font-weight: 600;
  color: var(--text-primary);
}

.qm-chips {
  display: flex;
  flex-wrap: wrap;
  gap: $space-2;
}

.qm-sub {
  display: flex;
  flex-direction: column;
  gap: $space-2;
  padding-top: $space-2;
  border-top: 1px solid var(--border-subtle);
}

.qm-grid {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: $space-2;
}

.qd-field {
  display: flex;
  flex-direction: column;
  gap: $space-1;
}

.qd-account-token {
  display: flex;
  align-items: center;
  gap: $space-2;
}

.qd-token-badge {
  padding: 0 6px;
  border-radius: 999px;
  font-size: $fs-xs;
  color: var(--success);
  background: var(--surface-translucent-hover, var(--bg-surface));
  white-space: nowrap;
}

.qd-label {
  font-size: $fs-sm;
  color: var(--text-secondary);
}

.qd-hint {
  margin: 0;
  font-size: $fs-xs;
  line-height: 1.5;
  color: var(--text-tertiary);
}

.qd-metrics {
  display: flex;
  flex-direction: column;
  gap: $space-2;
  padding: $space-2;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-md;
}

.qd-metrics-head {
  display: flex;
  flex-direction: column;
  gap: $space-1;
}

.qd-section-title {
  font-size: $fs-sm;
  font-weight: 600;
  color: var(--text-primary);
}

.qd-metric {
  display: flex;
  flex-direction: column;
  gap: $space-1;
  padding: $space-2;
  border-radius: $radius-sm;
  background: var(--bg-surface);
}

.qd-metric-head {
  display: grid;
  grid-template-columns: 1.2fr 1fr 1fr 0.8fr auto;
  gap: $space-1;
  align-items: center;
}

.qd-paths {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  gap: $space-1;
}

.qd-test-title {
  margin: 0;
  font-size: $fs-sm;
  font-weight: 600;
  color: var(--text-primary);
}

/* 补充指标分区标题：比主标题弱一档，让「这是附加信息」一眼可辨 */
.qd-test-sub {
  margin-top: $space-2;
  font-weight: 500;
  color: var(--text-secondary);
}

.qd-test-row {
  display: flex;
  justify-content: space-between;
  font-size: $fs-sm;
}

.qd-test-label {
  color: var(--text-secondary);
}

.qd-test-value {
  color: var(--text-primary);
}

.qd-test-error {
  margin: 0;
  font-size: $fs-sm;
  color: var(--danger);
}
</style>
