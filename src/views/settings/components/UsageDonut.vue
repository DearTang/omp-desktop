<script setup lang="ts">
/**
 * 用量占比环形图 + 图例列表（分模型 / 分供应商共用）。
 *
 * 圆心的总量文字用绝对定位叠在画布中心——ECharts 的 title/graphic 在多主题下
 * 字号与颜色不稳定，用 DOM 覆盖更好控制也更容易做无障碍标签。
 */
import { computed } from 'vue'
import ECharts from '@/components/ECharts/index.vue'
import { formatTokenCount } from '@/utils/format'
import { escapeHtml } from '@/utils/html'
import type { UsagePivotRow } from '@/utils/usage'

defineOptions({ name: 'UsageDonut' })

const props = defineProps<{
  rows: UsagePivotRow[]
  /** 圆心大字（区间总量） */
  centerValue: string
  /** 圆心小字 */
  centerLabel: string
  /** 空态文案 */
  emptyText: string
}>()

/**
 * 图例最多可见行数，超出内滚动（阈值同时决定键盘可达性：只有真的能滚动时
 * 才是一个 tab 停靠点）。与样式里的 max-height 同源，改这里也要改那里。
 */
const LEGEND_MAX_ROWS = 6

const option = computed(() => ({
  backgroundColor: 'transparent',
  tooltip: {
    trigger: 'item',
    confine: true,
    // 字符串 formatter 会被 ECharts 以 innerHTML 注入：name 是模型 id / 项目路径，
    // 来自 omp 目录与第三方 /models，必须先转义
    formatter: (params: { name?: string; value?: number; percent?: number }) =>
      `${escapeHtml(params.name)}<br/>${formatTokenCount(params.value ?? 0)} tokens · ${(params.percent ?? 0).toFixed(1)}%`,
  },
  series: [
    {
      type: 'pie',
      radius: ['62%', '86%'],
      center: ['50%', '50%'],
      avoidLabelOverlap: false,
      label: { show: false },
      labelLine: { show: false },
      itemStyle: { borderWidth: 0 },
      emphasis: { scale: true, scaleSize: 4 },
      data: props.rows.map((row) => ({
        name: row.label,
        value: row.tokens.total,
        itemStyle: { color: row.color },
      })),
    },
  ],
}))
</script>

<template>
  <p v-if="rows.length === 0" class="donut-empty">{{ emptyText }}</p>
  <div v-else class="donut-wrap">
    <div class="donut-chart">
      <ECharts :option="option" height="220px" :aria-label="`${centerValue} ${centerLabel}`" />
      <div class="donut-center">
        <span class="donut-center-value">{{ centerValue }}</span>
        <span class="donut-center-label">{{ centerLabel }}</span>
      </div>
    </div>
    <ul
      class="donut-legend"
      :class="{ 'is-scrollable': rows.length > LEGEND_MAX_ROWS }"
      :tabindex="rows.length > LEGEND_MAX_ROWS ? 0 : undefined"
    >
      <li v-for="row in rows" :key="row.key" class="donut-legend-item">
        <span class="donut-dot" :style="{ background: row.color }" />
        <span class="donut-legend-main">
          <span class="donut-legend-label" :title="row.hint || row.label">{{ row.label }}</span>
          <span class="donut-legend-value">{{ formatTokenCount(row.tokens.total) }} tokens</span>
        </span>
        <span class="donut-legend-percent">{{ row.percent.toFixed(1) }}%</span>
      </li>
    </ul>
  </div>
</template>

<style scoped lang="scss">
.donut-empty {
  margin: 0;
  padding: $space-6 0;
  text-align: center;
  font-size: $fs-xs;
  color: var(--text-tertiary);
}

.donut-wrap {
  display: flex;
  align-items: center;
  gap: $space-5;
  min-width: 0;
}

.donut-chart {
  position: relative;
  flex: 0 0 240px;
  width: 240px;
}

.donut-center {
  position: absolute;
  inset: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 2px;
  pointer-events: none;
}

.donut-center-value {
  font-family: $font-mono;
  font-size: $fs-lg;
  font-weight: 700;
  color: var(--text-primary);
}

.donut-center-label {
  font-size: 10px;
  color: var(--text-tertiary);
}

.donut-legend {
  flex: 1;
  min-width: 0;
  margin: 0;
  padding: 0;
  list-style: none;
  display: flex;
  flex-direction: column;
  gap: $space-2;

  /* 上限与环形图同高：两侧卡片由最长图例决定高度，超过 6 行时把右侧供应商
     卡片撑高、与左侧模型卡片错位。超过就内滚动，不折叠条目（折叠会吃掉小供应商）。 */
  &.is-scrollable {
    max-height: 220px;
    overflow-y: auto;
    overscroll-behavior: contain;

    &:focus-visible {
      outline: 2px solid var(--accent);
      outline-offset: 2px;
      border-radius: $radius-sm;
    }
  }
}

.donut-legend-item {
  display: flex;
  align-items: center;
  gap: $space-2;
  min-width: 0;
  /* 滚动容器是 flex column：不设为 none 时子项会被压扁以适配 max-height，
     结果是没有溢出、也没有滚动条 */
  flex: none;
}

.donut-dot {
  flex-shrink: 0;
  width: 8px;
  height: 8px;
  border-radius: $radius-full;
}

.donut-legend-main {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
}

.donut-legend-label {
  font-size: $fs-xs;
  color: var(--text-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.donut-legend-value {
  font-family: $font-mono;
  font-size: 10px;
  color: var(--text-tertiary);
}

.donut-legend-percent {
  flex-shrink: 0;
  width: 52px;
  text-align: right;
  font-family: $font-mono;
  font-size: $fs-xs;
  color: var(--text-secondary);
}

@media (max-width: 900px) {
  .donut-wrap {
    flex-direction: column;
    align-items: stretch;
  }

  .donut-chart {
    align-self: center;
  }
}
</style>
