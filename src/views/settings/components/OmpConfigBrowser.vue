<script setup lang="ts">
/**
 * 全量设置浏览器：直接渲染 `omp config list` 的全部设置项。
 *
 * 与上方「常用设置」表单的区别：这里不写死任何字段名——分组（tab）、值类型、枚举取值
 * 全部来自 omp 自身，因此 omp 升级新增 / 改名设置项后无需改动桌面端即可展示与编辑。
 * 控件按类型选择（开关 / 数字 / 枚举下拉 / 文本 / 字符串数组 / JSON），
 * 改动本地暂存，统一提交；值留空即删除该键，回退到 omp 内置默认值。
 */
import { computed, onMounted, ref } from 'vue'
import { useLocale } from '@/composables/useLocale'
import {
  MyButton,
  MyCheckbox,
  MyCollapse,
  MyInput,
  MyNumberField,
  MySelect,
  MyTag,
  MyTextArea,
  MyToggle,
  toast,
} from '@/components/MyUI'
import type { MyCollapseItem, SelectOption } from '@/components/MyUI'
import { listOmpConfigEntries, saveOmpConfigEntries } from '@/api/omp/commands'
import { requestConfigRefresh } from '@/services/omp/config-refresh'
import { canInvokeCommands, isTauriRuntime } from '@/api/omp/bridge'
import type { OmpConfigEntry, OmpConfigEntryPatch } from '@/api/omp/types'
import { useOmpSettingsStore } from '@/stores/modules/omp-settings'
import { isCapabilityConfigEntry, matchesConfigSearch } from '@/services/omp/config-capabilities'

defineOptions({ name: 'OmpConfigBrowser' })

const { t } = useLocale()
const settings = useOmpSettingsStore()
const preview = !canInvokeCommands()

const loading = ref(false)
const saving = ref(false)
const errorText = ref('')
const entries = ref<OmpConfigEntry[]>([])

/** 编辑中的值：key → 文本值（与 entries 中的原始值比对得出改动） */
const draft = ref<Record<string, string>>({})

const keyword = ref('')
const groupFilter = ref('')
const onlyChanged = ref(false)
const capabilityOnly = ref(false)
/** 折叠面板的展开项（搜索时由匹配结果接管） */
const expanded = ref<string[]>([])

function currentValue(entry: OmpConfigEntry): string {
  const value = draft.value[entry.key]
  return value === undefined ? entry.value : value
}

function setValue(entry: OmpConfigEntry, value: string): void {
  draft.value = { ...draft.value, [entry.key]: value }
}

function isChanged(entry: OmpConfigEntry): boolean {
  return currentValue(entry) !== entry.value
}

const dirtyKeys = computed(() => entries.value.filter(isChanged).map((entry) => entry.key))
const dirtyCount = computed(() => dirtyKeys.value.length)

function tabLabel(tab: string): string {
  const key = `omp.configTab${tab.charAt(0).toUpperCase()}${tab.slice(1)}`
  const label = t(key)
  return label === key ? tab : label
}

/** 数组项全为字符串时用多选下拉编辑，否则退回 JSON 文本 */
function stringArrayItems(entry: OmpConfigEntry): string[] | null {
  const raw = currentValue(entry)
  if (!raw) return []
  try {
    const parsed: unknown = JSON.parse(raw)
    if (Array.isArray(parsed) && parsed.every((item) => typeof item === 'string')) {
      return parsed as string[]
    }
  } catch {
    // 非 JSON：按逗号分隔容忍手填
  }
  return null
}

function setArrayItems(entry: OmpConfigEntry, items: string[]): void {
  setValue(entry, JSON.stringify(items))
}

function jsonError(entry: OmpConfigEntry): string {
  // 只有 array / record 把值存成 JSON 文本；string/number/boolean/enum
  // 原样透传给 omp，做 JSON.parse 校验会误杀合法值（如 Windows 路径）。
  if (entry.kind !== 'array' && entry.kind !== 'record') return ''
  const raw = currentValue(entry)
  if (!raw) return ''
  try {
    const parsed: unknown = JSON.parse(raw)
    if (entry.kind === 'array' && !Array.isArray(parsed)) return t('omp.configJsonInvalid', { error: 'not an array' })
    if (entry.kind === 'record' && (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed))) {
      return t('omp.configJsonInvalid', { error: 'not an object' })
    }
    return ''
  } catch (error) {
    return t('omp.configJsonInvalid', { error: error instanceof Error ? error.message : String(error) })
  }
}

const filtered = computed(() => {
  const text = keyword.value.trim().toLowerCase()
  return entries.value.filter((entry) => {
    if (groupFilter.value && entry.tab !== groupFilter.value) return false
    if (onlyChanged.value && !isChanged(entry)) return false
    if (capabilityOnly.value && !isCapabilityConfigEntry(entry)) return false
    return matchesConfigSearch(entry, text)
  })
})

const groups = computed(() => {
  const map = new Map<string, OmpConfigEntry[]>()
  for (const entry of filtered.value) {
    const list = map.get(entry.tab)
    if (list) list.push(entry)
    else map.set(entry.tab, [entry])
  }
  return [...map.entries()].map(([tab, items]) => ({ tab, label: tabLabel(tab), items }))
})

/** 搜索或能力过滤时自动展开命中分组，否则沿用用户手动展开项 */
const activeCollapse = computed(() =>
  keyword.value.trim() || capabilityOnly.value ? groups.value.map((group) => group.tab) : expanded.value,
)

/** 折叠面板行：name 驱动展开态，group 随行携带供 #title/#item 插槽取数 */
type CollapseRow = MyCollapseItem & { group: (typeof groups.value)[number] }

const collapseRows = computed<CollapseRow[]>(() =>
  groups.value.map((group) => ({ name: group.tab, group })),
)

function collapseRow(item: MyCollapseItem): CollapseRow['group'] | undefined {
  return (item as CollapseRow).group
}

function enumOptions(options: string[]): SelectOption[] {
  return options.map((option) => ({ label: option, value: option }))
}

const groupOptions = computed(() => {
  const tabs = [...new Set(entries.value.map((entry) => entry.tab))].sort()
  return tabs.map((tab) => ({ value: tab, label: tabLabel(tab) }))
})

const groupFilterOptions = computed<SelectOption[]>(() => [
  { value: '', label: t('omp.configGroupAll') },
  ...groupOptions.value,
])

async function load(): Promise<void> {
  loading.value = true
  errorText.value = ''
  try {
    entries.value = await listOmpConfigEntries(settings.activeWorkspace || undefined)
    draft.value = {}
  } catch (error) {
    errorText.value = error instanceof Error ? error.message : String(error)
    toast(t('omp.configEntriesLoadFailed', { error: errorText.value }), { type: 'error' })
  } finally {
    loading.value = false
  }
}

function resetRow(entry: OmpConfigEntry): void {
  setValue(entry, '')
}

async function save(): Promise<void> {
  const patches: OmpConfigEntryPatch[] = []
  for (const entry of entries.value) {
    if (!isChanged(entry)) continue
    // 界面上已经标红报「JSON 非法」的 array/record 值不能写进 config.yml：
    // omp 下次启动解析该键的行为不可预期。整批阻断并指出第一个出错项。
    const invalid = jsonError(entry)
    if (invalid) {
      toast(t('omp.configJsonInvalid', { error: entry.key }), { type: 'warning' })
      return
    }
    patches.push({ key: entry.key, kind: entry.kind, value: currentValue(entry) })
  }
  if (!patches.length) return

  saving.value = true
  errorText.value = ''
  try {
    await saveOmpConfigEntries(patches, settings.activeWorkspace || undefined)
    toast(t('omp.configEntriesSaved', { n: patches.length }), { type: 'success' })
    await load()
    emit('saved')
    requestConfigRefresh()
  } catch (error) {
    errorText.value = error instanceof Error ? error.message : String(error)
    toast(t('omp.configSaveFailed', { error: errorText.value }), { type: 'error' })
  } finally {
    saving.value = false
  }
}

onMounted(() => {
  void load()
})

/** 保存成功后通知宿主：面板的 raw 编辑器等本地快照必须重载，防止旧快照回写把浏览器改动覆盖 */
const emit = defineEmits<{ saved: [] }>()

defineExpose({ reload: load })
</script>

<template>
  <div class="config-browser">
    <div class="browser-toolbar">
      <MyInput v-model="keyword" size="small" class="toolbar-search" :placeholder="t('omp.configSearch')" />
      <MySelect
        v-model="groupFilter"
        :options="groupFilterOptions"
        size="small"
        class="toolbar-group"
        :placeholder="t('omp.configGroupAll')"
        :filterable="false"
      />
      <MyCheckbox v-model="onlyChanged" size="small">{{ t('omp.configOnlyChanged') }}</MyCheckbox>
      <MyCheckbox v-model="capabilityOnly" size="small">{{ t('omp.configCapabilityOnly') }}</MyCheckbox>
      <div class="toolbar-spacer" />
      <MyTag v-if="dirtyCount" size="small" type="warning" effect="plain">
        {{ t('omp.configEntriesDirty', { n: dirtyCount }) }}
      </MyTag>
      <MyButton variant="secondary" outline size="small" :loading="loading" @click="load">
        {{ t('omp.configReload') }}
      </MyButton>
      <MyButton variant="primary" size="small" :loading="saving" :disabled="!dirtyCount" @click="save">
        {{ t('omp.configSaveEntries') }}
      </MyButton>
    </div>

    <p class="block-hint">{{ t('omp.configAllHint') }}</p>
    <p v-if="errorText" class="config-error">{{ errorText }}</p>

    <p v-if="!loading && !filtered.length" class="block-hint">{{ t('omp.configEntriesEmpty') }}</p>

    <MyCollapse
      v-if="groups.length"
      :model-value="activeCollapse"
      :items="collapseRows"
      class="group-collapse"
      @update:model-value="(value: unknown) => (expanded = value as string[])"
    >
      <template #title="{ item }">
        <span class="group-title">{{ collapseRow(item)?.label }}</span>
        <span class="group-count">{{ collapseRow(item)?.items.length }}</span>
      </template>
      <template #item="{ item }">
        <div v-for="entry in collapseRow(item)!.items" :key="entry.key" class="entry-row">
          <div class="entry-key">
            <span class="key-text" :title="entry.key">{{ entry.key }}</span>
            <MyTag v-if="!entry.set && !isChanged(entry)" size="small" effect="plain">{{ t('omp.configUnset') }}</MyTag>
            <MyTag v-else-if="isChanged(entry)" size="small" type="warning" effect="plain">{{ t('omp.configOnlyChanged') }}</MyTag>
          </div>

          <div class="entry-control">
            <!-- 敏感项：omp 不回显，只允许清空重置 -->
            <template v-if="entry.redacted">
              <span class="entry-secret">{{ t('omp.configRedacted') }}</span>
            </template>

            <template v-else-if="entry.kind === 'boolean'">
              <MyToggle
                :model-value="currentValue(entry) === 'true'"
                @update:model-value="(value: boolean | string | number) => setValue(entry, value ? 'true' : 'false')"
              />
            </template>

            <template v-else-if="entry.kind === 'number'">
              <MyNumberField
                :model-value="currentValue(entry) === '' ? null : Number(currentValue(entry))"
                size="small"
                class="control-number"
                @update:model-value="(value: number | null) => setValue(entry, value === undefined || value === null ? '' : String(value))"
              />
            </template>

            <template v-else-if="entry.kind === 'enum'">
              <MySelect
                :model-value="currentValue(entry)"
                :options="enumOptions(entry.options)"
                size="small"
                class="control-select"
                @update:model-value="(value: unknown) => setValue(entry, (value as string) ?? '')"
              />
            </template>

            <template v-else-if="entry.kind === 'array' && stringArrayItems(entry)">
              <MySelect
                :model-value="stringArrayItems(entry) ?? []"
                size="small"
                class="control-wide"
                multiple
                allow-create
                default-first-option
                @update:model-value="(value: unknown) => setArrayItems(entry, value as string[])"
              />
            </template>

            <template v-else-if="entry.kind === 'array' || entry.kind === 'record'">
              <div class="json-field">
                <MyTextArea
                  :model-value="currentValue(entry)"
                  :rows="2"
                  size="small"
                  spellcheck="false"
                  @update:model-value="(value: string) => setValue(entry, value)"
                />
                <span v-if="jsonError(entry)" class="entry-error">{{ jsonError(entry) }}</span>
              </div>
            </template>

            <template v-else>
              <MyInput
                :model-value="currentValue(entry)"
                size="small"
                class="control-wide"
                @update:model-value="(value: string) => setValue(entry, value)"
              />
            </template>

            <span class="entry-kind">{{ entry.kind }}</span>
            <MyButton size="small" variant="ghost" :disabled="!isChanged(entry) && !entry.set" @click="resetRow(entry)">
              {{ t('omp.configResetItem') }}
            </MyButton>
          </div>
        </div>
      </template>
    </MyCollapse>

    <p v-if="preview" class="block-hint">{{ t('omp.previewBanner') }}</p>
    <p class="block-hint">{{ t('omp.configValueHint') }}</p>
  </div>
</template>

<style scoped lang="scss">
.config-browser {
  display: flex;
  flex-direction: column;
}

.browser-toolbar {
  display: flex;
  align-items: center;
  gap: $space-2;
  margin-bottom: $space-3;
  flex-wrap: wrap;
}

.toolbar-search {
  width: 240px;
}

.toolbar-group {
  width: 160px;
}

.toolbar-spacer {
  flex: 1;
  min-width: 0;
}

.group-collapse {
  margin-top: $space-2;
}

.group-title {
  font-size: $fs-sm;
  font-weight: 600;
  color: var(--text-primary);
}

.group-count {
  margin-left: $space-2;
  font-size: $fs-xs;
  color: var(--text-tertiary);
}

.entry-row {
  display: flex;
  align-items: flex-start;
  gap: $space-3;
  padding: $space-1 0;
  border-bottom: 1px solid var(--border-subtle);

  &:last-child {
    border-bottom: none;
  }
}

.entry-key {
  flex-shrink: 0;
  width: 300px;
  display: flex;
  align-items: center;
  gap: $space-1;
  padding-top: 6px;
}

.key-text {
  font-family: $font-mono;
  font-size: $fs-xs;
  color: var(--text-secondary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.entry-control {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: $space-2;
  flex-wrap: wrap;
}

.control-number {
  width: 180px;
}

.control-select {
  width: 240px;
}

.control-wide {
  width: 100%;
  max-width: 420px;
}

.json-field {
  flex: 1;
  min-width: 0;
  max-width: 520px;

  :deep(textarea) {
    font-family: $font-mono;
    font-size: $fs-xs;
    line-height: 1.5;
  }
}

.entry-kind {
  font-size: $fs-xs;
  color: var(--text-tertiary);
}

.entry-secret {
  font-size: $fs-xs;
  color: var(--text-tertiary);
}

.entry-error {
  display: block;
  margin-top: 2px;
  font-size: $fs-xs;
  color: var(--danger);
}

.block-hint {
  margin: $space-2 0 0;
  font-size: $fs-xs;
  color: var(--text-tertiary);
}

.config-error {
  margin: $space-2 0 0;
  font-size: $fs-xs;
  color: var(--danger);
  overflow-wrap: anywhere;
}
</style>
