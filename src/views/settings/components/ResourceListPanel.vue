<script setup lang="ts">
/**
 * 命令 / 钩子 / 工具共用的资源列表：搜索 + 来源筛选 + 启停 + 删除。
 *
 * 三者都是 omp capability 体系里的原生目录资源（见 Rust capabilities.rs 的 scan_*），
 * 禁用统一写 config.yml `disabledExtensions`，差异只在展示字段：
 * hook 显示 pre/post 与目标工具，tool 显示类型徽章，command 显示参数提示。
 */
import { computed, ref } from 'vue'
import { useLocale } from '@/composables/useLocale'
import { MyButton, MySelect } from '@/components/MyUI'
import { filterResources } from '@/utils/resource-filter'
import type { ResourceEntry } from '@/api/omp/types'

const props = defineProps<{
  title: string
  entries: ResourceEntry[]
  loading?: boolean
  error?: string
  /** 非空表示有写操作在执行（禁用按钮，避免并发） */
  busy?: string
  emptyText: string
  createLabel: string
  countText: string
  variant: 'command' | 'hook' | 'tool'
}>()

const emit = defineEmits<{
  (event: 'create'): void
  (event: 'refresh'): void
  (event: 'toggle', entry: ResourceEntry, enabled: boolean): void
  (event: 'remove', entry: ResourceEntry): void
}>()

const { t } = useLocale()
const keyword = ref('')
const source = ref('')

const sourceOptions = computed(() => [
  { label: t('omp.capFilterAll'), value: '' },
  { label: t('omp.capSourceUser'), value: 'user' },
  { label: t('omp.capSourceProject'), value: 'project' },
])

const filtered = computed(() =>
  filterResources(props.entries, { keyword: keyword.value, source: source.value }),
)

function sourceLabel(entry: ResourceEntry): string {
  return entry.source === 'project' ? t('omp.capSourceProject') : t('omp.capSourceUser')
}
</script>

<template>
  <div class="cap-panel">
    <div class="cap-head">
      <div class="cap-head-main">
        <h3 class="cap-title">{{ title }}</h3>
        <span class="cap-count">{{ countText }}</span>
      </div>
      <div class="cap-head-tools">
        <el-input
          v-model="keyword"
          :placeholder="t('omp.capSearchPlaceholder')"
          clearable
          size="small"
          class="cap-search"
        />
        <MySelect v-model="source" :options="sourceOptions" class="cap-source" />
        <MyButton variant="secondary" size="small" :loading="loading" @click="emit('refresh')">
          {{ t('omp.capRefresh') }}
        </MyButton>
        <MyButton size="small" :disabled="Boolean(busy)" @click="emit('create')">{{ createLabel }}</MyButton>
      </div>
    </div>

    <p v-if="error" class="cap-error">{{ error }}</p>
    <p v-if="busy" class="cap-busy">{{ busy }}</p>

    <div v-if="filtered.length === 0 && !loading" class="cap-empty">
      <p class="cap-empty-text">{{ emptyText }}</p>
      <!-- 与头部同名按钮一致置灰：写操作在途时不该还能开新建弹窗 -->
      <MyButton size="small" :disabled="Boolean(busy)" @click="emit('create')">{{ createLabel }}</MyButton>
    </div>

    <div v-else class="cap-list" v-loading="loading">
      <div
        v-for="entry in filtered"
        :key="`${entry.extensionId}:${entry.path}`"
        class="cap-row"
        :class="{ disabled: entry.disabled }"
      >
        <div class="cap-row-main">
          <div class="cap-row-title">
            <span class="cap-name">{{ entry.name }}</span>
            <span v-if="variant === 'hook' && entry.kind" class="cap-badge">{{ entry.kind }}</span>
            <span v-if="variant === 'hook' && entry.tool" class="cap-badge ghost">
              {{ t('omp.resToolTarget', { tool: entry.tool }) }}
            </span>
            <span v-if="variant === 'command' && entry.argumentHint" class="cap-badge ghost">
              {{ entry.argumentHint }}
            </span>
            <span v-if="variant === 'tool' && entry.kind" class="cap-badge ghost">{{ entry.kind }}</span>
            <span class="cap-badge ghost">{{ sourceLabel(entry) }}</span>
          </div>
          <p v-if="entry.description" class="cap-desc">{{ entry.description }}</p>
          <p class="cap-desc mono">{{ entry.path }}</p>
        </div>
        <div class="cap-row-actions">
          <el-switch
            :model-value="!entry.disabled"
            size="small"
            :disabled="Boolean(busy)"
            @change="(value: string | number | boolean) => emit('toggle', entry, Boolean(value))"
          />
          <span class="cap-action-buttons">
            <MyButton size="small" variant="ghost-danger" :disabled="Boolean(busy)" @click="emit('remove', entry)">
              {{ t('omp.remove') }}
            </MyButton>
          </span>
        </div>
      </div>
    </div>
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
  flex-wrap: wrap;
}

.cap-search {
  width: 200px;
}

.cap-source {
  width: 140px;
}

.cap-error {
  margin: 0;
  font-size: $fs-xs;
  color: var(--danger, #f56c6c);
}

.cap-busy {
  margin: 0;
  font-size: $fs-xs;
  color: var(--text-tertiary);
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
  text-align: center;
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
  overflow-wrap: anywhere;
}

.cap-badge {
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
}

.cap-desc {
  margin: $space-1 0 0;
  font-size: $fs-xs;
  color: var(--text-secondary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.mono {
  font-family: $font-mono;
  color: var(--text-tertiary);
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
