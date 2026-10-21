<script setup lang="ts">
/**
 * 会话用量汇总行（总计 / 缓存命中率 / 回合 / 场次 / 费用 / 用时）。
 *
 * 项目会话统计弹窗与上下文面板共用本组件：两处展示的指标集合、顺序、样式完全一致，
 * 只有数据来源不同（项目全部会话聚合 vs 本会话账本），来源写在标题右侧的 scope 上。
 *
 * 排版是「标题行 + 三列网格」——与这两个浮层的既有观感一致，比弹窗原先那张
 * 带底色的总计大卡片更紧凑，长内容也不会被撑开。
 */
import { computed } from 'vue'
import { useLocale } from '@/composables/useLocale'
import { formatNumber, formatTokenCount } from '@/utils/format'
import { formatDurationLong } from '@/services/omp/turn-stats'
import type { UsageSummary } from './stats-summary'

defineOptions({ name: 'UsageSummaryRows' })

const props = withDefaults(
  defineProps<{
    summary: UsageSummary
    /** 指标区标题 */
    title: string
    /** 标题右侧的数据来源说明（两处口径不同，必须写出来） */
    scope?: string
  }>(),
  { scope: '' },
)

const { t } = useLocale()

/** 缓存命中率：分母为 0 时显示 '—'，不谎报成 0% */
const cacheHitText = computed(() =>
  props.summary.cacheHitRate === null ? '—' : `${props.summary.cacheHitRate.toFixed(1)}%`,
)

/** 费用：没有成本数据时占位，不显示 0.00 冒充「免费」 */
const costText = computed(() =>
  props.summary.cost === null ? '—' : t('omp.statsCost', { value: props.summary.cost.toFixed(2) }),
)

const durationText = computed(() =>
  props.summary.durationMs > 0 ? formatDurationLong(props.summary.durationMs, t) : '—',
)

const cells = computed(() => [
  { key: 'cacheHitRate', label: t('omp.contextCacheHitRate'), value: cacheHitText.value },
  { key: 'turns', label: t('omp.statsTurns'), value: formatNumber(props.summary.turns) },
  { key: 'sessions', label: t('omp.statsSessions'), value: formatNumber(props.summary.sessions) },
  { key: 'cost', label: t('omp.usageCost'), value: costText.value },
  { key: 'duration', label: t('omp.sessionElapsedLabel'), value: durationText.value },
])
</script>

<template>
  <section class="usage-summary">
    <div class="summary-head">
      <span class="summary-title">{{ title }}</span>
      <span v-if="scope" class="summary-scope">{{ scope }}</span>
    </div>

    <div class="summary-total">
      <span class="summary-total-label">{{ t('omp.statsTotal') }}</span>
      <span class="summary-total-value mono" :title="formatNumber(summary.total)">
        {{ formatTokenCount(summary.total) }}
      </span>
    </div>

    <div class="summary-grid">
      <div v-for="cell in cells" :key="cell.key" class="summary-cell">
        <span class="summary-cell-label">{{ cell.label }}</span>
        <span class="summary-cell-value mono">{{ cell.value }}</span>
      </div>
    </div>
  </section>
</template>

<style scoped lang="scss">
.usage-summary {
  display: flex;
  flex-direction: column;
  gap: $space-2;
}

.summary-head {
  display: flex;
  align-items: baseline;
  gap: $space-2;
}

.summary-title {
  font-size: $fs-sm;
  font-weight: 600;
  color: var(--text-primary);
}

.summary-scope {
  margin-left: auto;
  font-size: $fs-xs;
  color: var(--text-tertiary);
}

/* 总计单独一行：它是这组指标里最大的数，挤进网格会与其它数字抢层级 */
.summary-total {
  display: flex;
  align-items: baseline;
  gap: $space-2;
}

.summary-total-label {
  font-size: $fs-xs;
  color: var(--text-secondary);
}

.summary-total-value {
  font-size: $fs-md;
  font-weight: 600;
  color: var(--text-primary);
}

.summary-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: $space-2;
}

.summary-cell {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.summary-cell-label {
  color: var(--text-tertiary);
}

.summary-cell-value {
  color: var(--text-primary);
}

.mono {
  font-family: $font-mono;
}
</style>