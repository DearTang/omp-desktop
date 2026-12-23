<script setup lang="ts">
/**
 * OMP 配置：把 `~/.omp/agent/config.yml` 的常用设置做成可视化表单，保存即写回 omp 原生配置。
 *
 * 覆盖：模型角色（modelRoles）/ 角色写入位置 / 主题与图标预设 / 记忆后端 / 工具审批 /
 * 启动项 / Web 搜索开关；表单未覆盖的键原样保留。
 * 底部提供整份 YAML 编辑器兜底其余设置（hooks、tui、工具开关等）。
 *
 * omp 在启动时读取配置，保存后新会话生效。
 */
import { computed, onMounted, ref } from 'vue'
import { useRouter } from 'vue-router'
import { useLocale } from '@/composables/useLocale'
import { MyButton, MyNumberField, toast } from '@/components/MyUI'
import { isConfigConflictError, listOmpModels, openInApp, readOmpConfig, saveOmpConfig, writeOmpConfigRaw } from '@/api/omp/commands'
import { canInvokeCommands, isTauriRuntime } from '@/api/omp/bridge'
import type { OmpConfigPatch, OmpConfigSnapshot } from '@/api/omp/types'
import { useOmpSettingsStore } from '@/stores/modules/omp-settings'
import { filterDisabledSelectors } from '@/config/ompProviders'
import { selectorDisplayName } from '@/utils/provider-name'
import { useOmpAutoUpdate } from '@/composables/useOmpAutoUpdate'
import { useOmpTerminalStore } from '@/stores/modules/omp-terminal'
import OmpConfigBrowser from './OmpConfigBrowser.vue'
import { requestConfigRefresh } from '@/services/omp/config-refresh'
import {
  OMP_APPROVAL_LABEL_KEYS,
  OMP_APPROVAL_MODES,
  OMP_DEFAULT_THEME_DARK,
  OMP_DEFAULT_THEME_LIGHT,
  OMP_MEMORY_BACKENDS,
  OMP_MEMORY_LABEL_KEYS,
  OMP_MODEL_ROLES,
  OMP_MARKETPLACE_AUTO_UPDATE,
  OMP_MARKETPLACE_AUTO_UPDATE_LABEL_KEYS,
  OMP_ROLE_LABEL_KEYS,
  OMP_ROLE_STORAGE,
  OMP_ROLE_STORAGE_LABEL_KEYS,
  OMP_SYMBOL_LABEL_KEYS,
  OMP_SYMBOL_PRESETS,
  type OmpModelRole,
} from '@/config/ompSettings'
import { OMP_EFFORT_ORDER } from '@/services/omp/thinking-levels'

defineOptions({ name: 'OmpConfigPanel' })

/**
 * `task.perCallModel` 三档（omp 18.14.2+；off = 关掉单模型指定）。
 *
 * 只作下拉候选：**值域校验在 Rust 侧**（`omp_config.rs` 的 `TASK_PER_CALL_MODES`），
 * 那里是最后防线——前端下拉只是让用户不必手打。omp 若新增档位，改 Rust 常量即可，
 * 这里漏改只会让新档位暂不出现在下拉里，不会写坏配置。
 */
const OMP_TASK_PER_CALL_MODES = ['off', 'eval', 'on'] as const

interface RoleRow {
  role: string
  selector: string
}

const { t } = useLocale()
const router = useRouter()
const settings = useOmpSettingsStore()
const terminalStore = useOmpTerminalStore()

const preview = !canInvokeCommands()

const loading = ref(false)
const saving = ref(false)
const savingRaw = ref(false)
const errorText = ref('')
const configPath = ref('')
const configExists = ref(false)
const projectPath = ref('')
const projectExists = ref(false)

/** 表单草稿（保存时整体提交，避免半保存） */
const modelRoles = ref<RoleRow[]>([])
const modelRoleStorage = ref('')
const themeDark = ref('')
const themeLight = ref('')
const symbolPreset = ref('')
const memoryBackend = ref('')
const approvalMode = ref('')
const marketplaceAutoUpdate = ref('')
const startupQuiet = ref(false)
const startupShowSplash = ref(false)
/** `web_search.enabled`；快照 null = 未显式设置，展示 omp 默认 true，未改动时不提交 */
const webSearchEnabled = ref(true)
const webSearchEnabledDirty = ref(false)
/**
 * 单会话内子智能体并发上限（omp `task.maxConcurrency`）。
 * null = 未设置 → 保存时删键 → 桌面端会话回退默认 5（omp 引擎原生默认 32）。
 */
const taskMaxConcurrency = ref<number | null>(null)
/** 子智能体能否被指定单个模型（omp `task.perCallModel`，18.14.2+） */
const taskPerCallModel = ref('')
/** 子智能体思考档位上限（omp `task.maxEffort`） */
const taskMaxEffort = ref('')
/**
 * MCP 服务器工具数超过该值就聚合为一个 `mcp-<server>` 命名空间命令（omp `mcp.namespaceThreshold`，
 * 19.8.2+；0 = 禁用聚合）。null = 未设置 → 保存时删键 → 回退 omp 默认 12。
 */
const mcpNamespaceThreshold = ref<number | null>(null)
/** 记忆全局作用域（omp `hindsight.globalScope`，18.16.0+）。
 *  null = 未设置：保存时**不提交这个键**，避免把用户已有的 true 抹成默认 false */
const hindsightGlobalScope = ref<boolean | null>(null)
/** 侧问草稿注入主会话（omp `btw.inject`，18.16.0+） */
const btwInject = ref<boolean | null>(null)
/** 一次预测返回多个候选（omp `composer.predictionAlternatives`，18.16.0+） */
const composerPredictionAlternatives = ref<boolean | null>(null)
/** omp 后台自动安装更新（omp `update.auto`，18.16.0+）：
 *  与「关于」页共用 useOmpAutoUpdate 单例（enabled/set），本面板不再自持草稿。 */
const autoUpdate = useOmpAutoUpdate()

/** 定点写 update.auto（单例内部乐观翻转、失败回滚），不经整份 patch 保存 */
function setUpdateAuto(value: boolean): void {
  void autoUpdate.set(value)
}

/** 高级：整份 YAML */
const rawDraft = ref('')
/** rawDraft 读取时的磁盘内容指纹；覆盖写回时回传做冲突检测 */
const rawRevision = ref('')

/** 模型 selector 候选（omp models --json；失败则退化为纯输入） */
const modelSelectors = ref<string[]>([])

/** 全量设置浏览器：整份 YAML 覆盖保存后需要同步刷新 */
const browserRef = ref<InstanceType<typeof OmpConfigBrowser> | null>(null)

const roleOptions = computed(() => OMP_MODEL_ROLES.map((role) => ({ value: role, label: t(OMP_ROLE_LABEL_KEYS[role]) })))
const usedRoles = computed(() => new Set(modelRoles.value.map((row) => row.role)))
const configDir = computed(() => configPath.value.replace(/[\\/][^\\/]+$/, ''))
const themeDarkPlaceholder = OMP_DEFAULT_THEME_DARK
const themeLightPlaceholder = OMP_DEFAULT_THEME_LIGHT

onMounted(() => {
  void load()
  void fetchModelSelectors()
  // 单例开关只读一次盘；若「关于」页/启动链已在飞则共享同一次结果
  void autoUpdate.load()
})

function apply(snapshot: OmpConfigSnapshot) {
  configPath.value = snapshot.path
  configExists.value = snapshot.exists
  projectPath.value = snapshot.projectPath
  projectExists.value = snapshot.projectExists
  rawDraft.value = snapshot.raw
  rawRevision.value = snapshot.rawRevision

  modelRoles.value = Object.entries(snapshot.modelRoles).map(([role, selector]) => ({ role, selector }))
  modelRoleStorage.value = snapshot.modelRoleStorage
  themeDark.value = snapshot.themeDark
  themeLight.value = snapshot.themeLight
  symbolPreset.value = snapshot.symbolPreset
  memoryBackend.value = snapshot.memoryBackend
  approvalMode.value = snapshot.approvalMode
  marketplaceAutoUpdate.value = snapshot.marketplaceAutoUpdate
  startupQuiet.value = snapshot.startupQuiet ?? false
  startupShowSplash.value = snapshot.startupShowSplash ?? false
  webSearchEnabled.value = snapshot.webSearchEnabled ?? true
  webSearchEnabledDirty.value = false
  taskMaxConcurrency.value = snapshot.taskMaxConcurrency ?? null
  taskPerCallModel.value = snapshot.taskPerCallModel ?? ''
  taskMaxEffort.value = snapshot.taskMaxEffort ?? ''
  mcpNamespaceThreshold.value = snapshot.mcpNamespaceThreshold ?? null
  hindsightGlobalScope.value = snapshot.hindsightGlobalScope ?? null
  btwInject.value = snapshot.btwInject ?? null
  composerPredictionAlternatives.value = snapshot.composerPredictionAlternatives ?? null
  // updateAuto 不进表单草稿：与「关于」页共用 useOmpAutoUpdate 单例，
  // 各拉一份会形成第二份真源（整份 patch 保存把别处刚开的 true 写回 false）
}

async function load() {
  loading.value = true
  errorText.value = ''
  try {
    apply(await readOmpConfig(settings.activeWorkspace || undefined))
  } catch (error) {
    errorText.value = error instanceof Error ? error.message : String(error)
    toast(t('omp.configLoadFailed', { error: errorText.value }), { type: 'error' })
  } finally {
    loading.value = false
  }
}

/**
 * 模型角色可选的 selector 清单。
 * 被禁用的供应商剔除（模型管理里的启用开关）：禁用后不再出现在候选里，
 * 但已保存的角色绑定原样保留（不静默改用户配置）。
 */
async function fetchModelSelectors() {
  try {
    const models = await listOmpModels(settings.activeWorkspace || undefined)
    const selectors = models.map((model) => model.selector).filter(Boolean)
    modelSelectors.value = filterDisabledSelectors(selectors, settings.disabledProviders)
  } catch {
    // omp 不可用时留空：输入框仍可手填 selector
    modelSelectors.value = []
  }
}

/**
 * 下拉里的展示文本：供应商段换成展示名（models.yml 的 alias 优先），
 * 与模型选择器、用量统计一致。**写入配置的值仍是原样的选择器**——
 * 改的只是界面上怎么念它。
 */
const modelSelectorLabels = computed<Record<string, string>>(() => {
  const aliases = settings.providerAliasMap
  const map: Record<string, string> = {}
  for (const selector of modelSelectors.value) {
    map[selector] = selectorDisplayName(selector, aliases)
  }
  return map
})

function addRole() {
  const unused = OMP_MODEL_ROLES.find((role) => !usedRoles.value.has(role))
  modelRoles.value.push({ role: unused ?? '', selector: '' })
}

function removeRole(index: number) {
  modelRoles.value.splice(index, 1)
}

async function save() {
  // 两条保存路径写的是同一个 config.yml，必须共用一把锁。
  // 各自一个 saving/savingRaw 时两边的按钮互不 disabled，可以同时点：
  // rawDraft 是打开面板时拍的旧快照，后发先至就会把结构化保存刚写进去的
  // 字段整段覆盖回去，表现为「刚保存好的设置又变回去了」。
  if (saving.value || savingRaw.value) return
  saving.value = true
  errorText.value = ''
  try {
    const roles: Record<string, string> = {}
    for (const row of modelRoles.value) {
      const role = row.role.trim()
      const selector = row.selector.trim()
      if (role && selector) roles[role] = selector
    }

    const patch: OmpConfigPatch = {
      modelRoles: roles,
      modelRoleStorage: modelRoleStorage.value,
      themeDark: themeDark.value,
      themeLight: themeLight.value,
      symbolPreset: symbolPreset.value,
      memoryBackend: memoryBackend.value,
      approvalMode: approvalMode.value,
      marketplaceAutoUpdate: marketplaceAutoUpdate.value,
      startupQuiet: startupQuiet.value,
      startupShowSplash: startupShowSplash.value,
      webSearchEnabled: webSearchEnabledDirty.value ? webSearchEnabled.value : undefined,
      // 空输入 = 删键（桌面端会话回退默认 5）；非空则夹到 1..64 再提交
      taskMaxConcurrency:
        taskMaxConcurrency.value === null
          ? null
          : Math.min(64, Math.max(1, Math.round(taskMaxConcurrency.value))),
      taskPerCallModel: taskPerCallModel.value,
      taskMaxEffort: taskMaxEffort.value,
      // 空输入 = 删键（回退 omp 默认 12）；非空则夹到 0..1000 再提交（0 = 禁用聚合）
      mcpNamespaceThreshold:
        mcpNamespaceThreshold.value === null
          ? null
          : Math.min(1000, Math.max(0, Math.round(mcpNamespaceThreshold.value))),
      // 三个布尔开关：未设置（null）时**不提交这个键**。此前无条件传 false，
      // 用户从没点过这个开关、只是在表单里改了别的项，一次保存就把 omp 里
      // 已有的 true 抹成默认 false——配置被静默改写且无从察觉。
      hindsightGlobalScope: hindsightGlobalScope.value ?? undefined,
      btwInject: btwInject.value ?? undefined,
      composerPredictionAlternatives: composerPredictionAlternatives.value ?? undefined,
      // updateAuto 不随整份 patch 提交：由 useOmpAutoUpdate 单例的 set 定点写，
      // 避免本面板的保存把「关于」页刚开的开关覆盖回去
    }

    apply(await saveOmpConfig(patch, settings.activeWorkspace || undefined))
    // 表单保存同样改了 config.yml：同步刷新下方全量浏览器，避免显示陈旧值
    await browserRef.value?.reload()
    toast(t('omp.configSaved'), { type: 'success' })
    requestConfigRefresh()
  } catch (error) {
    errorText.value = error instanceof Error ? error.message : String(error)
    toast(t('omp.configSaveFailed', { error: errorText.value }), { type: 'error' })
  } finally {
    saving.value = false
  }
}

async function saveRaw() {
  // 与 save() 共用同一把锁，理由见上
  if (saving.value || savingRaw.value) return
  savingRaw.value = true
  errorText.value = ''
  try {
    apply(
      await writeOmpConfigRaw(rawDraft.value, rawRevision.value, settings.activeWorkspace || undefined),
    )
    await browserRef.value?.reload()
    toast(t('omp.configSaved'), { type: 'success' })
    requestConfigRefresh()
  } catch (error) {
    // 整份覆盖被拒 = 文件在打开之后被外部改过。绝不能自动重读并覆盖：
    // 用户框里可能正改着别的内容，自动刷新会把这些编辑一起冲掉。
    // 只提示重新读取，让用户自己决定何时拉取、拉取前先把内容复制走。
    if (isConfigConflictError(error)) {
      errorText.value = t('omp.configRawConflict')
      toast(t('omp.configRawConflict'), { type: 'warning' })
      return
    }
    errorText.value = error instanceof Error ? error.message : String(error)
    toast(t('omp.configSaveFailed', { error: errorText.value }), { type: 'error' })
  } finally {
    savingRaw.value = false
  }
}

/** 全量浏览器保存后重载本面板：rawDraft 持有的是旧快照，不重载的话后续 raw 保存会把浏览器改动回滚掉 */
async function onBrowserSaved(): Promise<void> {
  await load()
}

async function openTarget(target: 'explorer' | 'vscode') {
  if (!configDir.value) return
  if (preview) {
    toast(t('omp.previewBanner'), { type: 'warning' })
    return
  }
  try {
    await openInApp(target, configDir.value)
  } catch (error) {
    toast(error instanceof Error ? error.message : t('omp.openFailed'), { type: 'error' })
  }
}

/** 表单覆盖不到的设置项：交给 omp 自己的 CLI 在底部终端里查看 */
function runConfigList() {
  if (preview) {
    toast(t('omp.previewBanner'), { type: 'warning' })
    return
  }
  // 归属口径与工作台一致：设置页没有会话上下文，落到欢迎态（当前工作区）。
  // 面板已开着时不新建 tab，命令投给当前活动终端（与 openWith 的语义一致）。
  terminalStore.openWith('omp config list', `welcome:${settings.activeWorkspace}`, settings.activeWorkspace)
  void router.push('/workbench')
}
</script>

<template>
  <div class="omp-config-panel">
    <section class="config-block">
      <div class="block-head">
        <h3 class="block-title">{{ t('omp.settingsOmpConfig') }}</h3>
        <div class="head-actions">
          <MyButton variant="secondary" outline size="small" :loading="loading" @click="load">
            {{ t('omp.configReload') }}
          </MyButton>
          <MyButton variant="primary" size="small" :loading="saving" :disabled="savingRaw" @click="save">
            {{ t('omp.configSave') }}
          </MyButton>
        </div>
      </div>

      <div class="field-row">
        <span class="field-label">{{ t('omp.configFileLabel') }}</span>
        <div class="field-control">
          <span class="mono-text">{{ configPath || '—' }}</span>
          <el-tag v-if="configPath && !configExists" size="small" type="warning" effect="plain">
            {{ t('omp.configNotExists') }}
          </el-tag>
          <MyButton variant="secondary" outline size="small" @click="openTarget('explorer')">
            {{ t('omp.configOpenFolder') }}
          </MyButton>
          <MyButton variant="secondary" outline size="small" @click="openTarget('vscode')">
            {{ t('omp.configOpenVscode') }}
          </MyButton>
        </div>
      </div>

      <div class="field-row">
        <span class="field-label">{{ t('omp.configProjectLabel') }}</span>
        <div class="field-control">
          <span v-if="projectPath" class="mono-text">{{ projectPath }}</span>
          <el-tag v-else size="small" type="info" effect="plain">{{ t('omp.configProjectNone') }}</el-tag>
        </div>
      </div>
      <p class="block-hint">{{ t('omp.configProjectHint') }}</p>
      <p class="block-hint">{{ t('omp.configRestartHint') }}</p>
      <p v-if="errorText" class="config-error">{{ errorText }}</p>
    </section>

    <section class="config-block">
      <h3 class="block-title">{{ t('omp.configModelRoles') }}</h3>
      <div class="field-row">
        <span class="field-label">{{ t('omp.configRoleStorage') }}</span>
        <div class="field-control">
          <el-select v-model="modelRoleStorage" clearable :placeholder="t('omp.roleStorageGlobal')">
            <el-option v-for="item in OMP_ROLE_STORAGE" :key="item" :label="t(OMP_ROLE_STORAGE_LABEL_KEYS[item])" :value="item" />
          </el-select>
        </div>
      </div>

      <div v-for="(row, index) in modelRoles" :key="index" class="role-row">
        <el-select v-model="row.role" class="role-select" :placeholder="t('omp.configRoleLabel')">
          <el-option v-for="option in roleOptions" :key="option.value" :label="option.label" :value="option.value" :disabled="option.value !== row.role && usedRoles.has(option.value)" />
        </el-select>
        <el-select
          v-model="row.selector"
          class="role-model"
          filterable
          allow-create
          default-first-option
          :placeholder="t('omp.configModelPlaceholder')"
        >
          <el-option
            v-for="selector in modelSelectors"
            :key="selector"
            :label="modelSelectorLabels[selector] || selector"
            :value="selector"
          />
        </el-select>
        <el-button size="small" text type="danger" @click="removeRole(index)">{{ t('omp.remove') }}</el-button>
      </div>

      <MyButton variant="secondary" outline size="small" @click="addRole">{{ t('omp.configAddRole') }}</MyButton>
      <p class="block-hint">{{ t('omp.configModelRolesHint') }}</p>
    </section>

    <section class="config-block">
      <h3 class="block-title">{{ t('omp.configAppearance') }}</h3>
      <div class="field-row">
        <span class="field-label">{{ t('omp.configThemeDark') }}</span>
        <div class="field-control">
          <el-input v-model="themeDark" :placeholder="themeDarkPlaceholder" clearable />
        </div>
      </div>
      <div class="field-row">
        <span class="field-label">{{ t('omp.configThemeLight') }}</span>
        <div class="field-control">
          <el-input v-model="themeLight" :placeholder="themeLightPlaceholder" clearable />
        </div>
      </div>
      <div class="field-row">
        <span class="field-label">{{ t('omp.configSymbolPreset') }}</span>
        <div class="field-control">
          <el-select v-model="symbolPreset" clearable>
            <el-option v-for="item in OMP_SYMBOL_PRESETS" :key="item" :label="t(OMP_SYMBOL_LABEL_KEYS[item])" :value="item" />
          </el-select>
        </div>
      </div>
    </section>

    <section class="config-block">
      <h3 class="block-title">{{ t('omp.configBehavior') }}</h3>
      <div class="field-row">
        <span class="field-label">{{ t('omp.configMemoryBackend') }}</span>
        <div class="field-control">
          <el-select v-model="memoryBackend" clearable>
            <el-option v-for="item in OMP_MEMORY_BACKENDS" :key="item" :label="t(OMP_MEMORY_LABEL_KEYS[item])" :value="item" />
          </el-select>
        </div>
      </div>
      <div class="field-row">
        <span class="field-label">{{ t('omp.configApprovalMode') }}</span>
        <div class="field-control">
          <el-select v-model="approvalMode" clearable>
            <el-option v-for="item in OMP_APPROVAL_MODES" :key="item" :label="t(OMP_APPROVAL_LABEL_KEYS[item])" :value="item" />
          </el-select>
          <span class="field-hint">{{ t('omp.configApprovalHint') }}</span>
        </div>
      </div>
      <!-- 插件自动更新：omp 默认 notify 只写 debug log、TUI 不显示，等于没有反馈。
           这里给显式入口；off 才会真的关掉启动时的市场刷新与版本检查。 -->
      <div class="field-row">
        <span class="field-label">{{ t('omp.configMarketAutoUpdate') }}</span>
        <div class="field-control">
          <el-select v-model="marketplaceAutoUpdate" clearable>
            <el-option
              v-for="item in OMP_MARKETPLACE_AUTO_UPDATE"
              :key="item"
              :label="t(OMP_MARKETPLACE_AUTO_UPDATE_LABEL_KEYS[item])"
              :value="item"
            />
          </el-select>
          <span class="field-hint">{{ t('omp.configMarketAutoUpdateHint') }}</span>
        </div>
      </div>
      <div class="field-row">
        <span class="field-label">{{ t('omp.configStartupQuiet') }}</span>
        <div class="field-control">
          <el-switch v-model="startupQuiet" />
        </div>
      </div>
      <div class="field-row">
        <span class="field-label">{{ t('omp.configStartupSplash') }}</span>
        <div class="field-control">
          <el-switch v-model="startupShowSplash" />
        </div>
      </div>
      <!-- omp 后台自动更新（18.16.0+）：发现新版本时后台装好，下次启动即用上新版。
           与「关于」页共用 useOmpAutoUpdate 单例：点一下即定点写 omp 配置（不走整份保存）。 -->
      <div class="field-row">
        <span class="field-label">{{ t('omp.configUpdateAuto') }}</span>
        <div class="field-control">
          <el-switch
            :model-value="autoUpdate.enabled.value"
            :disabled="!autoUpdate.ready.value"
            @update:model-value="setUpdateAuto"
          />
          <span class="field-hint">{{ t('omp.configUpdateAutoHint') }}</span>
        </div>
      </div>
      <!-- 单会话内子智能体并发上限：防止单一任务一次性铺开太多子智能体
           拖垮模型侧的并发额度。引擎侧是 session 级信号量，按会话各算一份。 -->
      <div class="field-row">
        <span class="field-label">{{ t('omp.configTaskConcurrency') }}</span>
        <div class="field-control">
          <MyNumberField
            v-model="taskMaxConcurrency"
            :min="1"
            :max="64"
            :step="1"
            size="small"
            :aria-label="t('omp.configTaskConcurrency')"
          />
          <span class="field-hint">{{ t('omp.configTaskConcurrencyHint') }}</span>
        </div>
      </div>
      <!-- 子智能体模型指定（18.14.2+）：默认 off。开了之后任务项与 eval 的
           agent()/workpool() 才能把某个确切模型塞给子智能体，否则模型由角色决定。 -->
      <div class="field-row">
        <span class="field-label">{{ t('omp.configTaskPerCallModel') }}</span>
        <div class="field-control">
          <el-select v-model="taskPerCallModel" class="wide-control" clearable>
            <el-option v-for="item in OMP_TASK_PER_CALL_MODES" :key="item" :label="item" :value="item" />
          </el-select>
          <span class="field-hint">{{ t('omp.configTaskPerCallModelHint') }}</span>
        </div>
      </div>
      <!-- 子智能体思考档位上限：压住「派出去的子智能体偷偷用最高档」这类成本意外 -->
      <div class="field-row">
        <span class="field-label">{{ t('omp.configTaskMaxEffort') }}</span>
        <div class="field-control">
          <el-select v-model="taskMaxEffort" class="wide-control" clearable>
            <el-option v-for="item in OMP_EFFORT_ORDER" :key="item" :label="item" :value="item" />
          </el-select>
          <span class="field-hint">{{ t('omp.configTaskMaxEffortHint') }}</span>
        </div>
      </div>
      <!-- MCP 命名空间阈值（19.8.2+）：工具数超过该值的服务器不再逐个暴露工具，
           改成一个 `mcp-<server>` 命令聚合（默认 12；0 = 禁用聚合）。 -->
      <div class="field-row">
        <span class="field-label">{{ t('omp.configMcpNamespaceThreshold') }}</span>
        <div class="field-control">
          <MyNumberField
            v-model="mcpNamespaceThreshold"
            :min="0"
            :max="1000"
            :step="1"
            size="small"
            :aria-label="t('omp.configMcpNamespaceThreshold')"
          />
          <span class="field-hint">{{ t('omp.configMcpNamespaceThresholdHint') }}</span>
        </div>
      </div>
      <!-- 记忆全局作用域（18.16.0+）：hindsight 后端下的跨项目记忆，默认关。
           null = 未设置，开关显示关；点一下即显式设为 true（保存时提交）。 -->
      <div class="field-row">
        <span class="field-label">{{ t('omp.configHindsightGlobalScope') }}</span>
        <div class="field-control">
          <el-switch :model-value="hindsightGlobalScope === true" @update:model-value="hindsightGlobalScope = $event" />
          <span class="field-hint">{{ t('omp.configHindsightGlobalScopeHint') }}</span>
        </div>
      </div>
      <!-- 侧问注入主会话（18.16.0+）：侧问草稿可推送给正在跑的主回合 -->
      <div class="field-row">
        <span class="field-label">{{ t('omp.configBtwInject') }}</span>
        <div class="field-control">
          <el-switch :model-value="btwInject === true" @update:model-value="btwInject = $event" />
          <span class="field-hint">{{ t('omp.configBtwInjectHint') }}</span>
        </div>
      </div>
      <!-- 输入预测多候选（18.16.0+）：一次请求返回最多四个候选，取第一个匹配的 -->
      <div class="field-row">
        <span class="field-label">{{ t('omp.configPredictionAlternatives') }}</span>
        <div class="field-control">
          <el-switch
            :model-value="composerPredictionAlternatives === true"
            @update:model-value="composerPredictionAlternatives = $event"
          />
          <span class="field-hint">{{ t('omp.configPredictionAlternativesHint') }}</span>
        </div>
      </div>
    </section>

    <section class="config-block">
      <h3 class="block-title">{{ t('omp.configWebSearch') }}</h3>
      <div class="field-row">
        <span class="field-label">{{ t('omp.configWebSearchEnabled') }}</span>
        <div class="field-control">
          <el-switch
            :model-value="webSearchEnabled"
            @update:model-value="(value: boolean) => { webSearchEnabled = value; webSearchEnabledDirty = true }"
          />
          <span class="field-hint">{{ t('omp.configWebSearchEnabledHint') }}</span>
        </div>
      </div>
    </section>

    <section class="config-block">
      <h3 class="block-title">{{ t('omp.configAll') }}</h3>
      <OmpConfigBrowser ref="browserRef" @saved="onBrowserSaved" />
    </section>

    <section class="config-block">
      <div class="block-head">
        <h3 class="block-title">{{ t('omp.configAdvanced') }}</h3>
        <MyButton variant="secondary" outline size="small" @click="runConfigList">
          {{ t('omp.configRunList') }}
        </MyButton>
      </div>
      <p class="block-hint">{{ t('omp.configAdvancedHint') }}</p>
      <p class="block-hint block-hint-warn">{{ t('omp.configRawOverwriteHint') }}</p>
      <el-input v-model="rawDraft" type="textarea" :rows="12" spellcheck="false" class="raw-editor" />
      <div class="raw-actions">
        <MyButton variant="primary" size="small" :loading="savingRaw" :disabled="saving" @click="saveRaw">
          {{ t('omp.configSaveRaw') }}
        </MyButton>
      </div>
    </section>
  </div>
</template>

<style scoped lang="scss">
.omp-config-panel {
  display: flex;
  flex-direction: column;
}

.config-block {
  margin-bottom: $space-6;
}

.block-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: $space-2;
  margin-bottom: $space-3;
}

.block-title {
  margin: 0 0 $space-3;
  font-size: $fs-md;
  font-weight: 600;
  color: var(--text-primary);
}

.block-head .block-title {
  margin-bottom: 0;
}

.head-actions {
  display: flex;
  align-items: center;
  gap: $space-2;
}

.field-row {
  display: flex;
  align-items: flex-start;
  gap: $space-4;
  margin-bottom: $space-3;
}

.field-label {
  flex-shrink: 0;
  width: 120px;
  padding-top: 6px;
  font-size: $fs-sm;
  color: var(--text-secondary);
}

.field-control {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: $space-2;
  flex-wrap: wrap;
}

.field-hint {
  font-size: $fs-xs;
  color: var(--text-tertiary);
}

/* field-row 表单控件宽度对齐设置页其他分区的默认口径（MyUI 默认 ~221px）：
   本面板用原生 el-input/el-select，默认撑满 field-control（~758px），
   与基础/外观 tab 的控件宽高都不一致。多选下拉仍走 wide-control。 */
.field-control .el-select:not(.wide-control),
.field-control .el-input:not(.wide-control) {
  width: 221px;
}

.wide-control {
  width: 100%;
  max-width: 420px;
}

.mono-text {
  font-family: $font-mono;
  font-size: $fs-xs;
  color: var(--text-secondary);
  overflow-wrap: anywhere;
}

.block-hint {
  margin: $space-2 0 0;
  font-size: $fs-xs;
  color: var(--text-tertiary);
}

/* 整份覆盖是高危操作：与「点一下省事」的心智预期相反，必须显式警示 */
.block-hint-warn {
  color: var(--warning);
}

.config-error {
  margin: $space-2 0 0;
  font-size: $fs-xs;
  color: var(--danger);
  overflow-wrap: anywhere;
}

/* 模型角色行：角色下拉 + 模型 selector + 删除 */
.role-row {
  display: flex;
  align-items: center;
  gap: $space-2;
  margin-bottom: $space-2;
}

.role-select {
  width: 150px;
  flex-shrink: 0;
}

.role-model {
  flex: 1;
  min-width: 0;
  max-width: 420px;
}

.raw-editor {
  :deep(textarea) {
    font-family: $font-mono;
    font-size: $fs-xs;
    line-height: 1.6;
  }
}

.raw-actions {
  display: flex;
  justify-content: flex-end;
  margin-top: $space-3;
}
</style>
