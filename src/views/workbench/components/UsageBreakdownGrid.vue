<script setup lang="ts">
/**
 * token 四分类明细（输入 / 输出 / 缓存读 / 缓存写）——项目会话统计与上下文面板共用。
 *
 * 形状是「三列网格」：与上下文面板原先那组三列单元格同一排版，此前项目统计弹窗用的是
 * 「左标签右数值」两列行，两处看上去不像同一套界面。
 */
import { computed } from 'vue'
import { useLocale } from '@/composables/useLocale'
import { formatTokenCount } from '@/utils/format'
import type { TokenBreakdown } from './stats-breakdown'

defineOptions({ name: 'UsageBreakdownGrid' })

const props = defineProps<{ tokens: TokenBreakdown; emptyText?: string }>()

const { t } = useLocale()

const cells = computed(() => [
  { key: 'input', label: t('omp.statsInput'), value: props.tokens.input },
  { key: 'output', label: t('omp.statsOutput'), value: props.tokens.output },
  { key: 'cacheRead', label: t('omp.statsCacheRead'), value: props.tokens.cacheRead },
  { key: 'cacheWrite', label: t('omp.statsCacheWrite'), value: props.tokens.cacheWrite },
])

const isEmpty = computed(
  () =>
    !props.tokens.input &&
    !props.tokens.output &&
    !props.tokens.cacheRead &&
    !props.tokens.cacheWrite,
)
</script>

<template>
  <div class="usage-grid">
    <div v-for="cell in cells" :key="cell.key" class="usage-cell">
      <span class="usage-cell-label">{{ cell.label }}</span>
      <span class="usage-cell-value mono">{{ formatTokenCount(cell.value) }}</span>
    </div>
    <p v-if="emptyText && isEmpty" class="usage-empty">{{ emptyText }}</p>
  </div>
</template>

<style scoped lang="scss">
.usage-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: $space-2;
}

.usage-cell {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.usage-cell-label {
  color: var(--text-tertiary);
}

.usage-cell-value {
  color: var(--text-primary);
}

.usage-empty {
  grid-column: 1 / -1;
  margin: 0;
  color: var(--text-tertiary);
}

.mono {
  font-family: $font-mono;
}
</style>
