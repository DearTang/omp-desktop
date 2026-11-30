<script setup lang="ts">
/**
 * 自定义降级链编辑器：有序模型列表 + 每个模型的多条不可用时间段。
 *
 * 只在「自定义」降级模式下渲染；数据直接读写 settings.customFallbackChain。
 * 时间段按本地时区、每天重复；start > end 表示跨午夜（由 fallback-chain.ts 判定）。
 */
import { computed, onMounted, ref } from 'vue'
import { useLocale } from '@/composables/useLocale'
import { MyButton, toast } from '@/components/MyUI'
import { useOmpSettingsStore } from '@/stores/modules/omp-settings'
import { listOmpModels } from '@/api/omp/commands'
import { selectorDisplayName } from '@/utils/provider-name'
import type { OmpCatalogModel } from '@/api/omp/types'
import type { FallbackChainEntry } from '@/stores/modules/omp-settings'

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

const entries = computed(() => settings.customFallbackChain)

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

function moveModel(selector: string, delta: number) {
  const index = entries.value.findIndex((entry) => entry.selector === selector)
  const target = index + delta
  if (index < 0 || target < 0 || target >= entries.value.length) return
  const next = [...entries.value]
  ;[next[index], next[target]] = [next[target], next[index]]
  persist(next)
}

function toggleWindow(selector: string) {
  windowTarget.value = windowTarget.value === selector ? '' : selector
  windowStart.value = '22:00'
  windowEnd.value = '08:00'
}

function addWindow(selector: string) {
  const start = windowStart.value.trim()
  const end = windowEnd.value.trim()
  if (!start || !end || start === end) {
    toast(t('omp.autoRetryFallbackWindowInvalid'), { type: 'warning' })
    return
  }
  persist(
    entries.value.map((entry) =>
      entry.selector === selector ? { ...entry, windows: [...entry.windows, { start, end }] } : entry,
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

    <div v-for="(entry, index) in entries" :key="entry.selector" class="chain-entry">
      <div class="entry-head">
        <span class="entry-index">{{ index + 1 }}</span>
        <span class="entry-name" :title="entry.selector">
          {{ selectorDisplayName(entry.selector, settings.providerAliasMap) }}
        </span>
        <span class="entry-actions">
          <button type="button" class="mini-action" :disabled="index === 0" @click="moveModel(entry.selector, -1)">
            {{ t('omp.autoRetryFallbackCustomMoveUp') }}
          </button>
          <button
            type="button"
            class="mini-action"
            :disabled="index === entries.length - 1"
            @click="moveModel(entry.selector, 1)"
          >
            {{ t('omp.autoRetryFallbackCustomMoveDown') }}
          </button>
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
          {{ window.start }}–{{ window.end }}
        </el-tag>
        <span v-if="!entry.windows.length" class="windows-empty">{{ t('omp.autoRetryFallbackWindowEmpty') }}</span>
        <button type="button" class="mini-action" @click="toggleWindow(entry.selector)">
          {{ t('omp.autoRetryFallbackWindowAdd') }}
        </button>
      </div>

      <div v-if="windowTarget === entry.selector" class="window-editor">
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
  align-items: center;
  gap: $space-2;
  padding-left: 26px;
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
