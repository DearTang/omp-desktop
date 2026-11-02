<script setup lang="ts">
/**
 * OMP 配置：把 `~/.omp/agent/config.yml` 的常用设置做成可视化表单，保存即写回 omp 原生配置。
 *
 * 覆盖：模型角色（modelRoles）/ 角色写入位置 / 主题与图标预设 / 记忆后端 / 工具审批 /
 * 启动项 / Web 搜索 Provider 顺序与排除项；表单未覆盖的键原样保留。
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
import { useOmpTerminalStore } from '@/stores/modules/omp-terminal'
import OmpConfigBrowser from './OmpConfigBrowser.vue'
import {
  OMP_APPROVAL_LABEL_KEYS,
  OMP_APPROVAL_MODES,
  OMP_DEFAULT_THEME_DARK,
  OMP_DEFAULT_THEME_LIGHT,
  OMP_MEMORY_BACKENDS,
  OMP_MEMORY_LABEL_KEYS,
  OMP_MODEL_ROLES,
  OMP_ROLE_LABEL_KEYS,
  OMP_ROLE_STORAGE,
  OMP_ROLE_STORAGE_LABEL_KEYS,
  OMP_SYMBOL_LABEL_KEYS,
  OMP_SYMBOL_PRESETS,
  OMP_WEB_SEARCH_PROVIDERS,
  type OmpModelRole,
} from '@/config/ompSettings'

defineOptions({ name: 'OmpConfigPanel' })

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
const startupQuiet = ref(false)
const startupShowSplash = ref(false)
const webSearchOrder = ref<string[]>([])
const webSearchExclude = ref<string[]>([])
/**
 * 单会话内子智能体并发上限（omp `task.maxConcurrency`）。
 * null = 未设置 → 保存时删键 → 回退 omp 内置默认 32。
 */
const taskMaxConcurrency = ref<number | null>(null)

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
  startupQuiet.value = snapshot.startupQuiet ?? false
  startupShowSplash.value = snapshot.startupShowSplash ?? false
  webSearchOrder.value = [...snapshot.webSearchOrder]
  webSearchExclude.value = [...snapshot.webSearchExclude]
  taskMaxConcurrency.value = snapshot.taskMaxConcurrency ?? null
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
      startupQuiet: startupQuiet.value,
      startupShowSplash: startupShowSplash.value,
      webSearchOrder: webSearchOrder.value,
      webSearchExclude: webSearchExclude.value,
      // 空输入 = 删键（回退引擎默认 32）；非空则夹到 1..64 再提交
      taskMaxConcurrency:
        taskMaxConcurrency.value === null
          ? null
          : Math.min(64, Math.max(1, Math.round(taskMaxConcurrency.value))),
    }

    apply(await saveOmpConfig(patch, settings.activeWorkspace || undefined))
    // 表单保存同样改了 config.yml：同步刷新下方全量浏览器，避免显示陈旧值
    await browserRef.value?.reload()
    toast(t('omp.configSaved'), { type: 'success' })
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
  terminalStore.openWith('omp config list')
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
    </section>

    <section class="config-block">
      <h3 class="block-title">{{ t('omp.configWebSearch') }}</h3>
      <div class="field-row">
        <span class="field-label">{{ t('omp.configWebSearchOrder') }}</span>
        <div class="field-control">
          <el-select v-model="webSearchOrder" class="wide-control" multiple filterable allow-create clearable>
            <el-option v-for="item in OMP_WEB_SEARCH_PROVIDERS" :key="item" :label="item" :value="item" />
          </el-select>
        </div>
      </div>
      <div class="field-row">
        <span class="field-label">{{ t('omp.configWebSearchExclude') }}</span>
        <div class="field-control">
          <el-select v-model="webSearchExclude" class="wide-control" multiple filterable allow-create clearable>
            <el-option v-for="item in OMP_WEB_SEARCH_PROVIDERS" :key="item" :label="item" :value="item" />
          </el-select>
        </div>
      </div>
      <p class="block-hint">{{ t('omp.configWebSearchHint') }}</p>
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
