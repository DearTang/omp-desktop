<script setup lang="ts">
/**
 * 子智能体管理：真实清单（项目 .omp/agents > 用户 ~/.omp/agent/agents > omp 内置），
 * 展示名称/描述/工具白名单/模型，支持搜索、来源筛选、新建、编辑、删除、逐项禁用
 * （禁用写入 omp config.yml 的 task.disabledAgents，由 omp 原生生效）。
 */
import { computed, ref } from 'vue'
import { useLocale } from '@/composables/useLocale'
import { MyButton, MyDialog, MyIcon, MySegmented, MyToggle, confirmDialog, toast } from '@/components/MyUI'
import type { SubagentEntry } from '@/api/omp/types'
import {
  deleteSubagent,
  listCapabilities,
  listOmpModels,
  saveSubagent,
  setSubagentEnabled,
  setSubagentModelOverride,
} from '@/api/omp/commands'
import {
  OMP_MODEL_ROLES,
  OMP_ROLE_LABEL_KEYS,
  SUBAGENT_FOLLOW_MAIN_VALUE,
  normalizeSubagentModelPolicy,
  type SubagentModelPolicy,
} from '@/config/ompSettings'
import { filterDisabledSelectors } from '@/config/ompProviders'
import { selectorDisplayName } from '@/utils/provider-name'
import { allSessions } from '@/services/omp/session-registry'
import { useOmpSettingsStore } from '@/stores/modules/omp-settings'
import { useWorkspaceScopedRefresh } from '@/composables/useWorkspaceScopedRefresh'
import ExpertLibraryDialog from './ExpertLibraryDialog.vue'

const { t } = useLocale()
const settings = useOmpSettingsStore()

/** 编辑对话框的草稿（字符串形态便于直接绑定输入框；保存时再拆成列表） */
interface SubagentDraftForm {
  name: string
  description: string
  tools: string
  model: string
  mcp: string
  skills: string
  systemPrompt: string
}

const entries = ref<SubagentEntry[]>([])
const loading = ref(false)
const loadError = ref('')
const keyword = ref('')
const sourceFilter = ref<'all' | SubagentEntry['source']>('all')
/** 专家角色库导入弹窗 */
const libraryOpen = ref(false)

const dialogVisible = ref(false)
const editing = ref<SubagentEntry | null>(null)
const draft = ref<SubagentDraftForm>({ name: '', description: '', tools: '', model: '', mcp: '', skills: '', systemPrompt: '' })
const modelSelectors = ref<string[]>([])

const policyOptions = computed(() => [
  { value: 'custom', label: t('omp.subagentModelPolicyCustom') },
  { value: 'follow-main', label: t('omp.subagentModelPolicyFollowMain') },
  { value: 'fixed', label: t('omp.subagentModelPolicyFixed') },
])

const modelPolicy = computed<SubagentModelPolicy>({
  get: () => normalizeSubagentModelPolicy(settings.subagentModelPolicy),
  set: (value) => {
    settings.subagentModelPolicy = value
    syncRunningSessions()
  },
})

const fixedModel = computed<string>({
  get: () => settings.subagentFixedModel,
  set: (value) => {
    settings.subagentFixedModel = value?.trim() ?? ''
    syncRunningSessions()
  },
})

const roleAliasOptions = computed(() =>
  OMP_MODEL_ROLES.map((role) => ({
    value: `@${role}`,
    label: `@${role} · ${t(OMP_ROLE_LABEL_KEYS[role])}`,
  })),
)

const modelSelectorLabels = computed<Record<string, string>>(() => {
  const aliases = settings.providerAliasMap
  const map: Record<string, string> = {}
  for (const selector of modelSelectors.value) {
    map[selector] = selectorDisplayName(selector, aliases)
  }
  return map
})

function formatModelLabel(selector: string): string {
  const trimmed = selector.trim()
  if (!trimmed) return ''
  return modelSelectorLabels.value[trimmed] || selectorDisplayName(trimmed, settings.providerAliasMap) || trimmed
}

/** 策略变更时同步全部存活本地会话的 overlay（无需重启即可生效于后续子代理） */
function syncRunningSessions(): void {
  for (const session of allSessions()) {
    void session.syncAgentModelOverrides(true)
  }
}

async function fetchModelSelectors(): Promise<void> {
  const current = selectorGeneration()
  try {
    const models = await listOmpModels(settings.activeWorkspace || undefined)
    if (current !== selectorGeneration()) return // 工作区已切换，迟到的清单丢弃
    const selectors = models.map((model) => model.selector).filter(Boolean)
    modelSelectors.value = filterDisabledSelectors(selectors, settings.disabledProviders)
  } catch {
    if (current !== selectorGeneration()) return
    modelSelectors.value = []
  }
}

// 模型清单按工作区取（项目级供应商配置不同），与条目列表同一套世代刷新
const selectorGeneration = useWorkspaceScopedRefresh(fetchModelSelectors)

/** 当前子代理在「按各自配置」模式下展示的下拉值 */
function entryModelChoice(entry: SubagentEntry): string {
  if (settings.subagentFollowMainNames.includes(entry.name)) return SUBAGENT_FOLLOW_MAIN_VALUE
  return entry.modelOverride ?? ''
}

/** 子代理定义自身的默认模型说明（用于下拉占位提示） */
function entryDefaultPlaceholder(entry: SubagentEntry): string {
  if (entry.model?.trim()) {
    return t('omp.subagentModelUseDefault', { model: formatModelLabel(entry.model) })
  }
  return t('omp.subagentModelInheritDefault')
}

/** 全局策略接管时的单行展示文案 */
const globalOverrideBanner = computed(() => {
  if (modelPolicy.value === 'follow-main') return t('omp.subagentModelGlobalFollowMain')
  if (modelPolicy.value === 'fixed') {
    return fixedModel.value
      ? t('omp.subagentModelGlobalFixed', { model: formatModelLabel(fixedModel.value) })
      : t('omp.subagentModelGlobalFixedUnset')
  }
  return ''
})

async function onEntryModelChange(entry: SubagentEntry, raw: string | null | undefined): Promise<void> {
  const value = (raw ?? '').trim()
  try {
    if (value === SUBAGENT_FOLLOW_MAIN_VALUE) {
      // 先写盘再改本地标记：失败时界面不能显示成已生效
      if (entry.modelOverride) {
        await setSubagentModelOverride(entry.name, null)
        entry.modelOverride = undefined
      }
      settings.setSubagentFollowMain(entry.name, true)
      syncRunningSessions()
      toast(t('omp.subagentModelUpdated'), { type: 'success' })
      return
    }
    await setSubagentModelOverride(entry.name, value || null)
    if (settings.subagentFollowMainNames.includes(entry.name)) {
      settings.setSubagentFollowMain(entry.name, false)
    }
    entry.modelOverride = value || undefined
    syncRunningSessions()
    toast(t('omp.subagentModelUpdated'), { type: 'success' })
  } catch (error) {
    toast(error instanceof Error ? error.message : t('omp.capLoadFailed'), { type: 'error' })
  }
}

const sourceOptions = computed(() => {
  const present = new Set(entries.value.map((entry) => entry.source))
  const options: Array<{ value: 'all' | SubagentEntry['source']; label: string }> = [{ value: 'all', label: t('omp.capFilterAll') }]
  if (present.has('project')) options.push({ value: 'project', label: t('omp.capSourceProject') })
  if (present.has('user')) options.push({ value: 'user', label: t('omp.capSourceUser') })
  // 插件（Claude 市场插件带的 agent）：omp 的发现顺序在用户目录之后、内置之前
  if (present.has('plugin')) options.push({ value: 'plugin', label: t('omp.capSourcePlugin') })
  if (present.has('bundled')) options.push({ value: 'bundled', label: t('omp.capSourceBundled') })
  return options
})

const filtered = computed(() => {
  const query = keyword.value.trim().toLowerCase()
  return entries.value.filter((entry) => {
    if (sourceFilter.value !== 'all' && entry.source !== sourceFilter.value) return false
    if (!query) return true
    return entry.name.toLowerCase().includes(query) || entry.description.toLowerCase().includes(query)
  })
})

// 仅 user 目录的条目可编辑/删除：后端 save_subagent 只写用户目录、
// find_agent_file 只搜用户目录，project 条目操作会静默失效（保存被项目同名遮蔽）或必然报错
const fileBacked = (entry: SubagentEntry) => entry.source === 'user'

/**
 * 已占用名字的全集（不限来源）：项目级 `.omp/agents/<id>.md` 的优先级高于用户级，
 * 撞上同名时写进去也会被遮蔽——这类名字一律按「已导入」跳过，不写没用的文件。
 */
const takenNames = computed(() => entries.value.map((entry) => entry.name))

function sourceLabel(entry: SubagentEntry): string {
  if (entry.source === 'project') return t('omp.capSourceProject')
  if (entry.source === 'user') return t('omp.capSourceUser')
  // 插件条目带上插件名：装了多个插件时，光「插件」两个字看不出是哪来的
  if (entry.source === 'plugin') {
    return entry.pluginName ? `${t('omp.capSourcePlugin')} · ${entry.pluginName}` : t('omp.capSourcePlugin')
  }
  return t('omp.capSourceBundled')
}

function toolsLabel(entry: SubagentEntry): string {
  if (!entry.tools.length) return t('omp.subagentToolsAll')
  return t('omp.subagentToolCount', { n: entry.tools.length })
}

const generation = useWorkspaceScopedRefresh(refresh)

async function refresh() {
  const current = generation()
  loading.value = true
  loadError.value = ''
  try {
    const snapshot = await listCapabilities(settings.activeWorkspace || undefined)
    if (current !== generation()) return // 已被工作区切换后的请求取代，丢弃迟到结果
    entries.value = snapshot.subagents
  } catch (error) {
    if (current !== generation()) return
    loadError.value = error instanceof Error ? error.message : t('omp.capLoadFailed')
  } finally {
    if (current !== generation()) return
    loading.value = false
  }
}

function openCreate() {
  editing.value = null
  draft.value = { name: '', description: '', tools: '', model: '', mcp: '', skills: '', systemPrompt: '' }
  dialogVisible.value = true
}

function openEdit(entry: SubagentEntry) {
  editing.value = entry
  draft.value = {
    name: entry.name,
    description: entry.description,
    tools: entry.tools.join(', '),
    model: entry.model ?? '',
    mcp: entry.mcp ?? '',
    skills: entry.skills ?? '',
    systemPrompt: entry.systemPrompt,
  }
  dialogVisible.value = true
}

async function confirmSave() {
  const name = draft.value.name.trim()
  const description = draft.value.description.trim()
  if (!name || !description) {
    toast(t('omp.subagentRequired'), { type: 'warning' })
    return
  }
  try {
    await saveSubagent({
      name,
      description,
      tools: draft.value.tools.split(/[,，]/).map((tool) => tool.trim()).filter(Boolean),
      model: draft.value.model.trim() || undefined,
      mcp: draft.value.mcp.trim() || undefined,
      skills: draft.value.skills.trim() || undefined,
      systemPrompt: draft.value.systemPrompt,
      // 编辑既有条目时把 GUI 表达不了的字段原样带回：Rust 侧整份重写文件，
      // 缺省即抹掉（专家团主理人的 spawns、思考等级都在这里）
      spawns: editing.value?.spawns,
      thinkingLevel: editing.value?.thinkingLevel,
    })
    dialogVisible.value = false
    toast(t('omp.subagentSaved'), { type: 'success' })
    await refresh()
  } catch (error) {
    toast(error instanceof Error ? error.message : t('omp.capLoadFailed'), { type: 'error' })
  }
}

async function toggle(entry: SubagentEntry, enabled: boolean) {
  try {
    await setSubagentEnabled(entry.name, enabled)
    entry.disabled = !enabled
  } catch (error) {
    toast(error instanceof Error ? error.message : t('omp.capLoadFailed'), { type: 'error' })
  }
}

async function remove(entry: SubagentEntry) {
  if (!fileBacked(entry)) {
    toast(t('omp.subagentFileOnly'), { type: 'info' })
    return
  }
  const confirmed = await confirmDialog({
    title: t('omp.subagentRemoveTitle'),
    message: t('omp.subagentRemoveConfirm', { name: entry.name }),
    type: 'warning',
  })
  if (!confirmed) return
  try {
    await deleteSubagent(entry.name)
    toast(t('omp.subagentRemoved'), { type: 'info' })
    await refresh()
  } catch (error) {
    toast(error instanceof Error ? error.message : t('omp.capLoadFailed'), { type: 'error' })
  }
}
</script>

<template>
  <div class="cap-panel">
    <div class="cap-head">
      <div class="cap-head-main">
        <h3 class="cap-title">{{ t('omp.settingsSubagents') }}</h3>
        <span class="cap-count">{{ t('omp.subagentInstalled', { n: entries.length }) }}</span>
      </div>
      <div class="cap-head-tools">
        <el-input v-model="keyword" :placeholder="t('omp.capSearchPlaceholder')" clearable size="small" class="cap-search">
          <template #prefix><MyIcon name="Search" /></template>
        </el-input>
        <MyButton variant="secondary" size="small" :loading="loading" @click="refresh">{{ t('omp.capRefresh') }}</MyButton>
        <MyButton size="small" @click="openCreate">{{ t('omp.subagentNew') }}</MyButton>
        <MyButton v-if="settings.expertLibraryEnabled" variant="secondary" size="small" @click="libraryOpen = true">
          <template #prefix><MyIcon name="Download" /></template>
          {{ t('omp.subagentImportLibrary') }}
        </MyButton>
      </div>
    </div>

    <!-- 子代理模型策略：全局三档（按各自配置 / 全部同主模型 / 统一指定模型），与下方每条覆写配合 -->
    <div class="subagent-model-policy">
      <div class="policy-head">
        <span class="policy-label">{{ t('omp.subagentModelPolicyLabel') }}</span>
        <MySegmented v-model="modelPolicy" :options="policyOptions" size="small" />
        <el-select
          v-if="modelPolicy === 'fixed'"
          v-model="fixedModel"
          class="policy-model-select"
          size="small"
          filterable
          allow-create
          clearable
          default-first-option
          :placeholder="t('omp.subagentModelFixedPlaceholder')"
        >
          <el-option-group :label="t('omp.subagentModelGroupRoles')">
            <el-option v-for="role in roleAliasOptions" :key="role.value" :label="role.label" :value="role.value" />
          </el-option-group>
          <el-option-group v-if="modelSelectors.length" :label="t('omp.subagentModelGroupModels')">
            <el-option
              v-for="selector in modelSelectors"
              :key="selector"
              :label="modelSelectorLabels[selector] || selector"
              :value="selector"
            />
          </el-option-group>
        </el-select>
      </div>
      <p class="policy-hint">{{ t('omp.subagentModelPolicyHint') }}</p>
    </div>

    <!-- 专家库功能门（默认关闭）：关掉只藏入口，服务与弹窗代码保留 -->
    <div class="cap-feature-row">
      <span class="cap-feature-label">{{ t('omp.expertLibraryFeatureToggle') }}</span>
      <MyToggle v-model="settings.expertLibraryEnabled" :aria-label="t('omp.expertLibraryFeatureToggle')" />
      <span class="cap-feature-hint">{{ t('omp.expertLibraryFeatureHint') }}</span>
    </div>

    <div v-if="sourceOptions.length > 1" class="cap-filters">
      <button
        v-for="option in sourceOptions"
        :key="option.value"
        type="button"
        class="cap-chip"
        :class="{ active: sourceFilter === option.value }"
        @click="sourceFilter = option.value"
      >
        {{ option.label }}
      </button>
    </div>

    <p v-if="loadError" class="cap-error">{{ loadError }}</p>

    <div v-if="filtered.length === 0 && !loading" class="cap-empty">
      <p class="cap-empty-text">{{ t('omp.subagentEmpty') }}</p>
      <MyButton size="small" @click="openCreate">{{ t('omp.subagentNew') }}</MyButton>
    </div>

    <div v-else class="cap-list" v-loading="loading">
      <div v-for="entry in filtered" :key="entry.source + entry.name" class="cap-row" :class="{ disabled: entry.disabled }">
        <div class="cap-row-main">
          <div class="cap-row-title">
            <span class="cap-name">{{ entry.name }}</span>
            <el-tag size="small" effect="plain" :type="entry.source === 'bundled' ? 'info' : entry.source === 'project' ? 'warning' : 'success'">
              {{ sourceLabel(entry) }}
            </el-tag>
            <span class="cap-meta">{{ toolsLabel(entry) }}</span>
            <span v-if="entry.model" class="cap-meta mono">{{ entry.model }}</span>
          </div>
          <p class="cap-desc">{{ entry.description || '—' }}</p>
          <p v-if="fileBacked(entry) && entry.tools.length" class="cap-tools mono">{{ entry.tools.join(' · ') }}</p>
          <!-- 单子代理模型配置：支持内置、插件、项目与用户全部来源 -->
          <div class="cap-model-row">
            <span class="cap-model-label">{{ t('omp.subagentModel') }}</span>
            <span v-if="modelPolicy !== 'custom'" class="cap-model-global">{{ globalOverrideBanner }}</span>
            <el-select
              v-else
              :model-value="entryModelChoice(entry)"
              class="cap-model-select"
              size="small"
              filterable
              allow-create
              clearable
              default-first-option
              :placeholder="entryDefaultPlaceholder(entry)"
              @update:model-value="(val: string) => onEntryModelChange(entry, val)"
            >
              <el-option :label="entryDefaultPlaceholder(entry)" value="" />
              <el-option :label="t('omp.subagentModelFollowMainOption')" :value="SUBAGENT_FOLLOW_MAIN_VALUE" />
              <el-option-group :label="t('omp.subagentModelGroupRoles')">
                <el-option v-for="role in roleAliasOptions" :key="role.value" :label="role.label" :value="role.value" />
              </el-option-group>
              <el-option-group v-if="modelSelectors.length" :label="t('omp.subagentModelGroupModels')">
                <el-option
                  v-for="selector in modelSelectors"
                  :key="selector"
                  :label="modelSelectorLabels[selector] || selector"
                  :value="selector"
                />
              </el-option-group>
            </el-select>
          </div>
        </div>
        <div class="cap-row-actions">
          <el-switch :model-value="!entry.disabled" size="small" @change="(value: string | number | boolean) => toggle(entry, Boolean(value))" />
          <span class="cap-action-buttons">
            <el-button v-if="fileBacked(entry)" size="small" text @click="openEdit(entry)">{{ t('omp.capEdit') }}</el-button>
            <el-button v-if="fileBacked(entry)" size="small" text type="danger" @click="remove(entry)">{{ t('omp.remove') }}</el-button>
          </span>
        </div>
      </div>
    </div>

    <MyDialog v-model="dialogVisible" :title="editing ? t('omp.capEdit') : t('omp.subagentNew')" width="560px" appendToBody dismissable>
      <el-form label-width="92px">
        <el-form-item :label="t('omp.subagentName')" required>
          <el-input v-model="draft.name" :disabled="Boolean(editing)" :placeholder="t('omp.subagentNamePlaceholder')" />
        </el-form-item>
        <el-form-item :label="t('omp.subagentDesc')" required>
          <el-input v-model="draft.description" :placeholder="t('omp.subagentDescPlaceholder')" />
        </el-form-item>
        <el-form-item :label="t('omp.subagentTools')">
          <el-input v-model="draft.tools" :placeholder="t('omp.subagentToolsPlaceholder')" />
        </el-form-item>
        <el-form-item :label="t('omp.subagentModel')" class="dialog-model-item">
          <el-select
            v-model="draft.model"
            class="dialog-model-select"
            popper-class="subagent-dialog-select-popper"
            :teleported="false"
            filterable
            allow-create
            clearable
            default-first-option
            :placeholder="t('omp.subagentModelPlaceholder')"
          >
            <el-option-group :label="t('omp.subagentModelGroupRoles')">
              <el-option v-for="role in roleAliasOptions" :key="role.value" :label="role.label" :value="role.value" />
            </el-option-group>
            <el-option-group v-if="modelSelectors.length" :label="t('omp.subagentModelGroupModels')">
              <el-option
                v-for="selector in modelSelectors"
                :key="selector"
                :label="modelSelectorLabels[selector] || selector"
                :value="selector"
              />
            </el-option-group>
          </el-select>
        </el-form-item>
        <el-form-item :label="t('omp.subagentMcp')">
          <el-input v-model="draft.mcp" :placeholder="t('omp.subagentMcpPlaceholder')" />
        </el-form-item>
        <el-form-item :label="t('omp.subagentSkills')">
          <el-input v-model="draft.skills" :placeholder="t('omp.subagentSkillsPlaceholder')" />
        </el-form-item>
        <el-form-item :label="t('omp.subagentPrompt')">
          <el-input v-model="draft.systemPrompt" type="textarea" :rows="7" :placeholder="t('omp.subagentPromptPlaceholder')" />
        </el-form-item>
      </el-form>
      <template #footer>
        <MyButton @click="dialogVisible = false">{{ t('common.cancel') }}</MyButton>
        <MyButton variant="primary" @click="confirmSave">{{ t('common.confirm') }}</MyButton>
      </template>
    </MyDialog>

    <!-- 专家角色库：装完刷新本列表，新条目就地可见（受功能开关控制，默认关闭） -->
    <ExpertLibraryDialog v-if="settings.expertLibraryEnabled" v-model="libraryOpen" :installed-names="takenNames" @imported="refresh" />
  </div>
</template>

<style scoped lang="scss">
.cap-panel {
  display: flex;
  flex-direction: column;
  gap: $space-3;
}

.cap-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: $space-3;
  flex-wrap: wrap;
}

.subagent-model-policy {
  display: flex;
  flex-direction: column;
  gap: $space-1;
  padding: $space-3;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-md;
  background: var(--bg-surface);
}

.policy-head {
  display: flex;
  align-items: center;
  gap: $space-2;
  flex-wrap: wrap;
}

.policy-label {
  font-size: $fs-sm;
  font-weight: 600;
  color: var(--text-primary);
}

.policy-model-select {
  min-width: 240px;
  max-width: 340px;
  flex: 1;
}

.policy-hint {
  margin: 0;
  font-size: $fs-xs;
  color: var(--text-tertiary);
}

.cap-model-row {
  display: flex;
  align-items: center;
  gap: $space-2;
  margin-top: $space-2;
}

.cap-model-label {
  font-size: $fs-xs;
  color: var(--text-tertiary);
  flex-shrink: 0;
}

.cap-model-global {
  font-size: $fs-xs;
  color: var(--accent);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.cap-model-select {
  flex: 1;
  min-width: 0;
}

.dialog-model-item {
  position: relative;
  z-index: 10;
}

.dialog-model-select {
  width: 100%;
}

/* 弹窗内下拉不 teleport 到 body 之外，抬升所在表单项层级并用实底令牌避免透出下方表单文字 */
:global(.el-popper.subagent-dialog-select-popper),
:global(.el-popper.is-light.subagent-dialog-select-popper) {
  --el-bg-color-overlay: var(--bg-overlay);
  z-index: 4000 !important;
  background: var(--bg-overlay) !important;
}

/* 功能门行：标签 + 开关 + 说明，与列表区分开 */
.cap-feature-row {
  display: flex;
  align-items: center;
  gap: $space-2;
  flex-wrap: wrap;
}

.cap-feature-label {
  font-size: $fs-sm;
  color: var(--text-primary);
}

.cap-feature-hint {
  font-size: $fs-xs;
  color: var(--text-secondary);
}

.cap-head-main {
  display: flex;
  align-items: baseline;
  gap: $space-2;
}

.cap-title {
  margin: 0;
  font-size: $fs-md;
  font-weight: 600;
  color: var(--text-primary);
}

.cap-count {
  font-size: $fs-xs;
  color: var(--text-tertiary);
}

.cap-head-tools {
  display: flex;
  align-items: center;
  gap: $space-2;
}

.cap-search {
  width: 220px;
}

.cap-filters {
  display: flex;
  gap: $space-2;
}

.cap-chip {
  padding: 2px 10px;
  border: 1px solid var(--border-subtle);
  border-radius: 999px;
  background: var(--bg-surface);
  font-size: $fs-xs;
  color: var(--text-secondary);
  cursor: pointer;

  &.active {
    border-color: var(--accent);
    color: var(--accent);
  }
}

.cap-error {
  margin: 0;
  font-size: $fs-xs;
  color: var(--danger, #f56c6c);
}

.cap-empty {
  padding: $space-8 $space-4;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: $space-3;
  border: 1px dashed var(--border-subtle);
  border-radius: $radius-md;
}

.cap-empty-text {
  margin: 0;
  font-size: $fs-sm;
  color: var(--text-tertiary);
}

.cap-list {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(280px, 1fr));
  gap: $space-2;
  min-height: 60px;
  align-items: stretch;
}

.cap-row {
  display: flex;
  flex-direction: column;
  gap: $space-2;
  padding: $space-3;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-md;
  background: var(--bg-surface);
  min-width: 0;

  &.disabled {
    opacity: 0.6;
  }
}

.cap-row-main {
  flex: 1;
  min-width: 0;
}

.cap-row-title {
  display: flex;
  align-items: center;
  gap: $space-2;
  flex-wrap: wrap;
}

.cap-name {
  font-size: $fs-sm;
  font-weight: 600;
  color: var(--text-primary);
}

.cap-meta {
  font-size: $fs-xs;
  color: var(--text-tertiary);
}

.cap-desc {
  margin: $space-1 0 0;
  font-size: $fs-xs;
  color: var(--text-secondary);
  overflow: hidden;
  text-overflow: ellipsis;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
}

.cap-tools {
  margin: $space-1 0 0;
  font-size: $fs-xs;
  color: var(--text-disabled);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.mono {
  font-family: $font-mono;
}

.cap-row-actions {
  display: flex;
  align-items: center;
  gap: $space-1;
  margin-top: auto;
}

.cap-action-buttons {
  display: flex;
  align-items: center;
  gap: $space-1;
  margin-left: auto;
}
</style>
