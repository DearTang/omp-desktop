<script setup lang="ts">
/**
 * 专家角色库导入弹窗：浏览 Agency Agents 的角色清单，按部门多选后批量装成子智能体。
 *
 * 打开时先用本地缓存把列表填上（秒开），再后台刷新；无缓存才转圈等。刷新失败保留
 * 当前列表并说明原因——「刷新失败 = 数据失效」是这类市场最怕的事故。
 *
 * 落地点选在「设置 → 子智能体」而不是人格库的市场弹窗里：这里产出的东西就是子智能体，
 * 装完直接在同一面板里看得见、改得动（工具白名单、模型、正文）。人格与子智能体是两件事
 * （会话角色 vs 可委派专家），导入入口跟着产物走。
 */
import { computed, ref, watch } from 'vue'
import { useLocale } from '@/composables/useLocale'
import { MyButton, MyCheckbox, MyDialog, MyInput, MyProgress, MySelect, confirmDialog, toast } from '@/components/MyUI'
import {
  fetchExpertLibrary,
  importExperts,
  listExpertChannels,
  readExpertCache,
  type ExpertEntry,
  type ExpertLibrary,
} from '@/services/omp/expert-library'
import { formatDateTime } from '@/utils/format'

const props = defineProps<{ installedNames: string[] }>()
/** 显式绑 MyDialog 的 model-value（仓库里同类弹窗都这么写），双向走 defineModel */
const open = defineModel<boolean>({ default: false })
const emit = defineEmits<{ imported: [] }>()

const { t, locale } = useLocale()

/**
 * 「全部部门」的哨兵值。不能用空串：el-select 把 `''` 当「没有值」，那个选项的
 * 标签就不显示了（实测部门下拉一片空白）。
 */
const ALL_DEPTS = '__all__'

const channels = computed(() => listExpertChannels(locale.value))
const channel = ref('')
const keyword = ref('')
/** 当前部门筛选；`ALL_DEPTS` = 不限部门 */
const deptId = ref(ALL_DEPTS)
const library = ref<ExpertLibrary>({ departments: [], entries: [] })
const loading = ref(false)
const error = ref('')
/** 当前清单的缓存时间（0 = 本次刚拉的）；用于「缓存于 …」提示 */
const fetchedAt = ref(0)
const selected = ref<Set<string>>(new Set())
const importing = ref(false)
const progress = ref({ done: 0, total: 0 })

const entries = computed(() => library.value.entries)
const installedSet = computed(() => new Set(props.installedNames))

const deptOptions = computed(() => [
  { label: t('omp.expertAllDepts'), value: ALL_DEPTS },
  ...library.value.departments.map((dept) => ({ label: `${dept.name} (${dept.count})`, value: dept.id })),
])

/** 筛选结果：部门 + 关键字（名称 / id / 描述都参与，中文名与英文 id 都得能搜到） */
const filtered = computed(() => {
  const query = keyword.value.trim().toLowerCase()
  return entries.value.filter((item) => {
    if (deptId.value !== ALL_DEPTS && item.deptId !== deptId.value) return false
    if (!query) return true
    return (
      item.name.toLowerCase().includes(query) ||
      item.id.toLowerCase().includes(query) ||
      item.description.toLowerCase().includes(query)
    )
  })
})

/** 可导入的筛选结果：已装过的不进候选，否则「全选当前筛选」会把它们一并选中 */
const selectable = computed(() => filtered.value.filter((item) => !installedSet.value.has(item.id)))

/** 选中的条目（按清单原序，导入时好读进度） */
const selectedEntries = computed(() => entries.value.filter((item) => selected.value.has(item.id)))

const cacheLabel = computed(() => {
  if (!fetchedAt.value) return ''
  const date = new Date(fetchedAt.value)
  const time = `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
  return date.toDateString() === new Date().toDateString() ? time : formatDateTime(fetchedAt.value)
})

function isInstalled(item: ExpertEntry): boolean {
  return installedSet.value.has(item.id)
}

function toggle(item: ExpertEntry, value: boolean): void {
  const next = new Set(selected.value)
  if (value) next.add(item.id)
  else next.delete(item.id)
  selected.value = next
}

/** 全选/取消全选当前筛选里可导入的那部分 */
const allSelected = computed(() => selectable.value.length > 0 && selectable.value.every((item) => selected.value.has(item.id)))

/** 半选：勾了一部分但没勾满，全选框画成横线（与侧栏批量选择的视觉一致） */
const partialSelected = computed(() => selected.value.size > 0 && !allSelected.value)

/** 全选以复选框自己给出的值为准，不去跟「当前已选」比：比对会漏掉反选那一下 */
function toggleAll(value: boolean): void {
  const next = new Set(selected.value)
  if (value) selectable.value.forEach((item) => next.add(item.id))
  else selectable.value.forEach((item) => next.delete(item.id))
  selected.value = next
}

/** 换渠道或关掉重开时清勾选：跨渠道留着选中态会导入一批根本看不见的条目 */
function clearSelection(): void {
  selected.value = new Set()
}

/**
 * 拉清单。`silent` = 打开弹窗时的自动刷新（失败不打扰，弹窗里的提示行已说明）；
 * 非 silent = 用户点了刷新，成功给一句回执。
 */
async function load(target: string, silent: boolean): Promise<void> {
  loading.value = true
  error.value = ''
  try {
    const next = await fetchExpertLibrary(target)
    library.value = next
    fetchedAt.value = Date.now()
    if (!silent) toast(t('omp.expertRefreshed', { n: next.entries.length }), { type: 'success' })
  } catch (cause) {
    // 有缓存时不清列表：用户仍能浏览与导入旧清单，只是看不到最新的
    error.value = library.value.entries.length
      ? t('omp.expertStale')
      : cause instanceof Error
        ? cause.message
        : String(cause)
  } finally {
    loading.value = false
  }
}

/** 先用缓存填列表，再后台刷新（与人格市场弹窗同一套打开时序） */
async function openChannel(target: string): Promise<void> {
  channel.value = target
  keyword.value = ''
  deptId.value = ALL_DEPTS
  clearSelection()
  const cached = readExpertCache(target)
  if (cached) {
    library.value = cached.library
    fetchedAt.value = cached.fetchedAt
    await load(target, true)
    return
  }
  library.value = { departments: [], entries: [] }
  fetchedAt.value = 0
  await load(target, true)
}

watch(open, (value) => {
  // 打开时若还没选过渠道就拉一次；已选过就沿用上次那个渠道与它的缓存（秒开）
  if (value && !channel.value) void openChannel(channels.value[0]?.id ?? '')
})

async function switchChannel(value: unknown): Promise<void> {
  await openChannel(String(value))
}

async function refresh(): Promise<void> {
  if (!channel.value || loading.value) return
  await load(channel.value, false)
}

/**
 * 一次装太多子智能体会拖慢 omp 的启动扫描、也把子智能体列表灌成长串，
 * 所以大批量先确认一次。阈值是经验值（一个部门通常 2–75 条）。
 */
async function confirmBulk(count: number): Promise<boolean> {
  if (count <= 30) return true
  return confirmDialog({
    title: t('omp.expertBulkTitle', { n: count }),
    message: t('omp.expertBulkMessage', { n: count }),
    type: 'warning',
  })
}

function resultToast(installed: number, skipped: number, failed: string[]): void {
  if (failed.length > 0) {
    const head = failed.slice(0, 3).join('、')
    const more = failed.length > 3 ? t('omp.expertMore', { n: failed.length - 3 }) : ''
    toast(t('omp.expertImportPartial', { ok: installed, failed: failed.length, names: `${head}${more}` }), { type: 'warning' })
    return
  }
  if (installed === 0) {
    toast(t('omp.expertImportAllPresent', { n: skipped }), { type: 'info' })
    return
  }
  toast(t('omp.expertImported', { n: installed, skipped }), { type: 'success' })
}

async function importSelected(): Promise<void> {
  const picked = selectedEntries.value
  if (!channel.value || picked.length === 0 || importing.value) return
  if (!(await confirmBulk(picked.length))) return
  importing.value = true
  progress.value = { done: 0, total: picked.length }
  try {
    const result = await importExperts(channel.value, picked, installedSet.value, (done, total) => {
      progress.value = { done, total }
    })
    clearSelection()
    resultToast(result.installed.length, result.skipped.length, result.failed)
    if (result.installed.length > 0) emit('imported')
  } finally {
    importing.value = false
    progress.value = { done: 0, total: 0 }
  }
}
</script>

<template>
  <MyDialog
    :model-value="open"
    :title="t('omp.expertLibraryTitle')"
    width="min(760px, calc(100vw - 48px))"
    dismissable
    @update:model-value="open = $event"
  >
    <p class="expert-hint">{{ t('omp.expertLibraryHint') }}</p>

    <div class="expert-tools">
      <MyInput
        v-model="keyword"
        size="small"
        clearable
        class="expert-search"
        :placeholder="t('omp.expertSearch')"
        :aria-label="t('omp.expertSearch')"
      />
      <MySelect
        :model-value="channel"
        :options="channels.map((item) => ({ label: item.name, value: item.id }))"
        size="small"
        class="expert-channel"
        :aria-label="t('omp.expertChannel')"
        @update:model-value="switchChannel"
      />
      <MySelect v-model="deptId" :options="deptOptions" size="small" class="expert-dept" :aria-label="t('omp.expertAllDepts')" />
    </div>

    <div class="expert-status">
      <span class="expert-cache">{{ fetchedAt ? t('omp.expertCachedAt', { time: cacheLabel }) : t('omp.expertNoCache') }}</span>
      <MyButton variant="secondary" size="small" :loading="loading" class="expert-refresh" @click="refresh">
        {{ t('omp.expertRefresh') }}
      </MyButton>
    </div>

    <div class="expert-list" :aria-busy="loading">
      <label v-if="selectable.length" class="expert-row expert-select-all">
        <MyCheckbox
          :model-value="allSelected"
          :indeterminate="partialSelected"
          :aria-label="t('omp.expertSelectAll')"
          bare
          @update:model-value="(value: boolean | Array<string | number>) => toggleAll(value === true)"
        />
        <span class="expert-select-all-text">{{ t('omp.expertSelectAll') }}</span>
        <span class="expert-select-all-count">{{ t('omp.expertSelectedCount', { n: selected.size }) }}</span>
      </label>

      <div v-for="item in filtered" :key="item.id" class="expert-row" :class="{ 'is-installed': isInstalled(item) }">
        <MyCheckbox
          :model-value="selected.has(item.id)"
          :disabled="isInstalled(item)"
          :aria-label="item.name"
          bare
          @update:model-value="(value: boolean | Array<string | number>) => toggle(item, value === true)"
        />
        <div class="expert-row-main">
          <div class="expert-row-title">
            <span class="expert-name">{{ item.name }}</span>
            <span class="expert-id mono">{{ item.id }}</span>
            <span v-if="!isInstalled(item) && item.source === 'original'" class="expert-badge expert-badge--origin">{{ t('omp.expertSourceOriginal') }}</span>
            <span v-if="isInstalled(item)" class="expert-badge expert-badge--done">{{ t('omp.expertAlreadyInstalled') }}</span>
          </div>
          <p class="expert-desc">{{ item.description }}</p>
        </div>
      </div>

      <p v-if="loading && !filtered.length" class="expert-hint-row">{{ t('omp.expertLoading') }}</p>
      <p v-else-if="error" class="expert-hint-row expert-hint-row--error">{{ t('omp.expertFailed', { reason: error }) }}</p>
      <p v-else-if="!filtered.length" class="expert-hint-row">{{ entries.length ? t('omp.expertNoMatch') : t('omp.expertEmpty') }}</p>
    </div>

    <div v-if="importing" class="expert-progress">
      <MyProgress :percentage="progress.total ? Math.round((progress.done / progress.total) * 100) : 0" :stroke-width="6" />
      <span class="expert-progress-text">{{ t('omp.expertImporting', { done: progress.done, total: progress.total }) }}</span>
    </div>

    <template #footer>
      <span class="expert-footer-count">{{ t('omp.expertSelectedCount', { n: selected.size }) }}</span>
      <MyButton variant="secondary" size="small" :disabled="importing" @click="clearSelection">{{ t('omp.expertClearSelection') }}</MyButton>
      <MyButton variant="primary" size="small" :loading="importing" :disabled="!selected.size" @click="importSelected">
        {{ t('omp.expertImportSelected', { n: selected.size }) }}
      </MyButton>
    </template>
  </MyDialog>
</template>

<style scoped lang="scss">
.expert-hint {
  margin: 0 0 $space-2;
  color: var(--text-tertiary);
  font-size: $fs-xs;
  line-height: 1.5;
}

.expert-tools {
  display: flex;
  gap: $space-2;
  margin-bottom: $space-2;
}

.expert-search {
  flex: 1;
}

.expert-channel {
  width: 190px;
}

.expert-dept {
  width: 170px;
}

.expert-status {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: $space-2;
  margin-bottom: $space-2;
}

.expert-cache {
  color: var(--text-tertiary);
  font-size: $fs-xs;
}

.expert-refresh {
  flex-shrink: 0;
}

.expert-list {
  display: flex;
  flex-direction: column;
  gap: $space-1;
  max-height: 420px;
  overflow-y: auto;
}

.expert-row {
  display: flex;
  align-items: center;
  gap: $space-2;
  padding: $space-2;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-sm;

  &.is-installed {
    opacity: 0.6;
  }
}

/* 全选行：与列表行同宽同框，勾一下就把当前筛选里可导入的全选上 */
.expert-select-all {
  background: var(--bg-surface);

  .expert-select-all-text {
    color: var(--text-secondary);
    font-size: $fs-xs;
  }

  .expert-select-all-count {
    margin-left: auto;
    color: var(--text-tertiary);
    font-size: $fs-xs;
  }
}

.expert-row-main {
  display: flex;
  flex: 1;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.expert-row-title {
  display: flex;
  align-items: center;
  gap: $space-1;
  flex-wrap: wrap;
}

.expert-name {
  font-size: $fs-sm;
  color: var(--text-primary);
}

/* 装进 omp 的真实名字：委派时点名用的就是它，界面上必须看得见 */
.expert-id {
  color: var(--text-tertiary);
  font-size: $fs-xs;
}

.expert-badge {
  padding: 0 4px;
  border-radius: 2px;
  font-size: $fs-xs;

  &--origin {
    background: color-mix(in srgb, var(--info) 18%, transparent);
    color: var(--info);
  }

  &--done {
    background: color-mix(in srgb, var(--success) 18%, transparent);
    color: var(--success);
  }
}

.expert-desc {
  margin: 0;
  color: var(--text-secondary);
  font-size: $fs-xs;
  line-height: 1.4;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}

.expert-hint-row {
  margin: 0;
  padding: $space-3;
  color: var(--text-tertiary);
  font-size: $fs-xs;
  text-align: center;

  &--error {
    color: var(--warning);
  }
}

.expert-progress {
  display: flex;
  align-items: center;
  gap: $space-2;
  margin-top: $space-2;
}

.expert-progress-text {
  flex-shrink: 0;
  color: var(--text-secondary);
  font-size: $fs-xs;
}

.expert-footer-count {
  margin-right: auto;
  color: var(--text-tertiary);
  font-size: $fs-xs;
}

.mono {
  font-family: $font-mono;
}
</style>
