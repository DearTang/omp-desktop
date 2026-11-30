<script setup lang="ts">
/**
 * 侧栏「今日用量」：当日 Token 总量 + 对话次数，按「类型 / 模型」两个维度看占比环与明细。
 *
 * 数据源与设置页「使用统计」是同一个 `get_usage_stats`（Rust 侧按文件 (mtime, size)
 * 缓存，重复调用只重读变化过的文件）；这里只取今日的桶，计算复用 `@/utils/usage`。
 *
 * 刷新节拍与右侧悬浮球同拍：间隔取 `quotaRefreshIntervalMs()`（配额轮询的统一节奏，
 * 耗尽降频时两边一起变），入口刷新信号（usageRefreshTick）到来时立即重拉。
 */
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useLocale } from '@/composables/useLocale'
import { MySegmented } from '@/components/MyUI'
import { getUsageStats } from '@/api/omp/commands'
import type { UsageStats } from '@/api/omp/types'
import { useOmpSettingsStore } from '@/stores/modules/omp-settings'
import { quotaRefreshIntervalMs } from '@/stores/modules/quota'
import { usageRefreshTick } from '@/services/omp/usage-refresh'
import { CHART_PALETTE_TOKENS } from '@/styles/chart-palette'
import { formatTokenCount } from '@/utils/format'
import { filterByRange, modelShortName, pivot, sumBuckets, todayKey } from '@/utils/usage'
import { providerDisplayName } from '@/utils/provider-name'

defineOptions({ name: 'TodayUsageWidget' })

type UsageDim = 'kinds' | 'models'

/** 环：viewBox 56、线宽 7；小于 MIN_SHARE 的段抬到最小可见弧，免得在环上消失 */
const RING_R = 24.5
const RING_CIRC = 2 * Math.PI * RING_R
const RING_GAP = 1.5
const MIN_SHARE = 0.015
/** 模型档列表高 94px、每行 30px：超过 3 行才会内滚动 */
const MODEL_ROWS_VISIBLE = 3

const { t } = useLocale()
const settings = useOmpSettingsStore()
const dim = ref<UsageDim>('models')

const dimOptions = computed(() => [
  { label: t('omp.todayUsageDimKinds'), value: 'kinds' },
  { label: t('omp.todayUsageDimModels'), value: 'models' },
])

function onDimChange(value: string | number | boolean): void {
  dim.value = value === 'models' ? 'models' : 'kinds'
}

function formatPercent(percent: number): string {
  return `${percent.toFixed(1).replace(/\.0$/, '')}%`
}

/* ---------- 数据 ---------- */

const day = ref(todayKey())
const stats = ref<UsageStats | null>(null)

const todayBuckets = computed(() =>
  stats.value ? filterByRange(stats.value.buckets, day.value, day.value) : [],
)
const kinds = computed(() => sumBuckets(todayBuckets.value))
const modelRows = computed(() => pivot(todayBuckets.value, 'model', t('omp.usageUnknownModel')))
/** 模型 id → 供应商 id：桶里的 provider 才是 omp 记的供应商，model id 里的前缀不一定有 */
const providerOf = computed(
  () => new Map(todayBuckets.value.map((bucket) => [bucket.model, bucket.provider])),
)
const isEmpty = computed(() => kinds.value.total === 0)

const kindItems = computed(() => {
  const total = kinds.value.total
  const cells = [
    { key: 'input', label: t('omp.statsInput'), value: kinds.value.input },
    { key: 'output', label: t('omp.statsOutput'), value: kinds.value.output },
    { key: 'cacheRead', label: t('omp.statsCacheRead'), value: kinds.value.cacheRead },
    { key: 'cacheWrite', label: t('omp.statsCacheWrite'), value: kinds.value.cacheWrite },
  ]
  return cells.map((cell) => ({ ...cell, percent: total ? (cell.value / total) * 100 : 0 }))
})

const modelItems = computed(() =>
  modelRows.value.map((row) => ({
    key: row.key,
    name: modelShortName(row.label),
    fullId: row.label,
    value: row.tokens.total,
    percent: row.percent,
    provider: providerDisplayName(providerOf.value.get(row.key) ?? '', settings.providerAliasMap),
  })),
)

function colorOf(index: number): string {
  return `var(${CHART_PALETTE_TOKENS[index % CHART_PALETTE_TOKENS.length]})`
}

/** 环的分段：零值项不画；顶部起顺时针，段间留 RING_GAP */
const segments = computed(() => {
  const values =
    dim.value === 'kinds'
      ? kindItems.value.map((item) => item.value)
      : modelItems.value.map((item) => item.value)
  const total = values.reduce((sum, value) => sum + value, 0)
  const shares = values.map((value) =>
    value > 0 && total > 0 ? Math.max(value / total, MIN_SHARE) : 0,
  )
  const shareSum = shares.reduce((sum, share) => sum + share, 0)
  let offset = 0
  const all = values.map((_, index) => {
    const length = shareSum > 0 ? (shares[index] / shareSum) * RING_CIRC : 0
    const arc = Math.max(length - RING_GAP, 0.5)
    const segment = { length: length > 0 ? arc : 0, rest: RING_CIRC - arc, offset, color: colorOf(index) }
    offset += length
    return segment
  })
  return all.filter((segment) => segment.length > 0)
})

const ringLabel = computed(() => {
  const items =
    dim.value === 'kinds'
      ? kindItems.value.map((item) => `${item.label} ${formatPercent(item.percent)}`)
      : modelItems.value.map((item) => `${item.name} ${formatPercent(item.percent)}`)
  return items.length ? items.join('，') : t('omp.todayUsageEmpty')
})

/** 只有真的能滚动时列表才是 tab 停靠点（与设置页 UsageDonut 图例同规则） */
const listScrollable = computed(
  () => dim.value === 'models' && modelItems.value.length > MODEL_ROWS_VISIBLE,
)

/* ---------- 刷新：与悬浮球同拍 ---------- */

let timer: ReturnType<typeof setTimeout> | null = null
let seq = 0

async function load(): Promise<void> {
  const mine = ++seq
  day.value = todayKey()
  try {
    const next = await getUsageStats()
    if (mine === seq) stats.value = next
  } catch {
    // 拉取失败保留上次数据（从未成功过就按空态显示）；侧栏常驻读数不弹错误
  } finally {
    if (mine === seq) schedule()
  }
}

function schedule(): void {
  if (timer !== null) clearTimeout(timer)
  timer = setTimeout(() => {
    timer = null
    void load()
  }, quotaRefreshIntervalMs())
}

onMounted(() => void load())
onBeforeUnmount(() => {
  seq += 1
  if (timer !== null) clearTimeout(timer)
})
watch(usageRefreshTick, () => void load())
// 节拍变了（配额耗尽降频 / 恢复）立刻按新间隔重排，不等旧定时器到期
watch(
  () => quotaRefreshIntervalMs(),
  () => {
    if (timer !== null) schedule()
  },
)
</script>

<template>
  <section class="wb-usage" :aria-label="t('omp.todayUsageTitle')">
    <div class="wb-usage-total">
      <strong class="wb-usage-title">{{ t('omp.todayUsageTitle') }}</strong>
      <span class="wb-usage-total-value">{{ formatTokenCount(kinds.total) }}</span>
      <span class="wb-usage-total-unit">tokens</span>
      <span class="wb-usage-total-meta">{{ t('omp.todayUsageConversations', { n: kinds.messages }) }}</span>
    </div>
    <div class="wb-usage-body">
      <div class="wb-usage-side">
        <svg class="wb-usage-ring" viewBox="0 0 56 56" width="56" height="56" role="img" :aria-label="ringLabel">
          <circle class="wb-usage-ring-track" cx="28" cy="28" :r="RING_R" />
          <circle
            v-for="(segment, index) in segments"
            :key="index"
            class="wb-usage-ring-seg"
            cx="28"
            cy="28"
            :r="RING_R"
            :style="{
              stroke: segment.color,
              strokeDasharray: `${segment.length} ${segment.rest}`,
              strokeDashoffset: -segment.offset,
            }"
          />
        </svg>
        <MySegmented :model-value="dim" :options="dimOptions" size="small" block @update:model-value="onDimChange" />
      </div>
      <ul
        class="wb-usage-list"
        :class="{ 'is-two': dim === 'models' }"
        :tabindex="listScrollable ? 0 : undefined"
      >
        <li v-if="isEmpty" class="wb-usage-empty">{{ t('omp.todayUsageEmpty') }}</li>
        <template v-else-if="dim === 'kinds'">
          <li
            v-for="(item, index) in kindItems"
            :key="item.key"
            class="wb-usage-row"
            :title="`${item.label} ${formatTokenCount(item.value)} tokens · ${formatPercent(item.percent)}`"
          >
            <span class="wb-usage-dot" :style="{ background: colorOf(index) }" />
            <span class="wb-usage-name">{{ item.label }}</span>
            <span class="wb-usage-value">{{ formatTokenCount(item.value) }}</span>
            <span class="wb-usage-pct">{{ formatPercent(item.percent) }}</span>
          </li>
        </template>
        <template v-else>
          <li
            v-for="(item, index) in modelItems"
            :key="item.key"
            class="wb-usage-row is-two"
            :title="`${item.fullId} ${formatTokenCount(item.value)} tokens · ${formatPercent(item.percent)}`"
          >
            <span class="wb-usage-dot" :style="{ background: colorOf(index) }" />
            <span class="wb-usage-main">
              <span class="wb-usage-line">
                <span class="wb-usage-name">{{ item.name }}</span>
                <span class="wb-usage-pct">{{ formatPercent(item.percent) }}</span>
              </span>
              <span class="wb-usage-sub">
                <span class="wb-usage-sub-value">{{ formatTokenCount(item.value) }}</span>
                <span v-if="item.provider" class="wb-usage-sub-provider">· {{ item.provider }}</span>
              </span>
            </span>
          </li>
        </template>
      </ul>
    </div>
  </section>
</template>

<style scoped lang="scss">
.wb-usage {
  flex: none;
  padding: $space-2 $space-3;
  border-top: 1px solid var(--border-subtle);
}

.wb-usage-title {
  font-size: $fs-sm;
  font-weight: 600;
  color: var(--text-primary);
}

.wb-usage-total {
  display: flex;
  align-items: baseline;
  gap: $space-1;
  margin-bottom: $space-2;
  white-space: nowrap;
}

.wb-usage-total-value {
  font-family: $font-mono;
  font-size: $fs-lg;
  font-weight: 700;
  color: var(--text-primary);
  font-variant-numeric: tabular-nums;
}

.wb-usage-total-unit {
  font-size: $fs-xs;
  color: var(--text-tertiary);
}

.wb-usage-total-meta {
  margin-left: auto;
  font-size: $fs-xs;
  color: var(--text-secondary);
  font-variant-numeric: tabular-nums;
}

.wb-usage-body {
  display: flex;
  align-items: center;
  gap: $space-2;
}

/* 左列：环在上、「类型 | 模型」切换在下。切换控件用 block 占满列宽、内边距收到 4px，
   76px 才放得下两个 13px 字——列宽直接决定右侧列表剩多少，别随手加宽 */
.wb-usage-side {
  flex: none;
  width: 76px;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 6px;

  /* 带上 .is-small 才压得过 myui 自己的 `.my-segmented.is-small .my-segmented__item`（同为 0,3,0 时它后加载会赢） */
  :deep(.my-segmented.is-small .my-segmented__item) {
    padding: 0 $space-1;
  }
}

/* 环只当占比图形：从顶部起画，旋转 -90° */
.wb-usage-ring {
  flex: none;
  display: block;
  transform: rotate(-90deg);
}

.wb-usage-ring-track,
.wb-usage-ring-seg {
  fill: none;
  stroke-width: 7;
}

.wb-usage-ring-track {
  stroke: var(--bg-elevated);
}

/* 列表区高 94px：类型档 4 行 × 22px、模型档 3 行 × 30px 都刚好铺满，超出内滚动 */
.wb-usage-list {
  flex: 1 1 0;
  min-width: 0;
  height: 94px;
  margin: 0;
  padding: 0;
  list-style: none;
  display: flex;
  flex-direction: column;
  gap: 2px;
  overflow-y: auto;
  overscroll-behavior: contain;

  &:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 2px;
    border-radius: $radius-sm;
  }
}

.wb-usage-row {
  flex: none;
  display: flex;
  align-items: center;
  gap: $space-1;
  height: 22px;
  border-radius: $radius-sm;
  font-size: $fs-xs;
  transition: background $duration-base $ease-out;

  &:hover {
    background: var(--bg-elevated);
  }
}

.wb-usage-dot {
  flex: none;
  width: 6px;
  height: 6px;
  border-radius: $radius-full;
}

.wb-usage-name {
  flex: 1 1 0;
  min-width: 0;
  color: var(--text-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.wb-usage-value,
.wb-usage-pct {
  flex: none;
  font-family: $font-mono;
  font-variant-numeric: tabular-nums;
}

.wb-usage-value {
  color: var(--text-secondary);
}

.wb-usage-pct {
  width: 34px;
  text-align: right;
  color: var(--text-tertiary);
}

.wb-usage-empty {
  margin: auto 0;
  font-size: $fs-xs;
  color: var(--text-tertiary);
}

/* 模型行：名称 + 占比一行、用量 · 供应商一行（2px 上边距 + 两行 14px = 30px） */
.wb-usage-row.is-two {
  height: 30px;
  align-items: flex-start;
  padding-top: 2px;

  .wb-usage-dot {
    margin-top: 5px;
  }
}

.wb-usage-main {
  flex: 1 1 0;
  min-width: 0;
  display: flex;
  flex-direction: column;
  line-height: 14px;
}

.wb-usage-line {
  display: flex;
  align-items: center;
  gap: $space-1;
}

.wb-usage-sub {
  display: flex;
  gap: $space-1;
  font-family: $font-mono;
  font-size: $fs-xs;
  font-variant-numeric: tabular-nums;
  color: var(--text-tertiary);
  white-space: nowrap;
  min-width: 0;
  overflow: hidden;
}

/* 用量常驻完整；供应商名长时由它省略 */
.wb-usage-sub-value {
  flex: none;
}

.wb-usage-sub-provider {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
}

/* 窄档（≤258px，与 .wb-sidebar 的 @container 阈值同源）：环与列表并排放不下，环居中、列表铺满 */
@container sidebar (max-width: 258px) {
  .wb-usage-body {
    flex-direction: column;
    gap: $space-2;
  }

  .wb-usage-list {
    flex: none;
    width: 100%;
  }
}
</style>
