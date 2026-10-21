<script setup lang="ts">
/**
 * 按模型分布 —— 项目会话统计（跨会话聚合）与上下文面板（本会话）共用的展示件。
 *
 * 之前只有项目统计弹窗有这一块，且是「左标签右数值」两列行；上下文面板里完全没有。
 * 两处现在共用本组件，差别只剩传入的聚合范围。
 */
import { computed } from 'vue'
import { useLocale } from '@/composables/useLocale'
import { formatNumber, formatTokenCount } from '@/utils/format'
import type { ModelBreakdownEntry, ModelBreakdownRow } from './stats-breakdown'
import { toModelRows } from './stats-breakdown'

defineOptions({ name: 'ModelBreakdownList' })

const props = withDefaults(
  defineProps<{
    entries: ModelBreakdownEntry[]
    /** 标题右侧的说明（如「本会话」）：两处口径不同，必须写出来 */
    scope?: string
    emptyText?: string
    limit?: number
  }>(),
  { scope: '', emptyText: '', limit: 8 },
)

const { t } = useLocale()

const rows = computed<ModelBreakdownRow[]>(() => toModelRows(props.entries, props.limit))

/** 百分比分母取入选行之和：前 N 名永远铺满 100%，尾部的零头不占分母 */
const denominator = computed(() => rows.value.reduce((acc, row) => acc + row.total, 0) || 1)

function percentOf(total: number): string {
  return `${Math.round((total / denominator.value) * 100)}%`
}
</script>

<template>
  <section class="model-breakdown">
    <div class="breakdown-head">
      <span class="breakdown-title">{{ t('omp.statsByModel') }}</span>
      <span v-if="scope" class="breakdown-scope">{{ scope }}</span>
    </div>

    <ul v-if="rows.length" class="model-list">
      <li v-for="row in rows" :key="row.model" class="model-row">
        <span class="model-name mono" :title="row.model">{{ row.model }}</span>
        <span class="model-tokens mono" :title="formatNumber(row.total)">
          {{ formatTokenCount(row.total) }}
        </span>
        <span class="model-percent mono">{{ percentOf(row.total) }}</span>
      </li>
    </ul>
    <p v-else class="breakdown-empty">{{ emptyText || t('omp.statsModelEmpty') }}</p>
  </section>
</template>

<style scoped lang="scss">
.model-breakdown {
  display: flex;
  flex-direction: column;
  gap: $space-2;
}

.breakdown-head {
  display: flex;
  align-items: baseline;
  gap: $space-2;
}

.breakdown-title {
  font-size: $fs-sm;
  font-weight: 600;
  color: var(--text-primary);
}

/* 口径说明：项目统计是「该项目全部会话」，上下文面板是「本会话」——不写出来两个数字没法互相印证 */
.breakdown-scope {
  margin-left: auto;
  font-size: $fs-xs;
  color: var(--text-tertiary);
}

.model-list {
  display: flex;
  flex-direction: column;
  gap: 2px;
  margin: 0;
  padding: 0;
  list-style: none;
}

.model-row {
  display: flex;
  align-items: baseline;
  gap: $space-2;
  padding: 2px $space-2;
  border-radius: $radius-sm;

  &:hover {
    background: var(--bg-elevated);
  }
}

.model-name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: $fs-xs;
  color: var(--text-secondary);
}

.model-tokens {
  flex-shrink: 0;
  font-size: $fs-xs;
  color: var(--text-primary);
}

.model-percent {
  flex-shrink: 0;
  min-width: 44px;
  text-align: right;
  font-size: $fs-xs;
  color: var(--text-tertiary);
}

.breakdown-empty {
  margin: 0;
  font-size: $fs-xs;
  color: var(--text-tertiary);
}

.mono {
  font-family: $font-mono;
}
</style>
