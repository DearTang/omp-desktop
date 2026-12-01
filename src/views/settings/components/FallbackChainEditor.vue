<script setup lang="ts">
/**
 * 自定义降级链编辑器：有序模型列表 + 每个模型的多条不可用时间段。
 *
 * 只在「自定义」降级模式下渲染；数据直接读写 settings.customFallbackChain。
 * 时间段按本地时区，可限定「周几到周几」；start > end 表示跨午夜（由 fallback-chain.ts 判定）。
 */
import { computed, onMounted, ref } from 'vue'
import { useLocale } from '@/composables/useLocale'
import { MyButton, MyDraggableList, toast } from '@/components/MyUI'
import { useOmpSettingsStore } from '@/stores/modules/omp-settings'
import { listOmpModels } from '@/api/omp/commands'
import { selectorDisplayName } from '@/utils/provider-name'
import type { OmpCatalogModel } from '@/api/omp/types'
import type { FallbackChainEntry, FallbackWindow } from '@/stores/modules/omp-settings'
import { expandWeekdayRange } from '@/services/omp/fallback-chain'

defineOptions({ name: 'FallbackChainEditor' })

const { t } = useLocale()
const settings = useOmpSettingsStore()

const catalog = ref<OmpCatalogModel[]>([])
const loading = ref(false)
/** 待添加的模型 selector（下拉支持手输，目录不可用时也能配） */
const adding = ref('')
/** 正在给哪个条目添加时间段（selector；空 = 未展开） */
const windowTarget = ref('')
const windowStart = ref('22:00')
const windowEnd = ref('08:00')
const windowFromDay = ref(0)
const windowToDay = ref(6)

const entries = computed(() => settings.customFallbackChain)

const weekdayOptions = computed(() =>
  ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].map((label, value) => ({
    value,
    label: t(`omp.weekday${label}`),
  })),
)

/** 把展开后的 days 压缩成连续区间显示；缺省 = 每天（兼容旧配置）。 */
function formatWindow(window: FallbackWindow): string {
  const time = `${window.start}–${window.end}`
  const days = window.days
  if (!days?.length || days.length === 7) return `${t('omp.autoRetryFallbackWindowEveryday')} ${time}`
  const sorted = [...days].sort((a, b) => a - b)
  const spans: string[] = []
  let i = 0
  while (i < sorted.length) {
    let j = i
    while (j + 1 < sorted.length && sorted[j + 1] === sorted[j] + 1) j += 1
    const from = weekdayOptions.value[sorted[i]]?.label ?? String(sorted[i])
    const to = weekdayOptions.value[sorted[j]]?.label ?? String(sorted[j])
    spans.push(j > i ? `${from}–${to}` : from)
    i = j + 1
  }
  return `${spans.join(', ')} ${time}`
}

const modelOptions = computed(() =>
  catalog.value
    .filter((model) => (model.kind ?? 'chat') === 'chat')
    .filter((model) => !entries.value.some((entry) => entry.selector === model.selector))
    .map((model) => ({
      value: model.selector,
      label: selectorDisplayName(model.selector, settings.providerAliasMap),
    })),
)

function persist(next: FallbackChainEntry[]) {
  settings.customFallbackChain = next
}

function addModel() {
  const selector = adding.value.trim()
  if (!selector) return
  if (entries.value.some((entry) => entry.selector === selector)) {
    toast(t('omp.autoRetryFallbackCustomDuplicate'), { type: 'warning' })
    return
  }
  persist([...entries.value, { selector, windows: [] }])
  adding.value = ''
}

function removeModel(selector: string) {
  persist(entries.value.filter((entry) => entry.selector !== selector))
}

function toggleWindow(selector: string) {
  windowTarget.value = windowTarget.value === selector ? '' : selector
  windowStart.value = '22:00'
  windowEnd.value = '08:00'
  windowFromDay.value = 0
  windowToDay.value = 6
}

function addWindow(selector: string) {
  const start = windowStart.value.trim()
  const end = windowEnd.value.trim()
  if (!start || !end || start === end) {
    toast(t('omp.autoRetryFallbackWindowInvalid'), { type: 'warning' })
    return
  }
  const days = expandWeekdayRange(windowFromDay.value, windowToDay.value)
  if (!days) return
  persist(
    entries.value.map((entry) =>
      entry.selector === selector ? { ...entry, windows: [...entry.windows, { start, end, days }] } : entry,
    ),
  )
  windowTarget.value = ''
}

function removeWindow(selector: string, index: number) {
  persist(
    entries.value.map((entry) =>
      entry.selector === selector
        ? { ...entry, windows: entry.windows.filter((_, itemIndex) => itemIndex !== index) }
        : entry,
    ),
  )
}

onMounted(async () => {
  loading.value = true
  try {
    catalog.value = await listOmpModels(settings.activeWorkspace || undefined)
  } catch {
    // 浏览器预览 / omp 不可用：目录为空，用户仍可手输 selector
  } finally {
    loading.value = false
  }
})
</script>

<template>
  <div class="fallback-chain">
    <div class="chain-add">
      <el-select
        v-model="adding"
        filterable
        allow-create
        default-first-option
        :loading="loading"
        :placeholder="t('omp.autoRetryFallbackCustomPlaceholder')"
        size="small"
        class="chain-select"
      >
        <el-option v-for="option in modelOptions" :key="option.value" :label="option.label" :value="option.value" />
      </el-select>
      <MyButton variant="secondary" outline size="small" :disabled="!adding" @click="addModel">
        {{ t('omp.autoRetryFallbackCustomAdd') }}
      </MyButton>
    </div>

    <p v-if="!entries.length" class="chain-empty">{{ t('omp.autoRetryFallbackCustomEmpty') }}</p>

    <MyDraggableList
      v-if="entries.length"
      :model-value="entries"
      item-key="selector"
      handle-only
      @update:model-value="persist"
    >
      <template #default="{ item: entry, index, dragging, handleProps }">
        <div class="chain-entry" :class="{ 'is-dragging': dragging }">
          <div class="entry-head">
            <span class="drag-grip" :title="t('omp.dragToReorder')" v-bind="handleProps" />
            <span class="entry-index">{{ index + 1 }}</span>
            <span class="entry-name" :title="entry.selector">
              {{ selectorDisplayName(entry.selector, settings.providerAliasMap) }}
            </span>
            <span class="entry-actions">
              <button type="button" class="mini-action is-danger" @click="removeModel(entry.selector)">
                {{ t('omp.autoRetryFallbackCustomRemove') }}
              </button>
            </span>
          </div>

          <div class="entry-windows">
            <el-tag
              v-for="(window, windowIndex) in entry.windows"
              :key="`${window.start}-${window.end}-${windowIndex}`"
              size="small"
              closable
              type="warning"
              effect="plain"
              @close="removeWindow(entry.selector, windowIndex)"
            >
              {{ formatWindow(window) }}
            </el-tag>
            <span v-if="!entry.windows.length" class="windows-empty">{{ t('omp.autoRetryFallbackWindowEmpty') }}</span>
            <button type="button" class="mini-action" @click="toggleWindow(entry.selector)">
              {{ t('omp.autoRetryFallbackWindowAdd') }}
            </button>
          </div>

          <div v-if="windowTarget === entry.selector" class="window-editor">
            <el-select v-model="windowFromDay" :options="weekdayOptions" size="small" class="day-input" />
            <span class="window-sep">–</span>
            <el-select v-model="windowToDay" :options="weekdayOptions" size="small" class="day-input" />
            <el-time-picker
              v-model="windowStart"
              format="HH:mm"
              value-format="HH:mm"
              :clearable="false"
              size="small"
              class="time-input"
            />
            <span class="window-sep">–</span>
            <el-time-picker
              v-model="windowEnd"
              format="HH:mm"
              value-format="HH:mm"
              :clearable="false"
              size="small"
              class="time-input"
            />
            <MyButton variant="secondary" outline size="small" @click="addWindow(entry.selector)">
              {{ t('omp.autoRetryFallbackWindowAdd') }}
            </MyButton>
          </div>
        </div>
      </template>
    </MyDraggableList>

    <p class="chain-hint">{{ t('omp.autoRetryFallbackWindowHint') }}</p>
  </div>
</template>

<style scoped lang="scss">
.fallback-chain {
  display: flex;
  flex-direction: column;
  gap: $space-2;
  margin: $space-1 0 $space-2;
}

.chain-add {
  display: flex;
  align-items: center;
  gap: $space-2;
}

.chain-select {
  width: 320px;
}

.chain-empty {
  margin: 0;
  font-size: $fs-xs;
  color: var(--text-tertiary);
}

.chain-entry {
  display: flex;
  flex-direction: column;
  gap: $space-1;
  padding: $space-2;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-sm;

  &.is-dragging {
    opacity: 0.55;
  }
}

/* MyDraggableList 用 flex 纵向布局，子项需撑满 */
.fallback-chain :deep(.my-draggable-list__item) {
  display: block;
}

.entry-head {
  display: flex;
  align-items: center;
  gap: $space-2;
}

.entry-index {
  min-width: 18px;
  color: var(--text-tertiary);
  font-size: $fs-xs;
  font-variant-numeric: tabular-nums;
}

.entry-name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: $fs-sm;
}

.entry-actions {
  display: flex;
  align-items: center;
  gap: $space-1;
}

.entry-windows {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: $space-2;
  padding-left: 26px;
}

.windows-empty {
  font-size: $fs-xs;
  color: var(--text-tertiary);
}

.window-editor {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: $space-2;
  padding-left: 26px;
}

.day-input {
  width: 100px;
}

.time-input {
  width: 110px;
}

.window-sep {
  color: var(--text-tertiary);
}

.chain-hint {
  margin: 0;
  font-size: $fs-xs;
  color: var(--text-tertiary);
}

.mini-action {
  padding: 0;
  border: 0;
  background: transparent;
  color: var(--text-secondary);
  font-size: $fs-xs;
  font-family: inherit;
  cursor: pointer;

  &:hover:not(:disabled) {
    color: var(--accent);
  }

  &:disabled {
    opacity: 0.35;
    cursor: default;
  }

  &.is-danger:hover:not(:disabled) {
    color: var(--danger);
  }
}
</style>
