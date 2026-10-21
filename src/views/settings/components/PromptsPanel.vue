<script setup lang="ts">
/**
 * 提示词管理：按作用域（全部 / 全局 / 业务类型）配置提示词。
 * - 「全部」：展示所有提示词（内置 + 自定义，跨业务类型），带类型徽标；
 * - 「全局」/ 某个业务类型：**只展示该作用域自己的提示词**（全局提示词在「全局」里维护），
 *   但「修改排序」的列表是该作用域在输入区的完整集合（含全局可用部分）——
 *   顺序是全局唯一的 sessionOrder，少一批条目就等于那部分永远排不了。
 * - 业务类型可管理（增 / 改名 / 删）：编码自动生成且只读，改的是显示名；
 *   删除后引用它的项目在下次启动会话时要求重选。
 * - 内置与自定义提示词**均可编辑**与启停（内置不可删除）。
 *
 * 数据绑定注意：自定义行必须直接引用 store 里的响应式条目（就地编辑），
 * 不能展开成副本——否则「全部」视图下的编辑写进副本、改动会丢失。
 */
import { computed, ref } from 'vue'
import { useBusinessTypeLabel } from '@/composables/useBusinessTypeLabel'
import { useLocale } from '@/composables/useLocale'
import { MyButton, MyDialog, MyDraggableList, MyIcon, MyInput, MySelect, MyTextArea, MyToggle, confirmDialog, toast } from '@/components/MyUI'
import {
  customEntriesOf,
  orderedBuiltinsOf,
  sortCandidatesOf,
  useOmpPromptsStore,
  type PromptEntry,
  type PromptScope,
} from '@/stores/modules/omp-prompts'

defineOptions({ name: 'PromptsPanel' })

const { t } = useLocale()
const { typeLabel, defaultTypeLabel } = useBusinessTypeLabel()
const store = useOmpPromptsStore()

/** '' = 全部（默认：查询所有提示词） */
const scope = ref<PromptScope | ''>('')

const scopeOptions = computed(() => [
  { label: t('omp.promptScopeAll'), value: '' },
  { label: t('omp.promptScopeGlobal'), value: 'global' },
  ...store.businessTypes.map((type) => ({ label: typeLabel(type), value: type })),
])

interface BuiltinRow {
  id: string
  label: string
  prompt: string
  enabled: boolean
  scope: PromptScope
}

/** 内置行（按所选作用域取；编辑经 store.updateBuiltin 写入覆盖层） */
const builtinRows = computed<BuiltinRow[]>(() => {
  // 「全部」= 全局内置 + 各业务类型内置；选定作用域时只取该作用域自己的内置提示词
  const scopes: PromptScope[] = scope.value === '' ? ['global', ...store.businessTypes] : [scope.value]
  return scopes.flatMap((rowScope) =>
    orderedBuiltinsOf(store.$state, rowScope).map((item) => ({
      id: item.key, label: item.label, prompt: item.prompt, enabled: item.enabled, scope: rowScope,
    })),
  )
})

/** 自定义行：**直接引用 store 条目**（v-model 就地编辑，改动即持久化） */
interface CustomRow {
  entry: PromptEntry
  scope: PromptScope
}

const customRows = computed<CustomRow[]>(() => {
  if (scope.value === '') {
    const rows: CustomRow[] = store.global.map((entry) => ({ entry, scope: 'global' }))
    for (const type of store.businessTypes) {
      for (const entry of store.byType[type] ?? []) rows.push({ entry, scope: type })
    }
    return rows
  }
  return customEntriesOf(store.$state, scope.value).map((entry) => ({ entry, scope: scope.value }))
})

const isEmpty = computed(() => builtinRows.value.length === 0 && customRows.value.length === 0)

function scopeBadgeLabel(scope: PromptScope): string {
  return scope === 'global' ? t('omp.promptScopeGlobal') : typeLabel(scope)
}

function addEntry(): void {
  const target: PromptScope = scope.value === '' ? 'global' : scope.value
  store.addEntry(target, { icon: 'ChatLineSquare', label: '', prompt: '' })
}

/* ---------- 业务类型管理（只改名称，编码只读） ---------- */

const typeManageOpen = ref(false)
const newTypeName = ref('')
/** 名称草稿（编码 → 新名），打开时初始化为当前展示名 */
const typeNameDrafts = ref<Record<string, string>>({})

function openTypeManage(): void {
  typeNameDrafts.value = Object.fromEntries(store.businessTypes.map((type) => [type, typeLabel(type)]))
  newTypeName.value = ''
  typeManageOpen.value = true
}

/** 名称查重：与其它类型的当前展示名（大小写无关）撞了就提示 */
function duplicateNameOf(name: string): string | null {
  const target = name.trim().toLowerCase()
  if (!target) return null
  for (const type of store.businessTypes) {
    if (typeLabel(type).trim().toLowerCase() === target) return type
  }
  return null
}

function addType(): void {
  if (!newTypeName.value.trim()) {
    toast(t('omp.promptTypeEmpty'), { type: 'warning' })
    return
  }
  if (duplicateNameOf(newTypeName.value)) {
    toast(t('omp.promptTypeDuplicate'), { type: 'warning' })
    return
  }
  store.addBusinessType(newTypeName.value)
  typeNameDrafts.value = Object.fromEntries(store.businessTypes.map((type) => [type, typeLabel(type)]))
  newTypeName.value = ''
}

/** 保存名称：草稿落成显示名覆盖（有重名则整体不落盘）。
 *  与默认名称相同的行不写覆盖——否则内置类型会被钉死在当前界面语言的文案上（切语言后仍是中文）。 */
function applyTypeNames(): void {
  const seen = new Map<string, string>()
  for (const code of store.businessTypes) {
    const final = (typeNameDrafts.value[code] ?? '').trim() || defaultTypeLabel(code)
    const key = final.toLowerCase()
    if (seen.has(key)) {
      toast(t('omp.promptTypeDuplicate'), { type: 'warning' })
      return
    }
    seen.set(key, code)
  }
  for (const code of store.businessTypes) {
    const draft = (typeNameDrafts.value[code] ?? '').trim()
    store.setBusinessTypeName(code, draft === defaultTypeLabel(code) ? '' : draft)
  }
  typeManageOpen.value = false
  toast(t('omp.promptTypeNamesSaved'), { type: 'success' })
}

async function removeType(type: string): Promise<void> {
  const confirmed = await confirmDialog({
    title: t('omp.promptTypeDelete'),
    message: t('omp.promptTypeDeleteConfirm', { name: typeLabel(type) }),
    type: 'warning',
  })
  if (!confirmed) return
  store.removeBusinessType(type)
}

/* ---------- 拖拽排序（列表 = 该作用域在输入区的完整集合，含全局可用部分） ---------- */

/** 排序弹窗的行（带来源徽标；停用项以删除线呈现，仍可拖动） */
interface SortRow {
  id: string
  label: string
  enabled: boolean
  scope: PromptScope
}

const sortOpen = ref(false)
const sortRows = ref<SortRow[]>([])

function openSort(): void {
  if (scope.value === '') return
  // 业务类型可能刚被删掉而 scope 还指着它：这时 sortCandidatesOf 拿不到该类型，
  // 列表会只剩全局部分，保存后全局提示词被整体重排到最前
  if (scope.value !== 'global' && !store.businessTypes.includes(scope.value)) {
    scope.value = 'global'
  }
  sortRows.value = sortCandidatesOf(store.$state, scope.value).map((item) => ({
    id: item.id, label: item.label, enabled: item.enabled, scope: item.scope,
  }))
  sortOpen.value = true
}

function onSortReorder(rows: SortRow[]): void {
  sortRows.value = rows
}

/** 保存排序：本次列表的顺序写进 sessionOrder，其余条目保持原相对顺序跟在后面 */
function saveSort(): void {
  const ids = sortRows.value.map((row) => row.id)
  const rest = store.sessionOrder.filter((id) => !ids.includes(id))
  store.setSessionOrder([...ids, ...rest])
  sortOpen.value = false
  toast(t('omp.promptSortSaved'), { type: 'success' })
}
</script>

<template>
  <div class="prompts-panel">
    <div class="panel-toolbar">
      <div class="toolbar-meta">
        <span class="toolbar-title">{{ t('omp.settingsPrompts') }}</span>
        <span class="toolbar-hint">{{ t('omp.promptScopeHint') }}</span>
      </div>
      <MySelect v-model="scope" :options="scopeOptions" size="small" class="scope-select" />
      <MyButton variant="secondary" size="small" @click="openTypeManage">
        <template #prefix><MyIcon name="Setting" /></template>
        {{ t('omp.promptManageTypes') }}
      </MyButton>
      <MyButton v-if="scope !== ''" variant="secondary" size="small" @click="openSort">
        <template #prefix><MyIcon name="Swap" /></template>
        {{ t('omp.promptSortOpen') }}
      </MyButton>
      <MyButton variant="primary" size="small" @click="addEntry">
        <template #prefix><MyIcon name="Plus" /></template>
        {{ t('omp.promptAdd') }}
      </MyButton>
    </div>

    <!-- 自动回车语法：单独一行 enter = 自动发送；多段按顺序排队 -->
    <div class="prompt-syntax">
      <MyIcon name="InfoFilled" class="syntax-icon" />
      <div class="syntax-body">
        <span class="syntax-hint">{{ t('omp.promptAutoSendHint') }}</span>
        <code class="syntax-example">{{ t('omp.promptAutoSendExample') }}</code>
      </div>
    </div>

    <!-- 内置提示词：可编辑（覆盖层）+ 启停，不可删除 -->
    <section class="prompt-section">
      <div v-for="row in builtinRows" :key="`b-${row.scope}-${row.id}`" class="prompt-row" :class="{ off: !row.enabled }">
        <MyToggle
          :model-value="row.enabled"
          size="small"
          @update:model-value="(value: boolean | string | number) => store.toggleBuiltin(row.id, Boolean(value))"
        />
        <MyInput
          :model-value="row.label"
          size="small"
          class="edit-label"
          :placeholder="t('omp.promptLabelPlaceholder')"
          @update:model-value="(value: string) => store.updateBuiltin(row.id, { label: value })"
        />
        <div class="row-badges">
          <span class="row-badge" :title="scopeBadgeLabel(row.scope)">{{ scopeBadgeLabel(row.scope) }}</span>
          <span class="row-badge">{{ t('omp.promptBuiltin') }}</span>
        </div>
        <MyTextArea
          :model-value="row.prompt"
          :autosize="{ minRows: 1, maxRows: 8 }"
          class="edit-prompt"
          :placeholder="t('omp.promptTextPlaceholder')"
          @update:model-value="(value: string) => store.updateBuiltin(row.id, { prompt: value })"
        />
        <div class="row-actions" />
      </div>

      <!-- 自定义提示词：直接 v-model store 条目（就地编辑），可删除 -->
      <div v-for="custom in customRows" :key="`c-${custom.scope}-${custom.entry.id}`" class="prompt-row" :class="{ off: !custom.entry.enabled }">
        <MyToggle v-model="custom.entry.enabled" size="small" />
        <MyInput v-model="custom.entry.label" size="small" class="edit-label" :placeholder="t('omp.promptLabelPlaceholder')" />
        <div class="row-badges">
          <span class="row-badge" :title="scopeBadgeLabel(custom.scope)">{{ scopeBadgeLabel(custom.scope) }}</span>
        </div>
        <MyTextArea
          v-model="custom.entry.prompt"
          :autosize="{ minRows: 1, maxRows: 8 }"
          class="edit-prompt"
          :placeholder="t('omp.promptTextPlaceholder')"
        />
        <div class="row-actions">
          <button type="button" class="row-btn row-btn--danger" :title="t('omp.promptDelete')" @click="store.removeEntry(custom.scope, custom.entry.id)">
            <MyIcon name="Delete" />
          </button>
        </div>
      </div>

      <p v-if="isEmpty" class="section-hint">{{ t('omp.promptCustomEmpty') }}</p>
    </section>

    <!-- 业务类型管理：只改名称，编码（内部标识）只读 -->
    <MyDialog v-model="typeManageOpen" :title="t('omp.promptManageTypes')" size="sm" dismissable>
      <p class="type-hint">{{ t('omp.promptTypeNameHint') }}</p>
      <div class="type-list">
        <div v-for="type in store.businessTypes" :key="type" class="type-row">
          <MyInput v-model="typeNameDrafts[type]" size="small" class="type-input" :placeholder="defaultTypeLabel(type)" />
          <code class="type-code">{{ type }}</code>
          <button type="button" class="row-btn row-btn--danger" :title="t('omp.promptTypeDelete')" @click="removeType(type)">
            <MyIcon name="Delete" />
          </button>
        </div>
      </div>
      <div class="type-add">
        <MyInput v-model="newTypeName" size="small" class="type-input" :placeholder="t('omp.promptTypeNamePlaceholder')" @keydown.enter="addType" />
        <MyButton size="small" variant="primary" @click="addType">
          <template #prefix><MyIcon name="Plus" /></template>
          {{ t('omp.promptTypeAdd') }}
        </MyButton>
      </div>
      <template #footer>
        <MyButton variant="secondary" size="small" @click="typeManageOpen = false">{{ t('common.cancel') }}</MyButton>
        <MyButton variant="primary" size="small" @click="applyTypeNames">{{ t('common.save') }}</MyButton>
      </template>
    </MyDialog>

    <!-- 拖拽排序：该作用域在输入区的完整集合（全局可用部分 + 类型部分） -->
    <MyDialog v-model="sortOpen" :title="t('omp.promptSortTitle')" size="sm" dismissable>
      <p class="sort-hint">{{ t('omp.promptSortHint') }}</p>
      <MyDraggableList
        :model-value="sortRows"
        item-key="id"
        handle-only
        class="sort-list"
        @update:model-value="onSortReorder"
      >
        <template #default="{ item: row, dragging, handleProps }">
          <div class="sort-row" :class="{ dragging }">
            <span class="drag-grip" :title="t('omp.dragToReorder')" v-bind="handleProps" />
            <span class="sort-label" :class="{ off: !row.enabled }">{{ row.label }}</span>
            <span class="row-badge" :title="scopeBadgeLabel(row.scope)">{{ scopeBadgeLabel(row.scope) }}</span>
          </div>
        </template>
      </MyDraggableList>
      <template #footer>
        <MyButton variant="secondary" size="small" @click="sortOpen = false">{{ t('common.cancel') }}</MyButton>
        <MyButton variant="primary" size="small" @click="saveSort">{{ t('common.save') }}</MyButton>
      </template>
    </MyDialog>
  </div>
</template>

<style scoped lang="scss">
.prompts-panel {
  display: flex;
  flex-direction: column;
  gap: $space-4;
}

.panel-toolbar {
  display: flex;
  align-items: center;
  gap: $space-3;
  flex-wrap: wrap;
}

.toolbar-meta {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.toolbar-title {
  font-size: $fs-md;
  font-weight: 600;
  color: var(--text-primary);
}

.toolbar-hint {
  font-size: $fs-xs;
  color: var(--text-tertiary);
}

.scope-select {
  width: 120px;
}

/* ---------- 自动回车语法说明 ---------- */

.prompt-syntax {
  display: flex;
  align-items: flex-start;
  gap: $space-2;
  padding: $space-2 $space-3;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-md;
  background: var(--bg-surface);
}

.syntax-icon {
  flex-shrink: 0;
  margin-top: 2px;
  color: var(--accent);
}

.syntax-body {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.syntax-hint {
  font-size: $fs-xs;
  line-height: 1.6;
  color: var(--text-secondary);
}

/* 示例保留原始换行：enter 分隔行必须「单独一行」才生效 */
.syntax-example {
  align-self: flex-start;
  padding: 2px $space-2;
  border-radius: $radius-sm;
  background: var(--bg-elevated);
  font-family: $font-mono;
  font-size: 10px;
  line-height: 1.5;
  color: var(--text-tertiary);
  white-space: pre;
}

.prompt-section {
  display: flex;
  flex-direction: column;
  gap: $space-2;
}

/* 行内栅格：启停 | 名称 | 徽标 | 内容 | 操作
   徽标与操作都占固定列宽，这样不论某行有没有徽标/删除按钮，
   内容框与最右侧的操作列在各行之间都对得齐（操作永远在最右）。 */
.prompt-row {
  display: grid;
  grid-template-columns: auto 150px 88px minmax(0, 1fr) 24px;
  align-items: center;
  gap: $space-2;
  padding: $space-1 $space-2;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-md;
  background: var(--bg-surface);

  &.off {
    opacity: 0.65;
  }
}

.row-badges {
  display: flex;
  justify-content: flex-end;
  gap: 4px;
  min-width: 0;
  overflow: hidden;
}

.row-badge {
  flex-shrink: 0;
  max-width: 100%;
  padding: 0 $space-1;
  border: 1px solid var(--border-base);
  border-radius: $radius-full;
  font-size: 10px;
  line-height: 15px;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
  color: var(--text-tertiary);
}

.row-actions {
  display: inline-flex;
  justify-content: flex-end;
}

.row-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  border: none;
  border-radius: $radius-sm;
  background: transparent;
  color: var(--text-tertiary);
  font-size: $fs-xs;
  cursor: pointer;

  &:hover {
    background: var(--bg-elevated);
    color: var(--text-primary);
  }

  &--danger:hover {
    color: var(--danger);
  }
}

/* el-input 默认 width:100%，栅格轨道已给定宽度，这里只保证不撑破轨道 */
.prompt-row .edit-label,
.prompt-row .edit-prompt {
  min-width: 0;
}

/* 提示词内容是「单独一行 enter」的多行语法，必须能换行输入（内部 textarea 不带 scope id，须 :deep） */
.prompt-row .edit-prompt :deep(textarea) {
  padding: 4px 8px;
  font-family: inherit;
  font-size: $fs-sm;
  line-height: 1.5;
}

.section-hint {
  margin: 0;
  font-size: $fs-xs;
  color: var(--text-disabled);
}

/* ---------- 业务类型管理 ---------- */

.type-hint {
  margin: 0 0 $space-2;
  font-size: $fs-xs;
  color: var(--text-tertiary);
}

.type-list {
  display: flex;
  flex-direction: column;
  gap: $space-1;
  margin-bottom: $space-3;
}

.type-row {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto 24px;
  align-items: center;
  gap: $space-2;
}

.type-input {
  min-width: 0;
}

/* 编码：内部标识，只读展示（改名不影响它，项目引用靠它保持有效） */
.type-code {
  padding: 0 $space-1;
  border-radius: $radius-sm;
  background: var(--bg-elevated);
  font-family: $font-mono;
  font-size: 10px;
  line-height: 16px;
  color: var(--text-disabled);
  white-space: nowrap;
}

.type-add {
  display: flex;
  align-items: center;
  gap: $space-2;
  padding-top: $space-2;
  border-top: 1px solid var(--border-subtle);
}

/* ---------- 拖拽排序 ---------- */

.sort-hint {
  margin: 0 0 $space-2;
  font-size: $fs-xs;
  color: var(--text-tertiary);
}

/* MyDraggableList 自带 flex 纵向布局，这里只补高度与滚动 */
.sort-list {
  gap: $space-1;
  max-height: 360px;
  overflow-y: auto;
}

/* 每项外面还有一层 .my-draggable-list__item，需撑满否则行宽塌缩 */
.sort-list :deep(.my-draggable-list__item) {
  flex-shrink: 0;
  width: 100%;
}

.sort-row {
  display: flex;
  align-items: center;
  gap: $space-2;
  padding: $space-1 $space-2;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-md;
  background: var(--bg-surface);

  &.dragging {
    opacity: 0.5;
  }
}

.sort-label {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: $fs-xs;
  color: var(--text-primary);

  &.off {
    color: var(--text-disabled);
    text-decoration: line-through;
  }
}
</style>
