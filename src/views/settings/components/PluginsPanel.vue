<script setup lang="ts">
/**
 * 插件管理：已安装（启停 / 卸载 / 升级 / 安检徽标）+ 插件市场（浏览 / 安装 / 市场源管理）
 * + 安全扫描（严格策略：新装/升级自动扫、未扫描不可启用、疑似风险进黑名单禁用）。
 *
 * 数据源与取舍见 `src-tauri/src/plugins.rs`：已装清单走 `omp plugin list --json`；
 * 市场浏览读 `~/.omp/marketplaces.json` 与各市场目录清单（CLI 的 discover 无 JSON 输出）。
 * 安检执行链见 `src-tauri/src/skill_security.rs`：一次性 omp -p 扫描会话 + 内嵌扫描技能。
 */
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { useLocale } from '@/composables/useLocale'
import { MyButton, MyDialog, MySelect, confirmDialog, notify, toast } from '@/components/MyUI'
import { useOmpProjectsStore } from '@/stores/modules/omp-projects'
import { useOmpSettingsStore } from '@/stores/modules/omp-settings'
import { usePluginUpdates } from '@/composables/usePluginUpdates'
import type {
  NpmPackageDetail,
  NpmPackageEntry,
  NpmPackageType,
  PluginCommandResult,
  MarketplacePluginEntry,
  PluginDoctorCheck,
  PluginNpmEntry,
  PluginListSnapshot,
  PluginMarketplaceInstalled,
  PluginMarketplaceSource,
  PluginSecurityStatus,
  SkillBlacklistEntry,
  SkillScanOutcome,
  SkillSecurityRecord,
  SkillSecurityState,
  SkillSecurityVerdict,
  PluginSourceAuditOutcome,
  PluginSourceVerifyOutcome,
} from '@/api/omp/types'
import type { PluginScope } from '@/api/omp/commands'
import { openExternalUrl } from '@/api/omp/commands'
import {
  addPluginMarketplace,
  analyzeProjectStack,
  auditPluginSource,
  getSkillCatalogPatch,
  getNpmTranslations,
  installPlugin,
  listMarketplacePlugins,
  listPluginMarketplaces,
  listPlugins,
  pluginDoctor,
  releaseBlacklistedSkill,
  rollbackSkillRepair,
  runSkillRepair,
  removePluginMarketplace,
  scanPluginSkills,
  setPluginEnabled,
  setSkillCatalogPatch,
  skillRepairPrompt,
  skillSecurityState,
  uninstallPlugin,
  updatePluginMarketplace,
  upgradePlugins,
  translateNpmDescriptions,
  verifyPluginSource,
} from '@/api/omp/commands'
import MarketplaceSourcesDialog from './MarketplaceSourcesDialog.vue'
import PluginDetailDialog from './PluginDetailDialog.vue'
import CcSafetyNetPanel from './CcSafetyNetPanel.vue'
import { OMP_RECOMMENDED_MARKETPLACES } from '@/config/ompMarketplaces'
import { OMP_RECOMMENDED_PLUGINS } from '@/config/ompPlugins'
import { addMissingRecommended, disabledMarketNames, setMarketDisabled } from '@/services/omp/plugin-markets'
import { formatFileSize } from '@/utils/format'
import {
  EMPTY_SKILL_CATALOG_PATCH,
  SKILL_CATALOG_BUILTIN,
  SKILL_CATEGORY_LABEL_KEYS,
  SKILL_CATEGORY_ORDER,
  matchCatalog,
  mergeCatalogEntries,
  stackTagsOf,
  type CatalogMatch,
  type ProjectStackSnapshot,
  type SkillCatalogEntry,
  type SkillCatalogUserPatch,
} from '@/config/skillCatalog'
import { collectMarketplaceCategories, filterMarketplacePlugins } from '@/utils/plugin-filter'
import { markInstalledNpmPackages, npmPackageDetail, searchNpmPackages, sortNpmPackages } from '@/services/omp/npm-market'
import type { NpmSortKey } from '@/services/omp/npm-market'

const { t } = useLocale()

defineOptions({ name: 'PluginsPanel' })

const projectsStore = useOmpProjectsStore()
const settings = useOmpSettingsStore()
/** 启动检查出的待更新插件：已安装列表据此置顶 */
const updates = usePluginUpdates()

/** 推荐市场源（omp 无热度榜，见 src/config/ompMarketplaces.ts 说明） */
const recommendedMarketplaces = OMP_RECOMMENDED_MARKETPLACES

/**
 * 推荐插件区：过滤掉已安装的（含 npm 段与市场段）。
 *
 * 安装目标带 `npm:` 前缀，比对时也要认裸包名：已装 npm 插件的 `name` 是不带
 * 前缀的（`cc-safety-net`），而推荐条目写的是 `npm:cc-safety-net`——直接比
 * 字符串会把装好的插件一直挂在「未安装」里。
 */
const visibleRecommendedPlugins = computed(() => {
  const installed = new Set<string>([
    ...snapshot.value.npm.map((entry) => entry.name),
    ...snapshot.value.marketplace.map((entry) => entry.id),
  ])
  return OMP_RECOMMENDED_PLUGINS.filter((item) => !installed.has(item.target) && !installed.has(item.target.replace(/^npm:/, '')))
})

type ViewKey = 'installed' | 'market' | 'security'

/** 详情对话框的插件统一形状：npm 与市场插件拍平成同一结构 */
interface PluginDetailRow {
  kind: 'npm' | 'market'
  name: string
  version: string
  description: string
  path: string
  /** 与 setPluginEnabled 的 scope 参数同域：project 作用域的插件不能按默认作用域启停 */
  scope: PluginScope
  marketplace: string
  homepage: string
  enabled: boolean
  extensionCount: number
  skillCount: number
  enabledFeatures: string[]
  availableFeatures: string[]
  managedBy?: string
  isLinked?: boolean
}

const view = ref<ViewKey>('installed')
const loading = ref(false)
/** 非空表示有写操作在执行（用于禁用按钮，避免并发） */
const busy = ref('')
const loadError = ref('')
/** 读请求 generation：旧的清单/市场/安检响应不能覆盖新刷新 */
let refreshSeq = 0
let marketLoadSeq = 0
let securityLoadSeq = 0

const snapshot = ref<PluginListSnapshot>({ npm: [], marketplace: [], error: '' })
const keyword = ref('')

const sources = ref<PluginMarketplaceSource[]>([])
/** 市场源管理对话框 + GUI 层禁用名单（禁用不通知 omp，只影响本界面） */
const sourcesVisible = ref(false)
const disabledMarkets = ref<string[]>([])
/** 命令失败详情对话框：toast 报一句原因，完整输出在这里（可复制） */
const errorDetail = ref<{ visible: boolean; title: string; output: string }>({
  visible: false,
  title: '',
  output: '',
})
/**
 * 详情对话框的选中项只记**身份**（kind + name），行数据用 computed 从当前
 * snapshot 派生。
 *
 * 直接快照整行会在 toggle 成功、父层 refreshAll 之后失效：对话框拿到的仍是打开
 * 那一刻的 enabled / version，开关弹回原状态、版本永久停在旧值，要关框重点才更新。
 */
const detailTarget = ref<{ kind: PluginDetailRow['kind']; name: string } | null>(null)
const detailPlugin = computed<PluginDetailRow | null>(() => {
  const target = detailTarget.value
  if (!target) return null
  if (target.kind === 'npm') {
    const entry = snapshot.value.npm.find((item) => item.name === target.name)
    return entry ? npmDetailOf(entry) : null
  }
  const entry = snapshot.value.marketplace.find((item) => item.id === target.name)
  return entry ? marketDetailOf(entry) : null
})
/** 详情对话框开合（数据在 detailTarget，v-model 只管开合） */
const detailPluginVisible = ref(false)
/** 相似插件提醒：安装前撞车时三选一（继续 / 禁用旧的再装 / 取消） */
const similarInstall = ref<{
  target: string
  scope: PluginScope
  matches: Array<{ name: string; shared: string[] }>
} | null>(null)
const activeMarket = ref('')
const marketPlugins = ref<MarketplacePluginEntry[]>([])
const marketKeyword = ref('')
const marketCategory = ref('')

const installVisible = ref(false)
const installTarget = ref('')
const installScope = ref<PluginScope>('user')
const installForce = ref(false)
/**
 * 市场条目行的安装作用域（默认 project）。
 *
 * omp 官方 marketplace 文档把「先按 project 作用域装来评估」写成推荐路径：
 * project 只对当前项目可见，试完不合适就卸，不会污染其他项目。默认 user 会让
 * 每个试用的插件都变成全局常驻，与文档立场相反。
 */
const marketInstallScope = ref<PluginScope>('project')

const marketAddVisible = ref(false)
const marketSourceInput = ref('')

const doctorVisible = ref(false)
const doctorChecks = ref<PluginDoctorCheck[]>([])

/** 技能安检状态（失败不阻塞插件面板，徽标按未扫描显示） */
const security = ref<SkillSecurityState>({ records: [], blacklist: [], installed: [] })
/** 扫描记录按 `插件id@版本` 建索引：模板与详情对话框每次渲染都要查，线性扫会随记录数放大 */
const securityRecordMap = computed(() => {
  const map = new Map<string, SkillSecurityRecord>()
  for (const record of security.value.records) map.set(`${record.pluginId}@${record.version}`, record)
  return map
})
/** 「扫描全部」自己的锁：自动扫描可嵌套在安装/升级的 busy 生命周期里 */
const scanAllRunning = ref(false)
let scanAllPromise: Promise<void> | null = null
/** 长操作进度（模态弹窗）：安装 / AI 修复共用，一条 omp 命令无分段进度，诚实展示目标 + 已耗时 */
const opProgress = ref<{ running: boolean; title: string; target: string; startedAt: number }>({
  running: false,
  title: '',
  target: '',
  startedAt: 0,
})
const opElapsed = ref(0)
let opTicker: number | null = null

function startOpTicker(): void {
  stopOpTicker()
  opElapsed.value = Math.floor((Date.now() - opProgress.value.startedAt) / 1000)
  opTicker = window.setInterval(() => {
    opElapsed.value = Math.floor((Date.now() - opProgress.value.startedAt) / 1000)
  }, 1000)
}

function stopOpTicker(): void {
  if (opTicker !== null) {
    window.clearInterval(opTicker)
    opTicker = null
  }
}
/**
 * 扫描进度（居中对话框展示）。
 *
 * 扫描是一次 `omp -p` 会话，单个插件最长 330 秒，期间界面原本只有 tab 栏一行
 * 小字，安装/升级触发的自动扫描连那行字都被外层 busy 文案盖住——用户看不到任何
 * 进度。这里单独记一份可枚举的任务清单，弹窗逐条推进，关掉也能从 tab 栏重开。
 */
interface ScanProgressRow {
  pluginId: string
  name: string
  /** pending → running → ok / warn / risky / failed */
  state: 'pending' | 'running' | 'ok' | 'warn' | 'risky' | 'failed'
  error: string
}
const scanProgress = ref<{ running: boolean; startedAt: number; rows: ScanProgressRow[] }>({
  running: false,
  startedAt: 0,
  rows: [],
})
/** 进度区块是否收起：收起 = 后台静默（tab 栏一行小结），展开看逐条明细 */
const scanProgressCollapsed = ref(true)
/** 进度的秒表：展开且扫描进行中才走，避免无谓的重渲染 */
const scanElapsed = ref(0)
let scanTicker: number | null = null

const scanProgressDone = computed(
  () => scanProgress.value.rows.filter((row) => row.state !== 'pending' && row.state !== 'running').length,
)
/** 已失败的行数：后台静默扫描唯一的可回看痕迹（逐条 toast 会一闪而过） */
const scanProgressFailed = computed(
  () => scanProgress.value.rows.filter((row) => row.state === 'failed').length,
)
/** 正在扫描的插件 id：扫描不占 busy（全局写锁），按钮的禁用态改看这个 */
const scanningIds = ref(new Set<string>())

// ---------- 扩展源码审查（本地目录，安装前人工把关） ----------
/**
 * 纯扩展插件（pi.extensions 入口、无 SKILL.md）走不了技能扫描：技能链路只能
 * 枚举含 SKILL.md 的目录，对它们是 skills 空数组。这里给一条本地源码审查路：
 * 填目录 → Rust 规则层 K1–K6 + 扩展探针 P1–P4 → 结论与内容哈希落安检存储，
 * 启用门禁与安全页徽标都读它。
 */
const sourceAuditVisible = ref(false)
const sourceAuditPluginId = ref('')
const sourceAuditDir = ref('')
const sourceAuditing = ref(false)
const sourceAuditResult = ref<PluginSourceAuditOutcome | null>(null)
const sourceAuditError = ref('')
/** 已装插件的源码校验结果（按插件 id 索引） */
const sourceVerify = ref(new Map<string, PluginSourceVerifyOutcome>())
const verifyingIds = ref(new Set<string>())

async function runSourceAudit(): Promise<void> {
  const pluginId = sourceAuditPluginId.value.trim()
  const dir = sourceAuditDir.value.trim()
  if (!pluginId || !dir || sourceAuditing.value) return
  sourceAuditing.value = true
  sourceAuditError.value = ''
  try {
    const outcome = await auditPluginSource(pluginId, dir)
    sourceAuditResult.value = outcome
    await refreshSecurity()
    if (outcome.status === 'risky') {
      toast(t('omp.sourceAuditRisky'), { type: 'warning' })
    } else {
      toast(t('omp.sourceAuditDone', { n: outcome.findings.length }), { type: 'success' })
    }
  } catch (error) {
    sourceAuditError.value = messageOf(error)
    toast(t('omp.sourceAuditFailed', { error: sourceAuditError.value }), { type: 'error' })
  } finally {
    sourceAuditing.value = false
  }
}

async function runSourceVerify(item: PluginSecurityStatus): Promise<void> {
  if (verifyingIds.value.has(item.pluginId)) return
  verifyingIds.value = new Set([...verifyingIds.value, item.pluginId])
  try {
    const outcome = await verifyPluginSource(item.pluginId)
    sourceVerify.value = new Map(sourceVerify.value).set(item.pluginId, outcome)
    if (outcome.error) {
      toast(t('omp.sourceVerifyFailed', { error: outcome.error }), { type: 'error' })
    } else if (!outcome.audited) {
      toast(t('omp.sourceVerifyNotAudited'), { type: 'warning' })
    } else if (outcome.matches) {
      toast(t('omp.sourceVerifyMatch'), { type: 'success' })
    } else {
      toast(t('omp.sourceVerifyDrift'), { type: 'warning' })
    }
  } catch (error) {
    toast(t('omp.sourceVerifyFailed', { error: messageOf(error) }), { type: 'error' })
  } finally {
    const next = new Set(verifyingIds.value)
    next.delete(item.pluginId)
    verifyingIds.value = next
  }
}

/** 源码审查徽标（纯扩展插件专用）：无技能且状态非 clean/unscanned 时展示 */
function sourceAuditBadgeOf(pluginId: string): { text: string; cls: string } | null {
  const status = securityStatusOf(pluginId)
  if (!status || status.skillCount > 0) return null
  switch (status.status) {
    case 'clean':
      return { text: t('omp.sourceBadgeClean'), cls: 'ok' }
    case 'warn':
      return { text: t('omp.sourceBadgeWarn'), cls: 'warn' }
    case 'risky':
      return { text: t('omp.sourceBadgeRisky'), cls: 'danger' }
    case 'error':
      return { text: t('omp.securityBadgeError'), cls: 'warn' }
    default:
      return { text: t('omp.sourceBadgeUnscanned'), cls: 'ghost' }
  }
}

/** 进度行状态标记：静态映射表，模板里不写嵌套三元 */
const SCAN_STATE_MARK: Record<ScanProgressRow['state'], string> = {
  pending: '·',
  running: '…',
  ok: '✓',
  warn: '!',
  risky: '!',
  failed: '×',
}

function startScanTicker(): void {
  stopScanTicker()
  scanElapsed.value = Math.floor((Date.now() - scanProgress.value.startedAt) / 1000)
  scanTicker = window.setInterval(() => {
    scanElapsed.value = Math.floor((Date.now() - scanProgress.value.startedAt) / 1000)
  }, 1000)
}

function stopScanTicker(): void {
  if (scanTicker !== null) {
    window.clearInterval(scanTicker)
    scanTicker = null
  }
}

function openScanProgress(): void {
  scanProgressCollapsed.value = false
  if (scanProgress.value.running) startScanTicker()
}

/** 收起进度区块 = 回到后台静默形态（扫描不停，只是不占屏幕） */
function collapseScanProgress(): void {
  scanProgressCollapsed.value = true
  stopScanTicker()
}

/**
 * 开始一批扫描进度。`expand` = 用户主动触发的扫描（点「扫描」按钮）——展开
 * 看明细；安装/升级后的自动扫描传 false，后台静默跑，tab 栏只挂一行小结。
 */
function beginScanProgress(rows: ScanProgressRow[], expand: boolean): void {
  scanProgress.value = { running: true, startedAt: Date.now(), rows }
  if (expand) openScanProgress()
}

function updateScanRow(pluginId: string, patch: Partial<ScanProgressRow>): void {
  const row = scanProgress.value.rows.find((item) => item.pluginId === pluginId)
  if (row) Object.assign(row, patch)
}

function finishScanProgress(): void {
  scanProgress.value.running = false
  stopScanTicker()
}

/** 结果 → 行状态：失败要留下原因，隔离/风险单独上色 */
function scanRowStateOf(outcome: SkillScanOutcome | null): Pick<ScanProgressRow, 'state' | 'error'> {
  if (!outcome) return { state: 'failed', error: '' }
  if (outcome.status === 'error' || outcome.error) return { state: 'failed', error: outcome.error }
  if (outcome.quarantined.length > 0 || outcome.status === 'risky') return { state: 'risky', error: '' }
  if (outcome.status === 'warn') return { state: 'warn', error: '' }
  return { state: 'ok', error: '' }
}

function scanRowStateText(row: ScanProgressRow): string {
  switch (row.state) {
    case 'running':
      return t('omp.securityScanRowRunning')
    case 'ok':
      return t('omp.securityScanRowOk')
    case 'warn':
      return t('omp.securityScanRowWarn')
    case 'risky':
      return t('omp.securityScanRowRisky')
    case 'failed':
      return t('omp.securityScanRowFailed')
    default:
      return t('omp.securityScanRowPending')
  }
}

/** 秒 → mm:ss。扫描（单次上限 330 秒）与安装（npm 拉包）共用 */
function formatElapsed(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds))
  const mm = String(Math.floor(total / 60)).padStart(2, '0')
  const ss = String(total % 60).padStart(2, '0')
  return `${mm}:${ss}`
}

/** 安检详情对话框：当前查看的插件扫描记录 */
const findingsVisible = ref(false)
const findingsTitle = ref('')
const findingsVerdicts = ref<SkillSecurityVerdict[]>([])
/** 修复对话框：技能名 + 生成的修复提示词 */
const repairVisible = ref(false)
const repairSkill = ref('')
const repairText = ref('')
/** AI 修复结果对话框：自述改动 + 文件 diff + 回退/重扫 */
const aiRepairResult = ref<{
  visible: boolean
  skill: string
  pluginId: string
  output: string
  changedFiles: string[]
  findingFiles: string[]
  backupPath: string
  rolling: boolean
} | null>(null)

/** 改动文件是否超出 findings 指明的风险范围（超出 → 红字提示，可回退） */
function isOutOfScopeRepairFile(changed: string): boolean {
  const result = aiRepairResult.value
  if (!result?.findingFiles?.length) return false
  const path = changed.replace(/（[^）]*）$/, '').toLowerCase()
  return !result.findingFiles.some((file) => path.includes(file.toLowerCase()))
}

/* ---------- 技能推荐清单（catalog）+ 项目分析 ---------- */

/** 用户层 patch（隐藏 / 覆盖 / 自定义），挂载时拉一次，改动即串行保存 */
const catalogPatch = ref<SkillCatalogUserPatch>(cloneCatalogPatch(EMPTY_SKILL_CATALOG_PATCH))

type CatalogPatchMutation = (patch: SkillCatalogUserPatch) => void
interface PendingCatalogMutation {
  apply: CatalogPatchMutation
  resolve: (ok: boolean) => void
}

/** 最近一次确认写入磁盘的快照；失败时从它重放后续 mutation，避免连坐回滚 */
let catalogPersisted = cloneCatalogPatch(EMPTY_SKILL_CATALOG_PATCH)
const pendingCatalogMutations: PendingCatalogMutation[] = []
let catalogDraining = false
let catalogLoadGeneration = 0
let catalogRevision = 0
/** 项目推荐对话框 */
const recommendVisible = ref(false)
const recommendProject = ref('')
const recommendManualPath = ref('')
const recommendAnalyzing = ref(false)
const recommendTags = ref<string[]>([])
const recommendSources = ref<string[]>([])
const recommendMatches = ref<CatalogMatch[]>([])
const recommendChecked = ref<string[]>([])
const recommendInstalling = ref(false)
/** 推荐清单管理对话框 */
const catalogVisible = ref(false)
const catalogCategory = ref('')
const catalogKeyword = ref('')
/** 条目编辑 / 新增对话框 */
const editVisible = ref(false)
const editDraft = ref<{ id: string; installTarget: string; skill: string; categories: string[]; summary: string; isCustom: boolean } | null>(null)

function cloneCatalogPatch(patch: SkillCatalogUserPatch): SkillCatalogUserPatch {
  const modified: SkillCatalogUserPatch['modified'] = {}
  for (const [id, override] of Object.entries(patch.modified)) {
    modified[id] = {
      ...(override.summary !== undefined ? { summary: override.summary } : {}),
      ...(override.categories ? { categories: [...override.categories] } : {}),
    }
  }
  return {
    hidden: [...patch.hidden],
    modified,
    custom: patch.custom.map((entry) => ({
      ...entry,
      categories: [...entry.categories],
    })),
  }
}

/** 合并后的可见清单（推荐匹配的数据源） */
const mergedCatalog = computed(() => mergeCatalogEntries(SKILL_CATALOG_BUILTIN, catalogPatch.value))

/** 已安装的安装目标集合（推荐里标记「已安装」用） */
const installedTargets = computed(
  () =>
    new Set<string>([
      ...snapshot.value.npm.map((entry) => entry.name),
      ...snapshot.value.marketplace.map((entry) => entry.id),
    ]),
)

/** 项目下拉：侧栏已知且未归档的项目 */
const projectOptions = computed(() => {
  const paths = Object.values(projectsStore.projects)
    .filter((meta) => !meta.archivedAt)
    .map((meta) => meta.path)
    .filter(Boolean)
    .sort()
  return paths.map((path) => ({ label: projectsStore.projectNameOf(path), value: path }))
})

const catalogCategoryOptions = computed(() => [
  { label: t('omp.catalogAllCategories'), value: '' },
  ...SKILL_CATEGORY_ORDER.map((category) => ({ label: categoryLabel(category), value: category })),
])

/** 管理视图的行：内置 + 自定义，标记隐藏与自定义，应用 modified 覆盖 */
const catalogRows = computed(() => {
  const hidden = new Set(catalogPatch.value.hidden)
  const rows: Array<{ entry: SkillCatalogEntry; hidden: boolean; custom: boolean }> = []
  for (const entry of SKILL_CATALOG_BUILTIN) {
    const override = catalogPatch.value.modified[entry.id]
    rows.push({
      entry: {
        ...entry,
        categories: override?.categories?.length ? override.categories : entry.categories,
        summary: override?.summary?.trim() ? override.summary : entry.summary,
      },
      hidden: hidden.has(entry.id),
      custom: false,
    })
  }
  for (const entry of catalogPatch.value.custom) {
    rows.push({ entry, hidden: hidden.has(entry.id), custom: true })
  }
  const keyword = catalogKeyword.value.trim().toLowerCase()
  const category = catalogCategory.value
  return rows.filter((row) => {
    if (category && !row.entry.categories.includes(category)) return false
    if (!keyword) return true
    return (
      row.entry.id.toLowerCase().includes(keyword) ||
      row.entry.summary.toLowerCase().includes(keyword) ||
      row.entry.installTarget.toLowerCase().includes(keyword)
    )
  })
})

function categoryLabel(category: string): string {
  const key = SKILL_CATEGORY_LABEL_KEYS[category]
  return key ? t(key) : category
}

const installedCount = computed(() => snapshot.value.npm.length + snapshot.value.marketplace.length)

const filteredNpm = computed(() => {
  const query = keyword.value.trim().toLowerCase()
  if (!query) return snapshot.value.npm
  return snapshot.value.npm.filter(
    (entry) => entry.name.toLowerCase().includes(query) || entry.description.toLowerCase().includes(query),
  )
})

const filteredMarketInstalled = computed(() => {
  const query = keyword.value.trim().toLowerCase()
  const matched = query
    ? snapshot.value.marketplace.filter((entry) => entry.id.toLowerCase().includes(query))
    : snapshot.value.marketplace
  // 有更新的置顶：升级提醒已在启动卡片给过，这里不给列表再藏一层
  const outdatedIds = new Set(updates.outdated.value.map((item) => item.id))
  return [...matched].sort(
    (a, b) => Number(outdatedIds.has(b.id)) - Number(outdatedIds.has(a.id)),
  )
})

const scopeOptions = computed(() => [
  { label: t('omp.pluginScopeUser'), value: 'user' },
  { label: t('omp.pluginScopeProject'), value: 'project' },
])

const marketOptions = computed(() => [
  { label: t('omp.pluginMarketAll'), value: '' },
  ...sources.value
    .filter((item) => !disabledMarkets.value.includes(item.name))
    .map((item) => ({ label: item.name, value: item.name })),
])

const marketCategories = computed(() => collectMarketplaceCategories(marketPlugins.value))

const categoryOptions = computed(() => [
  { label: t('omp.pluginMarketCategoryAll'), value: '' },
  ...marketCategories.value.map((item) => ({ label: item, value: item })),
])

const filteredMarketPlugins = computed(() =>
  filterMarketplacePlugins(marketPlugins.value, {
    keyword: marketKeyword.value,
    category: marketCategory.value,
  }),
)

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * 插件命令失败时的可读文案。
 *
 * Rust 侧 `error` 恒为「命令退出码 N」这类壳信息，真正的原因在 `output`
 * （`✘ Failed to add marketplace: fatal: unable to access …`）。原先 `error || output`
 * 让壳信息把原因整条盖掉，用户只看到「命令退出码 1」，等于没有反馈。
 */
function commandErrorText(result: PluginCommandResult): string {
  return result.output.trim() || result.error || t('omp.pluginCommandFailed')
}

/** 包一层长操作进度弹窗：升级 / 卸载 / 市场刷新等 ≥3 秒的命令统一用它 */
async function runOpStep<T>(title: string, target: string, step: () => Promise<T>): Promise<T> {
  opProgress.value = { running: true, title, target, startedAt: Date.now() }
  startOpTicker()
  try {
    return await step()
  } finally {
    opProgress.value.running = false
    stopOpTicker()
  }
}

/** 命令失败：toast 报一句原因，同时把完整输出放进居中对话框（可复制） */
function failCommand(action: string, result: PluginCommandResult): void {
  const output = commandErrorText(result)
  toast(t('common.actionFailed', { reason: output.split('\n')[0]?.trim() || output }), { type: 'error' })
  errorDetail.value = { visible: true, title: t('common.actionTitleFailed', { action }), output }
}

function copyErrorDetail(): void {
  void navigator.clipboard
    .writeText(errorDetail.value.output)
    .then(() => toast(t('omp.securityCopied'), { type: 'success' }))
    .catch(() => toast(t('omp.securityCopyFailed'), { type: 'error' }))
}

/** 相似插件启发式：名称/描述 token 重叠（长度≥3、去停用词），命中 ≥2 个 token 报提醒 */
const PLUGIN_STOPWORDS = new Set(['the', 'and', 'for', 'with', 'plugin', 'skill', 'agent', 'tool', 'cli'])
function pluginTokens(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .split(/[^a-z0-9\u4e00-\u9fa5]+/)
      .filter((token) => token.length >= 3 && !PLUGIN_STOPWORDS.has(token)),
  )
}

function similarInstalledPlugins(target: string): Array<{ name: string; shared: string[] }> {
  const targetTokens = pluginTokens(target)
  if (targetTokens.size === 0) return []
  const installed = [
    ...snapshot.value.npm.map((entry) => ({ name: entry.name, description: entry.description })),
    ...snapshot.value.marketplace.map((entry) => ({ name: entry.id, description: '' })),
  ]
  return installed.flatMap((entry) => {
    const shared = [...pluginTokens(`${entry.name} ${entry.description}`)].filter((token) =>
      targetTokens.has(token),
    )
    return shared.length >= 2 ? [{ name: entry.name, shared }] : []
  })
}

/** 黑名单批量放出：失败扫描可能一次写几十条，逐条点不现实 */
async function releaseAllBlacklisted(): Promise<void> {
  const entries = security.value.blacklist
  if (entries.length === 0 || busy.value) return
  const confirmed = await confirmDialog({
    title: t('omp.securityReleaseAll'),
    message: t('omp.securityReleaseAllConfirm', { n: entries.length }),
    type: 'warning',
  })
  if (!confirmed) return
  busy.value = t('omp.securityReleasing')
  let released = 0
  for (const entry of entries) {
    try {
      await releaseBlacklistedSkill(entry.skill)
      released += 1
    } catch {
      // 单条失败继续放其余
    }
  }
  busy.value = ''
  toast(t('omp.securityReleasedAll', { n: released }), { type: released > 0 ? 'success' : 'error' })
  await refreshSecurity()
}

function openPluginDetail(row: PluginDetailRow): void {
  detailTarget.value = { kind: row.kind, name: row.name }
  detailPluginVisible.value = true
}

function npmDetailOf(entry: PluginNpmEntry): PluginDetailRow {
  return {
    kind: 'npm',
    name: entry.name,
    version: entry.version,
    description: entry.description,
    path: entry.path,
    scope: 'user',
    marketplace: '',
    homepage: '',
    enabled: entry.enabled,
    extensionCount: entry.extensionCount,
    skillCount: entry.skillCount,
    enabledFeatures: entry.enabledFeatures,
    availableFeatures: entry.availableFeatures,
    managedBy: entry.managedBy,
    isLinked: entry.isLinked,
  }
}

function marketDetailOf(entry: PluginMarketplaceInstalled): PluginDetailRow {
  const record = securityRecordMap.value.get(`${entry.id}@${entry.version}`)
  return {
    kind: 'market',
    name: entry.id,
    version: entry.version,
    description: '',
    path: entry.installPath,
    scope: scopeOf(entry),
    marketplace: entry.marketplace,
    homepage: '',
    enabled: entry.enabled,
    extensionCount: 0,
    skillCount: record?.skills.length ?? securityStatusOf(entry.id)?.skillCount ?? 0,
    enabledFeatures: [],
    availableFeatures: [],
  }
}

/** 详情对话框的技能摘要：安检记录里的 AI 描述（未扫描则空列表） */
function detailSkillVerdicts(row: PluginDetailRow | null): SkillSecurityVerdict[] {
  if (!row) return []
  return securityRecordMap.value.get(`${row.name}@${row.version}`)?.skills ?? []
}

function scopeOf(entry: PluginMarketplaceInstalled): PluginScope {
  return entry.scope === 'project' ? 'project' : 'user'
}

onMounted(() => {
  disabledMarkets.value = disabledMarketNames()
  void refreshAll()
  void loadCatalogPatch()
})

// 秒表是 window.setInterval：组件卸载时必须停，否则设置页来回切换会累积定时器
onUnmounted(() => {
  stopScanTicker()
  stopOpTicker()
  stopNpmSearchTimer()
})

async function refreshAll(): Promise<void> {
  const generation = ++refreshSeq
  loading.value = true
  loadError.value = ''
  try {
    const nextSnapshot = await listPlugins()
    if (generation !== refreshSeq) return
    snapshot.value = nextSnapshot
    if (snapshot.value.error) loadError.value = snapshot.value.error
  } catch (error) {
    if (generation === refreshSeq) loadError.value = messageOf(error)
  }

  try {
    const nextSources = await listPluginMarketplaces()
    if (generation !== refreshSeq) return
    sources.value = nextSources
    // 默认市场必须避开 GUI 层禁用的源：下拉选项与市场条目都已按禁用名单过滤，
    // 取 sources[0] 会在首个源被禁用时显示一个不在选项里的值、列表 0 条。
    const selectable = sources.value.filter((source) => !disabledMarkets.value.includes(source.name))
    if (activeMarket.value && disabledMarkets.value.includes(activeMarket.value)) {
      activeMarket.value = ''
    }
    if (!activeMarket.value && selectable.length > 0) {
      activeMarket.value = selectable[0].name
    }
    if (activeMarket.value && !sources.value.some((item) => item.name === activeMarket.value)) {
      activeMarket.value = ''
    }
    await loadMarketPlugins()
  } catch (error) {
    if (generation === refreshSeq) loadError.value ||= messageOf(error)
  } finally {
    if (generation === refreshSeq) loading.value = false
  }
  if (generation === refreshSeq) await refreshSecurity()
  // npm 视图的「已安装」标记跟着刷新走：装完 / 卸完回来，标记要跟着变
  if (generation === refreshSeq && npmSource.value === 'npm') await loadNpmPackages()
}

/**
 * 「刷新」按钮：重拉列表 + 重新查插件更新。
 *
 * 更新检查是自动的（启动时查过一次），但用户点刷新多半是「市场那边出新版了
 * 吧」——顺手再查一次，有新版就由左下角卡片提示（更新类提示只走那一处）。
 *
 * rechecking 单独记账：loading 只覆盖 refreshAll，recheck 是真实联网，
 * 不占 loading 的话按钮在检查期间回到可点，连点会并发打多次 dry-run。
 */
const rechecking = ref(false)
async function refreshWithUpdates(): Promise<void> {
  rechecking.value = true
  try {
    await refreshAll()
    await updates.recheck()
  } finally {
    rechecking.value = false
  }
}

async function refreshSecurity(): Promise<void> {
  const generation = ++securityLoadSeq
  try {
    const next = await skillSecurityState()
    if (generation === securityLoadSeq) security.value = next
  } catch {
    // 安检状态拉不到（如 omp 不可用）：保留上一次快照，徽标按现有数据显示
  }
}

async function loadMarketPlugins(): Promise<void> {
  const generation = ++marketLoadSeq
  const source = activeMarket.value
  if (sources.value.length === 0) {
    marketPlugins.value = []
    return
  }
  try {
    const next = await listMarketplacePlugins(source || undefined)
    if (generation !== marketLoadSeq || source !== activeMarket.value) return
    // GUI 层禁用的市场不参与浏览（omp 侧源保留，见市场源管理对话框）
    const hidden = new Set(disabledMarkets.value)
    marketPlugins.value = next.filter((entry) => !hidden.has(entry.marketplace))
  } catch (error) {
    if (generation !== marketLoadSeq || source !== activeMarket.value) return
    marketPlugins.value = []
    toast(messageOf(error), { type: 'error' })
  }
}

async function runInstallStep(target: string, scope: PluginScope, force: boolean): Promise<PluginCommandResult> {
  // 安装是一条 omp 命令，npm 拉包可能要几十秒：模态弹窗 + 已耗时，关不掉防止 busy 期间误触
  opProgress.value = {
    running: true,
    title: t('omp.pluginInstallProgressTitle'),
    target,
    startedAt: Date.now(),
  }
  startOpTicker()
  try {
    return await installPlugin(target, scope, force)
  } finally {
    opProgress.value.running = false
    stopOpTicker()
  }
}

/**
 * @param skipSimilar 相似提醒已被用户确认过：重入时必须跳过，否则「仍要安装」会再弹一次同一个框
 */
async function performInstall(
  target: string,
  scope: PluginScope,
  force = false,
  skipSimilar = false,
): Promise<void> {
  // busy 防重入：对话框 Enter 可重复触发，并发 spawn 多条安装命令会交错写同一目录
  if (busy.value) return
  const value = target.trim()
  if (!value) {
    toast(t('omp.pluginRequired'), { type: 'warning' })
    return
  }
  // 用途相近的插件：先提醒，避免装出两个功能重叠的东西
  if (!force && !skipSimilar) {
    const matches = similarInstalledPlugins(value)
    if (matches.length > 0) {
      similarInstall.value = { target: value, scope, matches }
      return
    }
  }
  busy.value = t('omp.pluginInstallRunning')
  try {
    let result = await runInstallStep(value, scope, force)
    // 市场插件与已装 npm 包运行时同名（如 ponytail@ponytail vs @dietrichgebert/ponytail）
    // 会以 conflicts with installed package 失败：问一次是否覆盖，确认就走 --force
    if (!result.ok && !force && installConflictText(result)) {
      const overwrite = await confirmDialog({
        title: t('omp.pluginConflictTitle'),
        message: t('omp.pluginConflictBody', { target: installConflictText(result) }),
        type: 'warning',
      })
      if (!overwrite) return
      result = await runInstallStep(value, scope, true)
    }
    if (result.ok) {
      // 先报安装结果再进安检：否则扫描失败的 toast 会盖住一切，
      // 用户分不清「装失败了」还是「装好了但安检没过」
      toast(t('omp.pluginInstallDone'), { type: 'success' })
      installVisible.value = false
      installTarget.value = ''
      installForce.value = false
      await refreshAll()
      // 严格策略：新装即扫（含此前未经安检的存量插件，一次 omp 扫描会话一个插件）。
      // 扫描放后台静默跑：装完就放开界面，进度挂在 tab 栏，隔离/失败仍会通知。
      void scanAllPending(true).catch((error: unknown) => {
        toast(messageOf(error), { type: 'error' })
      })
    } else {
      failCommand(t('omp.pluginInstall'), result)
    }
  } catch (error) {
    toast(messageOf(error), { type: 'error' })
  } finally {
    busy.value = ''
  }
}

/** 冲突报文里抠出已安装的运行时包名，弹窗里指名道姓比贴整段错误友好 */
function installConflictText(result: PluginCommandResult): string {
  const text = `${result.output}\n${result.error}`
  const hit = /Runtime package name "(.+?)" conflicts with installed package "(.+?)"/.exec(text)
  return hit ? hit[2] : ''
}

function installFromMarket(entry: MarketplacePluginEntry): void {
  void performInstall(entry.id, marketInstallScope.value)
}

/** 推荐插件安装：与市场安装同一条链路（进度 / 冲突 / 装后自动安检）。
 *  固定 user 作用域：推荐的是跨项目能力（安全防护），project 装了换项目就没了 */
function installRecommendedPlugin(target: string): void {
  void performInstall(target, 'user')
}

/**
 * 市场条目的来源类型徽标（omp 目录清单的 `source` 字段）。
 * 只展示omp 官方文档点名的几类；空值/未识别的一律不显示，避免把 Rust 的
 * 兜底空串渲染成一个莫名其妙的徽标。
 */
function marketSourceLabel(entry: MarketplacePluginEntry): string {
  switch (entry.sourceKind) {
    case 'path':
      return t('omp.pluginMarketSourceKindPath')
    case 'github':
      return t('omp.pluginMarketSourceKindGithub')
    case 'url':
      return t('omp.pluginMarketSourceKindUrl')
    case 'git-subdir':
      return t('omp.pluginMarketSourceKindGitSubdir')
    default:
      return ''
  }
}

/**
 * npm 市场（pi 包生态）状态。
 *
 * 与目录市场（omp marketplace）共用 tab 内二级切换：两者数据源不同、安装目标
 * 形态不同（`name@marketplace` vs `npm:name`），但都是「浏览 → 装」。
 */
type NpmSourceKey = 'omp' | 'npm'
const npmSource = ref<NpmSourceKey>('omp')
const npmPackages = ref<NpmPackageEntry[]>([])
const npmType = ref<NpmPackageType | ''>('')
const npmLoading = ref(false)
/** 「加载更多」进行中：与首屏 loading 分开，避免整块列表进入骨架态 */
const npmLoadingMore = ref(false)
/** 还有没有下一页：拿满一页（250）才算可能有，空页 / 不满一页即到底 */
const npmHasMore = ref(false)
const npmError = ref('')
/** npm 搜索防抖 timer：搜索框每敲一个字就打一次 registry 会把连接打满 */
let npmSearchTimer: number | null = null
const NPM_SEARCH_DEBOUNCE_MS = 300
/** 单页条数：npm search 的 size 上限 */
const NPM_PAGE_SIZE = 250

const npmTypeOptions = computed(() => [
  { label: t('omp.pluginNpmTypeAll'), value: '' },
  { label: t('omp.pluginNpmTypeExtension'), value: 'extension' },
  { label: t('omp.pluginNpmTypeSkill'), value: 'skill' },
  { label: t('omp.pluginNpmTypePrompt'), value: 'prompt' },
  { label: t('omp.pluginNpmTypeTheme'), value: 'theme' },
])

const npmSortOptions = computed(() => [
  { label: t('omp.pluginNpmSortRelevance'), value: 'relevance' },
  { label: t('omp.pluginNpmSortDownloads'), value: 'downloads' },
  { label: t('omp.pluginNpmSortRecent'), value: 'recent' },
])

/** npm 视图的可见条目：registry 已按关键字返回（npm 总量上万条，本地过滤
 *  会漏掉后面的命中，所以关键字必须送到服务端）；这里只对当前已加载页做
 *  即时收窄 + 重排，输入中途少一次网络往返 */
const npmSort = ref<NpmSortKey>('relevance')

const visibleNpmPackages = computed(() => {
  const query = marketKeyword.value.trim().toLowerCase()
  const matched = query
    ? npmPackages.value.filter(
        (entry) =>
          entry.name.toLowerCase().includes(query) ||
          entry.description.toLowerCase().includes(query) ||
          entry.author.toLowerCase().includes(query),
      )
    : npmPackages.value
  return sortNpmPackages(matched, npmSort.value)
})

/* ---------- 虚拟滚动窗口 ---------- */

/** 单行高度（px）：标题行 + 两行描述 + meta 行的实测高度。
 *  描述只有一行（或无描述）时行高不变——固定行高是滚动条稳定的前提，
 *  少的那一行用空白补，不引入动态测量（那会让滚动位置随内容跳动）。 */
const NPM_ROW_HEIGHT = 92
/** 视口外多渲染的行数：滚动快速时挡住「刚渲染出来还是空白」的一帧 */
const NPM_OVERSCAN = 6
const npmScrollTop = ref(0)
const npmViewportHeight = ref(600)

/** 当前应渲染的行区间：[start, end) */
const npmWindow = computed(() => {
  const first = Math.max(0, Math.floor(npmScrollTop.value / NPM_ROW_HEIGHT) - NPM_OVERSCAN)
  const count = Math.ceil(npmViewportHeight.value / NPM_ROW_HEIGHT) + NPM_OVERSCAN * 2
  const end = Math.min(visibleNpmPackages.value.length, first + count)
  return { start: first, end }
})

/** 窗口内条目 + 它们的绝对偏移（模板用 translateY 定位） */
const npmVisibleWindow = computed(() => {
  const { start, end } = npmWindow.value
  return visibleNpmPackages.value.slice(start, end).map((entry, index) => ({
    entry,
    offset: (start + index) * NPM_ROW_HEIGHT,
  }))
})

/** 列表总高度（滚动容器的占位内容高度，让滚动条反映真实条数） */
const npmTotalHeight = computed(() => visibleNpmPackages.value.length * NPM_ROW_HEIGHT)

/** 滚动位置：只记 scrollTop，窗口由 computed 推。用 rAF 合并连续滚动事件，
 *  避免每帧多次重算窗口。 */
let npmScrollRaf = 0
function onNpmScroll(event: Event): void {
  const top = (event.target as HTMLElement).scrollTop
  if (npmScrollRaf) return
  npmScrollRaf = requestAnimationFrame(() => {
    npmScrollRaf = 0
    npmScrollTop.value = top
  })
}

/** 列表挂载后量一次视口高度：容器高度由 flex 布局决定，拿不到固定值 */
const npmScrollerRef = ref<HTMLElement | null>(null)
function measureNpmViewport(): void {
  npmViewportHeight.value = npmScrollerRef.value?.clientHeight || 600
}

/* ---------- 描述翻译（中文优先，英文原文进 title） ---------- */

/** 译文缓存：`name@version` → 中文描述 */
const npmTranslations = ref<Record<string, string>>({})
const npmTranslating = ref(false)
/** 翻译按钮的失败原因；空串 = 正常 */
const npmTranslateError = ref('')

/** 展示描述：有译文用中文（英文原文进 title 可对照），否则英文原文 */
function npmDescriptionOf(entry: NpmPackageEntry): { text: string; tip: string } {
  const zh = npmTranslations.value[npmTranslationKey(entry.name, entry.version)]
  if (zh) return { text: zh, tip: entry.description }
  return { text: entry.description, tip: '' }
}

function npmTranslationKey(name: string, version: string): string {
  return `${name}@${version}`
}

/** 打开 npm 市场时把已有译文捞回来（缓存命中不烧额度） */
async function loadNpmTranslations(): Promise<void> {
  if (npmPackages.value.length === 0) return
  const keys = npmPackages.value.map((entry) => npmTranslationKey(entry.name, entry.version))
  try {
    npmTranslations.value = { ...npmTranslations.value, ...(await getNpmTranslations(keys)) }
  } catch {
    // 缓存读不到不阻塞浏览：描述退回英文原文
  }
}

/** 「翻译全部」：把当前可见条目里没有译文的送进去翻译 */
async function translateVisibleNpm(): Promise<void> {
  if (npmTranslating.value) return
  const pending = visibleNpmPackages.value
    .filter((entry) => entry.description && !npmTranslations.value[npmTranslationKey(entry.name, entry.version)])
    .map((entry) => ({ name: entry.name, version: entry.version, description: entry.description }))
  if (pending.length === 0) {
    toast(t('omp.pluginNpmTranslateNone'), { type: 'success' })
    return
  }
  npmTranslating.value = true
  npmTranslateError.value = ''
  try {
    const entries = await translateNpmDescriptions(pending)
    const merged = { ...npmTranslations.value }
    for (const item of entries) merged[item.key] = item.description
    npmTranslations.value = merged
    toast(t('omp.pluginNpmTranslateDone', { n: entries.length }), { type: 'success' })
  } catch (error) {
    npmTranslateError.value = messageOf(error)
    toast(t('omp.pluginNpmTranslateFailed', { reason: messageOf(error) }), { type: 'error' })
  } finally {
    npmTranslating.value = false
  }
}

/** npm 详情弹窗的选中包名 */
const npmDetailTarget = ref('')
const npmDetailVisible = ref(false)
const npmDetail = ref<NpmPackageDetail | null>(null)
const npmDetailLoading = ref(false)
const npmDetailError = ref('')

/** 月下载量的人性化形态（12.3K / 3.1M）；0 显示空，别把「没有数据」画成 0 */
function formatNpmDownloads(monthly: number): string {
  if (monthly >= 1_000_000) return `${(monthly / 1_000_000).toFixed(1)}M`
  if (monthly >= 1_000) return `${(monthly / 1_000).toFixed(1)}K`
  return monthly > 0 ? String(monthly) : ''
}

/** 资源类型徽标；无 manifest 的包不显示，避免一个空徽标让人以为筛选坏了 */
function npmTypeLabels(types: NpmPackageType[]): string[] {
  return types.map((type) => {
    switch (type) {
      case 'extension':
        return t('omp.pluginNpmTypeExtension')
      case 'skill':
        return t('omp.pluginNpmTypeSkill')
      case 'prompt':
        return t('omp.pluginNpmTypePrompt')
      default:
        return t('omp.pluginNpmTypeTheme')
    }
  })
}

function stopNpmSearchTimer(): void {
  if (npmSearchTimer !== null) {
    window.clearTimeout(npmSearchTimer)
    npmSearchTimer = null
  }
}

/** 切换市场来源：omp ↔ npm。切回 omp 时把防抖 timer 停掉，别在后台打 registry */
function switchNpmSource(next: NpmSourceKey): void {
  if (npmSource.value === next) return
  npmSource.value = next
  stopNpmSearchTimer()
  if (next === 'npm') {
    // 视口高度要在 DOM 更新后量：切过来的那一刻容器还没渲染
    void loadNpmPackages().then(measureNpmViewport)
  }
}

/**
 * 拉 npm 市场清单（首页）。
 *
 * 关键字走 registry 搜索（本地过滤没有意义——npm 侧没有「已配置市场」这种
 * 预先收窄的集合，上万条结果里本地过滤只会漏掉后面的命中）；
 * 类型筛选传下去，由服务层逐包补 manifest。
 */
async function loadNpmPackages(): Promise<void> {
  npmLoading.value = true
  npmError.value = ''
  try {
    const next = await searchNpmPackages(marketKeyword.value.trim(), { type: npmType.value, limit: NPM_PAGE_SIZE })
    const installed = snapshot.value.npm.map((entry) => entry.name)
    npmPackages.value = markInstalledNpmPackages(next, installed)
    // 拿满一页才可能有下一页；npm 的总数是上万条，永远轮不到「不满一页即到底」
    npmHasMore.value = next.length >= NPM_PAGE_SIZE
    await loadNpmTranslations()
  } catch (error) {
    npmPackages.value = []
    npmHasMore.value = false
    npmError.value = messageOf(error)
  } finally {
    npmLoading.value = false
  }
}

/** 「加载更多」：按 npm search 的 from 偏移续拉一页，追加到现有列表尾部 */
async function loadMoreNpmPackages(): Promise<void> {
  if (npmLoadingMore.value || !npmHasMore.value) return
  npmLoadingMore.value = true
  try {
    const next = await searchNpmPackages(marketKeyword.value.trim(), {
      type: npmType.value,
      limit: NPM_PAGE_SIZE,
      from: npmPackages.value.length,
    })
    const installed = snapshot.value.npm.map((entry) => entry.name)
    npmPackages.value = [...npmPackages.value, ...markInstalledNpmPackages(next, installed)]
    npmHasMore.value = next.length >= NPM_PAGE_SIZE
    await loadNpmTranslations()
  } catch (error) {
    // 续拉失败不清空已有列表：用户手里那 250 条还能用，错误挂在加载按钮上
    toast(messageOf(error), { type: 'error' })
  } finally {
    npmLoadingMore.value = false
  }
}

/** 搜索框输入：防抖后重拉（含已安装标记刷新） */
function scheduleNpmSearch(): void {
  stopNpmSearchTimer()
  npmSearchTimer = window.setTimeout(() => {
    npmSearchTimer = null
    void loadNpmPackages()
  }, NPM_SEARCH_DEBOUNCE_MS)
}

/** 打开 npm 包详情：manifest、依赖、体积、许可证一次给全 */
async function openNpmDetail(name: string): Promise<void> {
  npmDetailTarget.value = name
  npmDetailVisible.value = true
  npmDetailLoading.value = true
  npmDetailError.value = ''
  npmDetail.value = null
  try {
    npmDetail.value = await npmPackageDetail(name)
  } catch (error) {
    npmDetailError.value = messageOf(error)
  } finally {
    npmDetailLoading.value = false
  }
}

/**
 * npm 包安装：固定 `npm:<name>` 目标。
 *
 * 不显示作用域选择——`omp plugin install` 对 npm 目标忽略 scope（实测会打
 * 警告并忽略），给了就是假控件。
 */
function installNpmPackage(entry: NpmPackageEntry): void {
  void performInstall(`npm:${entry.name}`, 'user')
}

/** 相似插件提醒：不中断已装插件强行安装 */
async function proceedInstallDespiteSimilar(): Promise<void> {
  const pending = similarInstall.value
  similarInstall.value = null
  if (!pending) return
  await performInstall(pending.target, pending.scope, false, true)
}

/** 相似插件提醒：先禁用撞车的旧插件，再安装新的 */
async function replaceSimilarAndInstall(): Promise<void> {
  const pending = similarInstall.value
  similarInstall.value = null
  if (!pending) return
  busy.value = t('omp.pluginDisabling')
  try {
    for (const match of pending.matches) {
      await setPluginEnabled(match.name, false).catch(() => undefined)
    }
  } finally {
    busy.value = ''
  }
  await performInstall(pending.target, pending.scope, false, true)
}

/** 市场条目主页链接：远程数据，仅放行 http(s) 且统一走系统浏览器 */
function openHomepage(url: string): void {
  const value = url.trim()
  if (!/^https?:\/\//i.test(value)) return
  void openExternalUrl(value).catch(() => undefined)
}

async function removePluginEntry(name: string, scope?: PluginScope): Promise<void> {
  const managed = snapshot.value.npm.some((entry) => entry.name === name && entry.managedBy === 'ompDesktop')
  const confirmed = await confirmDialog({
    title: t('omp.pluginUninstallTitle'),
    message: managed ? t('omp.pluginManagedUninstallConfirm', { name }) : t('omp.pluginUninstallConfirm', { name }),
    type: 'warning',
  })
  if (!confirmed) return
  busy.value = t('omp.pluginUninstalling')
  try {
    const result = await runOpStep(t('omp.pluginUninstallProgressTitle'), name, () =>
      uninstallPlugin(name, scope),
    )
    if (result.ok) {
      toast(t('omp.pluginUninstallDone'), { type: 'success' })
      await refreshAll()
    } else {
      failCommand(t('omp.pluginUninstall'), result)
    }
  } catch (error) {
    toast(messageOf(error), { type: 'error' })
  } finally {
    busy.value = ''
  }
}

async function togglePlugin(name: string, enabled: boolean, scope?: PluginScope): Promise<void> {
  // 启用前的安检门：隔离中的拒绝、未扫描的先扫（严格策略）
  if (enabled && !(await guardEnable(name))) return
  busy.value = enabled ? t('omp.pluginEnabling') : t('omp.pluginDisabling')
  try {
    const result = await setPluginEnabled(name, enabled, scope)
    if (result.ok) {
      toast(enabled ? t('omp.pluginEnabled') : t('omp.pluginDisabled'), { type: 'success' })
      await refreshAll()
    } else {
      failCommand(enabled ? t('omp.pluginEnableAction') : t('omp.pluginDisableAction'), result)
    }
  } catch (error) {
    toast(messageOf(error), { type: 'error' })
  } finally {
    busy.value = ''
  }
}

/** npm 插件的待更新结论（没有则为 undefined）：只有真有新版本才显示升级入口 */
function npmUpdateOf(name: string) {
  const entry = snapshot.value.npm.find((item) => item.name === name)
  if (!entry || entry.isLinked || entry.managedBy === 'ompDesktop') return undefined
  return updates.outdated.value.find((item) => item.source === 'npm' && item.id === name)
}

/** 市场插件的待更新结论（没有则为 undefined） */
function marketUpdateOf(id: string) {
  return updates.outdated.value.find((item) => item.source === 'market' && item.id === id)
}

/** 是否还有待更新的插件：「升级全部」按钮在没有可升项时不该可点 */
const hasAnyUpdate = computed(() => updates.outdated.value.some((item) => item.source === 'market' || snapshot.value.npm.some((entry) => entry.name === item.id && !entry.isLinked && entry.managedBy !== 'ompDesktop')))

async function upgradePlugin(name?: string, scope?: PluginScope): Promise<void> {
  if (name) {
    const entry = snapshot.value.npm.find((item) => item.name === name)
    if (entry?.isLinked || entry?.managedBy === 'ompDesktop') return
  }
  busy.value = t('omp.pluginUpgrading')
  try {
    const result = await runOpStep(t('omp.pluginUpgradeProgressTitle'), name || t('common.all'), () =>
      upgradePlugins(name, scope),
    )
    if (result.ok) {
      toast(t('omp.pluginUpgradeDone'), { type: 'success' })
      await refreshAll()
      // 扫描放后台静默跑：升级完就放开界面，进度挂在 tab 栏，隔离/失败仍会通知
      void scanAllPending(true).catch((error: unknown) => {
        toast(messageOf(error), { type: 'error' })
      })
    } else {
      failCommand(t('omp.pluginUpgrade'), result)
    }
  } catch (error) {
    toast(messageOf(error), { type: 'error' })
  } finally {
    busy.value = ''
  }
}

/**
 * 升级全部待更新插件：与左下角卡片的「更新」共用 `usePluginUpdates.upgradeAll()`
 * 同一条路径（命令分派、升级后重查、后台重扫都在那里），这里只负责进度弹窗
 * 与结果反馈——两处各写一遍升级循环会让口径漂移。
 */
async function upgradeAllPlugins(): Promise<void> {
  if (!hasAnyUpdate.value) return
  busy.value = t('omp.pluginUpgrading')
  try {
    const { failed, reason } = await runOpStep(
      t('omp.pluginUpgradeProgressTitle'),
      t('omp.pluginUpgradeBatchCount', { count: updates.outdated.value.length }),
      () => updates.upgradeAll(settings.resolvedModel),
    )
    if (failed.length > 0) {
      toast(t('omp.pluginUpgradeFailedSome', { names: failed.join('、'), reason: reason ? `（原因：${reason}）` : '' }), { type: 'error' })
    } else {
      toast(t('omp.pluginUpgradeDone'), { type: 'success' })
    }
    await refreshAll()
  } catch (error) {
    toast(messageOf(error), { type: 'error' })
  } finally {
    busy.value = ''
  }
}

async function submitMarketAdd(): Promise<void> {
  // busy 防重入：对话框 Enter 可重复触发
  if (busy.value) return
  const source = marketSourceInput.value.trim()
  if (!source) {
    toast(t('omp.pluginRequired'), { type: 'warning' })
    return
  }
  busy.value = t('omp.pluginMarketAdding')
  try {
    const result = await runOpStep(t('omp.pluginMarketProgressAdding'), source, () =>
      addPluginMarketplace(source),
    )
    if (result.ok) {
      toast(t('omp.pluginMarketAdded'), { type: 'success' })
      marketAddVisible.value = false
      marketSourceInput.value = ''
      await refreshAll()
    } else {
      failCommand(t('omp.pluginAddMarket'), result)
    }
  } catch (error) {
    toast(messageOf(error), { type: 'error' })
  } finally {
    busy.value = ''
  }
}

async function removeMarket(name: string): Promise<void> {
  const confirmed = await confirmDialog({
    title: t('omp.pluginRemoveMarketTitle'),
    message: t('omp.pluginRemoveMarketConfirm', { name }),
    type: 'warning',
  })
  if (!confirmed) return
  busy.value = t('omp.pluginMarketRemoving')
  try {
    const result = await runOpStep(t('omp.pluginMarketProgressRemove'), name, () =>
      removePluginMarketplace(name),
    )
    if (result.ok) {
      toast(t('omp.pluginMarketRemoved'), { type: 'success' })
      if (activeMarket.value === name) activeMarket.value = ''
      await refreshAll()
    } else {
      failCommand(t('omp.pluginRemoveMarket'), result)
    }
  } catch (error) {
    toast(messageOf(error), { type: 'error' })
  } finally {
    busy.value = ''
  }
}

/** name 为空表示全部市场刷新 */
async function refreshMarket(name?: string): Promise<void> {
  busy.value = t('omp.pluginMarketUpdating')
  try {
    const result = await runOpStep(t('omp.pluginMarketProgressRefresh'), name || t('common.all'), () =>
      updatePluginMarketplace(name),
    )
    if (result.ok) {
      toast(t('omp.pluginMarketUpdated'), { type: 'success' })
      await refreshAll()
    } else {
      failCommand(t('omp.pluginUpdateMarket'), result)
    }
  } catch (error) {
    toast(messageOf(error), { type: 'error' })
  } finally {
    busy.value = ''
  }
}

function toggleMarketDisabled(name: string, disabled: boolean): void {
  setMarketDisabled(name, disabled)
  disabledMarkets.value = disabledMarketNames()
  if (activeMarket.value === name) activeMarket.value = ''
  // 「禁用仅在本界面隐藏」要对当前浏览立即生效：不重拉的话，刚禁用市场的条目
  // 还留在页面上，直到下一次 refreshAll 才消失。
  void loadMarketPlugins()
  toast(disabled ? t('omp.pluginMarketDisabledToast', { name }) : t('omp.pluginMarketEnabledToast', { name }), {
    type: 'success',
  })
}

async function runDoctor(fix = false): Promise<void> {
  busy.value = t('omp.pluginDoctorRunning')
  try {
    doctorChecks.value = await pluginDoctor(fix)
    doctorVisible.value = true
  } catch (error) {
    toast(messageOf(error), { type: 'error' })
  } finally {
    busy.value = ''
  }
}

/* ---------- 技能安全扫描（严格策略） ---------- */

function securityStatusOf(pluginId: string): PluginSecurityStatus | undefined {
  return security.value.installed.find((item) => item.pluginId === pluginId)
}

/** 已装行的安检徽标；无技能的插件不挂徽标 */
function securityBadgeOf(pluginId: string): { text: string; cls: string } | null {
  const status = securityStatusOf(pluginId)
  if (!status || status.skillCount === 0) return null
  switch (status.status) {
    case 'clean':
      return { text: t('omp.securityBadgeClean'), cls: 'ok' }
    case 'warn':
      return { text: t('omp.securityBadgeWarn'), cls: 'warn' }
    case 'risky':
      return { text: t('omp.securityBadgeRisky'), cls: 'danger' }
    case 'error':
      return { text: t('omp.securityBadgeError'), cls: 'warn' }
    default:
      return { text: status.stale ? t('omp.securityBadgeStale') : t('omp.securityBadgeUnscanned'), cls: 'ghost' }
  }
}

/**
 * 黑名单行徽标：fail-closed 占位条目（扫描未完成就被临时隔离）与真正判出风险的
 * 条目分开标识。混用「已隔离」会让用户把「安检没跑完」读成「插件装失败/有毒」。
 */
function blacklistBadgeOf(entry: SkillBlacklistEntry): { text: string; cls: string } {
  return entry.reason.startsWith('扫描未完成')
    ? { text: t('omp.securityBadgeScanIncomplete'), cls: 'warn' }
    : { text: t('omp.securityBadgeRisky'), cls: 'danger' }
}

/**
 * 扫描单个插件；按结果分路反馈（隔离→右上角通知，其余→toast）。
 *
 * `background = true`（安装/升级后的自动扫描）：后台静默——不展开进度、
 * 成功不 toast（失败/隔离仍要反馈，那是用户必须知道的事）。
 */
async function runScan(
  pluginId: string,
  name = pluginId,
  background = false,
): Promise<SkillScanOutcome | null> {
  // 单独扫描（含启用前的重扫门禁）自带进度：没有已登记的批次就开一个单行区块
  const ownsProgress = !scanProgress.value.running
  if (ownsProgress) {
    beginScanProgress([{ pluginId, name, state: 'pending', error: '' }], !background)
  }
  updateScanRow(pluginId, { state: 'running', error: '' })
  // 在飞标记放在 try 之外登记、finally 里摘：runScanAllPending 逐条串行调用，
  // 同一插件不会重入；真正要防的是用户在 scanOne 连点同一行。
  scanningIds.value = new Set([...scanningIds.value, pluginId])
  try {
    // 扫描会话用设置里的当前默认模型：omp 全局默认模型额度耗尽时，
    // 不传 --model 会让整批扫描全灭并 fail-closed 隔离全部技能。
    const outcome = await scanPluginSkills(pluginId, settings.resolvedModel)
    await refreshSecurity()
    updateScanRow(pluginId, scanRowStateOf(outcome))
    if (outcome.status === 'error' || outcome.error) {
      toast(t('omp.securityScanFailed', { error: outcome.error }), { type: 'error' })
      return outcome
    }
    if (outcome.quarantined.length > 0) {
      // 隔离是必须打扰用户的事：后台扫描也要右上角通知
      notify({
        title: t('omp.securityQuarantinedTitle'),
        message: t('omp.securityQuarantinedBody', { skills: outcome.quarantined.join('、') }),
        type: 'warning',
      })
    } else if (background) {
      // 后台静默：成功/低风险不打 toast，结果落在安全 tab 的徽标上
    } else if (outcome.status === 'warn') {
      const warned = outcome.skills.filter((item) => item.verdict === 'warn').length
      toast(t('omp.securityWarnDone', { n: warned }), { type: 'warning' })
    } else {
      toast(t('omp.securityScanDone', { n: outcome.skills.length }), { type: 'success' })
    }
    return outcome
  } catch (error) {
    const message = messageOf(error)
    updateScanRow(pluginId, { state: 'failed', error: message })
    toast(message, { type: 'error' })
    return null
  } finally {
    const next = new Set(scanningIds.value)
    next.delete(pluginId)
    scanningIds.value = next
    if (ownsProgress) finishScanProgress()
  }
}

async function scanOne(item: PluginSecurityStatus): Promise<void> {
  // 已有扫描在跑时不静默返回：把进度区块展开，否则点击看起来毫无反应
  if (busy.value || scanAllRunning.value) {
    if (scanProgress.value.running) openScanProgress()
    return
  }
  // 同一插件的在飞扫描也要挡：扫描不再占 busy（全局写锁），按钮的 disabled 若仍
  // 只看 busy，连点会对同一插件并发发两条 scanPluginSkills，两条还会互相覆盖
  // 同一进度行（runScan 的 ownsProgress 在第二批到来时已是假）。
  if (scanningIds.value.has(item.pluginId)) {
    if (scanProgress.value.running) openScanProgress()
    return
  }
  // 扫描不占用 busy（那是写操作的全局锁）：后台静默跑，期间界面照常可用，
  // 进度由安全 tab 的行状态与进度区块展示。
  await runScan(item.pluginId, item.name)
}

/**
 * 扫描全部未过检的插件。
 *
 * `background = true`（安装/升级后的自动扫描）：不占 busy、不弹进度、成功
 * 不 toast——后台静默跑完，结果落在安全 tab 的徽标上。手动点「扫描全部」
 * 时展开进度区块，结束给一条汇总 toast。
 */
async function runScanAllPending(background = false): Promise<void> {
  const pending = security.value.installed.filter(
    (item) => item.skillCount > 0 && (item.status === 'unscanned' || item.status === 'error' || item.stale),
  )
  let completed = 0
  let failed = 0
  scanAllRunning.value = true
  const ownsProgress = pending.length > 0 && !scanProgress.value.running
  if (ownsProgress) {
    beginScanProgress(
      pending.map((item) => ({ pluginId: item.pluginId, name: item.name, state: 'pending', error: '' })),
      !background,
    )
  }
  try {
    for (const item of pending) {
      const outcome = await runScan(item.pluginId, item.name, background)
      if (outcome && !outcome.error && outcome.status !== 'error') completed += 1
      else failed += 1
    }
  } finally {
    scanAllRunning.value = false
    if (ownsProgress) finishScanProgress()
  }
  // runScan 已逐条反馈错误；有任一失败时不能再报“全部完成”。
  if (!background && pending.length > 0 && failed === 0) {
    toast(t('omp.securityScanAllDone', { n: completed }), { type: 'success' })
  }
}

async function scanAllPending(background = false): Promise<void> {
  if (scanAllPromise) return await scanAllPromise
  const promise = runScanAllPending(background)
  scanAllPromise = promise
  try {
    await promise
  } finally {
    if (scanAllPromise === promise) scanAllPromise = null
  }
}

/** 启用前的安检门：状态缺失 / 风险 / error / stale 一律先拒绝，只有新鲜 clean/warn 才放行。 */
async function guardEnable(pluginId: string): Promise<boolean> {
  const status = securityStatusOf(pluginId)
  if (!status) {
    notify({
      title: t('omp.securityStateMissingTitle'),
      message: t('omp.securityStateMissingBody', { name: pluginId }),
      type: 'warning',
    })
    return false
  }
  if (status.skillCount === 0) return true
  if (status.quarantinedSkills.length > 0 || status.status === 'risky') {
    notify({
      title: t('omp.securityBlockedTitle'),
      message: t('omp.securityBlockedBody', { skills: status.quarantinedSkills.join('、') }),
      type: 'warning',
    })
    return false
  }
  if (!status.stale && (status.status === 'clean' || status.status === 'warn')) return true

  const rescanRequired = status.stale || status.status === 'error'
  const confirmed = await confirmDialog({
    title: rescanRequired ? t('omp.securityRescanTitle') : t('omp.securityNeedScanTitle'),
    message: rescanRequired
      ? t('omp.securityRescanConfirm', { name: status.name })
      : t('omp.securityNeedScanConfirm', { name: status.name }),
    type: 'warning',
  })
  if (!confirmed) return false
  const outcome = await runScan(pluginId, status.name)
  if (!outcome || outcome.error || outcome.status === 'error' || outcome.quarantined.length > 0) return false
  // refreshSecurity 失败时旧状态仍是 stale/error；状态没能确认新鲜就不能启用。
  const refreshed = securityStatusOf(pluginId)
  if (!refreshed || refreshed.stale || refreshed.status === 'error') return false
  return refreshed.status === 'clean' || refreshed.status === 'warn'
}

/** 黑名单详情：从扫描记录回看该技能的 findings */
function verdictOf(entry: SkillBlacklistEntry): SkillSecurityVerdict | undefined {
  return securityRecordMap.value
    .get(`${entry.pluginId}@${entry.version}`)
    ?.skills.find((skill) => skill.name === entry.skill)
}

function openSecurityFindings(item: PluginSecurityStatus): void {
  const record = securityRecordMap.value.get(`${item.pluginId}@${item.version}`)
  findingsTitle.value = `${item.name}@${item.version}`
  findingsVerdicts.value = record?.skills ?? []
  findingsVisible.value = true
}

async function releaseSkillEntry(entry: SkillBlacklistEntry): Promise<void> {
  const confirmed = await confirmDialog({
    title: t('omp.securityReleaseTitle'),
    message: t('omp.securityReleaseConfirm', { skill: entry.skill, reason: entry.reason }),
    type: 'warning',
  })
  if (!confirmed) return
  busy.value = t('omp.securityReleasing')
  try {
    await releaseBlacklistedSkill(entry.skill)
    toast(t('omp.securityReleased', { skill: entry.skill }), { type: 'success' })
    await refreshSecurity()
  } catch (error) {
    toast(messageOf(error), { type: 'error' })
  } finally {
    busy.value = ''
  }
}

async function openRepair(entry: SkillBlacklistEntry): Promise<void> {
  try {
    repairSkill.value = entry.skill
    repairText.value = await skillRepairPrompt(entry.skill)
    repairVisible.value = true
  } catch (error) {
    toast(messageOf(error), { type: 'error' })
  }
}

/** AI 就地修复：备份 → omp 修复会话 → 结果对话框（改动说明 + 文件 diff + 回退） */
async function runAiRepair(entry: SkillBlacklistEntry): Promise<void> {
  if (busy.value) return
  busy.value = t('omp.securityRepairRunning')
  opProgress.value = {
    running: true,
    title: t('omp.securityRepairProgressTitle'),
    target: entry.skill,
    startedAt: Date.now(),
  }
  startOpTicker()
  try {
    const result = await runSkillRepair(entry.skill, settings.resolvedModel)
    aiRepairResult.value = {
      visible: true,
      skill: result.skill,
      pluginId: entry.pluginId,
      output: result.output,
      changedFiles: result.changedFiles,
      findingFiles: result.findingFiles,
      backupPath: result.backupPath,
      rolling: false,
    }
  } catch (error) {
    toast(messageOf(error), { type: 'error' })
  } finally {
    opProgress.value.running = false
    stopOpTicker()
    busy.value = ''
  }
}

/** 回退最近一次修复：备份拷回技能目录，然后自动重扫（内容已变化，旧记录失效） */
async function rollbackAiRepair(): Promise<void> {
  const result = aiRepairResult.value
  if (!result || result.rolling || busy.value) return
  const confirmed = await confirmDialog({
    title: t('omp.securityRepairRollback'),
    message: t('omp.securityRepairRollbackConfirm', { skill: result.skill }),
    type: 'warning',
  })
  if (!confirmed) return
  result.rolling = true
  busy.value = t('omp.securityRepairRolling')
  try {
    await rollbackSkillRepair(result.backupPath)
    toast(t('omp.securityRepairRollbackDone', { skill: result.skill }), { type: 'success' })
    result.visible = false
    await refreshSecurity()
    await runScan(result.pluginId, result.pluginId)
  } catch (error) {
    toast(messageOf(error), { type: 'error' })
  } finally {
    result.rolling = false
    busy.value = ''
  }
}

/** 修复后重扫：内容变了旧判定失效，直接对该插件跑一次扫描 */
async function rescanAfterAiRepair(): Promise<void> {
  const result = aiRepairResult.value
  if (!result || busy.value) return
  result.visible = false
  await runScan(result.pluginId, result.pluginId)
}

async function copyRepairText(): Promise<void> {
  try {
    await navigator.clipboard.writeText(repairText.value)
    toast(t('omp.securityCopied'), { type: 'success' })
  } catch {
    toast(t('omp.securityCopyFailed'), { type: 'error' })
  }
}

/** 恢复推荐市场源：把被删掉的内置源补回来（按 sourceUri 去重，幂等） */
async function restoreRecommendedSources(): Promise<void> {
  if (busy.value) return
  const { added, missing } = await addMissingRecommended(sources.value.map((item) => item.sourceUri))
  if (missing === 0) {
    toast(t('omp.pluginMarketRestoreNone'), { type: 'info' })
    return
  }
  toast(t('omp.pluginMarketRestoreDone', { n: added }), { type: added > 0 ? 'success' : 'error' })
  await refreshAll()
}

/* ---------- 技能推荐清单（catalog）管理 ---------- */

async function loadCatalogPatch(): Promise<void> {
  const generation = ++catalogLoadGeneration
  const revision = catalogRevision
  try {
    const loaded = cloneCatalogPatch(await getSkillCatalogPatch())
    // 拉取期间若已有本地 mutation，旧读取结果不能把它覆盖。
    if (generation !== catalogLoadGeneration || revision !== catalogRevision) return
    catalogPatch.value = loaded
    catalogPersisted = cloneCatalogPatch(loaded)
  } catch {
    // 拉不到就用空 patch（内置层照常可用）
  }
}

function rebuildCatalogFromPersisted(): void {
  const restored = cloneCatalogPatch(catalogPersisted)
  for (const mutation of pendingCatalogMutations) mutation.apply(restored)
  catalogPatch.value = restored
}

async function drainCatalogMutations(): Promise<void> {
  if (catalogDraining) return
  catalogDraining = true
  try {
    while (pendingCatalogMutations.length > 0) {
      const mutation = pendingCatalogMutations[0]!
      const next = cloneCatalogPatch(catalogPersisted)
      mutation.apply(next)
      try {
        await setSkillCatalogPatch(cloneCatalogPatch(next))
        catalogPersisted = next
        pendingCatalogMutations.shift()
        mutation.resolve(true)
      } catch (error) {
        pendingCatalogMutations.shift()
        // 只撤销失败 mutation；等待队列中的后续 mutation 会重放到最后成功快照上。
        rebuildCatalogFromPersisted()
        toast(`${t('omp.catalogSaveFailed')}: ${messageOf(error)}`, { type: 'error' })
        mutation.resolve(false)
      }
    }
  } finally {
    catalogDraining = false
  }
}

function persistCatalogMutation(apply: CatalogPatchMutation): Promise<boolean> {
  const next = cloneCatalogPatch(catalogPatch.value)
  try {
    apply(next)
  } catch (error) {
    toast(`${t('omp.catalogSaveFailed')}: ${messageOf(error)}`, { type: 'error' })
    return Promise.resolve(false)
  }
  catalogRevision += 1
  catalogPatch.value = next
  const completion = new Promise<boolean>((resolve) => {
    pendingCatalogMutations.push({ apply, resolve })
  })
  void drainCatalogMutations()
  return completion
}

async function toggleCatalogHidden(row: { entry: SkillCatalogEntry; hidden: boolean }): Promise<void> {
  const id = row.entry.id
  const willHide = !row.hidden
  const saved = await persistCatalogMutation((patch) => {
    const hidden = patch.hidden.filter((item) => item !== id)
    if (willHide) hidden.push(id)
    patch.hidden = hidden
  })
  if (!saved) return
  toast(
    willHide
      ? t('omp.catalogHiddenDone', { name: id })
      : t('omp.catalogRestoredDone', { name: id }),
    { type: 'success' },
  )
}

function openEditEntry(row?: { entry: SkillCatalogEntry; custom: boolean }): void {
  if (row) {
    editDraft.value = {
      id: row.entry.id,
      installTarget: row.entry.installTarget,
      skill: row.entry.skill ?? '',
      categories: [...row.entry.categories],
      summary: row.entry.summary,
      isCustom: row.custom,
    }
  } else {
    editDraft.value = { id: '', installTarget: '', skill: '', categories: [], summary: '', isCustom: true }
  }
  editVisible.value = true
}

/** 保存编辑：自定义条目直接改；内置条目写 modified 覆盖（不动内置常量） */
async function saveEditEntry(): Promise<void> {
  const draft = editDraft.value
  if (!draft) return
  const target = draft.installTarget.trim()
  if (!target) {
    toast(t('omp.pluginRequired'), { type: 'warning' })
    return
  }
  const categories = [...(draft.categories.length ? draft.categories : ['general'])]
  const summary = draft.summary.trim() || draft.id || target
  let apply: CatalogPatchMutation
  if (draft.isCustom) {
    const id =
      draft.id.trim() ||
      `custom/${target.replace(/^@/, '').replace(/[^a-z0-9._/-]+/gi, '-')}${draft.skill.trim() ? `/${draft.skill.trim()}` : ''}`
    const entry: SkillCatalogEntry = {
      id,
      installTarget: target,
      ...(draft.skill.trim() ? { skill: draft.skill.trim() } : {}),
      categories,
      summary,
    }
    apply = (patch) => {
      patch.custom = [...patch.custom.filter((item) => item.id !== id), entry]
    }
  } else {
    const id = draft.id
    apply = (patch) => {
      patch.modified[id] = { categories: [...categories], summary }
    }
  }
  const saved = await persistCatalogMutation(apply)
  if (!saved) return
  if (editDraft.value === draft) {
    editVisible.value = false
    editDraft.value = null
  }
  toast(t('omp.catalogSaved'), { type: 'success' })
}

async function removeCustomEntry(row: { entry: SkillCatalogEntry; custom: boolean }): Promise<void> {
  if (!row.custom) return
  const id = row.entry.id
  const confirmed = await confirmDialog({
    title: t('omp.catalogDeleteTitle'),
    message: t('omp.catalogDeleteConfirm', { name: id }),
    type: 'warning',
  })
  if (!confirmed) return
  const saved = await persistCatalogMutation((patch) => {
    patch.custom = patch.custom.filter((item) => item.id !== id)
    patch.hidden = patch.hidden.filter((item) => item !== id)
    delete patch.modified[id]
  })
  if (!saved) return
  toast(t('omp.catalogCustomRemoved', { name: id }), { type: 'success' })
}

/* ---------- 项目分析推荐 ---------- */

function openRecommend(): void {
  recommendVisible.value = true
  recommendTags.value = []
  recommendSources.value = []
  recommendMatches.value = []
  recommendChecked.value = []
  if (!recommendProject.value && projectOptions.value.length > 0) {
    recommendProject.value = projectOptions.value[0].value
  }
}

function toggleRecommendChecked(id: string): void {
  const index = recommendChecked.value.indexOf(id)
  if (index >= 0) recommendChecked.value = recommendChecked.value.filter((item) => item !== id)
  else recommendChecked.value = [...recommendChecked.value, id]
}

async function analyzeProject(): Promise<void> {
  const cwd = (recommendManualPath.value.trim() || recommendProject.value).trim()
  if (!cwd) {
    toast(t('omp.pluginRecommendNoProject'), { type: 'warning' })
    return
  }
  recommendAnalyzing.value = true
  try {
    const stack: ProjectStackSnapshot = await analyzeProjectStack(cwd)
    const tags = stackTagsOf(stack)
    recommendTags.value = tags
    recommendSources.value = stack.manifestFiles
    const matches = matchCatalog(mergedCatalog.value, tags)
    recommendMatches.value = matches
    // 默认勾选：栈命中且未安装的；general 条目让用户自己决定
    recommendChecked.value = matches
      .filter((match) => !match.general && !installedTargets.value.has(match.entry.installTarget))
      .map((match) => match.entry.id)
    if (matches.length === 0) {
      toast(t('omp.pluginRecommendEmpty'), { type: 'info' })
    }
  } catch (error) {
    toast(messageOf(error), { type: 'error' })
  } finally {
    recommendAnalyzing.value = false
  }
}

/** 安装勾选的推荐：按安装目标去重（多个技能条目可能同属一个插件） */
async function installRecommended(): Promise<void> {
  const targets = new Set<string>()
  for (const match of recommendMatches.value) {
    if (!recommendChecked.value.includes(match.entry.id)) continue
    if (installedTargets.value.has(match.entry.installTarget)) continue
    targets.add(match.entry.installTarget)
  }
  if (targets.size === 0) {
    toast(t('omp.pluginRecommendNoneChecked'), { type: 'warning' })
    return
  }
  recommendInstalling.value = true
  let installed = 0
  let failed = 0
  try {
    for (const target of targets) {
      try {
        const result = await installPlugin(target, 'user')
        if (result.ok) {
          installed += 1
        } else {
          failed += 1
        }
      } catch {
        failed += 1
      }
    }
  } finally {
    recommendInstalling.value = false
  }
  recommendVisible.value = false
  await refreshAll()
  const done = t('omp.pluginRecommendDone', { n: installed })
  if (failed > 0) {
    toast(`${done}（${failed} ${t('omp.pluginCommandFailed')}）`, { type: 'warning' })
  } else {
    toast(done, { type: installed > 0 ? 'success' : 'error' })
  }
  // 严格策略：新装即扫
  if (installed > 0) await scanAllPending()
}

function openInstall(): void {
  installTarget.value = ''
  installScope.value = 'user'
  installForce.value = false
  installVisible.value = true
}
</script>

<template>
  <div class="plugin-panel">
    <div class="plugin-head">
      <div class="plugin-head-main">
        <h3 class="plugin-title">{{ t('omp.settingsPlugins') }}</h3>
        <span class="plugin-count">{{ t('omp.pluginInstalledCount', { n: installedCount }) }}</span>
      </div>
      <div class="plugin-head-tools">
        <el-input
          v-if="view === 'installed'"
          v-model="keyword"
          :placeholder="t('omp.pluginSearchInstalled')"
          clearable
          size="small"
          class="plugin-search"
        />
        <el-input
          v-else
          v-model="marketKeyword"
          :placeholder="t('omp.pluginSearchMarket')"
          clearable
          size="small"
          class="plugin-search"
          @input="npmSource === 'npm' && scheduleNpmSearch()"
        />
        <MyButton variant="secondary" size="small" :loading="loading || rechecking" @click="refreshWithUpdates">
          {{ t('omp.pluginRefresh') }}
        </MyButton>
        <MyButton variant="secondary" size="small" :disabled="Boolean(busy)" @click="runDoctor(false)">
          {{ t('omp.pluginDoctor') }}
        </MyButton>
        <MyButton size="small" :disabled="Boolean(busy)" @click="openInstall">
          {{ t('omp.pluginCustomInstall') }}
        </MyButton>
      </div>
    </div>

    <div class="plugin-seg">
      <button type="button" class="plugin-seg-item" :class="{ active: view === 'installed' }" @click="view = 'installed'">
        {{ t('omp.pluginTabInstalled') }}
      </button>
      <button type="button" class="plugin-seg-item" :class="{ active: view === 'market' }" @click="view = 'market'">
        {{ t('omp.pluginTabMarket') }}
      </button>
      <button
        type="button"
        class="plugin-seg-item"
        :class="{ active: view === 'security' }"
        @click="view = 'security'"
      >
        {{ t('omp.pluginTabSecurity') }}
        <span v-if="security.blacklist.length > 0" class="plugin-seg-dot"></span>
      </button>
      <span v-if="busy" class="plugin-busy">{{ busy }}</span>
      <!-- 扫描进度的常驻入口：收起 = 后台静默（这一行小结），点开看逐条明细。
           失败数必须出现在这一行：后台模式逐条 toast 会一闪而过，收起态下
           唯一的可回看痕迹就是这里的计数（失败时给警告色）。 -->
      <button
        v-if="scanProgress.running || scanProgress.rows.length > 0"
        type="button"
        class="plugin-scan-progress"
        :class="{ running: scanProgress.running, failed: scanProgressFailed > 0 }"
        @click="scanProgressCollapsed ? openScanProgress() : collapseScanProgress()"
      >
        {{ t('omp.securityScanProgress', { done: scanProgressDone, total: scanProgress.rows.length }) }}
        <span v-if="scanProgressFailed > 0"> · {{ t('omp.securityScanFailedCount', { n: scanProgressFailed }) }}</span>
        {{ scanProgressCollapsed ? '▸' : '▾' }}
      </button>
    </div>

    <p v-if="loadError" class="plugin-error">{{ loadError }}</p>

    <!-- 已安装 -->
    <template v-if="view === 'installed'">
      <div v-if="installedCount === 0 && !loading" class="plugin-empty">
        <p class="plugin-empty-text">{{ t('omp.pluginEmptyInstalled') }}</p>
        <div class="plugin-empty-actions">
          <MyButton size="small" @click="view = 'market'">{{ t('omp.pluginTabMarket') }}</MyButton>
          <MyButton variant="secondary" size="small" @click="openInstall">{{ t('omp.pluginCustomInstall') }}</MyButton>
        </div>
      </div>

      <div v-else class="plugin-list" v-loading="loading">
        <div
          v-for="entry in filteredNpm"
          :key="`npm:${entry.name}`"
          class="plugin-row"
          :class="{ disabled: !entry.enabled }"
        >
          <div class="plugin-row-main">
            <div class="plugin-row-title">
              <span class="plugin-name">{{ entry.name }}</span>
              <span class="plugin-badge">{{ entry.version || '—' }}</span>
              <span class="plugin-badge ghost">{{ entry.managedBy === 'ompDesktop' ? t('omp.pluginSourceBuiltin') : t('omp.pluginSourceNpm') }}</span>
              <span v-if="entry.isLinked" class="plugin-badge ghost">{{ t('omp.pluginSourceLinked') }}</span>
              <!-- 有新版本才亮徽标并给升级按钮：没有更新的插件显示按钮是空操作 -->
              <span v-if="npmUpdateOf(entry.name)" class="plugin-badge ok">
                {{ t('omp.pluginBadgeLatest', { version: npmUpdateOf(entry.name)?.latest }) }}
              </span>
              <span
                v-if="securityBadgeOf(entry.name)"
                class="plugin-badge"
                :class="securityBadgeOf(entry.name)?.cls"
              >
                {{ securityBadgeOf(entry.name)?.text }}
              </span>
            </div>
            <p v-if="entry.description" class="plugin-desc">{{ entry.description }}</p>
            <p class="plugin-meta">
              <span v-if="entry.extensionCount || entry.skillCount">
                {{ t('omp.pluginCaps', { e: entry.extensionCount, s: entry.skillCount }) }}
              </span>
              <span v-if="entry.enabledFeatures.length">
                {{ t('omp.pluginFeatures', { list: entry.enabledFeatures.join(', ') }) }}
              </span>
              <span class="mono">{{ entry.path }}</span>
            </p>
          </div>
          <div class="plugin-row-actions">
            <el-switch
              :model-value="entry.enabled"
              size="small"
              :disabled="Boolean(busy)"
              @change="(value: string | number | boolean) => togglePlugin(entry.name, Boolean(value))"
            />
            <MyButton
              v-if="npmUpdateOf(entry.name)"
              size="small"
              :disabled="Boolean(busy)"
              @click="upgradePlugin(entry.name)"
            >
              {{ t('omp.pluginUpgrade') }}
            </MyButton>
            <MyButton size="small" variant="secondary" :disabled="Boolean(busy)" @click="openPluginDetail(npmDetailOf(entry))">
              {{ t('omp.pluginDetail') }}
            </MyButton>
            <MyButton
              size="small"
              variant="ghost-danger"
              :disabled="Boolean(busy)"
              @click="removePluginEntry(entry.name)"
            >
              {{ t('omp.pluginUninstall') }}
            </MyButton>
          </div>
        </div>

        <div
          v-for="entry in filteredMarketInstalled"
          :key="`mkt:${entry.id}`"
          class="plugin-row"
          :class="{ disabled: !entry.enabled }"
        >
          <div class="plugin-row-main">
            <div class="plugin-row-title">
              <span class="plugin-name">{{ entry.name }}</span>
              <span class="plugin-badge">{{ entry.version || '—' }}</span>
              <span class="plugin-badge ghost">{{ t('omp.pluginSourceMarket') }}</span>
              <span class="plugin-badge ghost">{{ entry.marketplace }}</span>
              <span class="plugin-badge ghost">{{ entry.scope }}</span>
              <span v-if="entry.shadowed" class="plugin-badge warn">{{ t('omp.pluginShadowed') }}</span>
              <!-- 有新版本才亮徽标并给升级按钮：没有更新的插件显示按钮是空操作 -->
              <span v-if="marketUpdateOf(entry.id)" class="plugin-badge ok">
                {{ t('omp.pluginBadgeLatest', { version: marketUpdateOf(entry.id)?.latest }) }}
              </span>
              <span
                v-if="securityBadgeOf(entry.id)"
                class="plugin-badge"
                :class="securityBadgeOf(entry.id)?.cls"
              >
                {{ securityBadgeOf(entry.id)?.text }}
              </span>
            </div>
            <p class="plugin-meta mono">{{ entry.id }}</p>
          </div>
          <div class="plugin-row-actions">
            <el-switch
              :model-value="entry.enabled"
              size="small"
              :disabled="Boolean(busy)"
              @change="(value: string | number | boolean) => togglePlugin(entry.id, Boolean(value), scopeOf(entry))"
            />
            <MyButton
              v-if="marketUpdateOf(entry.id)"
              size="small"
              :disabled="Boolean(busy)"
              @click="upgradePlugin(entry.id, scopeOf(entry))"
            >
              {{ t('omp.pluginUpgrade') }}
            </MyButton>
            <MyButton size="small" variant="secondary" :disabled="Boolean(busy)" @click="openPluginDetail(marketDetailOf(entry))">
              {{ t('omp.pluginDetail') }}
            </MyButton>
            <MyButton
              size="small"
              variant="ghost-danger"
              :disabled="Boolean(busy)"
              @click="removePluginEntry(entry.id, scopeOf(entry))"
            >
              {{ t('omp.pluginUninstall') }}
            </MyButton>
          </div>
        </div>
      </div>

      <div class="plugin-foot">
        <MyButton
          variant="secondary"
          size="small"
          :disabled="Boolean(busy) || !hasAnyUpdate"
          @click="upgradeAllPlugins"
        >
          {{ t('omp.pluginUpgradeAll') }}
        </MyButton>
        <span class="plugin-hint">{{ t('omp.pluginHint') }}</span>
      </div>
    </template>

    <!-- 插件市场 -->
    <template v-else-if="view === 'market'">
      <div class="market-bar">
        <!-- 来源切换：omp 目录市场（git 仓库源）与 npm 市场（pi 包生态）共用这个 tab。
             两类数据源与安装目标形态都不同，但都是「浏览 → 装」。 -->
        <div class="plugin-seg market-source-seg">
          <button
            type="button"
            class="plugin-seg-item"
            :class="{ active: npmSource === 'omp' }"
            @click="switchNpmSource('omp')"
          >
            {{ t('omp.pluginMarketSourceOmp') }}
          </button>
          <button
            type="button"
            class="plugin-seg-item"
            :class="{ active: npmSource === 'npm' }"
            @click="switchNpmSource('npm')"
          >
            {{ t('omp.pluginMarketSourceNpm') }}
          </button>
        </div>
        <span v-if="busy" class="plugin-busy">{{ busy }}</span>
      </div>

      <!-- omp 目录市场（原有） -->
      <template v-if="npmSource === 'omp'">
      <div class="market-bar">
        <MySelect v-model="activeMarket" :options="marketOptions" class="market-select" @update:model-value="loadMarketPlugins" />
        <MySelect v-model="marketCategory" :options="categoryOptions" class="market-category" />
        <MyButton variant="secondary" size="small" :disabled="Boolean(busy)" @click="sourcesVisible = true">
          {{ t('omp.pluginMarketSources') }}
        </MyButton>
        <MyButton variant="secondary" size="small" :disabled="Boolean(busy)" @click="marketAddVisible = true">
          {{ t('omp.pluginAddMarket') }}
        </MyButton>
        <MyButton variant="secondary" size="small" :disabled="Boolean(busy)" @click="restoreRecommendedSources">
          {{ t('omp.pluginMarketRestore') }}
        </MyButton>
        <MyButton size="small" :disabled="Boolean(busy)" @click="openRecommend">
          {{ t('omp.pluginRecommend') }}
        </MyButton>
        <MyButton variant="secondary" size="small" :disabled="Boolean(busy)" @click="catalogVisible = true">
          {{ t('omp.pluginManageCatalog') }}
        </MyButton>
      </div>

      <div v-if="sources.length === 0" class="plugin-empty">
        <p class="plugin-empty-text">{{ t('omp.pluginEmptyMarket') }}</p>
        <MyButton size="small" @click="marketAddVisible = true">{{ t('omp.pluginAddMarket') }}</MyButton>
      </div>

      <div v-else-if="filteredMarketPlugins.length === 0" class="plugin-empty">
        <p class="plugin-empty-text">{{ t('omp.pluginEmptySearch') }}</p>
      </div>

      <div v-else class="plugin-list" v-loading="loading">
        <div v-for="entry in filteredMarketPlugins" :key="entry.id" class="plugin-row">
          <div class="plugin-row-main">
            <div class="plugin-row-title">
              <span class="plugin-name">{{ entry.name }}</span>
              <span v-if="entry.version" class="plugin-badge">{{ entry.version }}</span>
              <span v-if="entry.category" class="plugin-badge ghost">{{ entry.category }}</span>
              <span class="plugin-badge ghost">{{ entry.marketplace }}</span>
              <!-- 来源类型：目录 URL 型来源不支持相对路径插件源（omp 官方约束），
                   装失败时这一行就是第一线索，别让用户对着泛泛的报错猜 -->
              <span v-if="marketSourceLabel(entry)" class="plugin-badge ghost" :title="t('omp.pluginMarketEntrySourceHint')">
                {{ marketSourceLabel(entry) }}
              </span>
            </div>
            <p v-if="entry.description" class="plugin-desc">{{ entry.description }}</p>
            <p class="plugin-meta">
              <span v-if="entry.author">{{ entry.author }}</span>
              <!-- homepage 来自第三方市场清单：点击时先校验 http(s) 再交系统浏览器打开 -->
              <a v-if="entry.homepage" href="#" class="plugin-link" @click.prevent="openHomepage(entry.homepage)">
                {{ t('omp.pluginHomepage') }}
              </a>
            </p>
          </div>
          <div class="plugin-row-actions">
            <span v-if="entry.installed" class="plugin-installed-tag">{{ t('omp.pluginInstalled') }}</span>
            <template v-else>
              <!-- 安装作用域：project 只对当前项目可见，是官方推荐的「先评估」路径；
                   选择记住，连着装多个插件不必每次重选 -->
              <MySelect
                :model-value="marketInstallScope"
                :options="scopeOptions"
                class="market-scope"
                @update:model-value="(value: unknown) => (marketInstallScope = value === 'project' ? 'project' : 'user')"
              />
              <MyButton size="small" :disabled="Boolean(busy)" @click="installFromMarket(entry)">
                {{ t('omp.pluginInstall') }}
              </MyButton>
            </template>
          </div>
        </div>
      </div>
      </template>

      <!-- npm 市场（pi 包生态）：registry 搜索 + 逐包 manifest -->
      <template v-else>
        <div class="market-bar">
          <MySelect v-model="npmType" :options="npmTypeOptions" class="market-category" @update:model-value="loadNpmPackages" />
          <!-- 排序：npm search 只按相关度排（前几名是百万下载的大包，往后迅速
               衰减成一堆低分包），下载量与时间口径只能拿到数据后本地重排 -->
          <MySelect v-model="npmSort" :options="npmSortOptions" class="market-category" />
          <MyButton variant="secondary" size="small" :loading="npmLoading" @click="loadNpmPackages">
            {{ t('omp.pluginRefresh') }}
          </MyButton>
          <!-- 翻译：把当前可见条目里没有译文的描述送进模型，结果按 name@version 缓存。
               手动触发而非自动——每次翻译都烧用户自己的模型额度。 -->
          <MyButton
            variant="secondary"
            size="small"
            :loading="npmTranslating"
            :disabled="Boolean(busy) || npmLoading"
            :title="t('omp.pluginNpmTranslateHint')"
            @click="translateVisibleNpm"
          >
            {{ t('omp.pluginNpmTranslate') }}
          </MyButton>
          <span class="plugin-hint">{{ t('omp.pluginNpmHint') }}</span>
        </div>
        <!-- 常驻风险提示：第三方 npm 包装 extension 等于在本地执行其代码，而
             安检链路只扫插件内技能、不扫 extension 源码。这一行必须一直在，
             不能让用户以为「装完扫过就安全」。 -->
        <p class="plugin-npm-warn">{{ t('omp.pluginNpmRisk') }}</p>

        <div v-if="npmError" class="plugin-empty">
          <p class="plugin-empty-text">{{ t('omp.pluginNpmError') }}</p>
          <p class="plugin-desc mono">{{ npmError }}</p>
          <MyButton size="small" @click="loadNpmPackages">{{ t('omp.pluginRefresh') }}</MyButton>
        </div>

        <div v-else-if="visibleNpmPackages.length === 0 && !npmLoading" class="plugin-empty">
          <p class="plugin-empty-text">{{ t('omp.pluginEmptySearch') }}</p>
        </div>

        <!-- 虚拟滚动：一页 250 条，全量 DOM 会让列表滚动明显掉帧。
             固定行高 + translateY 定位，只渲染视口附近的十几行。 -->
        <div v-else ref="npmScrollerRef" class="plugin-list plugin-list--virtual" @scroll.passive="onNpmScroll">
          <div class="plugin-virtual-spacer" :style="{ height: npmTotalHeight + 'px' }">
            <div
              v-for="row in npmVisibleWindow"
              :key="row.entry.name"
              class="plugin-row plugin-row--virtual"
              :style="{ transform: `translateY(${row.offset}px)` }"
            >
              <div class="plugin-row-main">
                <div class="plugin-row-title">
                  <span class="plugin-name">{{ row.entry.name }}</span>
                  <span v-if="row.entry.version" class="plugin-badge">{{ row.entry.version }}</span>
                  <span class="plugin-badge ghost">{{ t('omp.pluginSourceNpm') }}</span>
                  <span v-for="label in npmTypeLabels(row.entry.types)" :key="label" class="plugin-badge ghost">
                    {{ label }}
                  </span>
                  <span v-if="row.entry.monthlyDownloads > 0" class="plugin-badge ghost" :title="t('omp.pluginNpmDownloadsHint')">
                    {{ formatNpmDownloads(row.entry.monthlyDownloads) }}/mo
                  </span>
                </div>
                <!-- 中文译文优先，英文原文进 title 可对照（与技能面板的摘要同一形态） -->
                <p v-if="npmDescriptionOf(row.entry).text" class="plugin-desc" :title="npmDescriptionOf(row.entry).tip">
                  {{ npmDescriptionOf(row.entry).text }}
                </p>
                <p class="plugin-meta">
                  <span v-if="row.entry.author">{{ row.entry.author }}</span>
                  <!-- homepage 来自 npm registry 元数据：点击时先校验 http(s) 再交系统浏览器打开 -->
                  <a v-if="row.entry.homepage" href="#" class="plugin-link" @click.prevent="openHomepage(row.entry.homepage)">
                    {{ t('omp.pluginHomepage') }}
                  </a>
                </p>
              </div>
              <div class="plugin-row-actions">
                <MyButton size="small" variant="secondary" :disabled="Boolean(busy)" @click="openNpmDetail(row.entry.name)">
                  {{ t('omp.pluginDetail') }}
                </MyButton>
                <span v-if="row.entry.installed" class="plugin-installed-tag">{{ t('omp.pluginInstalled') }}</span>
                <MyButton v-else size="small" :disabled="Boolean(busy)" @click="installNpmPackage(row.entry)">
                  {{ t('omp.pluginInstall') }}
                </MyButton>
              </div>
            </div>
          </div>
        </div>

        <!-- 加载更多：npm 的 pi 包总量上万条，一页 250 只是首屏 -->
        <div v-if="npmHasMore && !npmLoading" class="plugin-foot">
          <MyButton variant="secondary" size="small" :loading="npmLoadingMore" @click="loadMoreNpmPackages">
            {{ t('omp.pluginNpmLoadMore') }}
          </MyButton>
          <span class="plugin-hint">{{ t('omp.pluginNpmCount', { n: npmPackages.length }) }}</span>
        </div>

        <!-- npm 包详情：manifest、依赖、体积、许可证（安装前的评估材料） -->
        <MyDialog
          v-model="npmDetailVisible"
          :title="npmDetailTarget"
          width="640px"
          appendToBody
          dismissable
        >
          <div v-if="npmDetailLoading" class="plugin-empty">
            <p class="plugin-empty-text">{{ t('common.loading') }}</p>
          </div>
          <div v-else-if="npmDetailError" class="plugin-empty">
            <p class="plugin-empty-text">{{ t('omp.pluginNpmError') }}</p>
            <p class="plugin-desc mono">{{ npmDetailError }}</p>
          </div>
          <div v-else-if="npmDetail" class="npm-detail">
            <p v-if="npmDetail.description" class="plugin-desc" :title="npmDetail.description">
              {{ npmTranslations[npmDetail.name + '@' + npmDetail.version] || npmDetail.description }}
            </p>
            <div class="npm-detail-grid">
              <span class="npm-detail-key">{{ t('omp.pluginNpmVersion') }}</span>
              <span>{{ npmDetail.version || '—' }}</span>
              <span class="npm-detail-key">{{ t('omp.pluginNpmLicense') }}</span>
              <span>{{ npmDetail.license || t('omp.pluginNpmUnknown') }}</span>
              <span class="npm-detail-key">{{ t('omp.pluginNpmAuthor') }}</span>
              <span>{{ npmDetail.author || t('omp.pluginNpmUnknown') }}</span>
              <span class="npm-detail-key">{{ t('omp.pluginNpmSize') }}</span>
              <span>{{ formatFileSize(npmDetail.unpackedSize) }}</span>
              <span class="npm-detail-key">{{ t('omp.pluginNpmFiles') }}</span>
              <span>{{ npmDetail.fileCount }}</span>
            </div>
            <h4 class="pd-title">{{ t('omp.pluginNpmManifest') }}</h4>
            <p v-if="npmDetail.types.length === 0" class="plugin-desc">{{ t('omp.pluginNpmManifestNone') }}</p>
            <p v-else class="plugin-desc">{{ npmTypeLabels(npmDetail.types).join(' · ') }}</p>
            <h4 class="pd-title">{{ t('omp.pluginNpmDependencies') }}</h4>
            <p v-if="Object.keys(npmDetail.dependencies).length === 0" class="plugin-desc">
              {{ t('omp.pluginNpmDependenciesNone') }}
            </p>
            <ul v-else class="npm-deps mono">
              <li v-for="[dep, range] in Object.entries(npmDetail.dependencies)" :key="dep">
                {{ dep }}@{{ range }}
              </li>
            </ul>
            <a v-if="npmDetail.homepage" href="#" class="plugin-link" @click.prevent="openHomepage(npmDetail.homepage)">
              {{ t('omp.pluginHomepage') }}
            </a>
          </div>
          <template #footer>
            <MyButton @click="npmDetailVisible = false">{{ t('common.close') }}</MyButton>
          </template>
        </MyDialog>
      </template>

      <!-- 推荐插件：不进市场目录也能装，市场列表空 / 没找到目标时它是唯一的入口 -->
      <div v-if="visibleRecommendedPlugins.length > 0" class="recommended-plugins">
        <div class="recommended-plugins-head">
          <span class="recommended-plugins-title">{{ t('omp.recommendPluginsTitle') }}</span>
          <span class="plugin-count">{{ visibleRecommendedPlugins.length }}</span>
        </div>
        <p class="recommended-plugins-hint">{{ t('omp.recommendPluginsHint') }}</p>
        <div v-for="item in visibleRecommendedPlugins" :key="item.target" class="plugin-row">
          <div class="plugin-row-main">
            <div class="plugin-row-title">
              <span class="plugin-name">{{ item.label }}</span>
              <span v-if="item.kind === 'security'" class="plugin-badge warn">{{ t('omp.recommendPluginsKindSecurity') }}</span>
              <span class="plugin-badge ghost mono">{{ item.target }}</span>
            </div>
            <p class="plugin-desc">{{ t(item.noteKey) }}</p>
          </div>
          <div class="plugin-row-actions">
            <MyButton size="small" :disabled="Boolean(busy)" @click="installRecommendedPlugin(item.target)">
              {{ t('omp.pluginInstall') }}
            </MyButton>
          </div>
        </div>
      </div>
    </template>

    <!-- 安全扫描 -->
    <template v-else>
      <CcSafetyNetPanel />
      <div class="market-bar">
        <MyButton
          variant="secondary"
          size="small"
          :disabled="Boolean(busy) || scanAllRunning"
          @click="scanAllPending(false)"
        >
          {{ t('omp.securityScanAll') }}
        </MyButton>
        <span class="plugin-hint">{{ t('omp.securityHint') }}</span>
      </div>

      <div v-if="security.installed.length === 0" class="plugin-empty">
        <p class="plugin-empty-text">{{ t('omp.securityEmpty') }}</p>
      </div>

      <div v-else class="plugin-list">
        <div v-for="item in security.installed" :key="item.pluginId" class="plugin-row">
          <div class="plugin-row-main">
            <div class="plugin-row-title">
              <span class="plugin-name">{{ item.name }}</span>
              <span class="plugin-badge">{{ item.version || '—' }}</span>
              <span class="plugin-badge ghost">{{ item.source }}</span>
              <span class="plugin-badge" :class="securityBadgeOf(item.pluginId)?.cls ?? 'ghost'">
                {{ securityBadgeOf(item.pluginId)?.text ?? t('omp.securityBadgeNoSkills') }}
              </span>
              <span v-if="sourceAuditBadgeOf(item.pluginId)" class="plugin-badge" :class="sourceAuditBadgeOf(item.pluginId)!.cls">
                {{ sourceAuditBadgeOf(item.pluginId)!.text }}
              </span>
            </div>
            <p class="plugin-meta">
              <span>{{ t('omp.securitySkillCount', { n: item.skillCount }) }}</span>
              <span v-if="item.scannedAt">{{ t('omp.securityScannedAt', { time: item.scannedAt }) }}</span>
              <span v-if="sourceVerify.get(item.pluginId)?.matches === false" class="source-drift">
                {{ t('omp.sourceVerifyDriftShort') }}
              </span>
            </p>
          </div>
          <div class="plugin-row-actions">
            <MyButton
              size="small"
              :disabled="Boolean(busy) || scanAllRunning || scanningIds.has(item.pluginId) || item.skillCount === 0"
              @click="scanOne(item)"
            >
              {{ t('omp.securityScan') }}
            </MyButton>
            <MyButton
              variant="secondary"
              size="small"
              :disabled="Boolean(busy) || verifyingIds.has(item.pluginId)"
              @click="runSourceVerify(item)"
            >
              {{ t('omp.sourceVerify') }}
            </MyButton>
            <MyButton
              variant="secondary"
              size="small"
              :disabled="!securityRecordMap.has(`${item.pluginId}@${item.version}`)"
              @click="openSecurityFindings(item)"
            >
              {{ t('omp.securityFindings') }}
            </MyButton>
          </div>
        </div>
      </div>

      <div class="security-blacklist-head">
        <span class="security-blacklist-title">{{ t('omp.securityBlacklistTitle') }}</span>
        <span class="plugin-count">{{ security.blacklist.length }}</span>
        <span class="security-blacklist-spacer" />
        <MyButton
          size="small"
          variant="secondary"
          :disabled="Boolean(busy) || security.blacklist.length === 0"
          @click="releaseAllBlacklisted"
        >
          {{ t('omp.securityReleaseAll') }}
        </MyButton>
      </div>
      <div v-if="security.blacklist.length === 0" class="plugin-empty">
        <p class="plugin-empty-text">{{ t('omp.securityBlacklistEmpty') }}</p>
      </div>
      <div v-else class="plugin-list">
        <div v-for="entry in security.blacklist" :key="entry.skill" class="plugin-row quarantined">
          <div class="plugin-row-main">
            <div class="plugin-row-title">
              <span class="plugin-name">{{ entry.skill }}</span>
              <span class="plugin-badge" :class="blacklistBadgeOf(entry).cls">{{ blacklistBadgeOf(entry).text }}</span>
              <span class="plugin-badge ghost">{{ entry.pluginId }}@{{ entry.version }}</span>
            </div>
            <p class="plugin-desc">{{ entry.reason || verdictOf(entry)?.summary }}</p>
            <p class="plugin-meta">{{ t('omp.securityQuarantinedAt', { time: entry.quarantinedAt }) }}</p>
          </div>
          <div class="plugin-row-actions">
            <MyButton size="small" :disabled="Boolean(busy)" @click="runAiRepair(entry)">
              {{ t('omp.securityAiRepair') }}
            </MyButton>
            <MyButton size="small" :disabled="Boolean(busy)" @click="openRepair(entry)">
              {{ t('omp.securityRepair') }}
            </MyButton>
            <MyButton variant="ghost-danger" size="small" :disabled="Boolean(busy)" @click="releaseSkillEntry(entry)">
              {{ t('omp.securityRelease') }}
            </MyButton>
          </div>
        </div>
      </div>

      <!-- 扩展源码审查：纯扩展插件（无技能）走这条路，见 script 段注释 -->
      <div class="security-blacklist-head">
        <span class="security-blacklist-title">{{ t('omp.sourceAuditTitle') }}</span>
        <span class="security-blacklist-spacer" />
        <MyButton variant="secondary" size="small" @click="sourceAuditVisible = !sourceAuditVisible">
          {{ sourceAuditVisible ? t('omp.securityScanCollapse') : t('omp.sourceAuditExpand') }}
        </MyButton>
      </div>
      <p class="plugin-hint">{{ t('omp.sourceAuditHint') }}</p>
      <template v-if="sourceAuditVisible">
        <div class="market-bar">
          <el-input
            v-model="sourceAuditPluginId"
            :placeholder="t('omp.sourceAuditPluginIdPlaceholder')"
            class="source-audit-input"
          />
          <el-input
            v-model="sourceAuditDir"
            :placeholder="t('omp.sourceAuditDirPlaceholder')"
            class="source-audit-input"
          />
          <MyButton size="small" :disabled="sourceAuditing || !sourceAuditPluginId.trim() || !sourceAuditDir.trim()" @click="runSourceAudit">
            {{ sourceAuditing ? t('omp.sourceAuditing') : t('omp.sourceAuditRun') }}
          </MyButton>
        </div>
        <p v-if="sourceAuditError" class="source-audit-error">{{ sourceAuditError }}</p>
        <div v-if="sourceAuditResult" class="plugin-list">
          <div class="plugin-row">
            <div class="plugin-row-main">
              <div class="plugin-row-title">
                <span class="plugin-name">{{ sourceAuditResult.pluginId }}</span>
                <span class="plugin-badge" :class="sourceAuditResult.status === 'risky' ? 'danger' : sourceAuditResult.status === 'warn' ? 'warn' : 'ok'">
                  {{ t(`omp.sourceStatus_${sourceAuditResult.status}`) }}
                </span>
                <span class="plugin-badge ghost mono">{{ t('omp.sourceAuditFiles', { n: sourceAuditResult.fileCount }) }}</span>
              </div>
              <p class="plugin-meta">
                <span class="mono">{{ sourceAuditResult.dir }}</span>
                <span>{{ t('omp.sourceAuditAt', { time: sourceAuditResult.auditedAt }) }}</span>
              </p>
              <p v-if="sourceAuditResult.probeHits.length > 0" class="plugin-meta">
                <span>{{ t('omp.sourceProbeHits') }}：{{ sourceAuditResult.probeHits.join('、') }}</span>
              </p>
              <p v-if="sourceAuditResult.findings.length > 0" class="source-finding-list">
                <span v-for="(finding, index) in sourceAuditResult.findings" :key="index" class="source-finding">
                  [{{ finding.rule }}] {{ finding.file }}:{{ finding.line }} — {{ finding.reason }}
                </span>
              </p>
              <p v-else class="plugin-desc">{{ t('omp.sourceAuditNoFindings') }}</p>
            </div>
          </div>
        </div>
      </template>
    </template>

    <!-- 自定义安装 -->
    <MyDialog v-model="installVisible" :title="t('omp.pluginInstallTitle')" width="520px" appendToBody dismissable>
      <el-form label-width="92px">
        <el-form-item :label="t('omp.pluginInstallTarget')" required>
          <el-input
            v-model="installTarget"
            :placeholder="t('omp.pluginInstallTargetPlaceholder')"
            @keyup.enter="performInstall(installTarget, installScope, installForce)"
          />
        </el-form-item>
        <el-form-item :label="t('omp.pluginInstallScope')">
          <MySelect v-model="installScope" :options="scopeOptions" class="dialog-select" />
        </el-form-item>
        <el-form-item :label="t('omp.pluginForce')">
          <el-switch v-model="installForce" />
        </el-form-item>
      </el-form>
      <template #footer>
        <MyButton @click="installVisible = false">{{ t('common.cancel') }}</MyButton>
        <MyButton
          variant="primary"
          :disabled="Boolean(busy)"
          @click="performInstall(installTarget, installScope, installForce)"
        >
          {{ t('common.confirm') }}
        </MyButton>
      </template>
    </MyDialog>

    <!-- 长操作进度（安装 / AI 修复）：无分段进度，展示目标与已耗时，模态挡住防误触 -->
    <MyDialog
      :model-value="opProgress.running"
      :title="opProgress.title"
      width="420px"
      appendToBody
      hide-footer
      :show-close="false"
      :close-on-click-modal="false"
      :close-on-press-escape="false"
    >
      <p class="install-progress-name">{{ opProgress.target }}</p>
      <el-progress :indeterminate="true" :duration="1" :percentage="100" :show-text="false" :stroke-width="6" />
      <p class="install-progress-elapsed">
        {{ t('omp.securityScanProgressElapsed', { time: formatElapsed(opElapsed) }) }}
      </p>
    </MyDialog>

    <!-- 市场源管理：列表 / 详情 / 刷新 / 删除 / GUI 禁用 -->
    <MarketplaceSourcesDialog
      v-model="sourcesVisible"
      :sources="sources"
      :disabled-names="disabledMarkets"
      :busy="Boolean(busy)"
      @refresh-all="refreshMarket()"
      @refresh="refreshMarket($event)"
      @remove="removeMarket($event)"
      @toggle-disable="toggleMarketDisabled"
    />

    <!-- 插件详情：概览 / 能力（含 features 开关）/ 安全 -->
    <PluginDetailDialog
      v-if="detailPlugin"
      v-model="detailPluginVisible"
      :plugin="detailPlugin"
      :security-status="detailPlugin ? securityStatusOf(detailPlugin.name) : undefined"
      :skill-verdicts="detailSkillVerdicts(detailPlugin)"
      :busy="Boolean(busy)"
      @rescan="(pluginId: string, name: string) => runScan(pluginId, name)"
      @toggle-enabled="(name: string, enabled: boolean) => togglePlugin(name, enabled, detailPlugin?.scope)"
    />

    <!-- 命令失败详情：完整输出（可复制），toast 已报一句原因 -->
    <MyDialog v-model="errorDetail.visible" :title="errorDetail.title" width="640px" appendToBody dismissable>
      <el-input :model-value="errorDetail.output" type="textarea" :rows="14" readonly class="repair-textarea" />
      <template #footer>
        <MyButton @click="errorDetail.visible = false">{{ t('common.close') }}</MyButton>
        <MyButton variant="primary" @click="copyErrorDetail">{{ t('omp.commandFailedCopy') }}</MyButton>
      </template>
    </MyDialog>

    <!-- 相似插件提醒：用途相近，装之前先问 -->
    <MyDialog
      :model-value="Boolean(similarInstall)"
      :title="t('omp.pluginSimilarTitle')"
      width="520px"
      appendToBody
      dismissable
      @update:model-value="similarInstall = null"
    >
      <template v-if="similarInstall">
        <p class="dialog-hint">{{ t('omp.pluginSimilarBody', { target: similarInstall.target }) }}</p>
        <ul class="similar-list">
          <li v-for="match in similarInstall.matches" :key="match.name">
            <span class="similar-name mono">{{ match.name }}</span>
            <span class="similar-shared">{{ t('omp.pluginSimilarShared', { list: match.shared.join(', ') }) }}</span>
          </li>
        </ul>
      </template>
      <template #footer>
        <MyButton @click="similarInstall = null">{{ t('common.cancel') }}</MyButton>
        <MyButton @click="proceedInstallDespiteSimilar">{{ t('omp.pluginSimilarContinue') }}</MyButton>
        <MyButton variant="primary" @click="replaceSimilarAndInstall">{{ t('omp.pluginSimilarReplace') }}</MyButton>
      </template>
    </MyDialog>

    <!-- 添加市场 -->
    <MyDialog v-model="marketAddVisible" :title="t('omp.pluginAddMarket')" width="560px" appendToBody dismissable>
      <el-form label-width="92px">
        <el-form-item :label="t('omp.pluginMarketSource')" required>
          <el-input
            v-model="marketSourceInput"
            :placeholder="t('omp.pluginMarketSourcePlaceholder')"
            @keyup.enter="submitMarketAdd"
          />
        </el-form-item>
      </el-form>
      <div class="market-recommend">
        <span class="market-recommend-label">{{ t('omp.pluginMarketRecommended') }}</span>
        <button
          v-for="item in recommendedMarketplaces"
          :key="item.source"
          type="button"
          class="recommend-chip"
          :title="t(item.noteKey)"
          @click="marketSourceInput = item.source"
        >
          {{ item.label }}
        </button>
      </div>
      <p class="dialog-hint">{{ t('omp.pluginMarketSourceHint') }}</p>
      <template #footer>
        <MyButton @click="marketAddVisible = false">{{ t('common.cancel') }}</MyButton>
        <MyButton variant="primary" :disabled="Boolean(busy)" @click="submitMarketAdd">{{ t('common.confirm') }}</MyButton>
      </template>
    </MyDialog>

    <!-- 插件体检 -->
    <MyDialog v-model="doctorVisible" :title="t('omp.pluginDoctorTitle')" width="560px" appendToBody dismissable>
      <p v-if="doctorChecks.length === 0" class="dialog-hint">{{ t('omp.pluginDoctorEmpty') }}</p>
      <div v-else class="doctor-list">
        <div v-for="check in doctorChecks" :key="check.name" class="doctor-row">
          <span class="doctor-status" :class="check.status">
            {{ check.status === 'ok' ? '✓' : check.status === 'warning' ? '!' : '×' }}
          </span>
          <div class="doctor-main">
            <p class="doctor-name">{{ check.name }}</p>
            <p class="doctor-message">{{ check.message }}</p>
          </div>
          <span v-if="check.fixed" class="doctor-fixed">{{ t('omp.pluginDoctorFixed') }}</span>
        </div>
      </div>
      <template #footer>
        <MyButton @click="doctorVisible = false">{{ t('common.close') }}</MyButton>
        <MyButton variant="primary" :disabled="Boolean(busy)" @click="runDoctor(true)">
          {{ t('omp.pluginDoctorFix') }}
        </MyButton>
      </template>
    </MyDialog>

    <!-- 安检详情：该插件各技能的判定与 findings -->
    <MyDialog v-model="findingsVisible" :title="findingsTitle" width="640px" appendToBody dismissable>
      <p v-if="findingsVerdicts.length === 0" class="dialog-hint">{{ t('omp.securityNoFindings') }}</p>
      <div v-else class="findings-list">
        <div v-for="verdict in findingsVerdicts" :key="verdict.name" class="findings-skill">
          <div class="findings-skill-head">
            <span class="findings-skill-name">{{ verdict.name }}</span>
            <span class="plugin-badge" :class="verdict.verdict === 'risky' ? 'danger' : verdict.verdict === 'warn' ? 'warn' : 'ok'">
              {{ verdict.verdict }}
            </span>
          </div>
          <p v-if="verdict.summary" class="plugin-desc">{{ verdict.summary }}</p>
          <div v-if="verdict.findings.length > 0" class="findings-items">
            <div v-for="(finding, index) in verdict.findings" :key="index" class="finding-row">
              <span class="finding-severity" :class="finding.severity">{{ finding.severity }}</span>
              <div class="finding-main">
                <p class="finding-loc mono">{{ finding.rule }} · {{ finding.file }}<template v-if="finding.line">:{{ finding.line }}</template></p>
                <p class="finding-reason">{{ finding.reason }}</p>
                <p v-if="finding.evidence" class="finding-evidence mono">{{ finding.evidence }}</p>
              </div>
            </div>
          </div>
        </div>
      </div>
      <template #footer>
        <MyButton @click="findingsVisible = false">{{ t('common.close') }}</MyButton>
      </template>
    </MyDialog>

    <!-- 修复被隔离的技能：生成提示词，粘贴到任意会话让 agent 就地修复 -->
    <MyDialog v-model="repairVisible" :title="t('omp.securityRepairTitle') + ' · ' + repairSkill" width="640px" appendToBody dismissable>
      <p class="dialog-hint">{{ t('omp.securityRepairHint') }}</p>
      <el-input :model-value="repairText" type="textarea" :rows="12" readonly class="repair-textarea" />
      <template #footer>
        <MyButton @click="repairVisible = false">{{ t('common.close') }}</MyButton>
        <MyButton variant="primary" @click="copyRepairText">{{ t('omp.securityRepairCopy') }}</MyButton>
      </template>
    </MyDialog>

    <!-- AI 修复结果：改动说明 + 文件 diff，可回退（备份拷回）或立即重扫 -->
    <MyDialog
      v-if="aiRepairResult"
      v-model="aiRepairResult.visible"
      :title="t('omp.securityRepairResultTitle') + ' · ' + aiRepairResult.skill"
      width="640px"
      appendToBody
      dismissable
    >
      <p class="dialog-hint">{{ t('omp.securityRepairChanged') }}</p>
      <p v-if="aiRepairResult.changedFiles.length === 0" class="dialog-hint">
        {{ t('omp.securityRepairNoChanges') }}
      </p>
      <ul v-else class="repair-changed-list mono">
        <li
          v-for="file in aiRepairResult.changedFiles"
          :key="file"
          :class="{ 'repair-out-of-scope': isOutOfScopeRepairFile(file) }"
        >
          {{ file }}
          <span v-if="isOutOfScopeRepairFile(file)" class="repair-scope-warn">
            {{ t('omp.securityRepairOutOfScope') }}
          </span>
        </li>
      </ul>
      <p class="dialog-hint">{{ t('omp.securityRepairOutput') }}</p>
      <el-input :model-value="aiRepairResult.output" type="textarea" :rows="10" readonly class="repair-textarea" />
      <template #footer>
        <MyButton :loading="aiRepairResult.rolling" @click="rollbackAiRepair">
          {{ t('omp.securityRepairRollback') }}
        </MyButton>
        <MyButton @click="aiRepairResult.visible = false">{{ t('common.close') }}</MyButton>
        <MyButton variant="primary" @click="rescanAfterAiRepair">{{ t('omp.securityRepairRescan') }}</MyButton>
      </template>
    </MyDialog>

    <!-- 项目推荐：指纹 → catalog 匹配 → 勾选安装（装完自动安检） -->
    <MyDialog v-model="recommendVisible" :title="t('omp.pluginRecommendTitle')" width="720px" appendToBody dismissable>
      <div class="recommend-bar">
        <MySelect
          v-model="recommendProject"
          :options="projectOptions"
          :placeholder="t('omp.pluginRecommendProject')"
          class="recommend-project"
        />
        <el-input
          v-model="recommendManualPath"
          :placeholder="t('omp.pluginRecommendManual')"
          size="small"
          class="recommend-manual"
          @keyup.enter="analyzeProject"
        />
        <MyButton size="small" :loading="recommendAnalyzing" @click="analyzeProject">
          {{ t('omp.pluginRecommendAnalyze') }}
        </MyButton>
      </div>
      <p v-if="recommendTags.length" class="dialog-hint">
        {{ t('omp.pluginRecommendTags', { tags: recommendTags.join('、') }) }}
        <template v-if="recommendSources.length">
          （{{ t('omp.pluginRecommendSources', { files: recommendSources.join(', ') }) }}）
        </template>
      </p>
      <div v-if="recommendMatches.length === 0" class="plugin-empty">
        <p class="plugin-empty-text">{{ t('omp.pluginRecommendEmptyHint') }}</p>
      </div>
      <div v-else class="recommend-list">
        <div
          v-for="match in recommendMatches"
          :key="match.entry.id"
          class="recommend-row"
          :class="{ general: match.general }"
        >
          <el-checkbox
            :model-value="recommendChecked.includes(match.entry.id)"
            :disabled="installedTargets.has(match.entry.installTarget)"
            @change="toggleRecommendChecked(match.entry.id)"
          >
            <span class="recommend-name">{{ match.entry.skill || match.entry.id }}</span>
          </el-checkbox>
          <div class="recommend-main">
            <p class="plugin-desc">{{ match.entry.summary }}</p>
            <p class="plugin-meta">
              <span class="mono">{{ match.entry.installTarget }}</span>
              <span v-for="category in match.matchedCategories" :key="category" class="plugin-badge ghost">
                {{ categoryLabel(category) }}
              </span>
              <span v-if="match.general" class="plugin-badge ghost">{{ t('omp.catalogCatGeneral') }}</span>
            </p>
          </div>
          <span v-if="installedTargets.has(match.entry.installTarget)" class="plugin-installed-tag">
            {{ t('omp.pluginInstalled') }}
          </span>
        </div>
      </div>
      <template #footer>
        <MyButton @click="recommendVisible = false">{{ t('common.cancel') }}</MyButton>
        <MyButton
          variant="primary"
          :loading="recommendInstalling"
          :disabled="recommendChecked.length === 0"
          @click="installRecommended"
        >
          {{ t('omp.pluginRecommendInstall', { n: recommendChecked.length }) }}
        </MyButton>
      </template>
    </MyDialog>

    <!-- 推荐清单管理：内置 + 自定义，用户层删改单独存 -->
    <MyDialog v-model="catalogVisible" :title="t('omp.pluginManageCatalogTitle')" width="720px" appendToBody dismissable>
      <div class="recommend-bar">
        <MySelect v-model="catalogCategory" :options="catalogCategoryOptions" class="recommend-project" />
        <el-input
          v-model="catalogKeyword"
          :placeholder="t('omp.catalogSearchPlaceholder')"
          clearable
          size="small"
          class="recommend-manual"
        />
      </div>
      <div class="recommend-list catalog-list">
        <div v-for="row in catalogRows" :key="row.entry.id" class="recommend-row" :class="{ hidden: row.hidden }">
          <div class="recommend-main">
            <div class="plugin-row-title">
              <span class="recommend-name">{{ row.entry.skill || row.entry.id }}</span>
              <span v-if="row.custom" class="plugin-badge">{{ t('omp.catalogEntryCustom') }}</span>
              <span v-if="row.hidden" class="plugin-badge warn">{{ t('omp.catalogEntryHidden') }}</span>
              <span v-for="category in row.entry.categories" :key="category" class="plugin-badge ghost">
                {{ categoryLabel(category) }}
              </span>
            </div>
            <p class="plugin-desc">{{ row.entry.summary }}</p>
            <p class="plugin-meta mono">{{ row.entry.installTarget }}</p>
          </div>
          <div class="plugin-row-actions">
            <MyButton variant="secondary" size="small" @click="openEditEntry(row)">
              {{ t('omp.catalogEdit') }}
            </MyButton>
            <MyButton variant="secondary" size="small" @click="toggleCatalogHidden(row)">
              {{ row.hidden ? t('omp.catalogRestore') : t('omp.catalogHide') }}
            </MyButton>
            <MyButton v-if="row.custom" variant="ghost-danger" size="small" @click="removeCustomEntry(row)">
              {{ t('omp.catalogDelete') }}
            </MyButton>
          </div>
        </div>
      </div>
      <template #footer>
        <MyButton @click="catalogVisible = false">{{ t('common.close') }}</MyButton>
        <MyButton variant="primary" @click="openEditEntry()">{{ t('omp.catalogAdd') }}</MyButton>
      </template>
    </MyDialog>

    <!-- 扫描进度：一次 omp 会话最长 330 秒。可收起的内联区块（不弹模态框、 -->
    <!-- 不挡界面），收起时 tab 栏只剩一行小结 —— 后台静默跑的入口形态。    -->
    <div v-if="!scanProgressCollapsed" class="scan-progress-panel">
      <div class="scan-progress-head">
        <span class="scan-progress-count">
          {{ t('omp.securityScanProgressCount', { done: scanProgressDone, total: scanProgress.rows.length }) }}
        </span>
        <span class="scan-progress-elapsed">
          {{ t('omp.securityScanProgressElapsed', { time: formatElapsed(scanElapsed) }) }}
        </span>
        <button type="button" class="scan-progress-toggle" @click="collapseScanProgress">
          {{ t('omp.securityScanCollapse') }}
        </button>
      </div>
      <el-progress
        :percentage="scanProgress.rows.length ? Math.round((scanProgressDone / scanProgress.rows.length) * 100) : 0"
        :status="scanProgress.running ? undefined : 'success'"
        :stroke-width="6"
      />
      <div class="scan-progress-list">
        <div
          v-for="row in scanProgress.rows"
          :key="row.pluginId"
          class="scan-progress-row"
          :class="row.state"
        >
          <span class="scan-progress-mark">{{ SCAN_STATE_MARK[row.state] }}</span>
          <div class="scan-progress-main">
            <span class="scan-progress-name">{{ row.name }}</span>
            <span class="scan-progress-state">{{ scanRowStateText(row) }}</span>
            <p v-if="row.error" class="scan-progress-error">{{ row.error }}</p>
          </div>
        </div>
      </div>
    </div>

    <!-- 条目编辑 / 新增 -->
    <MyDialog
      v-model="editVisible"
      :title="editDraft?.isCustom ? t('omp.catalogAdd') : t('omp.catalogEditTitle')"
      width="560px"
      appendToBody
      dismissable
    >
      <el-form v-if="editDraft" label-width="92px">
        <el-form-item :label="t('omp.catalogFieldTarget')" required>
          <el-input v-model="editDraft.installTarget" :placeholder="t('omp.catalogFieldTargetPlaceholder')" />
        </el-form-item>
        <el-form-item :label="t('omp.catalogFieldSkill')">
          <el-input v-model="editDraft.skill" :placeholder="t('omp.catalogFieldSkillPlaceholder')" />
        </el-form-item>
        <el-form-item :label="t('omp.catalogFieldCategories')">
          <el-checkbox-group v-model="editDraft.categories">
            <el-checkbox v-for="category in SKILL_CATEGORY_ORDER" :key="category" :value="category">
              {{ categoryLabel(category) }}
            </el-checkbox>
          </el-checkbox-group>
        </el-form-item>
        <el-form-item :label="t('omp.catalogFieldSummary')">
          <el-input v-model="editDraft.summary" type="textarea" :rows="3" />
        </el-form-item>
      </el-form>
      <template #footer>
        <MyButton @click="editVisible = false">{{ t('common.cancel') }}</MyButton>
        <MyButton variant="primary" @click="saveEditEntry">{{ t('common.confirm') }}</MyButton>
      </template>
    </MyDialog>
  </div>
</template>

<style scoped lang="scss">
.plugin-panel {
  display: flex;
  flex-direction: column;
  gap: $space-3;
}

.plugin-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: $space-3;
  flex-wrap: wrap;
}

.plugin-head-main {
  display: flex;
  align-items: baseline;
  gap: $space-2;
}

.plugin-title {
  margin: 0;
  font-size: $fs-md;
  font-weight: 600;
  color: var(--text-primary);
}

.plugin-count {
  font-size: $fs-xs;
  color: var(--text-tertiary);
}

.plugin-head-tools {
  display: flex;
  align-items: center;
  gap: $space-2;
  flex-wrap: wrap;
}

.plugin-search {
  width: 220px;
}

.plugin-seg {
  display: flex;
  align-items: center;
  gap: $space-1;
  padding: 2px;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-md;
  background: var(--bg-surface);
  align-self: flex-start;
}

.plugin-seg-item {
  padding: 0 $space-3;
  height: 26px;
  border: none;
  border-radius: $radius-sm;
  background: transparent;
  color: var(--text-secondary);
  font-size: $fs-sm;
  cursor: pointer;

  &.active {
    background: var(--accent-subtle);
    color: var(--accent);
  }
}

.plugin-busy {
  margin-left: $space-2;
  font-size: $fs-xs;
  color: var(--text-tertiary);
}

/* 市场来源二级切换：与主 segment 同形，嵌在 market-bar 里不换行 */
.market-source-seg {
  margin-right: $space-1;
}

/* 第三方 npm 包执行风险：常驻警示，不用 toast（ toast 会消失，这个提示必须一直在） */
.plugin-npm-warn {
  margin: 0 0 $space-3;
  padding: $space-2 $space-3;
  border: 1px solid var(--border-subtle);
  border-left: 3px solid var(--accent);
  border-radius: $radius-sm;
  background: var(--bg-surface);
  color: var(--text-secondary);
  font-size: $fs-xs;
  line-height: 1.5;
}

/* 虚拟滚动容器：固定高度 + 内部绝对定位行；选择器提高特异性以压过后面的 .plugin-list 网格 */
.plugin-list.plugin-list--virtual {
  display: block;
  position: relative;
  overflow-y: auto;
  max-height: calc(100vh - 320px);
  min-height: 320px;
}

/* 占位总高度：撑出与真实条数相符的滚动条 */
.plugin-virtual-spacer {
  position: relative;
  width: 100%;
}

/* 行绝对定位在占位层里，靠 translateY 落到自己的位置；
   .plugin-row 的卡片列布局在这里还原成单行，行高与 NPM_ROW_HEIGHT 对应 */
.plugin-row.plugin-row--virtual {
  position: absolute;
  top: 0;
  left: 0;
  width: 100%;
  height: 92px;
  box-sizing: border-box;
  flex-direction: row;
  align-items: center;
  gap: $space-3;

  /* 行布局里 auto 外边距会把操作区顶到行底，这里复位 */
  .plugin-row-actions {
    margin-top: 0;
  }
}

/* npm 包详情：定义列表式网格，键列固定宽度 */
.npm-detail-grid {
  display: grid;
  grid-template-columns: 72px 1fr;
  gap: $space-1 $space-3;
  font-size: $fs-sm;
}

.npm-detail-key {
  color: var(--text-tertiary);
}

.npm-deps {
  margin: 0;
  padding-left: $space-4;
  font-size: $fs-xs;
  color: var(--text-secondary);
}

/* 扫描进度面板：内联区块（非弹窗），不遮挡其它操作 —— 后台静默扫描的展开态 */
.scan-progress-panel {
  margin-bottom: $space-3;
  padding: $space-3;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-md;
  background: var(--bg-elevated);
}

.scan-progress-toggle {
  margin-left: $space-2;
  border: none;
  background: transparent;
  color: var(--text-tertiary);
  font-size: $fs-xs;
  cursor: pointer;

  &:hover {
    color: var(--accent);
  }
}

/* 扫描进度入口：扫描中给个可点的实底，结束后退成灰字，仍能回看结果 */
.plugin-scan-progress {
  margin-left: $space-2;
  padding: 1px $space-2;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-sm;
  background: transparent;
  color: var(--text-tertiary);
  font-size: $fs-xs;
  cursor: pointer;

  &.running {
    border-color: var(--accent);
    color: var(--accent);
  }

  /* 有失败行：这一行是后台静默扫描唯一的可回看痕迹，必须显眼 */
  &.failed {
    border-color: var(--danger);
    color: var(--danger);
  }

  &:hover {
    border-color: var(--accent);
    color: var(--accent);
  }
}

.scan-progress-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  margin-bottom: $space-2;
  font-size: $fs-xs;
  color: var(--text-secondary);
}

.scan-progress-elapsed {
  /* 头行有三个元素（计数 / 用时 / 收起）：用时靠右，收起按钮跟在它后面 */
  margin-left: auto;
  color: var(--text-tertiary);
  font-family: $font-mono;
}

.scan-progress-list {
  display: flex;
  flex-direction: column;
  gap: $space-1;
  margin-top: $space-3;
  max-height: 48vh;
  overflow-y: auto;
}

.scan-progress-row {
  display: flex;
  align-items: flex-start;
  gap: $space-2;
  padding: $space-1 $space-2;
  border-radius: $radius-sm;
  background: var(--bg-surface);

  &.running {
    background: var(--accent-subtle);
  }

  &.ok .scan-progress-mark {
    color: var(--success, #67c23a);
  }

  &.warn .scan-progress-mark {
    color: var(--warning, #e6a23c);
  }

  &.risky .scan-progress-mark,
  &.failed .scan-progress-mark {
    color: var(--danger, #f56c6c);
  }

  &.pending .scan-progress-mark {
    color: var(--text-tertiary);
  }
}

.scan-progress-mark {
  flex-shrink: 0;
  width: 12px;
  text-align: center;
  font-size: $fs-xs;
}

.scan-progress-main {
  flex: 1;
  min-width: 0;
}

.scan-progress-name {
  font-size: $fs-xs;
  color: var(--text-primary);
  overflow-wrap: anywhere;
}

.scan-progress-state {
  margin-left: $space-2;
  font-size: $fs-xs;
  color: var(--text-tertiary);
}

.scan-progress-error {
  margin: $space-1 0 0;
  font-size: $fs-xs;
  color: var(--danger, #f56c6c);
  overflow-wrap: anywhere;
}
.install-progress-name {
  margin: 0 0 $space-3;
  font-size: $fs-sm;
  color: var(--text-primary);
  overflow-wrap: anywhere;
}

.install-progress-elapsed {
  margin: $space-2 0 0;
  font-size: $fs-xs;
  color: var(--text-tertiary);
  text-align: right;
  font-family: $font-mono;
}

.repair-changed-list {
  margin: 0 0 $space-3;
  padding: $space-2 $space-3;
  list-style: none;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-sm;
  background: var(--bg-surface);
  max-height: 180px;
  overflow-y: auto;
  font-size: $fs-xs;
  color: var(--text-secondary);

  .repair-out-of-scope {
    color: var(--danger, #f56c6c);
  }
}

.repair-scope-warn {
  margin-left: $space-2;
  color: var(--danger, #f56c6c);
}

.similar-list {
  margin: 0 0 $space-3;
  padding: 0;
  list-style: none;
  display: flex;
  flex-direction: column;
  gap: $space-1;
}

.similar-list li {
  display: flex;
  align-items: baseline;
  gap: $space-2;
  padding: $space-1 $space-2;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-sm;
  background: var(--bg-surface);
  font-size: $fs-xs;
}

.similar-name {
  color: var(--text-primary);
}

.similar-shared {
  color: var(--text-tertiary);
}

.security-blacklist-spacer {
  flex: 1;
}

.plugin-error {
  margin: 0;
  font-size: $fs-xs;
  color: var(--danger, #f56c6c);
}

.plugin-empty {
  padding: $space-8 $space-4;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: $space-3;
  border: 1px dashed var(--border-subtle);
  border-radius: $radius-md;
}

.plugin-empty-text {
  margin: 0;
  font-size: $fs-sm;
  color: var(--text-tertiary);
  text-align: center;
}

.plugin-empty-actions {
  display: flex;
  align-items: center;
  gap: $space-2;
}

.plugin-list {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(300px, 1fr));
  gap: $space-2;
  min-height: 60px;
  align-items: stretch;
  /* 一屏内尽量展示完整：超出部分在本列表内滚动，不拖长整个设置页 */
  max-height: calc(100vh - 340px);
  overflow-y: auto;
}

.plugin-row {
  display: flex;
  flex-direction: column;
  gap: $space-2;
  min-width: 0;
  padding: $space-3;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-md;
  background: var(--bg-surface);

  &.disabled {
    opacity: 0.6;
  }
}

.plugin-row-main {
  flex: 1;
  min-width: 0;
}

.plugin-row-title {
  display: flex;
  align-items: center;
  gap: $space-2;
  flex-wrap: wrap;
}

.plugin-name {
  font-size: $fs-sm;
  font-weight: 600;
  color: var(--text-primary);
  overflow-wrap: anywhere;
}

.plugin-badge {
  padding: 1px $space-2;
  border-radius: $radius-sm;
  font-size: 11px;
  color: var(--text-secondary);
  background: var(--bg-elevated);

  &.ghost {
    color: var(--text-tertiary);
    background: transparent;
    border: 1px solid var(--border-subtle);
  }

  &.ok {
    color: var(--success, #67c23a);
    background: transparent;
    border: 1px solid var(--success, #67c23a);
  }

  &.warn {
    color: var(--warning, #e6a23c);
    border: 1px solid var(--warning, #e6a23c);
    background: transparent;
  }

  &.danger {
    color: var(--danger, #f56c6c);
    border: 1px solid var(--danger, #f56c6c);
    background: transparent;
  }
}

.plugin-seg {
  position: relative;
}

.plugin-seg-dot {
  position: absolute;
  top: 4px;
  right: 6px;
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--danger, #f56c6c);
}

.plugin-row.quarantined {
  border-color: var(--danger, #f56c6c);
}

.security-blacklist-head {
  display: flex;
  align-items: center;
  gap: $space-2;
  margin-top: $space-4;
}

.security-blacklist-title {
  font-size: $fs-sm;
  font-weight: 600;
  color: var(--text-primary);
}

.findings-list {
  display: flex;
  flex-direction: column;
  gap: $space-3;
  max-height: 55vh;
  overflow-y: auto;
}

.findings-skill-head {
  display: flex;
  align-items: center;
  gap: $space-2;
}

.findings-skill-name {
  font-size: $fs-sm;
  font-weight: 600;
  color: var(--text-primary);
  font-family: $font-mono;
}

.findings-items {
  display: flex;
  flex-direction: column;
  gap: $space-2;
  margin-top: $space-2;
}

.finding-row {
  display: flex;
  align-items: flex-start;
  gap: $space-2;
  padding: $space-2;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-sm;
  background: var(--bg-surface);
}

.finding-severity {
  flex-shrink: 0;
  padding: 0 $space-1;
  border-radius: $radius-sm;
  font-size: 11px;
  font-family: $font-mono;

  &.high {
    color: var(--danger, #f56c6c);
    border: 1px solid var(--danger, #f56c6c);
  }

  &.medium {
    color: var(--warning, #e6a23c);
    border: 1px solid var(--warning, #e6a23c);
  }

  &.low {
    color: var(--text-tertiary);
    border: 1px solid var(--border-subtle);
  }
}

.finding-main {
  flex: 1;
  min-width: 0;
}

.finding-loc {
  margin: 0;
  font-size: $fs-xs;
  color: var(--text-tertiary);
}

.finding-reason {
  margin: $space-1 0 0;
  font-size: $fs-xs;
  color: var(--text-secondary);
  overflow-wrap: anywhere;
}

.finding-evidence {
  margin: $space-1 0 0;
  padding: $space-1 $space-2;
  border-radius: $radius-sm;
  background: var(--bg-elevated);
  font-size: $fs-xs;
  color: var(--text-tertiary);
  overflow-wrap: anywhere;
  white-space: pre-wrap;
}

.repair-textarea {
  :deep(textarea) {
    font-family: $font-mono;
    font-size: $fs-xs;
  }
}

.recommend-bar {
  display: flex;
  align-items: center;
  gap: $space-2;
  flex-wrap: wrap;
}

.recommend-project {
  width: 220px;
}

.recommend-manual {
  flex: 1;
  min-width: 180px;
}

.recommend-list {
  display: flex;
  flex-direction: column;
  gap: $space-2;
  margin-top: $space-3;
  max-height: 46vh;
  overflow-y: auto;
}

.catalog-list {
  max-height: 56vh;
}

.recommend-row {
  display: flex;
  align-items: flex-start;
  gap: $space-2;
  padding: $space-2 $space-3;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-md;
  background: var(--bg-surface);

  &.general {
    border-style: dashed;
  }

  &.hidden {
    opacity: 0.55;
  }
}

.recommend-name {
  font-size: $fs-sm;
  font-weight: 600;
  color: var(--text-primary);
  font-family: $font-mono;
  overflow-wrap: anywhere;
}

.recommend-main {
  flex: 1;
  min-width: 0;
}

.catalog-list .plugin-row-actions {
  flex-shrink: 0;
}

.plugin-desc {
  margin: $space-1 0 0;
  font-size: $fs-xs;
  color: var(--text-secondary);
  overflow-wrap: anywhere;
}

.plugin-meta {
  display: flex;
  align-items: center;
  gap: $space-2;
  flex-wrap: wrap;
  min-width: 0;
  margin: $space-1 0 0;
  font-size: $fs-xs;
  color: var(--text-tertiary);
  overflow-wrap: anywhere;
}

.plugin-link {
  color: var(--accent);
  text-decoration: none;

  &:hover {
    text-decoration: underline;
  }
}

.plugin-row-actions {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: $space-2;
  margin-top: auto;
}

.plugin-installed-tag {
  font-size: $fs-xs;
  color: var(--success, #67c23a);
}

.recommended-plugins {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(300px, 1fr));
  gap: $space-2;
  margin-top: $space-4;
  align-items: stretch;
}

.recommended-plugins-head,
.recommended-plugins-hint {
  grid-column: 1 / -1;
}

.recommended-plugins-head {
  display: flex;
  align-items: center;
  gap: $space-2;
}

.recommended-plugins-title {
  font-size: $fs-sm;
  font-weight: 600;
  color: var(--text-primary);
}

.recommended-plugins-hint {
  margin: 0;
  font-size: $fs-xs;
  color: var(--text-tertiary);
}

.plugin-foot {
  display: flex;
  align-items: center;
  gap: $space-3;
  flex-wrap: wrap;
  margin-top: $space-2;
}

.plugin-hint {
  font-size: $fs-xs;
  color: var(--text-tertiary);
}

.source-audit-input {
  flex: 1;
  min-width: 200px;
}

.source-audit-error {
  font-size: $fs-xs;
  color: var(--danger);
}

.source-drift {
  color: var(--warning);
}

.source-finding-list {
  display: flex;
  flex-direction: column;
  gap: 2px;
  margin: $space-1 0 0;
}

.source-finding {
  font-size: $fs-xs;
  color: var(--text-secondary);
  word-break: break-all;
}

.market-bar {
  display: flex;
  align-items: center;
  gap: $space-2;
  flex-wrap: wrap;
}

.market-select {
  width: 220px;
}

.market-category {
  width: 150px;
}

/* 条目行的安装作用域下拉：比按钮略窄，与「安装」并排一行放得下 */
.market-scope {
  width: 96px;
}

.dialog-select {
  width: 100%;
}

.dialog-hint {
  margin: 0;
  font-size: $fs-xs;
  color: var(--text-tertiary);
}

.market-recommend {
  display: flex;
  align-items: center;
  gap: $space-2;
  flex-wrap: wrap;
  margin: 0 0 $space-2;
}

.market-recommend-label {
  font-size: $fs-xs;
  color: var(--text-tertiary);
}

.recommend-chip {
  padding: 2px $space-2;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-sm;
  background: var(--bg-elevated);
  color: var(--text-secondary);
  font-size: $fs-xs;
  cursor: pointer;

  &:hover {
    border-color: var(--accent);
    color: var(--accent);
  }
}

.mono {
  font-family: $font-mono;
}

.doctor-list {
  display: flex;
  flex-direction: column;
  gap: $space-2;
}

.doctor-row {
  display: flex;
  align-items: flex-start;
  gap: $space-2;
}

.doctor-status {
  flex-shrink: 0;
  width: 16px;
  text-align: center;
  font-size: $fs-sm;

  &.ok {
    color: var(--success, #67c23a);
  }

  &.warning {
    color: var(--warning, #e6a23c);
  }

  &.error {
    color: var(--danger, #f56c6c);
  }
}

.doctor-main {
  flex: 1;
  min-width: 0;
}

.doctor-name {
  margin: 0;
  font-size: $fs-sm;
  color: var(--text-primary);
}

.doctor-message {
  margin: 0;
  font-size: $fs-xs;
  color: var(--text-tertiary);
  overflow-wrap: anywhere;
}

.doctor-fixed {
  font-size: $fs-xs;
  color: var(--success, #67c23a);
}
</style>
