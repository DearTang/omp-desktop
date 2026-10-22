<script setup lang="ts">
/**
 * 提示词管理：按作用域（全部 / 全局 / 业务类型 / 项目）配置提示词。
 * - 「全部」：展示所有提示词（内置 + 自定义，跨业务类型与项目），带类型徽标；
 * - 「全局」/ 某个业务类型 / 某个项目：**只展示该作用域自己的提示词**
 *   （全局提示词在「全局」里维护），但「修改排序」的列表是该作用域在输入区的
 *   完整集合（含全局可用部分）——顺序是全局唯一的 sessionOrder，
 *   少一批条目就等于那部分永远排不了。
 * - 业务类型可管理（增 / 改名 / 删）：编码自动生成且只读，改的是显示名；
 *   删除后引用它的项目在下次启动会话时要求重选。
 * - 项目级提示词：只在该项目的会话 / 欢迎态输入区展示；入口有两处——
 *   作用域下拉的「按项目」分组（只列配过的项目），以及侧栏项目行右键
 *   「管理项目提示词」（带 cwd 直达，给还没配过的新项目用）；
 *   项目本身不在这里增删（那是侧栏项目的事），这里只按 cwd 记条目。
 * - 内置与自定义提示词**均可编辑**与启停（内置不可删除）。
 *
 * 数据绑定注意：自定义行必须直接引用 store 里的响应式条目（就地编辑），
 * 不能展开成副本——否则「全部」视图下的编辑写进副本、改动会丢失。
 */
import { computed, ref, watch } from 'vue'
import { useRoute } from 'vue-router'
import { useBusinessTypeLabel } from '@/composables/useBusinessTypeLabel'
import { useLocale } from '@/composables/useLocale'
import { MyButton, MyDialog, MyDraggableList, MyIcon, MyInput, MySelect, MyTextArea, MyToggle, confirmDialog, toast } from '@/components/MyUI'
import {
  customEntriesOf,
  orderedBuiltinsOf,
  projectPathOfScope,
  projectScopeOf,
  sortCandidatesOf,
  useOmpPromptsStore,
  type PromptEntry,
  type PromptScope,
} from '@/stores/modules/omp-prompts'
import { useOmpProjectsStore } from '@/stores/modules/omp-projects'
import { useOmpTasksStore } from '@/stores/modules/omp-tasks'
import { useOmpSettingsStore } from '@/stores/modules/omp-settings'

defineOptions({ name: 'PromptsPanel' })

const { t } = useLocale()
const { typeLabel, defaultTypeLabel } = useBusinessTypeLabel()
const store = useOmpPromptsStore()
const projectsStore = useOmpProjectsStore()
const tasksStore = useOmpTasksStore()
const settings = useOmpSettingsStore()
const route = useRoute()

/** '' = 全部（默认：查询所有提示词） */
const scope = ref<PromptScope | ''>('')

/**
 * 侧栏项目行「管理项目提示词」直达：`?section=prompts&scope=project:<cwd>`。
 * 该路径可能还没配过任何提示词（下拉里没有它），所以这里不校验候选集，
 * 只要带 project: 前缀就按项目作用域打开——空态文案会告诉用户怎么加第一条。
 */
watch(
  () => route.query.scope,
  (value) => {
    if (typeof value !== 'string' || !value.startsWith('project:')) return
    scope.value = value
  },
  { immediate: true },
)

/**
 * 项目作用域候选：全部已知项目（配过的 + 项目元数据 + 侧栏分组 + 最近工作区），
 * 不只是配过提示词的那些——否则「想给某项目配第一条」时下拉里根本没有它，
 * 用户只能先去侧栏建会话再回来。已归档项目仍列出（提示词是配置，归档项目
 * 恢复后还在用），按项目名排序方便翻。
 *
 * 按「规范化路径」去重：同一目录在侧栏分组里是 `F:\demo`、在最近工作区里
 * 可能是 `F:/demo`（不同入口写入时的分隔符不一致），直接去重会列出两行
 * 同名项目，用户会以为配了两份。保留**先出现**的那个原样字符串做值——
 * 项目提示词按它存取，改成规范形式会让已存的条目读不到。
 */
const projectScopes = computed<string[]>(() => {
  const byKey = new Map<string, string>()
  const push = (path: string | undefined) => {
    const trimmed = (path ?? '').trim()
    if (!trimmed) return
    const key = trimmed.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
    if (!byKey.has(key)) byKey.set(key, trimmed)
  }
  for (const scopeKey of Object.keys(store.byProject)) push(projectPathOfScope(scopeKey) ?? undefined)
  for (const meta of Object.values(projectsStore.projects)) push(meta.path)
  for (const group of tasksStore.groupedTasks) push(group.cwd)
  for (const path of settings.recentWorkspaces) push(path)
  push(settings.activeWorkspace)
  // 当前作用域若是项目，无论如何要留在候选里（下拉要能显示已选值）
  push(projectPathOfScope(scope.value) ?? undefined)
  return [...byKey.values()].sort((a, b) => (projectsStore.projectNameOf(a) || a).localeCompare(projectsStore.projectNameOf(b) || b))
})

/**
 * 作用域下拉：全部 / 全局 / 各业务类型 / 全部已知项目（分组渲染）。
 * 项目排在最后：它们是「某一个具体项目」，业务类型是「一类项目」，
 * 用户通常先按类型找，找不到才按项目翻。filterable 打开——项目多了靠翻
 * 是找不到的，而这里的项目名与目录名一致，打字过滤是自然动作。
 */
const scopeGroups = computed(() => [
  { label: '', options: [{ label: t('omp.promptScopeAll'), value: '' }, { label: t('omp.promptScopeGlobal'), value: 'global' }] },
  { label: t('omp.promptScopeTypeGroup'), options: store.businessTypes.map((type) => ({ label: typeLabel(type), value: type })) },
  {
    label: t('omp.promptScopeProjectGroup'),
    options: projectScopes.value.map((path) => ({
      label: projectsStore.projectNameOf(path) || path,
      value: projectScopeOf(path),
    })),
  },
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
  // 「全部」= 全局内置 + 各业务类型内置；项目作用域没有内置条目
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
    // 项目级条目排最后并带项目徽标：它们只对一个项目可见，是最小作用域
    for (const path of projectScopes.value) {
      const projectScope = projectScopeOf(path)
      for (const entry of store.byProject[projectScope] ?? []) rows.push({ entry, scope: projectScope })
    }
    return rows
  }
  return customEntriesOf(store.$state, scope.value).map((entry) => ({ entry, scope: scope.value }))
})

const isEmpty = computed(() => builtinRows.value.length === 0 && customRows.value.length === 0)

/** 当前作用域是不是某个具体项目（项目级没有内置条目，空态文案要另给一句指路） */
const isProjectScope = computed(() => projectPathOfScope(scope.value) !== null)

/** 徽标文字：全局 / 业务类型名 / 项目名（项目级条目带「项目」字样以免与类型混淆） */
function scopeBadgeLabel(scope: PromptScope): string {
  if (scope === 'global') return t('omp.promptScopeGlobal')
  const path = projectPathOfScope(scope)
  return path === null ? typeLabel(scope) : `${t('omp.promptScopeProject')} · ${projectsStore.projectNameOf(path) || path}`
}

/**
 * 新增提示词弹窗。
 *
 * 不再「点一下在列表底部插一条空白行」：空白行没有名称也没有正文，
 * 用户看到的是列表突然多出一行空壳、且没有任何地方告诉他该填什么，
 * 于是要么愣住、要么以为按钮坏了。改成弹窗一次填完（名称 + 正文必填），
 * 作用域在弹窗里选——「全部」视图下原来直接落到 global，现在给个明确的选择，
 * 省得用户想给某项目加提示词时还得先切作用域再点新增。
 */
const addOpen = ref(false)
const addDraft = ref<{ scope: PromptScope; label: string; prompt: string }>({ scope: 'global', label: '', prompt: '' })

/** 新增弹窗的作用域选项：与工具栏下拉同口径（含全部已知项目） */
const addScopeOptions = computed(() => [
  { label: t('omp.promptScopeGlobal'), value: 'global' },
  ...store.businessTypes.map((type) => ({ label: typeLabel(type), value: type })),
  ...projectScopes.value.map((path) => ({
    label: `${t('omp.promptScopeProject')} · ${projectsStore.projectNameOf(path) || path}`,
    value: projectScopeOf(path),
  })),
])

function openAdd(): void {
  // 「全部」视图没法定目标作用域：默认落到全局（与旧行为一致），用户在弹窗里可改
  addDraft.value = { scope: scope.value === '' ? 'global' : scope.value, label: '', prompt: '' }
  addOpen.value = true
}

function confirmAdd(): void {
  const label = addDraft.value.label.trim()
  const prompt = addDraft.value.prompt.trim()
  if (!label || !prompt) {
    toast(t('omp.promptAddRequired'), { type: 'warning' })
    return
  }
  store.addEntry(addDraft.value.scope, { icon: 'ChatLineSquare', label, prompt })
  addOpen.value = false
  toast(t('omp.promptAddSaved'), { type: 'success' })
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
  if (scope.value !== 'global' && projectPathOfScope(scope.value) === null && !store.businessTypes.includes(scope.value)) {
    scope.value = 'global'
  }
  // 项目作用域要把该项目自己的 cwd 传进去：候选集 = 全局部分 + 该项目项目级条目，
  // 与该项目输入区真实看到的集合一致（否则项目级条目永远排不了顺序）
  const cwd = scope.value === 'global' ? undefined : (projectPathOfScope(scope.value) ?? undefined)
  sortRows.value = sortCandidatesOf(store.$state, scope.value, cwd).map((item) => ({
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
      <MySelect v-model="scope" :groups="scopeGroups" size="small" filterable class="scope-select" />
      <MyButton variant="secondary" size="small" @click="openTypeManage">
        <template #prefix><MyIcon name="Setting" /></template>
        {{ t('omp.promptManageTypes') }}
      </MyButton>
      <MyButton v-if="scope !== ''" variant="secondary" size="small" @click="openSort">
        <template #prefix><MyIcon name="Swap" /></template>
        {{ t('omp.promptSortOpen') }}
      </MyButton>
      <MyButton variant="primary" size="small" @click="openAdd">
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

      <p v-if="isEmpty && isProjectScope" class="section-hint">{{ t('omp.promptScopeProjectEmpty') }}</p>
      <p v-else-if="isEmpty" class="section-hint">{{ t('omp.promptCustomEmpty') }}</p>
    </section>

    <!-- 新增提示词：一次填完（名称 + 正文必填），作用域在弹窗里选。
         空白行改弹窗的理由见 openAdd 注释。 -->
    <MyDialog v-model="addOpen" :title="t('omp.promptAddTitle')" size="sm" dismissable>
      <div class="add-field">
        <span class="add-label">{{ t('omp.promptScopeLabel') }}</span>
        <MySelect v-model="addDraft.scope" :options="addScopeOptions" size="small" filterable class="add-scope" />
      </div>
      <div class="add-field">
        <span class="add-label">{{ t('omp.promptLabelPlaceholder') }}</span>
        <MyInput v-model="addDraft.label" size="small" :placeholder="t('omp.promptLabelPlaceholder')" maxlength="40" />
      </div>
      <div class="add-field">
        <span class="add-label">{{ t('omp.promptTextPlaceholder') }}</span>
        <MyTextArea v-model="addDraft.prompt" :autosize="{ minRows: 3, maxRows: 10 }" :placeholder="t('omp.promptTextPlaceholder')" />
      </div>
      <p class="add-hint">{{ t('omp.promptAutoSendHint') }}</p>
      <template #footer>
        <MyButton variant="secondary" size="small" @click="addOpen = false">{{ t('common.cancel') }}</MyButton>
        <MyButton variant="primary" size="small" @click="confirmAdd">{{ t('common.save') }}</MyButton>
      </template>
    </MyDialog>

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

/* ---------- 新增提示词弹窗 ---------- */

.add-field {
  display: flex;
  align-items: flex-start;
  gap: $space-2;
  margin-bottom: $space-3;
}

.add-label {
  flex-shrink: 0;
  width: 64px;
  padding-top: 5px;
  font-size: $fs-xs;
  color: var(--text-secondary);
  text-align: right;
}

.add-scope {
  flex: 1;
  min-width: 0;
}

.add-field :deep(.el-textarea__inner) {
  font-family: inherit;
  font-size: $fs-sm;
  line-height: 1.6;
}

.add-hint {
  margin: 0;
  font-size: 10px;
  line-height: 1.6;
  color: var(--text-disabled);
}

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
