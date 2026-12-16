<script setup lang="ts">
/**
 * 设置中心（ZCode 式）：常规 / 外观 / 模型设置 / 子智能体 / MCP 服务器 / 技能 / 扩展 / 使用统计 / 关于。
 * 左侧分组菜单 + 右侧内容（MySettingsPanel），支持 ?section= 直达。
 */
import { computed, onMounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { useLocale } from '@/composables/useLocale'
import { MyButton, MyIcon, MyInput, MySegmented, MySelect, MySlider, MyToggle } from '@/components/MyUI'
import type { SettingsSection } from '@/components/MyUI'
import { setLocale, getStoredLocale } from '@/languages'
import { autostartEnabled, autostartSet, getOmpConfigDirStatus, pickFolder } from '@/api/omp/commands'
import { appLogDir, appLogSettings, setLogRetention } from '@/api/omp/commands'
import { appRestart, proxySettingsGet, proxySettingsSet, proxyTestConnection } from '@/api/omp/commands'
import type { OmpConfigDirStatus, ProxySettings } from '@/api/omp/types'
import { canInvokeCommands, isTauriRuntime } from '@/api/omp/bridge'
import { confirmDialog, toast } from '@/components/MyUI'
import { configMigrationBusy, migrateConfigDir, skippedLinksSummary } from '@/services/omp/config-dir-migration'
import { dictationLanguageOf, syncDictationLanguage } from '@/services/omp/dictation-model'
import { openExternalUrl } from '@/utils/external-url'
import { logError } from '@/services/logger'
import {
  useOmpSettingsStore,
  SIDE_WINDOW_SPLIT_MAX,
  SIDE_WINDOW_SPLIT_MIN,
  PROMPT_HISTORY_LIMIT_MIN,
  PROMPT_HISTORY_LIMIT_MAX,
  PROMPT_HISTORY_LIMIT_STEP,
  ASK_TIMEOUT_MINUTES_MIN,
  ASK_TIMEOUT_MINUTES_MAX,
  ASK_TIMEOUT_MINUTES_STEP,
  LOG_RETENTION_CHOICES,
  type ThinkingLevel,
} from '@/stores/modules/omp-settings'
import {
  LIVE_SESSION_MEMORY_THRESHOLD_MAX_GB,
  LIVE_SESSION_MEMORY_THRESHOLD_MIN_GB,
  MAX_LIVE_SESSIONS_MIN,
} from '@/services/omp/session-registry'
import { CHAT_MODE_META, CHAT_MODES, normalizeChatMode, type OmpChatMode } from '@/config/ompPrompts'
import {
  OMP_OUTPUT_LANGUAGES,
  OMP_OUTPUT_LANGUAGE_LABEL_KEYS,
  normalizeOutputLanguage,
  type OmpOutputLanguage,
} from '@/config/ompSettings'
import { useAppUpdateStore } from '@/stores/modules/app-update'
import { PROSE_THEME_SYSTEM, proseThemesFor } from '@/config/proseThemes'
import { useOmpHealth } from '@/composables/useOmpHealth'
import { filterSettingsGroups } from '@/services/omp/settings-search'
import { useOmpProjectsStore, RECYCLE_RETENTION_OPTIONS } from '@/stores/modules/omp-projects'
import { useGlobalStore } from '@/stores/modules/global'
import {
  FONT_SIZE_DEFAULT_PX,
  FONT_SIZE_MAX_PX,
  FONT_SIZE_MIN_PX,
  FONT_SIZE_STEP_PX,
  clampWindowFrost,
  fontScaleToPx,
  normalizeThemeMode,
  percentToSolidity,
  pxToFontScale,
  solidityToPercent,
  type ThemeMode,
} from '@/utils/appearance'
import { ensureModelCatalogFresh } from '@/services/omp/model-catalog'
import { requestUsageRefresh } from '@/services/omp/usage-refresh'
import AutoRetryPanel from './components/AutoRetryPanel.vue'
import AutoFallbackSection from './components/AutoFallbackSection.vue'
import AppearanceThemePanel from './components/AppearanceThemePanel.vue'
import ProseThemePanel from './components/ProseThemePanel.vue'
import RemoteControlPanel from './components/RemoteControlPanel.vue'
import RemoteHostsPanel from './components/RemoteHostsPanel.vue'
import AutoSwitchPanel from './components/AutoSwitchPanel.vue'
import CommandsPanel from './components/CommandsPanel.vue'
import HooksPanel from './components/HooksPanel.vue'
import PromptsPanel from './components/PromptsPanel.vue'
import PersonasPanel from './components/PersonasPanel.vue'
import McpPanel from './components/McpPanel.vue'
import ModelsPanel from './components/ModelsPanel.vue'
import ContextFilesPanel from './components/ContextFilesPanel.vue'
import EvolutionPanel from './components/EvolutionPanel.vue'
import OmpConfigPanel from './components/OmpConfigPanel.vue'
import PluginsPanel from './components/PluginsPanel.vue'
import SkillsPanel from './components/SkillsPanel.vue'
import SubagentsPanel from './components/SubagentsPanel.vue'
import PetBrowser from './components/PetBrowser.vue'
import ToolsPanel from './components/ToolsPanel.vue'
import TerminalPanel from './components/TerminalPanel.vue'
import ShortcutsPanel from './components/ShortcutsPanel.vue'
import UsagePanel from './components/UsagePanel.vue'
import ProjectsPanel from './components/ProjectsPanel.vue'
import AboutUpdateSection from '@/views/workbench/components/AboutUpdateSection.vue'
import OmpGcPanel from './components/OmpGcPanel.vue'
import TelemetrySettings from './components/TelemetrySettings.vue'
import AppControlPanel from './components/AppControlPanel.vue'

defineOptions({ name: 'OmpSettings' })

const route = useRoute()
const router = useRouter()
const { t } = useLocale()
const settings = useOmpSettingsStore()
const projectsStore = useOmpProjectsStore()
const globalStore = useGlobalStore()

/* ---------- 新建会话默认：对话模式 / 模型 / 思考等级（会话内修改只对单会话生效） ---------- */

/** 默认对话模式：新会话起步值（与欢迎页下拉同源；会话内下拉只改单会话） */
const defaultModeValue = computed({
  get: () => normalizeChatMode(settings.chatMode),
  set: (value: OmpChatMode) => {
    settings.chatMode = value
  },
})

const defaultModeOptions = computed(() =>
  CHAT_MODES.map((mode) => ({ value: mode, label: t(CHAT_MODE_META[mode].labelKey) })),
)

const crossSessionModeOptions = computed(() => [
  { value: 'inherit', label: t('omp.crossSessionModeInherit') },
  ...CHAT_MODES.map((mode) => ({ value: mode, label: t(CHAT_MODE_META[mode].labelKey) })),
])

/** 会话输出语言：读取时归一兜底（异常持久化值回落中文）；写入值由 MySelect 选项收敛 */
const outputLanguageValue = computed({
  get: () => normalizeOutputLanguage(settings.outputLanguage),
  set: (value: OmpOutputLanguage) => {
    settings.outputLanguage = value
  },
})

const outputLangOptions = computed(() =>
  OMP_OUTPUT_LANGUAGES.map((lang) => ({ value: lang, label: t(OMP_OUTPUT_LANGUAGE_LABEL_KEYS[lang]) })),
)

/**
 * 日志保留天数：真身在 Rust（app_data/logging.json），store 只做内存镜像。
 * 进设置页先回填一次，改动即写回并按新保留期立即巡检。
 */
const logRetentionOptions = computed(() =>
  LOG_RETENTION_CHOICES.map((days) => ({
    value: days,
    label: t('omp.logRetentionDaysValue', { days }),
  })),
)

/** 打开设置页时从后端拉一次（后端不可用时保留 store 默认值，不打断页面） */
void appLogSettings()
  .then((snapshot) => {
    settings.logRetentionDays = snapshot.retentionDays
  })
  .catch(() => undefined)

/** 日志目录：只作说明展示，让用户知道保留期作用在哪 */
const logDir = ref('')
void appLogDir()
  .then((dir) => {
    logDir.value = dir
  })
  .catch(() => undefined)

async function changeLogRetention(days: number): Promise<void> {
  const previous = settings.logRetentionDays
  settings.logRetentionDays = days
  try {
    const snapshot = await setLogRetention(days)
    // 回显以后端落定值为准（后端会收敛越界值）
    settings.logRetentionDays = snapshot.retentionDays
    toast(t('omp.logRetentionSaved', { days: snapshot.retentionDays }), { type: 'success' })
  } catch (error) {
    settings.logRetentionDays = previous
    const message = error instanceof Error ? error.message : String(error)
    logError('settings', '日志保留天数设置失败', { operation: 'log_retention_save', message })
    toast(message, { type: 'warning' })
  }
}

/* ---------- 网络代理（真身在 Rust；这里是本地草稿 + 显式保存） ---------- */

/**
 * 代理协议：`https` 指「到代理本身走 TLS」；`socks5` 与 `socks5h` 的差别在
 * 域名解析位置（本地 / 代理端）——Bun 两种都不认，统一走 Rust 的本地桥。
 */
const PROXY_SCHEMES = ['http', 'https', 'socks5', 'socks5h'] as const
const PROXY_SCHEME_LABELS: Record<string, string> = {
  http: 'HTTP',
  https: 'HTTPS',
  socks5: 'SOCKS5',
  socks5h: 'SOCKS5 (远程解析)',
}

const proxySchemeOptions = computed(() =>
  PROXY_SCHEMES.map((scheme) => ({ value: scheme, label: PROXY_SCHEME_LABELS[scheme] ?? scheme })),
)

/** 端口默认值：按协议给，占位符据此显示 */
const PROXY_DEFAULT_PORTS: Record<string, number> = { http: 8080, https: 443, socks5: 1080, socks5h: 1080 }
const proxyPortPlaceholder = computed(() => String(PROXY_DEFAULT_PORTS[proxyDraft.value.scheme] ?? 8080))

/**
 * 代理草稿：界面只改它，点「保存」才写回 Rust。
 *
 * 原来是「改一个字段立刻写回」，这次改成显式保存有两个原因：
 * 1. 关闭代理后要**保留已填的地址/账号**，让用户下次打开还在。即时写回做不到这点——
 *    关掉开关那一刻就会把配置以 enabled:false 提交，用户再想恢复得重填一遍。
 * 2. 代理是整份覆盖写 + 带凭据，即时写回时每个按键都可能触发一次落盘。
 *
 * 草稿与已保存真身分开还有一个好处：测试按钮可以拿草稿去测（先验证再保存）。
 */
const proxyDraft = ref<ProxySettings>({
  enabled: false,
  scheme: 'http',
  host: '',
  port: 0,
  username: '',
  password: '',
})

/** 端口输入框的文本镜像：0 显示为空（否则用户会看到「0」而以为填过） */
const proxyPortText = computed(() => (proxyDraft.value.port > 0 ? String(proxyDraft.value.port) : ''))

/** 打开设置页时回填的「上次保存值」：关掉代理后据此判断草稿是否变脏 */
const proxySaved = ref<ProxySettings | null>(null)

/**
 * 配置是否已从 Rust 回填完成。
 *
 * 回填前必须禁掉开关：此时草稿是空默认值，用户若抢先点一下关闭，就会以
 * 「enabled:false + 空地址」整份覆盖掉磁盘上真实的配置（地址/账号全丢），
 * 随后回填又把它盖回来，表现为「关不掉」。
 */
const proxyLoaded = ref(false)
/** 回填失败：开关保持禁用，并显式说明原因（不能静默留一个点不动的开关） */
const proxyLoadFailed = ref(false)

function applyProxySettings(saved: ProxySettings): void {
  proxySaved.value = { ...saved }
  proxyDraft.value = { ...saved }
}

/** 草稿与已保存值是否不同（有差异才需要「保存」按钮亮起来） */
const proxyDirty = computed(() => {
  const saved = proxySaved.value
  if (!saved) return false
  return (
    saved.enabled !== proxyDraft.value.enabled ||
    saved.scheme !== proxyDraft.value.scheme ||
    saved.host !== proxyDraft.value.host ||
    saved.port !== proxyDraft.value.port ||
    saved.username !== proxyDraft.value.username ||
    saved.password !== proxyDraft.value.password
  )
})

const proxySaving = ref(false)
const proxyTesting = ref(false)
/** 重启确认框开着：期间再点开关会叠出第二个对话框、并发写两次盘 */
const proxyPrompting = ref(false)
/**
 * 已保存但还没重启：切换开关后选「稍后」时置位。
 * 提示必须挂在折叠区之外——关闭代理时整块字段收起，只有这里是用户还能看到
 * 「设置已保存、但还没生效」的地方，否则他下次打开仍会以为没生效。
 */
const proxyRestartPending = ref(false)

/**
 * 代理改动的生效范围提示。
 *
 * 代理在**会话进程启动时**注入环境变量（Rust `spawn_omp_session`），所以：
 * - 保存后新开的会话立刻用新配置；
 * - 已经在跑的 omp 进程仍带着旧代理，只有重启应用（连同会话一起拉起）才会全部切换。
 * 这也是「禁用后看起来没生效」的观感来源之一，必须显式告知用户而不是让他自己猜。
 */
async function promptProxyRestart(): Promise<void> {
  proxyPrompting.value = true
  let restarted = false
  try {
    const restart = await confirmDialog({
      title: t('omp.proxyRestartTitle'),
      message: t('omp.proxyRestartMessage'),
      confirmButtonText: t('omp.proxyRestartNow'),
      cancelButtonText: t('omp.proxyRestartLater'),
      type: 'warning',
    })
    if (!restart) return
    await appRestart()
    restarted = true
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    logError('settings', '重启应用失败', { operation: 'app_restart', message })
    toast(message, { type: 'warning' })
  } finally {
    // 选了「稍后」或重启调用失败都要留痕；重启成功后进程会重建，这个标记自然消失
    proxyRestartPending.value = !restarted
    proxyPrompting.value = false
  }
}

/** 保存草稿到 Rust；成功后以 Rust 回填的规范值为准（它会补默认端口），并提示重启 */
async function saveProxySettings(): Promise<boolean> {
  const snapshot = { ...proxyDraft.value }
  proxySaving.value = true
  let persisted = false
  try {
    applyProxySettings(await proxySettingsSet(snapshot))
    persisted = true
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    logError('settings', '网络代理保存失败', { operation: 'proxy_save', message })
    toast(message, { type: 'warning' })
  } finally {
    proxySaving.value = false
  }
  if (!persisted) return false
  toast(t('omp.proxySaved'), { type: 'success' })
  // 启用与禁用都必须重启才真正生效（已在跑的 omp 进程带着旧代理环境变量）。
  // 提示放在 saving 复位之后：确认框可能停留很久，不该让「保存」按钮一直转圈。
  await promptProxyRestart()
  return true
}

/** 测试草稿里的代理配置（不落盘）：SOCKS 由 Rust 走本地桥同一条握手路径 */
async function testProxySettings(): Promise<void> {
  if (!proxyDraft.value.host.trim()) {
    toast(t('omp.proxyHostRequired'), { type: 'warning' })
    return
  }
  proxyTesting.value = true
  try {
    const result = await proxyTestConnection({ ...proxyDraft.value })
    if (result.ok) toast(`${t('omp.proxyTestOk')} · ${result.latencyMs}ms`, { type: 'success' })
    else toast(`${t('omp.proxyTestFail')}：${result.message}`, { type: 'warning' })
  } catch (error) {
    toast(error instanceof Error ? error.message : t('omp.proxyTestFail'), { type: 'warning' })
  } finally {
    proxyTesting.value = false
  }
}

function onProxyToggle(value: string | number | boolean): void {
  // 只改开关、不清空其它字段：关掉时地址/账号保留在草稿里，下次打开还在
  proxyDraft.value.enabled = Boolean(value)
  // 关闭后整块字段（含「保存」按钮）都会收起，再没有入口把 enabled:false 写回磁盘——
  // 不在这里落盘，重启后读到的仍是上一次的启用状态（「禁用没生效」的根因）。
  void persistProxyToggle()
}

/**
 * 开关的落盘：关闭时无条件写回；开启时若还没填地址则等用户填完再点保存。
 * 保存成功后统一弹「需要重启」确认框（见 saveProxySettings）。
 */
async function persistProxyToggle(): Promise<void> {
  if (!proxyLoaded.value || !proxyDirty.value) return
  // 重启确认框还开着：此时的改动等用户处理完那个框再走下一轮，别叠出第二个
  if (proxyPrompting.value) return
  // 刚打开开关、地址还空着：字段已展开，让用户填完再保存（避免直接报「请填写代理地址」）
  if (proxyDraft.value.enabled && !proxyDraft.value.host.trim()) return
  const persisted = await saveProxySettings()
  // 落盘失败时把开关扳回去：界面显示「已关闭」而磁盘仍是启用，正是这次要修的错觉
  if (!persisted && proxySaved.value) proxyDraft.value.enabled = proxySaved.value.enabled
}

function onProxyScheme(value: unknown): void {
  const scheme = String(value)
  proxyDraft.value.scheme = scheme
  // 协议变了就把端口收回该协议的默认值：留在 8080 而协议已切 SOCKS5 会连不上，
  // 用户还得自己想起要改端口
  proxyDraft.value.port = PROXY_DEFAULT_PORTS[scheme] ?? proxyDraft.value.port
}

function onProxyHost(value: string): void {
  proxyDraft.value.host = value
}

function onProxyPort(value: string): void {
  const parsed = Number.parseInt(value.replace(/[^\d]/g, ''), 10)
  proxyDraft.value.port = Number.isFinite(parsed) ? Math.min(65535, Math.max(0, parsed)) : 0
}

function onProxyUsername(value: string): void {
  proxyDraft.value.username = value
}

function onProxyPassword(value: string): void {
  proxyDraft.value.password = value
}

/** 打开设置页时从后端拉回显（凭据真身在 Rust，localStorage 里没有） */
void proxySettingsGet()
  .then((saved) => {
    applyProxySettings(saved)
    proxyLoaded.value = true
  })
  .catch((error) => {
    // 读不到就不放开开关：此时草稿是空默认值，写回会把磁盘上的配置整份覆盖；
    // 而读命令本身不可用（缺注册/后端损坏）时保存同样会失败，放开也只是给假入口
    logError('settings', '网络代理配置读取失败', {
      operation: 'proxy_load',
      message: error instanceof Error ? error.message : String(error),
    })
    proxyLoadFailed.value = true
  })

/** 模型目录：优先用 store 快照（应用启动已预热），为空或过期时后台补拉一次
 *  （omp 冷启动秒级，不阻塞页面）。判定与取数都收口在 ensureModelCatalogFresh，
 *  与欢迎页共用同一份快照，避免各处重复实现 TTL/工作区判定。 */
onMounted(() => {
  // 默认模型候选按声明清单过滤，models.yml 需要先读进来
  void settings.ensureProviders()
  void ensureModelCatalogFresh().catch(() => undefined)
})

const sectionKeys = ['basic', 'projects', 'appearance', 'terminal', 'shortcuts', 'model', 'context', 'evolution', 'remoteDev', 'appControl', 'autoSwitch', 'autoRetry', 'prompts', 'personas', 'ompConfig', 'subagents', 'mcp', 'skills', 'commands', 'hooks', 'tools', 'plugins', 'usage', 'remote', 'about'] as const
type SectionKey = (typeof sectionKeys)[number]

const activeKey = ref<SectionKey>('basic')
const sectionKeyword = ref('')

/** 左栏切分区：点「使用统计」时无条件重拉（已停在该分区也要刷新） */
function selectSection(key: SectionKey): void {
  if (key === 'usage') requestUsageRefresh()
  activeKey.value = key
}

/* ---------- 开机自启动 ---------- */

const autostartOn = ref(false)

async function toggleAutostart(value: string | number | boolean): Promise<void> {
  const enable = Boolean(value)
  try {
    await autostartSet(enable)
    autostartOn.value = enable
    toast(enable ? t('omp.autostartOn') : t('omp.autostartOff'), { type: 'success' })
  } catch (error) {
    logError('settings', '开机自启动设置失败', { operation: 'autostart_save', message: error instanceof Error ? error.message : String(error) })
    toast(error instanceof Error ? error.message : t('omp.autostartFailed'), { type: 'warning' })
  }
}

/* ---------- omp 配置目录（迁移到其他磁盘，释放系统盘空间） ---------- */

const configDirStatus = ref<OmpConfigDirStatus | null>(null)

async function loadConfigDirStatus(): Promise<void> {
  if (!isTauriRuntime()) return
  configDirStatus.value = await getOmpConfigDirStatus().catch(() => null)
}

/**
 * 迁移 / 更换 omp 配置目录地址：已迁移过的也能再换（复制到新目标后重建
 * 联接、删除旧目标）。迁移遮罩与按钮 loading 共用 service 的状态。
 */
async function migrateConfigDirFromSettings(): Promise<void> {
  if (!isTauriRuntime() || configMigrationBusy.value) return
  const confirmed = await confirmDialog({
    title: t('omp.configDirPromptTitle'),
    message: t('omp.configDirPromptBody', { path: configDirStatus.value?.ompDir ?? '~/.omp' }),
    confirmButtonText: t('omp.configDirMigrateNow'),
    cancelButtonText: t('common.cancel'),
  })
  if (!confirmed) return
  const target = await pickFolder(t('omp.configDirPickTitle'))
  if (!target) return
  try {
    const outcome = await migrateConfigDir(target)
    toast(t('omp.configDirDone', { dir: outcome.target }), { type: 'success' })
    if (outcome.backupLeft) {
      toast(t('omp.configDirBackupLeft', { path: outcome.backupLeft }), { type: 'warning' })
    }
    const skipped = skippedLinksSummary(outcome.skippedLinks)
    if (skipped) {
      toast(t('omp.configDirLinksSkipped', skipped), { type: 'warning' })
    }
    await loadConfigDirStatus()
  } catch (error) {
    toast(
      t('omp.configDirFailed', {
        reason: error instanceof Error ? error.message : String(error),
      }),
      { type: 'error' },
    )
  }
}

/** 悬浮球开关：Rust 侧懒创建/隐藏窗口；窗口内的隐藏按钮同步回写开关 */
async function toggleFloatBall(value: string | number | boolean): Promise<void> {
  const enable = Boolean(value)
  if (!isTauriRuntime()) return
  try {
    const { floatBallSet } = await import('@/api/omp/commands')
    await floatBallSet(enable)
    toast(enable ? t('omp.floatBallShown') : t('omp.floatBallHidden'), { type: 'success' })
  } catch (error) {
    settings.floatBallEnabled = !enable
    toast(error instanceof Error ? error.message : t('omp.floatBallFailed'), { type: 'warning' })
  }
}

/**
 * 配额展示口径（已用 / 剩余）：球、面板、托盘三处共用。
 * 写入走 store action（它会顺手广播一次，托盘文案立即改口）。
 */
const quotaDisplayOptions = computed(() => [
  { label: t('omp.quotaDisplayUsed'), value: 'used' },
  { label: t('omp.quotaDisplayRemaining'), value: 'remaining' },
])

function onQuotaDisplayMode(value: string | number | boolean): void {
  settings.setQuotaDisplayMode(value === 'remaining' ? 'remaining' : 'used')
}

/** 「今日用量」主题（经典环形图 / 紧凑比例条）：同一份数据与刷新纪律，只换版面 */
const usageWidgetThemeOptions = computed(() => [
  { label: t('omp.todayUsageThemeClassic'), value: 'classic' },
  { label: t('omp.todayUsageThemeCompact'), value: 'compact' },
])

function onUsageWidgetTheme(value: string | number | boolean): void {
  settings.setUsageWidgetTheme(value === 'classic' ? 'classic' : 'compact')
}

/** 桌宠开关：同悬浮球机制（懒创建/隐藏；宠物管理在 PetBrowser 对话框） */
async function toggleDesktopPet(value: string | number | boolean): Promise<void> {
  const enable = Boolean(value)
  if (!isTauriRuntime()) return
  try {
    const { petSet } = await import('@/api/omp/commands')
    await petSet(enable)
    // 状态桥跟随开关：没有桌宠窗口时不必每秒采样全部会话
    void import('@/services/omp/pet-bridge')
      .then(({ setPetBridgeActive }) => setPetBridgeActive(enable))
      .catch(() => undefined)
    toast(enable ? t('omp.desktopPetShown') : t('omp.desktopPetHidden'), { type: 'success' })
  } catch (error) {
    settings.desktopPetEnabled = !enable
    toast(error instanceof Error ? error.message : t('omp.desktopPetFailed'), { type: 'warning' })
  }
}

const petBrowserOpen = ref(false)

onMounted(() => {
  if (isTauriRuntime()) {
    void autostartEnabled()
      .then((enabled) => {
        autostartOn.value = enabled
      })
      .catch(() => undefined)
    void loadConfigDirStatus()
  }
})

// 支持 ?section= 直达（侧栏 Agent 管理入口等）；旧 agents 键落到子智能体页
watch(
  () => route.query.section,
  (section) => {
    const key = section === 'agents' ? 'subagents' : section === 'login' ? 'model' : section
    if (typeof key === 'string' && (sectionKeys as readonly string[]).includes(key)) {
      activeKey.value = key as SectionKey
    }
  },
  { immediate: true },
)

type SearchableSettingsSection = SettingsSection & { searchTerms?: string[] }

const allSections = computed<SearchableSettingsSection[]>(() => [
  { key: 'basic', label: t('omp.settingsBasic'), icon: 'FolderOpened', searchTerms: [t('omp.telemetryTitle'), t('omp.telemetryToggle'), 'telemetry'] },
  // 项目管理：集中登记 / 编辑 / 归档项目（侧栏只显示有会话或被登记的项目）
  { key: 'projects', label: t('omp.settingsProjects'), icon: 'Collection' },
  { key: 'appearance', label: t('omp.settingsAppearance'), icon: 'Brush' },
  { key: 'terminal', label: t('omp.settingsTerminal'), icon: 'Terminal' },
  { key: 'shortcuts', label: t('omp.settingsShortcuts'), icon: 'Menu' },
  { key: 'model', label: t('omp.settingsModel'), icon: 'Cpu' },
  { key: 'context', label: t('omp.settingsContextFiles'), icon: 'Files' },
  // 自进化建议：原挂在上下文文件分区下方，两块内容混在一页（文件编辑 + 会话扫描提炼），
  // 2026-10-30 拆成独立分区。标签复用面板内那个词条，不新造一份。
  { key: 'evolution', label: t('omp.evolutionTitle'), icon: 'MagicStick' },
  { key: 'remoteDev', label: t('omp.remoteDev.title'), icon: 'Monitor' },
  { key: 'appControl', label: t('omp.settingsAppControl'), icon: 'Setting' },
  { key: 'autoSwitch', label: t('omp.settingsAutoSwitch'), icon: 'Promotion' },
  { key: 'autoRetry', label: t('omp.autoRetryTitle'), icon: 'RefreshRight' },
  { key: 'prompts', label: t('omp.settingsPrompts'), icon: 'ChatLineSquare' },
  // 人格库：与提示词管理同分区时两条列表混在一页（快捷指令 vs 角色覆盖），拆开各占一页
  { key: 'personas', label: t('omp.personaPanelTitle'), icon: 'User' },
  {
    key: 'ompConfig',
    label: t('omp.settingsOmpConfig'),
    icon: 'Setting',
    searchTerms: [t('omp.configTabMemory'), t('omp.configTabTools'), t('omp.configTabProviders'), t('omp.configTabContext')],
  },
  { key: 'subagents', label: t('omp.settingsSubagents'), icon: 'Ai' },
  { key: 'mcp', label: t('omp.settingsMcp'), icon: 'Connection' },
  { key: 'skills', label: t('omp.settingsSkills'), icon: 'Collection' },
  { key: 'commands', label: t('omp.settingsCommands'), icon: 'Tickets' },
  { key: 'hooks', label: t('omp.settingsHooks'), icon: 'Lightning' },
  { key: 'tools', label: t('omp.settingsTools'), icon: 'Tools' },
  { key: 'plugins', label: t('omp.settingsPlugins'), icon: 'Grid' },
  { key: 'usage', label: t('omp.settingsUsage'), icon: 'DataLine' },
  { key: 'remote', label: t('omp.settingsRemote'), icon: 'Iphone' },
  { key: 'about', label: t('omp.settingsAbout'), icon: 'Document' },
])

const sections = computed<SearchableSettingsSection[]>(() => {
  const list = allSections.value
  // 应用接口只在桌面端可用：远程端生产构建隐藏入口，避免点进去整页空白
  if (import.meta.env.DEV || isTauriRuntime()) return list
  return list.filter((section) => section.key !== 'appControl')
})

/** 左侧菜单分组（对齐 zcode-assistant 排版）：组标题不可点，仅做视觉分区 */
const SECTION_GROUPS: Array<{ titleKey: 'omp.settingsGroupGeneral' | 'omp.settingsGroupAgent' | 'omp.settingsGroupData'; keys: SectionKey[] }> = [
  { titleKey: 'omp.settingsGroupGeneral', keys: ['basic', 'projects', 'appearance', 'terminal', 'shortcuts', 'model', 'context', 'evolution', 'remoteDev', 'appControl'] },
  { titleKey: 'omp.settingsGroupAgent', keys: ['autoSwitch', 'autoRetry', 'prompts', 'personas', 'ompConfig', 'subagents', 'mcp', 'skills', 'commands', 'hooks', 'tools', 'plugins'] },
  { titleKey: 'omp.settingsGroupData', keys: ['usage', 'remote', 'about'] },
]

const sectionGroups = computed(() => {
  const byKey = new Map(sections.value.map((section) => [section.key, section]))
  const groups = SECTION_GROUPS.map((group) => ({
    titleKey: group.titleKey,
    items: group.keys.map((key) => byKey.get(key)).filter((item): item is SearchableSettingsSection => item !== undefined),
  }))
  return filterSettingsGroups(groups, sectionKeyword.value)
})

const activeSection = computed(() => sections.value.find((section) => section.key === activeKey.value) ?? null)

const previewMode = !canInvokeCommands()

/** 应用版本与 omp CLI 版本都在 AboutUpdateSection 里展示（与左下角「关于」共用实现） */
const frameworkVersion = `MyUI v${__APP_SEMVER__}`

/**
 * 致谢清单：本应用参考/构建于其上的开源项目（名称 + 仓库地址，按依赖深度排序）。
 *
 * 口径：**实际在用的**直接依赖 + 一条交互参考（ZCode）。逐条对过 package.json：
 * 运行时用到的 @tauri-apps/* 插件与 Tauri 本体同生态，归在 Tauri 一条里，不单列；
 * 构建期工具（Vite / Vitest / TypeScript 等）不进清单。
 */
const creditProjects = [
  { name: 'oh-my-pi (omp)', url: 'https://github.com/can1357/oh-my-pi' },
  // 交互与视觉参考（非依赖）：docs/10-zcode-agent-notes.md 的对齐来源
  { name: 'ZCode', url: 'https://github.com/zai-org/ZCode' },
  { name: 'Tauri', url: 'https://github.com/tauri-apps/tauri' },
  { name: 'MyUI', url: 'https://gitee.com/argustang/my-ui' },
  { name: 'Vue 3', url: 'https://github.com/vuejs/core' },
  { name: 'Vue Router', url: 'https://github.com/vuejs/router' },
  { name: 'Pinia', url: 'https://github.com/vuejs/pinia' },
  { name: 'Element Plus', url: 'https://github.com/element-plus/element-plus' },
  { name: 'xterm.js', url: 'https://github.com/xtermjs/xterm.js' },
  { name: 'ECharts', url: 'https://github.com/apache/echarts' },
  // 会话正文渲染：markdown-it 解析 → highlight.js 高亮 → DOMPurify 净化
  { name: 'markdown-it', url: 'https://github.com/markdown-it/markdown-it' },
  { name: 'highlight.js', url: 'https://github.com/highlightjs/highlight.js' },
  { name: 'DOMPurify', url: 'https://github.com/cure53/DOMPurify' },
  // 工作流图编辑器（能力页的节点画布）
  { name: 'Vue Flow', url: 'https://github.com/bcakmakoglu/vue-flow' },
  // 远程控制页的接入二维码
  { name: 'qrcode', url: 'https://github.com/soldair/node-qrcode' },
  // 列表表头拖拽排序（模型 / 子智能体等列表）
  { name: 'SortableJS', url: 'https://github.com/SortableJS/Sortable' },
  // 路由切换进度条 + 全屏切换
  { name: 'NProgress', url: 'https://github.com/rstacruz/nprogress' },
  { name: 'screenfull.js', url: 'https://github.com/sindresorhus/screenfull.js' },
]

/* 「关于」页的更新检查（单例：与左下角更新卡片、关于对话框共用同一份状态机） */
const updateStore = useAppUpdateStore()
const health = useOmpHealth()

/** MySelect 选项（背景模式 / 界面语言 / 回收站保留天数） */
const backgroundModeOptions = computed(() => [
  { label: t('settings.backgroundGlow'), value: 'glow' },
  { label: t('settings.backgroundGrid'), value: 'grid' },
  { label: t('settings.backgroundNone'), value: 'none' },
  { label: t('settings.backgroundImage'), value: 'image' },
])

const localeOptions = [
  { label: '简体中文', value: 'zh-CN' },
  { label: 'English', value: 'en' },
]

/**
 * 切界面语言：语音识别语言跟着走（omp 只在首次启用时写一次 `stt.language`，
 * 不跟着改的话中文界面说英文、英文界面说中文都识别不准）。写失败不阻断切语言。
 */
function changeLocale(value: unknown): void {
  const code = value as ReturnType<typeof getStoredLocale>
  setLocale(code)
  if (!isTauriRuntime()) return
  void syncDictationLanguage(dictationLanguageOf(code)).catch((error: unknown) => {
    logError('settings', '同步语音识别语言失败', {
      operation: 'stt_language_sync',
      message: error instanceof Error ? error.message : String(error),
    })
  })
}

/** 默认主题色相（青绿 180°，与 globalStore 初值一致，「复位」回到这里） */
const ACCENT_HUE_DEFAULT = 180

/**
 * 色相轨道渐变：与 oklch 色相环一致（0° 红 → 120° 绿 → 240° 蓝 → 360° 红）。
 * 滑杆本体的轨道画不出每个位置的颜色，常驻一条参考带，用户不必猜「210° 是什么颜色」。
 */
const HUE_TRACK_GRADIENT =
  'linear-gradient(to right, oklch(0.72 0.15 0), oklch(0.72 0.15 60), oklch(0.72 0.15 120), oklch(0.72 0.15 180), oklch(0.72 0.15 240), oklch(0.72 0.15 300), oklch(0.72 0.15 360))'

/** 主题色预设（oklch 色相；180 青绿为默认） */
const accentPresets = [
  { hue: 180, key: 'settings.accentTeal' },
  { hue: 245, key: 'settings.accentBlue' },
  { hue: 290, key: 'settings.accentPurple' },
  { hue: 145, key: 'settings.accentGreen' },
  { hue: 60, key: 'settings.accentOrange' },
  { hue: 25, key: 'settings.accentRed' },
  { hue: 330, key: 'settings.accentPink' },
]

/** 主题模式三态：跟随系统时 isDark 由 App.vue 按系统偏好同步，这里只负责显示归属 */
const themeMode = computed<ThemeMode>(() =>
  globalStore.followSystemTheme ? 'system' : globalStore.isDark ? 'dark' : 'light',
)

const themeModeOptions = computed(() => [
  { label: t('settings.themeModeLight'), value: 'light' },
  { label: t('settings.themeModeDark'), value: 'dark' },
  { label: t('settings.themeModeSystem'), value: 'system' },
])

function onThemeModeChange(value: string | number | boolean): void {
  globalStore.setThemeMode(normalizeThemeMode(value))
}

/**
 * 正文字体风格选项：**只列当前明暗的内置 31 套** + 用户自定义的若干套，
 * 外加一项「跟随界面」= 不着色。
 *
 * 深色壳只列 dark 套、浅色壳只列 light 套——硬分开，不做「跨明暗值也追加
 * 显示」：那会让用户在浅色界面上选到（并生效）一套深色风格，助手输出一片
 * 白字（2026-11-05 用户报）。持久化里若留着不属于本组的值，下拉按
 * 「跟随界面」呈现，实际注入也由 App.vue 的明暗门控拦着，两边一致。
 *
 * 自定义主题不按明暗过滤：它的明暗是用户自己标的，标错是他自己的选择，
 * 替他藏起来反而找不到。
 */
const proseThemeOptions = computed(() => {
  const builtin = proseThemesFor(globalStore.isDark)
  const custom = globalStore.customProseThemes.map((theme) => ({ label: theme.label, value: theme.id }))
  return [
    { label: t('omp.proseThemeSystem'), value: PROSE_THEME_SYSTEM },
    ...builtin.map((theme) => ({ label: theme.label, value: theme.id })),
    ...custom,
  ]
})

/** 当前选中的值是否属于本组（不属于 → 下拉显示「跟随界面」）。
 *  读写**当前明暗对应的那个字段**：暗色下选只改 proseThemeDark，亮色下选只改
 *  proseThemeLight——切明暗时各用各的，不互相抢占（2026-11-05 拆分的缘由：
 *  单字段时暗色套会跟到亮色界面，助手输出一片白字）。
 *  存了个跨明暗的值时 getter 显示「跟随界面」，与 App.vue 的明暗门控一致，
 *  不会出现「下拉显示 X、界面却用着 Y」。 */
const proseThemeSelection = computed({
  get: () => {
    const current = globalStore.isDark ? globalStore.proseThemeDark : globalStore.proseThemeLight
    if (current === PROSE_THEME_SYSTEM) return current
    return proseThemeOptions.value.some((option) => option.value === current) ? current : PROSE_THEME_SYSTEM
  },
  set: (value: string) => {
    if (globalStore.isDark) {
      globalStore.proseThemeDark = value
    } else {
      globalStore.proseThemeLight = value
    }
  },
})

/** 界面不透明度以百分数呈现（实心度 0-1 映射 40%-100%，100% = 完全不透明） */
const uiOpacityPercent = computed({
  get: () => solidityToPercent(globalStore.uiSolidity),
  set: (value: number) => {
    globalStore.uiSolidity = percentToSolidity(value)
  },
})

/** 弹窗不透明度（下拉/对话框/通知等浮层），独立于界面 */
const popupOpacityPercent = computed({
  get: () => solidityToPercent(globalStore.popupSolidity),
  set: (value: number) => {
    globalStore.popupSolidity = percentToSolidity(value)
  },
})

/** 窗口材质选项（仅桌面主窗口显示；远程端与浏览器预览没有本地窗口） */
const windowMaterialOptions = computed(() => [
  { label: t('settings.windowMaterialOpaque'), value: 'opaque' },
  { label: t('settings.windowMaterialClear'), value: 'clear' },
  { label: t('settings.windowMaterialAcrylic'), value: 'acrylic' },
])

/** 磨砂强度：store 0-1 → 滑杆 0-100% */
const windowFrostPercent = computed({
  get: () => Math.round(clampWindowFrost(globalStore.windowFrost) * 100),
  set: (value: number) => {
    globalStore.windowFrost = clampWindowFrost(value / 100)
  },
})

/** 背景/网格强度以百分数呈现（0.05-0.8 映射 5%-80%） */
const backgroundOpacityPercent = computed({
  get: () => Math.round(globalStore.backgroundOpacity * 100),
  set: (value: number) => {
    globalStore.backgroundOpacity = Math.min(0.8, Math.max(0.05, value / 100))
  },
})

/** 界面字号：整套 --fs-* 阶梯乘它（正文/按钮/下拉选项/弹窗文字一起缩放） */
const uiFontSizePx = computed({
  get: () => fontScaleToPx(globalStore.uiFontScale),
  set: (value: number) => {
    globalStore.uiFontScale = pxToFontScale(value)
  },
})

/**
 * 主副窗口占比（副窗口侧）。带边界收敛：滑杆与分隔条拖拽都可能被 localStorage
 * 里的旧值或外部改动带出界，收敛在写入侧做一次，两条入口就都能拿到合法值。
 */
const sideWindowSplit = computed({
  get: () => settings.sideWindowSplit,
  set: (value: number) => {
    settings.sideWindowSplit = Math.min(SIDE_WINDOW_SPLIT_MAX, Math.max(SIDE_WINDOW_SPLIT_MIN, Math.round(value)))
  },
})

/**
 * 主:副 的化简比（如 70:30 → 7:3）。
 *
 * 比直接给百分比好读：用户脑子里想的是「主窗口占几成」，而不是「副窗口 30%」。
 * 化简只在**化简后两项都还读得出来**时采用；否则退化成一位小数的倍数。
 * 只判「有没有公约数」是不够的：78:22 的 GCD 是 2，化简成 39:11 比原式更难读，
 * 而 69:31 这种互质的反倒只能走小数形式——所以门槛看化简结果，不看 GCD 本身。
 */
const RATIO_REDUCED_MAX = 20
const sideWindowRatio = computed(() => {
  const side = sideWindowSplit.value
  const main = 100 - side
  let a = main
  let b = side
  while (b !== 0) {
    const rest = a % b
    a = b
    b = rest
  }
  const reducedMain = main / a
  const reducedSide = side / a
  if (a > 1 && reducedMain <= RATIO_REDUCED_MAX && reducedSide <= RATIO_REDUCED_MAX) {
    return `${reducedMain}:${reducedSide}`
  }
  return `${(main / side).toFixed(1)}:1`
})

/**
 * 滚轮步进 1px：滑杆只有 7 档、每档仅 1px，拖拽落点比按方向键还粗。
 * 光标停在控件上滚动即可逐档微调（`@wheel.prevent` 见模板，吃掉该区域的页面滚动）。
 */
function stepFontSize(event: WheelEvent): void {
  const delta = event.deltaY < 0 ? FONT_SIZE_STEP_PX : -FONT_SIZE_STEP_PX
  globalStore.uiFontScale = pxToFontScale(fontScaleToPx(globalStore.uiFontScale) + delta)
}

/** 恢复设计基线字号：滑杆拖过头时给一个一步回退，省得手动对刻度 */
function resetFontSize(): void {
  globalStore.uiFontScale = pxToFontScale(FONT_SIZE_DEFAULT_PX)
  toast(t('settings.uiFontSizeResetDone'), { type: 'success' })
}

/** 背景图预览：与 App.vue 同一套安全校验，通过才渲染缩略图 */
const backgroundPreviewUrl = computed(() => {
  if (globalStore.backgroundMode !== 'image') return ''
  const value = globalStore.backgroundImage.trim()
  if (!value) return ''
  if (/^data:image\/(?:png|jpeg|webp|gif|svg\+xml);/i.test(value)) return value
  if (/^(?:http:\/\/asset\.localhost|asset:\/\/)/i.test(value)) return value
  try {
    const url = new URL(value, window.location.href)
    return ['http:', 'https:'].includes(url.protocol) ? url.href : ''
  } catch {
    return ''
  }
})

function clearBackgroundImage() {
  globalStore.backgroundImage = ''
  if (globalStore.backgroundMode === 'image') globalStore.backgroundMode = 'glow'
}

/** 选择本地图片作为背景：导入应用自管目录后转 asset URL（scope 只认这份副本） */
async function pickLocalBackground() {
  if (!isTauriRuntime()) {
    toast(t('omp.previewBanner'), { type: 'warning' })
    return
  }
  try {
    const { open } = await import('@tauri-apps/plugin-dialog')
    const picked = await open({
      multiple: false,
      filters: [{ name: 'Image', extensions: ['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'avif'] }],
    })
    if (typeof picked !== 'string' || !picked) return
    const { convertFileSrc } = await import('@tauri-apps/api/core')
    const { importWallpaper } = await import('@/api/omp/commands')
    const stored = await importWallpaper(picked)
    globalStore.backgroundImage = convertFileSrc(stored)
    globalStore.backgroundMode = 'image'
    toast(t('settings.backgroundPicked'), { type: 'success' })
  } catch (error) {
    toast(error instanceof Error ? error.message : t('settings.backgroundPickFailed'), { type: 'warning' })
  }
}

const retentionOptions = computed(() =>
  RECYCLE_RETENTION_OPTIONS.map((days) => ({ label: t('omp.recycleRetentionOption', { n: days }), value: days })),
)

/**
 * 切到「关于」页即检查一次（应用更新 + omp CLI），与左下角版本号点开「关于」同一约定：
 * 启动时那次静默检查的结果是小时级前的旧数据，期间发布的版本不会自动反映到界面上。
 * store 内按在飞请求合并、health 有 30s 节流，来回切页不会重复发请求。
 *
 * `immediate` 兜住 `?section=about` 直达：路由 watch（见上）在 setup 期就把
 * activeKey 设成 about，晚注册的 watch 收不到那次变化，不加 immediate 就会
 * 出现「直达关于页永远停在启动时的旧结论」——正是对话框那边修过的老毛病。
 */
watch(
  activeKey,
  (key) => {
    if (key !== 'about') return
    void updateStore.check(false)
    void health.check(false)
  },
  { immediate: true },
)

function backToWorkbench() {
  void router.push('/workbench')
}
</script>

<template>
  <div class="settings-page">
    <div class="settings-topbar" data-tauri-drag-region="deep">
      <!-- 返回做成实体按钮（描边 secondary）：纯文字 ghost 与右侧标题毫无区分，看不出可点 -->
      <MyButton variant="secondary" outline size="small" @click="backToWorkbench">
        <template #prefix><MyIcon name="ArrowLeft" :size="12" /></template>
        {{ t('omp.backToWorkbench') }}
      </MyButton>
      <span class="topbar-title">{{ t('nav.settings') }}</span>
      <MyInput
        v-model="sectionKeyword"
        class="settings-search"
        size="small"
        clearable
        :placeholder="t('omp.settingsSearchPlaceholder')"
        :aria-label="t('omp.settingsSearchPlaceholder')"
      >
        <template #prefix><MyIcon name="Search" :size="14" /></template>
      </MyInput>
    </div>

    <!-- 左侧分组菜单 + 右侧内容（对齐 zcode-assistant 排版：组标题 + 页标题） -->
    <div class="settings-panel">
      <nav class="settings-nav" :aria-label="t('nav.settings')">
        <template v-for="group in sectionGroups" :key="group.titleKey">
          <p class="settings-nav-group">{{ t(group.titleKey) }}</p>
          <button
            v-for="section in group.items"
            :key="section.key"
            type="button"
            class="settings-nav-item"
            :class="{ active: section.key === activeKey }"
            :disabled="section.disabled"
            :aria-current="section.key === activeKey ? 'page' : undefined"
            @click="selectSection(section.key as SectionKey)"
          >
            <MyIcon :name="section.icon" class="settings-nav-icon" />
            <span class="settings-nav-label">{{ section.label }}</span>
          </button>
        </template>
        <p v-if="sectionKeyword.trim() && !sectionGroups.length" class="settings-search-empty">
          {{ t('omp.settingsSearchEmpty') }}
        </p>
      </nav>

      <div class="settings-content" :class="{ 'is-model': activeKey === 'model' }">
        <header class="settings-content-head">
          <h1 class="settings-content-title">{{ activeSection?.label }}</h1>
          <MyInput
            v-if="sectionKeyword.trim()"
            :model-value="sectionKeyword"
            class="settings-search settings-search-content"
            size="small"
            clearable
            :placeholder="t('omp.settingsSearchPlaceholder')"
            :aria-label="t('omp.settingsSearchPlaceholder')"
            @update:model-value="sectionKeyword = String($event)"
          >
            <template #prefix><MyIcon name="Search" :size="14" /></template>
          </MyInput>
        </header>
        <div v-if="sectionKeyword.trim() && !sectionGroups.length" class="settings-search-empty-content" role="status">
          <p>{{ t('omp.settingsSearchEmpty') }}</p>
          <MyButton size="small" variant="secondary" @click="sectionKeyword = ''">{{ t('omp.settingsSearchClear') }}</MyButton>
        </div>
        <div v-else class="settings-content-body" :class="{ 'is-fill': activeKey === 'model' }">
      <template v-if="activeKey === 'basic'">
        <TelemetrySettings />
        <section class="settings-block">
          <h2 class="block-title">{{ t('omp.settingsLanguageTitle') }}</h2>
          <div class="field-row">
            <span class="field-label">{{ t('nav.language') }}</span>
            <div class="field-control">
              <MySelect
                :model-value="getStoredLocale()"
                :options="localeOptions"
                :aria-label="t('nav.language')"
                @update:model-value="changeLocale"
              />
            </div>
          </div>
          <p class="block-hint">{{ t('omp.languageHint') }}</p>
        </section>

        <!-- 新建会话默认：模式 / 模型 / 思考等级；会话内的修改只对单会话生效 -->
        <section class="settings-block">
          <h2 class="block-title">{{ t('omp.defaultsTitle') }}</h2>
          <div class="field-row">
            <span class="field-label">{{ t('omp.chatModeLabel') }}</span>
            <div class="field-control">
              <MySelect
                v-model="defaultModeValue"
                :options="defaultModeOptions"
                :aria-label="t('omp.chatModeLabel')"
              />
            </div>
          </div>
          <div class="field-row">
            <span class="field-label">{{ t('omp.smartPlanToggle') }}</span>
            <div class="field-control">
              <MyToggle v-model="settings.smartPlanEnabled" :aria-label="t('omp.smartPlanToggle')" />
            </div>
          </div>
          <p class="block-hint">{{ t('omp.smartPlanHint') }}</p>
          <div class="field-row">
            <span class="field-label">{{ t('omp.outputLangLabel') }}</span>
            <div class="field-control">
              <MySelect
                v-model="outputLanguageValue"
                :options="outputLangOptions"
                :aria-label="t('omp.outputLangLabel')"
              />
              <span class="field-hint">{{ t('omp.outputLangDesc') }}</span>
            </div>
          </div>
          <p class="block-hint">{{ t('omp.outputLangHint') }}</p>
          <!-- 极速模式：默认关闭的功能门（能力判定在输入栏侧再做一次） -->
          <div class="field-row">
            <span class="field-label">{{ t('omp.fastModeFeatureToggle') }}</span>
            <div class="field-control">
              <MyToggle v-model="settings.fastModeFeatureEnabled" :aria-label="t('omp.fastModeFeatureToggle')" />
            </div>
          </div>
          <p class="block-hint">{{ t('omp.fastModeFeatureHint') }}</p>
          <p class="block-hint">{{ t('omp.defaultsHint') }}</p>
        </section>

        <!-- 自动降级是全局行为，与默认模型同属基础设置；会话内不再放快捷入口 -->
        <AutoFallbackSection />

        <section class="settings-block">
          <h2 class="block-title">{{ t('omp.autostartLabel') }}</h2>
          <div class="field-row">
            <span class="field-label">{{ t('omp.autostartLabel') }}</span>
            <div class="field-control">
              <MyToggle
                :model-value="autostartOn"
                :aria-label="t('omp.autostartLabel')"
                :disabled="!isTauriRuntime()"
                @update:model-value="toggleAutostart"
              />
            </div>
          </div>
          <p class="block-hint">{{ t('omp.autostartHint') }}</p>
        </section>

        <!-- omp 配置目录：放在「基础」系统级设置里，迁移后仍可随时更换地址 -->
        <section class="settings-block">
          <h2 class="block-title">{{ t('omp.configDirTitle') }}</h2>
          <div class="field-row">
            <span class="field-label">{{ t('omp.configDirLabel') }}</span>
            <div class="field-control">
              <span v-if="!configDirStatus" class="field-hint">…</span>
              <span v-else-if="configDirStatus.isLinked" class="field-hint">
                {{ t('omp.configDirLinked', { path: configDirStatus.ompDir, target: configDirStatus.target ?? '' }) }}
              </span>
              <span v-else class="field-hint">{{ t('omp.configDirLocal', { path: configDirStatus.ompDir }) }}</span>
              <MyButton
                size="small"
                variant="secondary"
                :loading="configMigrationBusy"
                :disabled="!isTauriRuntime() || configMigrationBusy || !configDirStatus?.exists"
                @click="migrateConfigDirFromSettings"
              >
                {{ configDirStatus?.isLinked ? t('omp.configDirRelocate') : t('omp.configDirMigrate') }}
              </MyButton>
            </div>
          </div>
          <p class="block-hint">{{ t('omp.configDirHint') }}</p>
        </section>

        <section class="settings-block">
          <h2 class="block-title">{{ t('omp.doneNoticeLabel') }}</h2>
          <div class="field-row">
            <span class="field-label">{{ t('omp.doneNoticeLabel') }}</span>
            <div class="field-control">
              <MyToggle
                v-model="settings.doneNoticeEnabled"
                :aria-label="t('omp.doneNoticeLabel')"
                :disabled="!isTauriRuntime()"
              />
            </div>
          </div>
          <p class="block-hint">{{ t('omp.doneNoticeHint') }}</p>
        </section>

        <section class="settings-block">
          <h2 class="block-title">{{ t('omp.startupPickerLabel') }}</h2>
          <div class="field-row">
            <span class="field-label">{{ t('omp.startupPickerToggle') }}</span>
            <div class="field-control">
              <MyToggle
                v-model="settings.startupSessionPickerEnabled"
                :aria-label="t('omp.startupPickerToggle')"
              />
            </div>
          </div>
          <p class="block-hint">{{ t('omp.startupPickerHint') }}</p>
        </section>

        <section class="settings-block">
          <h2 class="block-title">{{ t('omp.proxyTitle') }}</h2>
          <div class="field-row">
            <span class="field-label">{{ t('omp.proxyToggle') }}</span>
            <div class="field-control">
              <MyToggle
                :model-value="proxyDraft.enabled"
                :aria-label="t('omp.proxyToggle')"
                :disabled="!proxyLoaded || proxySaving || proxyPrompting"
                @update:model-value="onProxyToggle"
              />
              <span class="field-hint">{{ t('omp.proxyToggleHint') }}</span>
              <span v-if="proxyLoadFailed" class="field-hint">{{ t('omp.proxyLoadFailed') }}</span>
            </div>
          </div>
          <!-- 未重启提示必须放在折叠区外：关闭代理时下面的字段整块收起，这是唯一还能看见的落点 -->
          <p v-if="proxyRestartPending" class="block-hint proxy-restart-pending">
            {{ t('omp.proxyRestartPending') }}
          </p>
          <!-- 关闭时整段折叠：默认只留一个开关。字段值不清空，下次打开仍在草稿里 -->
          <template v-if="proxyDraft.enabled">
            <div class="field-row">
              <span class="field-label">{{ t('omp.proxySchemeLabel') }}</span>
              <div class="field-control">
                <MySelect
                  :model-value="proxyDraft.scheme"
                  :options="proxySchemeOptions"
                  :aria-label="t('omp.proxySchemeLabel')"
                  class="proxy-control"
                  @update:model-value="onProxyScheme"
                />
              </div>
            </div>
            <div class="field-row">
              <span class="field-label">{{ t('omp.proxyHostLabel') }}</span>
              <div class="field-control">
                <MyInput
                  :model-value="proxyDraft.host"
                  :aria-label="t('omp.proxyHostLabel')"
                  placeholder="127.0.0.1"
                  class="proxy-control"
                  @update:model-value="onProxyHost"
                />
              </div>
            </div>
            <div class="field-row">
              <span class="field-label">{{ t('omp.proxyPortLabel') }}</span>
              <div class="field-control">
                <MyInput
                  :model-value="proxyPortText"
                  :aria-label="t('omp.proxyPortLabel')"
                  :placeholder="proxyPortPlaceholder"
                  class="proxy-control"
                  @update:model-value="onProxyPort"
                />
              </div>
            </div>
            <div class="field-row">
              <span class="field-label">{{ t('omp.proxyUsernameLabel') }}</span>
              <div class="field-control">
                <MyInput
                  :model-value="proxyDraft.username"
                  :aria-label="t('omp.proxyUsernameLabel')"
                  class="proxy-control"
                  @update:model-value="onProxyUsername"
                />
              </div>
            </div>
            <div class="field-row">
              <span class="field-label">{{ t('omp.proxyPasswordLabel') }}</span>
              <div class="field-control">
                <!-- MyInput 没有 password 类型，密码框用 el-input；宽度靠外层包裹类控制
                     （class 透传到包内组件根节点时拿不到 scoped 属性，见 memory） -->
                <div class="proxy-control proxy-password">
                  <el-input
                    :model-value="proxyDraft.password"
                    type="password"
                    show-password
                    :aria-label="t('omp.proxyPasswordLabel')"
                    @update:model-value="onProxyPassword"
                  />
                </div>
              </div>
            </div>
            <div class="field-row">
              <span class="field-label" />
              <div class="field-control proxy-actions">
                <MyButton variant="secondary" size="small" :loading="proxyTesting" @click="testProxySettings">
                  {{ t('omp.proxyTest') }}
                </MyButton>
                <MyButton variant="primary" size="small" :loading="proxySaving" :disabled="!proxyDirty" @click="saveProxySettings">
                  {{ t('common.save') }}
                </MyButton>
              </div>
            </div>
            <p class="block-hint">{{ t('omp.proxyHint') }}</p>
          </template>
        </section>

        <section class="settings-block">
          <h2 class="block-title">{{ t('omp.memoryToggle') }}</h2>
          <div class="field-row">
            <span class="field-label">{{ t('omp.memoryToggle') }}</span>
            <div class="field-control">
              <MyToggle v-model="settings.memoryToolsDisabled" :aria-label="t('omp.memoryToggle')" />
            </div>
          </div>
          <p class="block-hint">{{ t('omp.memoryHint') }}</p>
        </section>

        <section class="settings-block">
          <h2 class="block-title">{{ t('omp.recycleBin') }}</h2>
          <div class="field-row">
            <span class="field-label">{{ t('omp.recycleBinEnabledLabel') }}</span>
            <div class="field-control">
              <MyToggle
                v-model="projectsStore.recycleBinEnabled"
                :aria-label="t('omp.recycleBinEnabledLabel')"
              />
            </div>
          </div>
          <div class="field-row">
            <span class="field-label">{{ t('omp.recycleRetentionLabel') }}</span>
            <div class="field-control">
              <MySelect
                v-model="projectsStore.recycleRetentionDays"
                :options="retentionOptions"
                :aria-label="t('omp.recycleRetentionLabel')"
                :disabled="!projectsStore.recycleBinEnabled"
              />
            </div>
          </div>
          <p class="block-hint">{{ t('omp.recycleBinHint') }}</p>
        </section>

        <!--
          omp 自身的存储回收（会话冷归档 / 无引用 blob / WAL）走 `omp gc`：
          与本应用的回收站是两套东西，故紧挨着回收站放——gcHint 里的这句话
          正好把两者的边界说清；放在「关于」那栏会让人以为清的是应用数据。
        -->
        <section class="settings-block">
          <h2 class="block-title">{{ t('omp.gcTitle') }}</h2>
          <OmpGcPanel />
        </section>

        <section class="settings-block">
          <h2 class="block-title">{{ t('omp.logTitle') }}</h2>
          <div class="field-row">
            <span class="field-label">{{ t('omp.logRetentionLabel') }}</span>
            <div class="field-control">
              <MySelect
                :model-value="settings.logRetentionDays"
                :options="logRetentionOptions"
                :aria-label="t('omp.logRetentionLabel')"
                @update:model-value="changeLogRetention(Number($event))"
              />
              <span class="field-hint">{{ t('omp.logRetentionDir', { dir: logDir || '…' }) }}</span>
            </div>
          </div>
          <p class="block-hint">{{ t('omp.logRetentionHint') }}</p>
        </section>

        <section class="settings-block">
          <h2 class="block-title">{{ t('omp.autoArchiveTitle') }}</h2>
          <div class="field-row">
            <span class="field-label">{{ t('omp.autoArchiveToggle') }}</span>
            <div class="field-control">
              <MyToggle
                v-model="projectsStore.autoArchiveEnabled"
                :aria-label="t('omp.autoArchiveToggle')"
              />
            </div>
          </div>
          <div class="field-row">
            <span class="field-label">{{ t('omp.autoArchiveIdleLabel') }}</span>
            <div class="field-control">
              <MySelect
                v-model="projectsStore.autoArchiveDays"
                :options="retentionOptions"
                :aria-label="t('omp.autoArchiveIdleLabel')"
                :disabled="!projectsStore.autoArchiveEnabled"
              />
            </div>
          </div>
          <p class="block-hint">{{ t('omp.autoArchiveHint') }}</p>
        </section>

        <section class="settings-block">
          <h2 class="block-title">{{ t('omp.onlyDesktopSessionsTitle') }}</h2>
          <div class="field-row">
            <span class="field-label">{{ t('omp.onlyDesktopSessionsToggle') }}</span>
            <div class="field-control">
              <MyToggle
                v-model="projectsStore.onlyDesktopSessions"
                :aria-label="t('omp.onlyDesktopSessionsToggle')"
              />
            </div>
          </div>
          <p class="block-hint">{{ t('omp.onlyDesktopSessionsHint') }}</p>
        </section>

        <section class="settings-block">
          <h2 class="block-title">{{ t('omp.autoCompactTitle') }}</h2>
          <div class="field-row">
            <span class="field-label">{{ t('omp.sessionIdleExitToggle') }}</span>
            <div class="field-control">
              <MyToggle
                v-model="settings.sessionIdleExitEnabled"
                :aria-label="t('omp.sessionIdleExitToggle')"
              />
            </div>
          </div>
          <template v-if="settings.sessionIdleExitEnabled">
            <div class="field-row">
              <span class="field-label">{{ t('omp.sessionIdleExitLabel') }}</span>
              <div class="field-control">
                <MySlider
                  v-model="settings.sessionIdleExitMinutes"
                  :min="1"
                  :max="30"
                  :step="1"
                  :unit="t('omp.unitMinutes')"
                  :aria-label="t('omp.sessionIdleExitLabel')"
                  class="slider-control"
                />
              </div>
            </div>
          </template>
          <p v-if="settings.sessionIdleExitEnabled" class="block-hint">{{ t('omp.sessionIdleExitHint') }}</p>

          <!-- ask 提问弹窗超时：超过时长未作答就按各题推荐项提交整份答案。
               只对 ask 卡片生效；单题没有推荐项时停下等人，不猜。 -->
          <div class="field-row">
            <span class="field-label">{{ t('omp.askTimeoutToggle') }}</span>
            <div class="field-control">
              <MyToggle v-model="settings.askTimeoutEnabled" :aria-label="t('omp.askTimeoutToggle')" />
            </div>
          </div>
          <template v-if="settings.askTimeoutEnabled">
            <div class="field-row">
              <span class="field-label">{{ t('omp.askTimeoutLabel') }}</span>
              <div class="field-control">
                <MySlider
                  v-model="settings.askTimeoutMinutes"
                  :min="ASK_TIMEOUT_MINUTES_MIN"
                  :max="ASK_TIMEOUT_MINUTES_MAX"
                  :step="ASK_TIMEOUT_MINUTES_STEP"
                  :unit="t('omp.unitMinutes')"
                  :aria-label="t('omp.askTimeoutLabel')"
                  class="slider-control"
                />
              </div>
            </div>
          </template>
          <p v-if="settings.askTimeoutEnabled" class="block-hint">{{ t('omp.askTimeoutHint') }}</p>

          <!-- 跨项目会话协作：允许 A 项目会话主动在已登记的 B 项目发起可见会话、等待结果并多轮修复 -->
          <div class="field-row">
            <span class="field-label">{{ t('omp.crossSessionToggle') }}</span>
            <div class="field-control">
              <MyToggle v-model="settings.crossSessionEnabled" :aria-label="t('omp.crossSessionToggle')" />
            </div>
          </div>
          <div v-if="settings.crossSessionEnabled" class="field-row">
            <span class="field-label">{{ t('omp.crossSessionDefaultModeLabel') }}</span>
            <div class="field-control">
              <MySelect
                v-model="settings.crossSessionDefaultMode"
                :options="crossSessionModeOptions"
                :clearable="false"
                :aria-label="t('omp.crossSessionDefaultModeLabel')"
              />
            </div>
          </div>
          <p class="block-hint">{{ t('omp.crossSessionHint') }}</p>

          <!-- 存活会话数上限：同时保留的 omp 进程数，超出后最旧的空闲会话降级为快照 -->
          <div class="field-row">
            <span class="field-label">{{ t('omp.maxLiveSessionsLabel') }}</span>
            <div class="field-control">
              <MySlider
                v-model="settings.maxLiveSessions"
                :min="MAX_LIVE_SESSIONS_MIN"
                :max="12"
                :step="1"
                :unit="t('omp.unitItems')"
                :aria-label="t('omp.maxLiveSessionsLabel')"
                class="slider-control"
              />
            </div>
          </div>
          <p class="block-hint">{{ t('omp.maxLiveSessionsHint') }}</p>

          <!-- 内存闸门：整树占用超过该值才启用上面的存活上限，低于阈值不因会话数回收 -->
          <div class="field-row">
            <span class="field-label">{{ t('omp.maxLiveSessionsMemoryLabel') }}</span>
            <div class="field-control">
              <MySlider
                v-model="settings.liveSessionMemoryThresholdGb"
                :min="LIVE_SESSION_MEMORY_THRESHOLD_MIN_GB"
                :max="LIVE_SESSION_MEMORY_THRESHOLD_MAX_GB"
                :step="1"
                :unit="t('omp.unitGb')"
                :aria-label="t('omp.maxLiveSessionsMemoryLabel')"
                class="slider-control"
              />
            </div>
          </div>
          <p class="block-hint">{{ t('omp.maxLiveSessionsMemoryHint') }}</p>


          <!-- 压缩阈值已统一收到引擎侧，入口在「模型管理 → 压缩阈值」；
               这里只留一句指路，不再放第二套阈值控件 -->
          <div class="field-row">
            <span class="field-label">{{ t('omp.compactSettingsLabel') }}</span>
            <div class="field-control">
              <span class="field-static">{{ t('omp.compactSettingsRoute') }}</span>
            </div>
          </div>
          <p class="block-hint">{{ t('omp.compactSettingsHint') }}</p>

          <!-- prompt 历史：每会话独立的已发送提问栈，↑/↓ 召回、Ctrl+↑ 搜索。
               存 0 即关闭该功能（输入框里的两个快捷键随之失效）。 -->
          <div class="field-row">
            <span class="field-label">{{ t('omp.promptHistoryLabel') }}</span>
            <div class="field-control">
              <MySlider
                v-model="settings.promptHistoryLimit"
                :min="PROMPT_HISTORY_LIMIT_MIN"
                :max="PROMPT_HISTORY_LIMIT_MAX"
                :step="PROMPT_HISTORY_LIMIT_STEP"
                :unit="t('omp.unitItems')"
                :aria-label="t('omp.promptHistoryLabel')"
                class="slider-control"
              />
            </div>
          </div>
          <p class="block-hint">{{ t('omp.promptHistoryHint') }}</p>
        </section>
      </template>

      <template v-if="activeKey === 'appearance'">
        <!-- 外观主题：整套外观的命名快照，放分区最顶——用户先挑一套再微调，
             比拖完 13 个控件才发现「刚才那套更好」再回头找要省事 -->
        <section class="settings-block">
          <h2 class="block-title">{{ t('settings.themeTitle') }}</h2>
          <AppearanceThemePanel />
        </section>

        <section class="settings-block">
          <h2 class="block-title">{{ t('omp.settingsAppearance') }}</h2>
          <div class="field-row">
            <span class="field-label">{{ t('settings.labelThemeMode') }}</span>
            <div class="field-control">
              <MySegmented
                :model-value="themeMode"
                :options="themeModeOptions"
                :aria-label="t('settings.labelThemeMode')"
                @update:model-value="onThemeModeChange"
              />
            </div>
          </div>
          <div class="field-row">
            <span class="field-label">{{ t('settings.labelAccent') }}</span>
            <div class="field-control accent-swatches">
              <button
                v-for="preset in accentPresets"
                :key="preset.hue"
                type="button"
                class="accent-swatch"
                :class="{ active: globalStore.accentHue === preset.hue }"
                :style="{ '--swatch': `oklch(0.72 0.15 ${preset.hue})` }"
                :title="t(preset.key)"
                :aria-label="t(preset.key)"
                @click="globalStore.accentHue = preset.hue"
              >
                <span v-if="globalStore.accentHue === preset.hue" class="swatch-check" aria-hidden="true">✓</span>
              </button>
            </div>
          </div>
          <!-- 色相滑杆：0-360° 连续取色，与上方色块共用一个字段——点色块滑杆
               自动落位；拖滑杆时只有落在预设值上色块才高亮。渐变参考带独占
               第二行（flex-basis: 100%），用户不必试错某个度数是什么颜色。 -->
          <div class="field-row">
            <span class="field-label">{{ t('settings.labelAccentHue') }}</span>
            <div class="field-control">
              <MySlider
                v-model="globalStore.accentHue"
                :min="0"
                :max="360"
                :step="5"
                unit="°"
                :aria-label="t('settings.labelAccentHue')"
                class="slider-control"
              />
              <button
                type="button"
                class="block-link"
                @click="globalStore.accentHue = ACCENT_HUE_DEFAULT"
              >
                {{ t('settings.accentHueReset') }}
              </button>
              <div
                class="accent-hue-track"
                :style="{ background: HUE_TRACK_GRADIENT }"
                aria-hidden="true"
              />
            </div>
          </div>
          <p class="block-hint">{{ t('settings.accentHueHint') }}</p>
          <!-- 助手正文字体风格：mweb-themes 资产库，只作用于正文段。
               按界面明暗**硬分**选项（深色壳只列深色主题、浅色壳只列浅色主题），
               切明暗时清单跟着变；持久化里不属于本组的值按「跟随界面」呈现，
               实际注入由 App.vue 的明暗门控拦着（两边一致，不会出现
               「浅色界面上生效一套深色风格 → 助手输出白字」）。 -->
          <div class="field-row">
            <span class="field-label">{{ t('omp.labelProseTheme') }}</span>
            <div class="field-control">
              <MySelect
                v-model="proseThemeSelection"
                :options="proseThemeOptions"
                :aria-label="t('omp.labelProseTheme')"
              />
            </div>
          </div>
          <p class="block-hint">{{ t('omp.proseThemeHint') }}</p>
          <!-- 自定义正文字体风格：用户自己写 CSS，与内置 31 套合并供选 -->
          <ProseThemePanel />
          <div class="field-row">
            <span class="field-label">{{ t('settings.labelUiOpacity') }}</span>
            <div class="field-control">
              <MySlider
                v-model="uiOpacityPercent"
                :min="40"
                :max="100"
                :step="5"
                unit="%"
                :aria-label="t('settings.labelUiOpacity')"
                class="slider-control"
              />
            </div>
          </div>
          <div class="field-row">
            <span class="field-label">{{ t('settings.labelPopupOpacity') }}</span>
            <div class="field-control">
              <MySlider
                v-model="popupOpacityPercent"
                :min="40"
                :max="100"
                :step="5"
                unit="%"
                :aria-label="t('settings.labelPopupOpacity')"
                class="slider-control"
              />
            </div>
          </div>
          <p class="block-hint">{{ t('settings.uiOpacityHint') }}</p>
          <p class="block-hint">{{ t('settings.popupOpacityHint') }}</p>
          <div class="field-row">
            <span class="field-label">{{ t('settings.labelUiFontSize') }}</span>
            <div class="field-control">
              <!-- 滚轮步进 1px（@wheel.prevent 吃掉该区域的页面滚动）：7 档、每档 1px，
                   拖拽落点比方向键还粗，滚动选择更顺手 -->
              <div class="font-size-control" @wheel.prevent="stepFontSize">
                <MySlider
                  v-model="uiFontSizePx"
                  :min="FONT_SIZE_MIN_PX"
                  :max="FONT_SIZE_MAX_PX"
                  :step="FONT_SIZE_STEP_PX"
                  unit="px"
                  :aria-label="t('settings.labelUiFontSize')"
                  class="slider-control"
                />
              </div>
            </div>
          </div>
          <p class="block-hint">{{ t('settings.uiFontSizeHint') }}</p>
          <p class="block-hint">{{ t('settings.uiFontSizeHotkeyHint') }}</p>
          <button type="button" class="block-link" @click="resetFontSize">
            {{ t('settings.uiFontSizeReset') }}
          </button>
          <div class="field-row">
            <span class="field-label">{{ t('settings.labelMotion') }}</span>
            <div class="field-control">
              <MyToggle v-model="globalStore.motionEnabled" :aria-label="t('settings.labelMotion')" />
            </div>
          </div>
          <p class="block-hint">{{ t('settings.motionHint') }}</p>
          <!-- 主副窗口占比：副窗口宽度占会话区的百分比。与会话里那条分隔条同源
               （同一个 settings.sideWindowSplit），两处改任何一处另一边立刻跟上。
               7:3 即副窗口 30%；左侧显示主:副的化简比，比单看百分比好读。 -->
          <div class="field-row">
            <span class="field-label">{{ t('settings.labelSideWindowSplit') }}</span>
            <div class="field-control">
              <MySlider
                v-model="sideWindowSplit"
                :min="SIDE_WINDOW_SPLIT_MIN"
                :max="SIDE_WINDOW_SPLIT_MAX"
                :step="1"
                :unit="'%'"
                :aria-label="t('settings.labelSideWindowSplit')"
                class="slider-control"
              />
            </div>
          </div>
          <p class="block-hint">{{ t('settings.sideWindowSplitHint', { ratio: sideWindowRatio }) }}</p>
          <!-- 会话信息栏（消息流顶部状态条）默认展开态：会话内点顶部名称框可随时改，
               单会话的临时态优先于这个默认值 -->
          <div class="field-row">
            <span class="field-label">{{ t('omp.sessionInfoBarLabel') }}</span>
            <div class="field-control">
              <MyToggle v-model="settings.sessionInfoBarExpanded" :aria-label="t('omp.sessionInfoBarLabel')" />
            </div>
          </div>
          <p class="block-hint">{{ t('omp.sessionInfoBarHint') }}</p>
          <!-- 侧栏「今日用量」：与页脚手机图标左侧的开关是同一个状态（两处联动）。
               关闭即卸载模块、不再查询用量统计 -->
          <div class="field-row">
            <span class="field-label">{{ t('omp.todayUsageTitle') }}</span>
            <div class="field-control">
              <MyToggle v-model="settings.usageWidgetOpen" :aria-label="t('omp.todayUsageTitle')" />
            </div>
          </div>
          <p class="block-hint">{{ t('omp.todayUsageSettingHint') }}</p>
          <!-- 用量主题：经典=环形图+实心分段控件，紧凑=整宽比例条+文字切换。
               两套共用同一份用量数据与刷新纪律，只换版面；与扩展坞里的展示口径一样用分段控件 -->
          <div class="field-row">
            <span class="field-label">{{ t('omp.todayUsageTheme') }}</span>
            <div class="field-control">
              <MySegmented
                :model-value="settings.usageWidgetTheme"
                :options="usageWidgetThemeOptions"
                :aria-label="t('omp.todayUsageTheme')"
                @update:model-value="onUsageWidgetTheme"
              />
            </div>
          </div>
          <p class="block-hint">{{ t('omp.todayUsageThemeHint') }}</p>
        </section>

        <!-- 窗口材质：桌面主窗口专有（远程端 / 浏览器预览没有本地窗口，不渲染） -->
        <section v-if="isTauriRuntime()" class="settings-block">
          <h2 class="block-title">{{ t('settings.windowMaterialTitle') }}</h2>
          <div class="field-row">
            <span class="field-label">{{ t('settings.labelWindowMaterial') }}</span>
            <div class="field-control">
              <MySelect
                v-model="globalStore.windowMaterial"
                :options="windowMaterialOptions"
                :aria-label="t('settings.labelWindowMaterial')"
              />
            </div>
          </div>
          <p class="block-hint mode-hint">{{ t(`settings.windowMaterialDesc_${globalStore.windowMaterial}`) }}</p>
          <div v-if="globalStore.windowMaterial !== 'opaque'" class="field-row">
            <span class="field-label">{{ t('settings.labelWindowFrost') }}</span>
            <div class="field-control">
              <MySlider
                v-model="windowFrostPercent"
                :min="0"
                :max="100"
                :step="5"
                unit="%"
                :aria-label="t('settings.labelWindowFrost')"
                class="slider-control"
              />
            </div>
          </div>
          <p v-if="globalStore.windowMaterial !== 'opaque'" class="block-hint">{{ t('settings.windowFrostHint') }}</p>
          <p class="block-hint">{{ t('settings.windowMaterialHint') }}</p>
        </section>

        <!-- 桌面背景：模式 / 图片 / 强度，独立分区（毛玻璃的能量来源） -->
        <section class="settings-block">
          <h2 class="block-title">{{ t('settings.backgroundTitle') }}</h2>
          <div class="field-row">
            <span class="field-label">{{ t('settings.labelBackgroundMode') }}</span>
            <div class="field-control">
              <MySelect
                v-model="globalStore.backgroundMode"
                :options="backgroundModeOptions"
                :aria-label="t('settings.labelBackgroundMode')"
              />
            </div>
          </div>
          <p class="block-hint mode-hint">{{ t(`settings.backgroundDesc_${globalStore.backgroundMode}`) }}</p>
          <div v-if="globalStore.backgroundMode === 'image'" class="field-row">
            <span class="field-label">{{ t('settings.labelBackgroundUrl') }}</span>
            <div class="field-control">
              <div v-if="backgroundPreviewUrl" class="bg-preview" :style="{ backgroundImage: `url(${JSON.stringify(backgroundPreviewUrl)})` }" />
              <MyInput
                v-model="globalStore.backgroundImage"
                :aria-label="t('settings.labelBackgroundUrl')"
                :placeholder="'https://… 或点击右侧选择本地图片'"
                clearable
                class="bg-url-input"
              />
              <MyButton variant="secondary" outline size="small" @click="pickLocalBackground">
                {{ t('settings.pickLocalImage') }}
              </MyButton>
              <MyButton v-if="globalStore.backgroundImage" variant="ghost-danger" size="small" @click="clearBackgroundImage">
                {{ t('omp.remove') }}
              </MyButton>
            </div>
          </div>
          <div class="field-row">
            <span class="field-label">{{ t('settings.labelBackgroundIntensity') }}</span>
            <div class="field-control">
              <MySlider
                v-model="backgroundOpacityPercent"
                :min="5"
                :max="80"
                :step="5"
                unit="%"
                :aria-label="t('settings.labelBackgroundIntensity')"
                class="slider-control"
              />
            </div>
          </div>
          <p v-if="globalStore.backgroundMode === 'image'" class="block-hint">{{ t('settings.backgroundIntensityHint') }}</p>
          <p class="block-hint">{{ t('settings.backgroundHint') }}</p>
        </section>

        <!-- 桌面悬浮件：悬浮球（配额环）与桌宠（像素精灵），都是「外观」的一部分 -->
        <section class="settings-block">
          <h2 class="block-title">{{ t('omp.floatBallLabel') }}</h2>
          <div class="field-row">
            <span class="field-label">{{ t('omp.floatBallLabel') }}</span>
            <div class="field-control">
              <MyToggle
                v-model="settings.floatBallEnabled"
                :aria-label="t('omp.floatBallLabel')"
                :disabled="!isTauriRuntime()"
                @update:model-value="toggleFloatBall"
              />
            </div>
          </div>
          <p class="block-hint">{{ t('omp.floatBallHint') }}</p>
          <!-- 展示口径：球 / 面板 / 托盘三处共用，所以放在悬浮球设置里而不是某一处面板内 -->
          <div class="field-row">
            <span class="field-label">{{ t('omp.quotaDisplayLabel') }}</span>
            <div class="field-control">
              <MySegmented
                :model-value="settings.quotaDisplayMode"
                :options="quotaDisplayOptions"
                :aria-label="t('omp.quotaDisplayLabel')"
                @update:model-value="onQuotaDisplayMode"
              />
            </div>
          </div>
          <p class="block-hint">{{ t('omp.quotaDisplayHint') }}</p>
        </section>

        <section class="settings-block">
          <h2 class="block-title">{{ t('omp.desktopPetLabel') }}</h2>
          <div class="field-row">
            <span class="field-label">{{ t('omp.desktopPetLabel') }}</span>
            <div class="field-control">
              <MyToggle
                v-model="settings.desktopPetEnabled"
                :aria-label="t('omp.desktopPetLabel')"
                :disabled="!isTauriRuntime()"
                @update:model-value="toggleDesktopPet"
              />
            </div>
          </div>
          <div class="field-row">
            <span class="field-label">{{ t('omp.desktopPetPickLabel') }}</span>
            <div class="field-control pet-pick">
              <span class="pet-current-name">
                {{ settings.desktopPetSlug ? settings.desktopPetName || settings.desktopPetSlug : t('omp.desktopPetRandom') }}
              </span>
              <MyButton
                variant="secondary"
                size="small"
                :aria-label="t('omp.desktopPetPickLabel')"
                @click="petBrowserOpen = true"
              >
                {{ t('omp.petBrowserOpen') }}
              </MyButton>
            </div>
          </div>
          <p class="block-hint">{{ t('omp.desktopPetHint') }}</p>
          <p class="block-hint">{{ t('omp.desktopPetOfflineHint') }}</p>
          <p class="block-hint">{{ t('omp.desktopPetLicenseHint') }}</p>
        </section>

        <!-- 宠物管理：当前宠物预览 + 官网代码导入 + 本地宠物库 -->
        <PetBrowser v-model="petBrowserOpen" />
      </template>

      <!-- 项目管理：集中增删改与归档入口（侧栏项目右键是快捷通道，这里是管理视图） -->
      <ProjectsPanel v-if="activeKey === 'projects'" />

      <template v-if="activeKey === 'terminal'">
        <TerminalPanel />
      </template>

      <template v-else-if="activeKey === 'shortcuts'">
        <ShortcutsPanel />
      </template>

      <!-- 模型管理 / 上下文文件：缓存面板实例，切换分组不丢未保存草稿（离开页面仍走保存确认守卫） -->
      <KeepAlive>
        <ModelsPanel v-if="activeKey === 'model'" />
        <ContextFilesPanel v-else-if="activeKey === 'context'" />
      </KeepAlive>

      <!-- 自学习规则：独立分区（无编辑器草稿，不需要 KeepAlive）。
           支持一键跳转至 MCP 配置或上下文文件整理面板。 -->
      <EvolutionPanel
        v-if="activeKey === 'evolution'"
        @navigate="(section) => (activeKey = section)"
      />

      <template v-if="activeKey === 'autoSwitch'">
        <AutoSwitchPanel />
      </template>

      <template v-if="activeKey === 'autoRetry'">
        <AutoRetryPanel />
      </template>

      <template v-if="activeKey === 'remoteDev'">
        <RemoteHostsPanel />
      </template>

      <template v-if="activeKey === 'remote'">
        <RemoteControlPanel />
      </template>

      <template v-if="activeKey === 'prompts'">
        <PromptsPanel />
      </template>

      <!-- 人格库：与提示词管理拆分后各自占一个分区（2026-10-30 前两条列表同页） -->
      <PersonasPanel v-if="activeKey === 'personas'" />

      <template v-if="activeKey === 'ompConfig'">
        <OmpConfigPanel />
      </template>

      <template v-if="activeKey === 'subagents'">
        <SubagentsPanel />
      </template>

      <template v-if="activeKey === 'mcp'">
        <McpPanel />
      </template>

      <template v-if="activeKey === 'skills'">
        <SkillsPanel />
      </template>

      <template v-if="activeKey === 'plugins'">
        <PluginsPanel />
      </template>

      <template v-if="activeKey === 'commands'">
        <CommandsPanel />
      </template>

      <template v-if="activeKey === 'hooks'">
        <HooksPanel />
      </template>

      <template v-if="activeKey === 'tools'">
        <ToolsPanel />
      </template>

      <template v-if="activeKey === 'appControl'">
        <AppControlPanel />
      </template>

      <template v-if="activeKey === 'usage'">
        <UsagePanel />
      </template>

      <template v-if="activeKey === 'about'">
        <!--
          页头已经有一个 20px 的「关于」大标题，这里不再重复一个同名的 block-title：
          其他分区的 block-title 是「语言 / 外观」这类真实分组标题，重复标题正是
          「这一页看着和其它页不一样」的主因。
        -->
        <section class="settings-block is-about">
          <!--
            版本信息与更新入口与左下角版本号点开的「关于」**共用同一实现**
            （AboutUpdateSection）：两处曾各画一套，设置页这边只有只读版本号，
            没有更新提示也没有更新按钮，用户在这个页面里根本看不到有新版本。
          -->
          <AboutUpdateSection />
          <div class="field-row about-field-row">
            <span class="field-label">{{ t('omp.frameworkLabel') }}</span>
            <span class="field-control framework-value">{{ frameworkVersion }}</span>
          </div>
          <p class="block-hint">{{ t('omp.aboutDesc') }}</p>
        </section>

        <!--
          致谢：本应用参考/构建于其上的开源项目。链接统一走 openExternalUrl
          （Tauri 里 window.open 到系统浏览器），列表数据在 creditProjects。
        -->
        <section class="settings-block">
          <h2 class="block-title">{{ t('omp.aboutCreditsTitle') }}</h2>
          <ul class="credits-list">
            <li v-for="project in creditProjects" :key="project.url">
              <a :href="project.url" @click.prevent="openExternalUrl(project.url)">{{ project.name }}</a>
            </li>
          </ul>
        </section>
      </template>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped lang="scss">
.settings-page {
  height: 100%;
  min-height: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}

/* 顶排高度对齐 --chrome-top-height，右侧留出 --window-controls-width：分隔线 + 三枚窗口键 */
.settings-topbar {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  gap: $space-3;
  min-height: var(--chrome-top-height);
  padding: $space-2 var(--window-controls-width) $space-2 $space-4;
  border-bottom: 1px solid var(--border-subtle);
  background: var(--glass-bg);
}

.topbar-title {
  padding-left: $space-3;
  border-left: 1px solid var(--border-base);
  font-size: $fs-md;
  font-weight: 600;
  color: var(--text-primary);
}

.settings-search {
  width: min(320px, 40vw);
  margin-left: auto;
}

.settings-search-content {
  width: min(280px, 50%);
  margin: $space-2 0 0;
}

.settings-search-empty-content {
  margin: $space-5 auto;
  padding: $space-5;
  max-width: 420px;
  color: var(--text-tertiary);
  font-size: $fs-sm;
  text-align: center;

  p { margin: 0 0 $space-3; }
}

.settings-search-empty {
  margin: $space-2;
  padding: $space-3;
  color: var(--text-tertiary);
  font-size: $fs-sm;
  text-align: center;
}

/* 左侧分组菜单 + 右侧内容（对齐 zcode-assistant 排版） */
.settings-panel {
  flex: 1;
  min-height: 0;
  display: flex;
}

.settings-nav {
  flex-shrink: 0;
  width: 200px;
  overflow-y: auto;
  padding: $space-3 $space-2;
  border-right: 1px solid var(--border-subtle);
  background: var(--glass-bg);
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.settings-nav-group {
  margin: $space-2 0 $space-1;
  padding: 0 $space-3;
  font-size: 11px;
  color: var(--text-disabled);
  user-select: none;
}

.settings-nav-item {
  display: flex;
  align-items: center;
  gap: $space-2;
  padding: 0 $space-3;
  height: 32px;
  border: none;
  border-radius: $radius-md;
  background: transparent;
  color: var(--text-secondary);
  font-size: $fs-sm;
  cursor: pointer;
  text-align: left;
  width: 100%;

  &:hover:not(:disabled) {
    background: var(--bg-elevated);
    color: var(--text-primary);
  }

  &.active {
    background: var(--accent-subtle);
    color: var(--accent);
  }

  &:disabled {
    opacity: 0.45;
    cursor: not-allowed;
  }

  &:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 1px;
  }
}

.settings-nav-icon {
  display: inline-flex;
  font-size: 15px;
}

.settings-content {
  flex: 1;
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
}

/* 与工作台内容框统一：非模型分区也保留一层可调实心度的玻璃表面；
   模型管理页自身已有完整面板边框，避免再套一层。 */
.settings-content:not(.is-model) {
  margin: $space-3;
  overflow: hidden;
  border: 1px solid var(--glass-border);
  border-radius: $radius-lg;
  background: var(--surface-translucent);
  box-shadow: var(--glass-highlight), var(--shadow-sm);
}

.settings-content-head {
  flex-shrink: 0;
  padding: $space-3 $space-5;
  border-bottom: 1px solid var(--border-subtle);
  background: var(--glass-bg);
}

.settings-content-title {
  margin: 0;
  font-size: 20px;
  font-weight: 700;
  color: var(--text-primary);
}

.settings-content-body {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: $space-4 $space-5;
  /* 内容列居中限宽（对齐 zcode-assistant：正文不铺满整屏） */
  width: 100%;
  max-width: 940px;
  margin: 0 auto;

  /* 表格类面板（模型管理）不整体滚动：由面板内部撑满并自管滚动 */
  &.is-fill {
    overflow: hidden;
    display: flex;
    flex-direction: column;
    max-width: none;
  }
}

/*
 * 区块/字段布局原语（settings-block / block-title / field-row / field-label /
 * field-control / field-hint / slider-control）已移到 src/styles/settings-layout.scss。
 *
 * 原因见那里的注释：它们原先 scoped 在本组件里，只对本组件模板中的元素生效，
 * 子面板（AutoRetryPanel / RemoteControlPanel / ContextFilesPanel …）内部同名 class
 * 一条都匹配不上，表现为同一设置页里各面板的字体与排版各不相同。
 */

/*
 * 网络代理字段：不另设宽度，直接用 MyUI 控件默认尺寸——本页其他区块的
 * 下拉（207px）与输入框（~220px）就是默认值，代理块保持同款即自然一致，
 * 高度同用默认（32px）。此前是 small 尺寸 + 260px 固定宽，与相邻区块宽高都不一致。
 * 注意页面 scoped 宽度类打不到 MyUI 组件根（data-v 归属 myui 作用域，
 * 见下方 proxy-password 的 :deep 注释），所以宽度只能靠默认或原生包裹层控制。
 */
/* 密码框是包内 el-input，class 透传拿不到 scoped 属性，靠外层包裹 + :deep 控宽。
   宽度钉在 221px（MyUI 输入框的默认 intrinsic 宽，native input size=20 + 后缀）：
   密码无占位文本时 intrinsic 只有 ~199px，右缘会比同块账号/地址输入框缩一截 */
.proxy-password {
  width: 221px;

  :deep(.el-input) {
    width: 100%;
  }
}

.proxy-actions {
  gap: $space-2;
}

/* 桌宠选择器：占满控制列（4800+ 只，靠 filter-method 截断防卡下拉）。
   v1.47.7：内层控件是 .my-select（EP 的 .el-select 已不存在）。 */
.pet-pick {
  :deep(.my-select) {
    width: 100%;
    max-width: 340px;
  }
}

/* 字号滑杆外层：给滚轮一个明确的命中区（宽与滑杆一致，别让 260px 外的空白也吃掉页面滚动） */
.font-size-control {
  width: 260px;
  max-width: 100%;
}

/* 「关于」页：共用组件的标签列与同页 .field-label 对齐（都是 120px），
   否则同一页里「应用版本」比「界面框架」靠左一截，看着像两套排版 */
.settings-block.is-about {
  --about-label-width: 120px;
}

/* 「界面框架」的值：与共用组件里的 .version-value 同款（等宽 + 正文字号 + 主文字色），
   否则它比上面四行版本号小一号还更淡，一眼看是两套排版 */
.framework-value {
  font-family: $font-mono;
  font-size: $fs-sm;
  color: var(--text-primary);
}

/*
 * 「关于」页里的字段行：标签与上面的版本行（.version-label）对齐。
 * 全局 .field-row > .field-label 有 6px 的 padding-top，是给 32px 高的控件做垂直居中的；
 * 这一行的右边是纯文本（15px 行高），照搬会让标签比值低 6px，看着没对齐。
 */
.about-field-row > .field-label {
  padding-top: 0;
}

/* 致谢：参考的开源项目，横向流式排布，链接走主题色 */
.credits-list {
  margin: 0;
  padding: 0;
  list-style: none;
  display: flex;
  flex-wrap: wrap;
  gap: $space-1 $space-3;
  font-size: $fs-sm;

  a {
    color: var(--accent);
    text-decoration: none;

    &:hover {
      text-decoration: underline;
    }
  }
}

.accent-swatches {
  gap: $space-2;
}

.accent-swatch {
  position: relative;
  width: 28px;
  height: 28px;
  padding: 0;
  border: 2px solid transparent;
  border-radius: 50%;
  background: var(--swatch);
  cursor: pointer;

  &:hover {
    transform: scale(1.08);
  }

  &.active {
    border-color: var(--text-primary);
  }

  &:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 2px;
  }
}

.swatch-check {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 13px;
  color: var(--accent-fg);
}

/* 色相渐变参考带：独占控件列第二行（渐变本身由模板内联写入，这里只管
   布局与尺寸）。6px 高与滑杆轨道同档，3px 圆角即半高。 */
.accent-hue-track {
  flex-basis: 100%;
  height: 6px;
  margin-top: $space-1;
  border-radius: 3px;
  opacity: 0.75;
}

/* 背景图预览缩略图（与 URL 输入 / 选图按钮同行） */
.bg-preview {
  flex-shrink: 0;
  width: 64px;
  height: 40px;
  border: 1px solid var(--border-base);
  border-radius: $radius-sm;
  background-size: cover;
  background-position: center;
  background-color: var(--bg-elevated);
}

.bg-url-input {
  flex: 1;
  min-width: 200px;
}

/**
 * 窄屏（手机 / 窄窗口）：左菜单 + 右内容的两栏在小屏上会把内容压成一条缝
 * （实测 390px 宽时右栏只剩约 150px）。改成**上下单栏**：菜单横排在顶部、
 * 横向滚动，内容占满整宽。断点与工作台壳层的窄视口一致（820px）。
 */
@media (max-width: 820px) {
  .settings-panel {
    flex-direction: column;
  }

  /* 刘海 / 灵动岛：顶排下移，返回按钮与标题不被遮。桌面 env() 为 0，高度不变。 */
  .settings-topbar {
    flex-wrap: wrap;
    gap: $space-2;
    min-height: calc(var(--chrome-top-height) + env(safe-area-inset-top, 0px));
    padding-top: env(safe-area-inset-top, 0px);
  }

  .topbar-title {
    padding-left: $space-2;
  }

  .settings-search {
    order: 3;
    flex-basis: 100%;
    width: 100%;
    margin-left: 0;

    :deep(.my-input__wrapper),
    :deep(.my-input__inner) {
      min-height: 44px;
    }
  }

  .settings-topbar :deep(.my-button) {
    min-height: 44px;
  }

  .settings-nav {
    flex-direction: row;
    align-items: center;
    gap: $space-1;
    width: auto;
    max-width: 100%;
    overflow-x: auto;
    overflow-y: hidden;
    padding: $space-2;
    border-right: none;
    border-bottom: 1px solid var(--border-subtle);
    scrollbar-width: none;

    &::-webkit-scrollbar {
      display: none;
    }
  }

  .settings-nav-group {
    flex-shrink: 0;
    margin: 0;
    padding: 0 $space-2;
    white-space: nowrap;
  }

  .settings-nav-item {
    flex-shrink: 0;
    width: auto;
    min-height: 44px;
    white-space: nowrap;
  }

  .settings-content:not(.is-model) {
    margin: $space-2;
  }
}
</style>
