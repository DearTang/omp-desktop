<script setup lang="ts">
/**
 * 单个供应商的「配额管理」对话框（设置 → 模型管理 → 供应商卡片 📊）。
 *
 * 布局对齐 cc-switch 的用量查询配置面板：顶部启用开关卡片（关闭时收起全部
 * 配置、试查询按钮禁用）→ 查询模板 chip 按钮组 + 模板专属参数 → 凭据 →
 * 通用配置 → 提取脚本 → 试查询结果。
 *
 * 与 cc-switch 的差异（我们的功能多出的部分，都保留）：
 * - 提取逻辑对用户可见：每个模板一份默认脚本（Rust 生成），改脚本即改解析；
 * - 凭据三模式：沿用供应商 Key / 登录抓取的官网 token / 单独填写；
 * - 适配器模板（智谱 / MiniMax / StepFun）带国内、国际双站点开关；
 * - 试查询结果就地列出全部档位，而不是只弹一条 toast 摘要。
 *
 * 职责边界：这里**只配置**，不写 store；保存时把草稿交回 ModelsPanel 统一落盘。
 * 「试查询」直接调 Rust 的 quota_query_test，不落盘——用户要先确认脚本能跑出
 * 想要的档位，再决定要不要为这个供应商开启常驻轮询。
 */
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { useLocale } from '@/composables/useLocale'
import { MyButton, MyDialog, MyIcon, confirmDialog, toast } from '@/components/MyUI'
import QuotaSpecEditor from './QuotaSpecEditor.vue'
import QuotaVarsDialog from './QuotaVarsDialog.vue'
import type { QuotaQueryTrace, QuotaScriptVars, QuotaSnapshot, QuotaSource } from '@/api/omp/types'
import { metricLabel, metricValueText, snapshotTitle } from '@/utils/quota'
import { useQuotaStore, quotaDisplayMode } from '@/stores/modules/quota'
import { accountTokenStatus, openLoginCapture, quotaAuthSessionClear, quotaAuthSessionStatus, quotaDefaultScript, quotaLoginProfile, quotaScriptVars } from '@/api/omp/commands'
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
 * 顺手把 `extractor` 补齐成空串：存量配置没有这个字段，读进来是 undefined，
 * 而编辑器要 `v-model` 一个 string（可选字段会被 vue-tsc 判成 string|undefined）。
 */
function cloneSource(source: QuotaSource): QuotaSource {
  const copy = JSON.parse(JSON.stringify(source)) as QuotaSource
  copy.extractor ??= ''
  return copy
}

/**
 * 草稿归一化：把持久化字段翻译成 UI 单选能显示的形态。
 *
 * `authFlow` 非空 = 这条源用登录器，但凭据单选的 v-model 是 `credential`
 * 字符串——不在这里对齐的话，打开对话框会显示成「单独填写」，用户一碰
 * 别的选项就把 authFlow 清掉了（`credential` 的 watch 只单向写 authFlow）。
 */
function normalizeDraft(source: QuotaSource): QuotaSource {
  const copy = cloneSource(source)
  if (copy.authFlow?.trim()) copy.credential = 'login'
  return copy
}

const draft = ref<QuotaSource>(normalizeDraft(props.source))
watch(
  () => [props.modelValue, props.source] as const,
  ([open]) => {
    if (open) draft.value = normalizeDraft(props.source)
  },
  { immediate: true },
)

const testing = ref(false)
/** 最近一次试查询的快照（不含调试信息） */
const tested = ref<QuotaSnapshot | null>(null)
/** 最近一次试查询的调试信息：脚本收到的响应、日志、结构化的错误 */
const trace = ref<QuotaQueryTrace | null>(null)
const testError = ref('')
/** 提取脚本自身的问题（语法错 / 返回形状不对），展示在编辑器里 */
const scriptError = ref('')
/** 脚本出错的**行号**（1 起算）：编辑器据此标红并滚到该行；没有位置时为 null */
const scriptErrorLine = ref<number | null>(null)

/* ---------- 变量弹窗 ---------- */

const varsOpen = ref(false)
const varsData = ref<QuotaScriptVars | null>(null)
const varsError = ref('')
const varsLoading = ref(false)

/**
 * 取变量的实际取值。走 Rust（`quota_script_vars`）而不是前端拼：
 * 凭据在 models.yml / 登录抓取目录里，前端拿不到也不该自己读配置文件。
 */
async function loadVars(): Promise<void> {
  // 远程端走 canInvokeCommands 的分发；`pnpm dev` 的浏览器预览没有那条通道，
  // 但 mock 调度器能给出形状完整的假数据——DEV 下放行，好让界面本身可验。
  if (!canInvokeCommands() && !import.meta.env.DEV) {
    varsError.value = t('omp.quotaVarsNoRuntime')
    return
  }
  varsLoading.value = true
  varsError.value = ''
  try {
    varsData.value = await quotaScriptVars(draft.value.preset, draft.value)
  } catch (error) {
    varsData.value = null
    varsError.value = error instanceof Error ? error.message : String(error)
  } finally {
    varsLoading.value = false
  }
}

function openVars(): void {
  varsOpen.value = true
  void loadVars()
}

/* ---------- 脚本调试（响应 / 日志折叠块） ---------- */

const showResponse = ref(false)
const showLogs = ref(false)
/** 响应预览的字符上限（KB）：几 MB 的响应塞进 DOM 会让对话框卡住 */
const RESPONSE_PREVIEW_LIMIT_KB = 64
const RESPONSE_PREVIEW_LIMIT = RESPONSE_PREVIEW_LIMIT_KB * 1024

/** 格式化后的响应预览（超限截断，完整内容走「复制」） */
const responsePreview = computed(() => {
  const value = trace.value?.response
  if (value === null || value === undefined) return ''
  let text: string
  try {
    text = JSON.stringify(value, null, 2)
  } catch {
    text = String(value)
  }
  return text.length > RESPONSE_PREVIEW_LIMIT ? `${text.slice(0, RESPONSE_PREVIEW_LIMIT)}\n…` : text
})

const responseTruncated = computed(() => {
  const value = trace.value?.response
  if (value === null || value === undefined) return false
  try {
    return JSON.stringify(value, null, 2).length > RESPONSE_PREVIEW_LIMIT
  } catch {
    return false
  }
})

/** 复制完整响应（不截断）：拿去编辑器里对着字段写脚本 */
async function copyResponse(): Promise<void> {
  const value = trace.value?.response
  if (value === null || value === undefined) return
  const text = JSON.stringify(value, null, 2)
  try {
    await navigator.clipboard.writeText(text)
    toast(t('omp.quotaVarsCopied'), { type: 'success' })
  } catch {
    toast(t('omp.quotaCopyFailed'), { type: 'error' })
  }
}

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

/** 凭据单选与登录器的双向绑定。
 *
 *  `credential` 是 UI 表达，`authFlow` 才是 Rust 侧判定依据：
 *  - 选「账号密码登录」→ 填 `newapi-encrypted`（预设随模板定）；
 *  - 选别的 → 清空 authFlow，否则 Rust 见非空就整个绕过手填凭据。
 *  用 watch 而不是 radio 的 @change：对话框打开时要能从存量配置回填
 *  （authFlow 非空 → 单选显示为 login），单向 @change 做不到。
 *
 *  authFlow 变了要**重拉默认脚本**：Rust 侧 default_script 按它出两份脚本
 *  （登录版带多接口声明与自适应系数，token 版单接口 Bearer）。脚本没被用户
 *  改过（extractorDirty 为假）就顺手写回草稿，改过就只换基准不覆盖。 */
watch(
  () => draft.value.credential,
  (value) => {
    const wasLogin = Boolean(draft.value.authFlow?.trim())
    if (value === 'login') {
      if (!wasLogin) draft.value.authFlow = 'newapi-encrypted'
    } else if (wasLogin) {
      draft.value.authFlow = ''
    } else {
      return
    }
    void refreshDefaultScript(!extractorDirty.value)
  },
)

/* ---------- 登录器（账号密码换会话）：登录态状态 ---------- */

/**
 * 登录器会话状态。值是 Rust `quota_auth_session_status` 的原始返回：
 * `unused` / `none` / `expired` / `unknown:<id>` / `valid:<剩余秒数>`。
 * 空串 = 还没问到（或查询失败）。
 *
 * 必须声明在下面那个 immediate watch 之前：watch 的回调同步调
 * refreshAuthSession，而函数体读写 authSession / usesAuthFlow——
 * `const` 的 TDZ 会让 setup 整体抛 ReferenceError（对话框打不开）。
 */
const authSession = ref('')

/** 登录态的人话（空串 = 不问，交给具体分支渲染） */
const authSessionText = computed(() => {
  const raw = authSession.value
  if (!raw) return ''
  if (raw === 'unused') return t('omp.quotaAuthUnused')
  if (raw === 'none') return t('omp.quotaAuthNotLoggedIn')
  if (raw === 'expired') return t('omp.quotaAuthExpired')
  if (raw.startsWith('unknown:')) return t('omp.quotaAuthUnknown', { id: raw.slice('unknown:'.length) })
  if (raw.startsWith('valid:')) {
    const secs = Number(raw.slice('valid:'.length))
    if (!Number.isFinite(secs)) return ''
    const hours = Math.max(1, Math.round(secs / 3600))
    return t('omp.quotaAuthValid', { hours })
  }
  return ''
})

/** 已登录（含即将过期的 valid）：给「重新登录」按钮用 */
const authSessionActive = computed(
  () => authSession.value === 'expired' || authSession.value.startsWith('valid:'),
)

async function refreshAuthSession(): Promise<void> {
  // 不用 usesAuthFlow：这个函数被上面那个 immediate watch 调用，而 usesAuthFlow
  // 在它后面（354 行）才声明——TDZ，ReferenceError 会让整个 setup 崩掉。
  // 判据与 usesAuthFlow 逐字相同（authFlow 非空即走登录器）。
  if (!draft.value.authFlow?.trim() || !canInvokeCommands()) {
    authSession.value = ''
    return
  }
  try {
    authSession.value = await quotaAuthSessionStatus(draft.value)
  } catch {
    authSession.value = ''
  }
}

/** 「重新登录」：清掉缓存会话，下次查询（或立刻点试查询）会重新走一遍登录 */
async function clearAuthSession(): Promise<void> {
  if (!canInvokeCommands()) return
  try {
    await quotaAuthSessionClear(draft.value)
    authSession.value = 'none'
    toast(t('omp.quotaAuthCleared'), { type: 'success' })
  } catch {
    toast(t('omp.quotaAuthClearFailed'), { type: 'error' })
  }
}

/* ---------- 查询模板（chip 按钮组，选中高亮） ---------- */

/** 预置模板：排序对齐 cc-switch——声明式（自定义类）在前、内置适配器在后。
 *  StepFun 国内 / 国际是**两个模板**（站点由模板决定，没有「国际站」复选框）：
 *  一个源只能有一条配置，而默认脚本按站点生成（脚本里写死各自站点的接口
 *  地址），所以站点必须进 preset 才能「点哪个模板出哪份脚本」。 */
const PRESET_OPTIONS = [
  { value: 'generic-http', label: 'omp.quotaPresetGeneric', hint: 'omp.quotaPresetHintGenericHttp' },
  { value: 'newapi-balance', label: 'omp.quotaPresetNewApi', hint: 'omp.quotaPresetHintNewapiBalance' },
  { value: 'zhipu-coding-plan', label: 'omp.quotaPresetZhipu', hint: 'omp.quotaPresetHintZhipuCodingPlan' },
  { value: 'minimax-coding-plan', label: 'omp.quotaPresetMinimax', hint: 'omp.quotaPresetHintMinimaxCodingPlan' },
  { value: 'step-plan', label: 'omp.quotaPresetStep', hint: 'omp.quotaPresetHintStepPlan' },
  { value: 'step-plan-intl', label: 'omp.quotaPresetStepIntl', hint: 'omp.quotaPresetHintStepPlanIntl' },
] as const

const presetHint = computed(() => PRESET_OPTIONS.find((item) => item.value === draft.value.preset)?.hint ?? 'omp.quotaPresetHintGenericHttp')

const isZhipu = computed(() => draft.value.preset === 'zhipu-coding-plan')
const isMinimax = computed(() => draft.value.preset === 'minimax-coding-plan')
/** StepFun 两个站点 preset（国内 / 国际）：共用同一套适配器逻辑 */
const isStep = computed(() => draft.value.preset === 'step-plan' || draft.value.preset === 'step-plan-intl')
const isNewApi = computed(() => draft.value.preset === 'newapi-balance')
/** 登录器是否启用：凭据区选了「账号密码登录」（authFlow 非空）。
 *  预设已合并——newapi-balance 下凭据四选一，authFlow 是其中之一的表达。 */
const usesAuthFlow = computed(() => Boolean(draft.value.authFlow?.trim()))
const isGeneric = computed(() => draft.value.preset === 'generic-http')
/** 声明式模板（generic-http / newapi-balance）：请求在 Rust 侧按 request 拼，
 *  用户可调的是超时；URL 走 baseUrl + 模板占位符，不需要单独填 */
const isDeclarative = computed(() => isGeneric.value || isNewApi.value)
/**
 * 脚本顶部是否声明了 `@quota-requests` 多接口块。
 *
 * 只做「有没有这个块」的判断，不解析内容——真正的解析在 Rust 侧
 * （`parse_declared_requests`），这里重复一份解析逻辑必然漂移。
 * 用途只有一个：声明了多接口就把「通用配置」里的全局超时藏掉
 * （超时改在各请求自己的声明行里写）。
 */
const hasDeclaredRequests = computed(() => (draft.value.extractor ?? '').includes('// @quota-requests'))
/** 适配器模板的双站点切换：**StepFun 不在其列**——它的国内 / 国际是两个
 *  preset（站点由模板决定），只剩 Base URL 覆盖一项。 */
const showInternational = computed(() => isZhipu.value || isMinimax.value)
const internationalLabelKey = computed(() => {
  if (isMinimax.value) return 'omp.quotaInternationalMinimax'
  return 'omp.quotaInternational'
})
const internationalHintKey = computed(() => {
  if (isMinimax.value) return 'omp.quotaInternationalHintMinimax'
  return 'omp.quotaInternationalHint'
})

function applyPreset(value: string): void {
  // 换模板就换默认脚本：用户没改过（草稿还等于**上一个模板**的默认脚本或为空）
  // 时直接换成新模板的，省一次手动「恢复默认」。已经手改过就留着，由用户决定。
  //
  // 判据必须在改 preset **之前**算：改了之后 `presetDefaultScript` 还是旧
  // 模板那份（要到下一次 refresh 才更新），拿新模板的默认脚本比会误判成
  // 「用户改过」→ 切了模板脚本却不换。
  const wasUntouched = !extractorDirty.value
  draft.value.preset = value
  // StepFun 站点由 preset 决定，`international` 只是它的派生缓存（Rust 侧
  // `query` 也会按 preset 覆写）：这里同步是为了设置页旧读法不断。
  if (value === 'step-plan') draft.value.international = false
  if (value === 'step-plan-intl') draft.value.international = true
  // New API 预置需要 userId 才带 New-Api-User 头；其余模板的凭据走「沿用供应商 Key」
  if (value === 'newapi-balance') {
    if (!('userId' in draft.value.extraVars)) draft.value.extraVars.userId = ''
    if (!draft.value.credential) draft.value.credential = 'custom'
  }
  // 账号密码版预设已合并：切到 newapi-balance 时保留用户的凭据选择，
  // 但切到其它模板必须清 authFlow——Rust 侧见非空 authFlow 就走登录器，
  // 残留会让手填 token / API Key 的模板被账号密码登录整个绕过。
  if (value !== 'newapi-balance') {
    draft.value.authFlow = ''
    draft.value.accountUsername = ''
    draft.value.accountPassword = ''
    // 单选值也要归位：'login' 只在这个模板下有意义，留着会显示成没选中任何项
    if (draft.value.credential === 'login') draft.value.credential = 'providerKey'
  }
  // StepFun 双通道：订阅额度走控制台登录态、账户余额走 API Key，
  // 预选 both 省得用户自己发现要切（只在新配置的默认值上生效，不改已有配置）
  if ((value === 'step-plan' || value === 'step-plan-intl') && draft.value.credential === 'providerKey') {
    draft.value.credential = 'both'
  }
  // 换模板 → 重新拉该模板的默认脚本；草稿没被用户改过就一并换上去。
  // `refreshDefaultScript` 会把新脚本写进 `presetDefaultScript`（当前模板那份），
  // 所以切回来时仍能按「草稿 == 当前模板默认脚本」判定是否被改过。
  void refreshDefaultScript(wasUntouched)
  tested.value = null
  trace.value = null
  testError.value = ''
  scriptError.value = ''
  scriptErrorLine.value = null
}

/* ---------- 提取脚本 ---------- */

/** 该 preset 的默认脚本（Rust 生成；取不到时为空串，编辑器不显示「恢复默认」） */
const presetDefaultScript = ref('')

/**
 * 草稿里的脚本是否被用户改过（相对默认脚本）。
 *
 * 用于「切换模板时要不要自动换脚本」：没改过就换，改过就留着——
 * 否则用户在手改过的脚本旁边切一下模板，改动就没了。
 *
 * **空草稿算没改过**：刚打开的对话框（或从没配过脚本的源）草稿是空串，
 * 此时默认脚本已经拉回来了，若按 `current !== presetDefaultScript` 判就会
 * 恒为 true，点任何模板都不填脚本——用户看到的就是「选了模板，脚本框还空着」。
 */
const extractorDirty = computed(() => {
  const current = (draft.value.extractor ?? '').trim()
  if (current.length === 0) return false
  if (!presetDefaultScript.value) return true
  return current !== presetDefaultScript.value.trim()
})

/**
 * 拉默认脚本；`applyToDraft` 为真时顺手写回草稿（换模板 / 恢复默认）。
 *
 * 拉的永远是**当前** preset 的那份，`presetDefaultScript` 缓存它，
 * `extractorDirty` 拿它当「用户改过没有」的基准。
 */
async function refreshDefaultScript(applyToDraft: boolean): Promise<void> {
  if (!draft.value.preset) return
  try {
    const script = await quotaDefaultScript(draft.value.preset, draft.value)
    presetDefaultScript.value = script
    if (applyToDraft) draft.value.extractor = script
  } catch {
    presetDefaultScript.value = ''
  }
}

// 对话框打开时拉一次状态；捕获成功事件实时更新徽标
//
// 位置约束：这个 watch 的 immediate 回调同步调用 refreshTokenStatus /
// refreshAuthSession / refreshDefaultScript，而这三个函数读写
// authSession / presetDefaultScript 等 const——TDZ 会让 setup 整体抛
// ReferenceError（表现为「点了配额按钮没反应」，且异常被全局
// errorHandler 吞掉只落 app.log）。故整块置于所有被调用函数的声明之后。
watch(
  () => [props.modelValue, props.source.providerId] as const,
  ([open]) => {
    if (open) {
      void refreshTokenStatus()
      void refreshAuthSession()
      // 默认脚本拉回来就写进草稿（空草稿才算没改过，见 extractorDirty）：
      // 「打开就看到脚本」比「还得再点一次模板」少一步，也是用户看到
      // 「选了模板脚本框还是空」时预期的行为。
      void refreshDefaultScript(true)
    }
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

/** 「恢复默认」：拿一份新生成的默认脚本盖掉草稿 */
async function resetExtractor(): Promise<void> {
  await refreshDefaultScript(true)
  tested.value = null
  trace.value = null
  testError.value = ''
  scriptError.value = ''
  scriptErrorLine.value = null
}

/** 「试查询」：不落盘，拿到快照直接列出来给用户对眼 */
async function runTest(): Promise<void> {
  testing.value = true
  testError.value = ''
  scriptError.value = ''
  scriptErrorLine.value = null
  trace.value = null
  try {
    const result = await quotaStore.testSource(draft.value)
    trace.value = result
    tested.value = result.snapshot
    // 主配额与补充指标都空才算「什么都没查到」：只配了补充指标的源
    // （典型是中转站只查周用量）不该被报成空结果
    const supplements = tested.value.supplements ?? []
    if (tested.value.metrics.length === 0 && supplements.length === 0 && !tested.value.error) {
      testError.value = t('omp.quotaTestEmpty')
    }
    // 脚本出错时 Rust 把原因写进 snapshot.error（查询本身成功了）；
    // 行号来自结构化的 scriptError，编辑器据此定位
    if (result.scriptError) {
      scriptError.value = result.scriptError.message
      scriptErrorLine.value = result.scriptError.line
    } else if (tested.value.error) {
      scriptError.value = tested.value.error
    }
  } catch (error) {
    tested.value = null
    trace.value = null
    testError.value = error instanceof Error ? error.message : String(error)
  } finally {
    testing.value = false
  }
}

/**
 * 保存前两道闸（都**不硬拦**）：
 *
 * 1. **首次保存自定义脚本弹执行确认**：提取脚本是任意 JS，跑在 Rust 侧
 *    boa 沙箱里（无 IO、无网络，只读响应并返回档位）。这是项目从「声明式
 *    零执行面」到「用户脚本」的 intentional 安全模型变更，知情同意要落在
 *    用户自己点上那一下。默认脚本不需要确认——那是我们生成的代码。
 * 2. **试查询没通过时给确认提示**：解析不出任何档位多半是脚本写错了，
 *    但用户可能就是想先存下来回去对着文档改，所以只提示、不拦。
 *
 * 两道闸都只问一次：会话内确认过就记住，不再每次都弹。
 */
const scriptRiskAcknowledged = ref(false)

async function confirmSave(): Promise<void> {
  const isCustom = extractorDirty.value
  const needsRiskAck = isCustom && !scriptRiskAcknowledged.value
  const noData =
    !tested.value || (tested.value.metrics.length === 0 && (tested.value.supplements ?? []).length === 0)

  if (needsRiskAck) {
    try {
      await confirmDialog({
        title: t('omp.quotaScriptConfirmTitle'),
        message: t('omp.quotaScriptConfirm'),
        confirmButtonText: t('omp.quotaScriptConfirmOk'),
        cancelButtonText: t('omp.quotaSaveCancel'),
        type: 'warning',
      })
      scriptRiskAcknowledged.value = true
    } catch {
      return
    }
  }

  if (noData) {
    try {
      await confirmDialog({
        title: t('omp.quotaTestEmptyTitle'),
        message: t('omp.quotaTestEmptySave'),
        confirmButtonText: t('omp.quotaScriptConfirmOk'),
        cancelButtonText: t('omp.quotaSaveCancel'),
        type: 'warning',
      })
    } catch {
      return
    }
  }

  emit('save', { ...draft.value, providerId: props.source.providerId })
  emit('update:modelValue', false)
}

function save(): void {
  void confirmSave()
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

          <!-- 智谱 / MiniMax：双站点开关 + 可选的接口地址覆盖 -->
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
          <!-- StepFun（国内 / 国际两个模板）：站点已由模板决定，只留地址覆盖。
               占位符按 preset 给默认站点，用户可改（中转 / 自建网关）。 -->
          <div v-else-if="isStep" class="qm-sub">
            <label class="qd-field">
              <span class="qd-label">{{ t('omp.quotaBaseUrl') }}</span>
              <el-input v-model="draft.baseUrl" size="small" :placeholder="t('omp.quotaBaseUrlPlaceholder')" />
            </label>
          </div>
          <!-- New API：中转站地址 + 用户 ID（才有 New-Api-User 头） -->
          <div v-else-if="isNewApi" class="qm-sub">
            <label class="qd-field">
              <span class="qd-label">{{ t('omp.quotaBaseUrlNewApi') }}</span>
              <el-input v-model="draft.baseUrl" size="small" :placeholder="t('omp.quotaBaseUrlPlaceholder')" />
            </label>
            <!-- 账号密码登录时 userId 由登录器从登录响应自动提取，不用手填 -->
            <label v-if="!usesAuthFlow" class="qd-field">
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
            <el-radio v-if="isNewApi" value="login">{{ t('omp.quotaCredentialLogin') }}</el-radio>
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

        <!-- 账号密码登录：凭据区选了「账号密码登录」时出现。
             登录器预设固定为 newapi-encrypted，界面上不暴露「选哪个登录器」
             ——它由凭据选项决定，用户只需填账号密码。
             显示登录态与「重新登录」，是因为自动续期是后台行为，
             没有状态显示时用户无从判断「到底登上没有」。 -->
        <section v-if="isNewApi && usesAuthFlow" class="qm-card">
          <header class="qm-card-head">
            <span class="qm-card-title">{{ t('omp.quotaAccount') }}</span>
          </header>
          <div class="qm-grid">
            <label class="qd-field">
              <span class="qd-label">{{ t('omp.quotaAccountUsername') }}</span>
              <el-input v-model="draft.accountUsername" size="small" :placeholder="t('omp.quotaAccountUsernamePlaceholder')" />
            </label>
            <label class="qd-field">
              <span class="qd-label">{{ t('omp.quotaAccountPassword') }}</span>
              <el-input
                v-model="draft.accountPassword"
                size="small"
                type="password"
                show-password
                :placeholder="t('omp.quotaAccountPasswordPlaceholder')"
              />
            </label>
          </div>
          <p class="qd-hint">{{ t('omp.quotaAccountHint') }}</p>
          <div v-if="authSessionText" class="qd-account-token">
            <span class="qd-token-badge">{{ authSessionText }}</span>
            <MyButton v-if="authSessionActive" variant="secondary" size="small" @click="clearAuthSession">
              {{ t('omp.quotaAuthClear') }}
            </MyButton>
          </div>
        </section>

        <!-- 通用配置：请求超时（声明式模板另有超时，适配器超时固定在 Rust 侧）。
             查询间隔已全局统一 30 秒，不再逐源配置。
             generic-http 的脚本一旦声明了多接口，超时就按请求各自写在声明块里，
             这里再放一个全局值会让人以为它管所有接口——直接不显示。 -->
        <section v-if="isDeclarative && !hasDeclaredRequests" class="qm-card">
          <header class="qm-card-head">
            <span class="qm-card-title">{{ t('omp.quotaCommonSection') }}</span>
          </header>
          <div class="qm-grid">
            <label class="qd-field">
              <span class="qd-label">{{ t('omp.quotaTimeout') }}</span>
              <el-input-number v-model="draft.request.timeoutSec" :min="1" :max="60" size="small" />
            </label>
          </div>
        </section>

        <!-- 提取脚本：一个 preset 一份默认脚本，用户可改。
             适配器模板也显示——脚本就是适配器逻辑本身，用户能看见并微调
             （比如 StepFun 想把「累计充值」藏掉），不存在看不到的黑盒。 -->
        <section class="qm-card">
          <QuotaSpecEditor
            v-model="draft.extractor"
            :default-script="presetDefaultScript"
            :error="scriptError"
            :error-line="scriptErrorLine"
            @reset="resetExtractor"
            @vars="openVars"
          />
        </section>

        <!-- 脚本调试：它收到了什么、打印了什么。两块默认折叠——正常路径用不上，
             出问题时才有价值，常驻展开会把档位结果推出视野 -->
        <section v-if="trace" class="qm-card">
          <div class="qd-trace">
            <button type="button" class="qd-trace-toggle" @click="showResponse = !showResponse">
              {{ showResponse ? '▾' : '▸' }} {{ t('omp.quotaTraceSection') }}
            </button>
            <template v-if="showResponse">
              <div class="qd-trace-actions">
                <MyButton variant="secondary" size="small" @click="copyResponse">
                  {{ t('omp.quotaTraceCopyResponse') }}
                </MyButton>
                <span v-if="responseTruncated" class="qd-hint">
                  {{ t('omp.quotaTraceTruncated', { size: RESPONSE_PREVIEW_LIMIT_KB }) }}
                </span>
              </div>
              <pre class="qd-trace-pre">{{ responsePreview }}</pre>
            </template>

            <button type="button" class="qd-trace-toggle" @click="showLogs = !showLogs">
              {{ showLogs ? '▾' : '▸' }} {{ t('omp.quotaTraceLogs') }}
            </button>
            <template v-if="showLogs">
              <p v-if="!trace.logs.length" class="qd-hint">{{ t('omp.quotaTraceNoLogs') }}</p>
              <pre v-else class="qd-trace-pre">{{ trace.logs.join('\n') }}</pre>
            </template>
          </div>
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
      <MyButton variant="primary" @click="save">{{ t('omp.quotaSave') }}</MyButton>
    </template>
  </MyDialog>

  <!-- 变量弹窗：占位符取值与渲染后的请求。独立组件，因为它可能要比对话框更宽的表格 -->
  <QuotaVarsDialog
    v-model="varsOpen"
    :data="varsData"
    :error="varsError"
    :loading="varsLoading"
    @refresh="loadVars"
  />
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

/* 脚本调试折叠块：两块共用一套排版，默认都收着 */
.qd-trace {
  display: flex;
  flex-direction: column;
  gap: $space-2;
}

.qd-trace-toggle {
  padding: 0;
  border: 0;
  background: transparent;
  text-align: left;
  font-size: $fs-sm;
  font-weight: 600;
  color: var(--text-primary);
  cursor: pointer;

  &:hover {
    color: var(--accent);
  }
}

.qd-trace-actions {
  display: flex;
  align-items: center;
  gap: $space-2;
}

/* 响应与日志的原文块：等宽 + 可滚动，长行不折（JSON 折行后更难对字段） */
.qd-trace-pre {
  max-height: 240px;
  margin: 0;
  padding: $space-2;
  overflow: auto;
  border-radius: $radius-sm;
  background: var(--bg-base);
  font-family: var(--font-mono, monospace);
  font-size: $fs-xs;
  line-height: 1.6;
  color: var(--text-secondary);
  white-space: pre;
}
</style>
