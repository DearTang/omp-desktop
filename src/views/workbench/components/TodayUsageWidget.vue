<script setup lang="ts">
/**
 * 侧栏「今日用量」：当日 Token 总量 + 对话次数，按「类型 / 模型」两个维度看占比与明细。
 *
 * 数据源与设置页「使用统计」是同一个 `get_usage_stats`（Rust 侧按文件 (mtime, size)
 * 缓存，重复调用只重读变化过的文件）；这里只取今日的桶，计算复用 `@/utils/usage`。
 *
 * 两套主题（设置 → 外观切换，`settings.usageWidgetTheme`），同一份数据与刷新纪律：
 * - compact：数字独占一行当唯一主角 → 6px 比例条 → 明细；模型按占比降序，
 *   分段内不写文字，悬停查看模型名、用量与占比。
 * - classic：总量与标题同行 → 56px 环形图 + 实心分段控件 → 明细。
 * 列表模板只写一份，两套主题靠根节点 `.is-<theme>` 的 grid / 行高覆盖区分。
 *
 * 刷新：固定 30 秒轮询 + 入口刷新信号（usageRefreshTick）+ 窗口重新可见时补拉。
 * **不跟配额轮询同拍**：配额耗尽后降频到 5 分钟是为了少打供应商接口，而 token
 * 统计是本地文件扫描，跟降频毫无收益，还会让读数长时间停在旧值。
 */
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useLocale } from '@/composables/useLocale'
import { MySegmented } from '@/components/MyUI'
import { getUsageStats } from '@/api/omp/commands'
import type { UsageStats } from '@/api/omp/types'
import { useOmpSettingsStore } from '@/stores/modules/omp-settings'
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
/** 模型档列表容高 = 3 行：超过 3 个模型才内滚动 */
const MODEL_ROWS_VISIBLE = 3

const { t } = useLocale()
const settings = useOmpSettingsStore()
const dim = ref<UsageDim>('models')
const theme = computed(() => settings.usageWidgetTheme)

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
/** 模型档按「渠道 × 模型」分行：桶里的 provider 才是 omp 记的供应商，model id 里的前缀不一定有 */
const modelRows = computed(() => pivot(todayBuckets.value, 'modelProvider', t('omp.usageUnknownModel')))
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
    // 同一个模型走多个渠道时会拆成多行：列表 key 要唯一，悬停提示要带渠道才分得清哪段是哪个渠道
    key: `${row.provider}/${row.key}`,
    multiProvider: modelRows.value.some((other) => other !== row && other.key === row.key),
    name: modelShortName(row.label),
    fullId: row.label,
    value: row.tokens.total,
    percent: row.percent,
    provider: providerDisplayName(row.provider, settings.providerAliasMap),
  })),
)

function colorOf(index: number): string {
  return `var(${CHART_PALETTE_TOKENS[index % CHART_PALETTE_TOKENS.length]})`
}

/** 当前维度的分项（标签 / 用量 / 占比）：比例条 tooltip、环与读屏文案共用一份 */
const chartItems = computed(() =>
  dim.value === 'kinds'
    ? kindItems.value.map((item) => ({ label: item.label, value: item.value, percent: item.percent }))
    : modelItems.value.map((item) => ({
        label: item.multiProvider ? `${item.name} ${item.provider}` : item.name,
        value: item.value,
        percent: item.percent,
      })),
)

const chartValues = computed(() => chartItems.value.map((item) => item.value))

const chartTotal = computed(() => chartValues.value.reduce((sum, value) => sum + value, 0))

/** 比例条（compact）：零值项不画；段宽按占比 flex-grow，2px 间隙由 CSS gap 出。
 *  百分比不再占明细行，悬停段上给出「分项 · 用量 · 占比」 */
const barSegments = computed(() =>
  chartItems.value
    .map((item, index) => ({
      index,
      label: item.label,
      value: formatTokenCount(item.value),
      share: chartTotal.value > 0 ? item.value / chartTotal.value : 0,
      title: `${item.label} ${formatTokenCount(item.value)} tokens · ${formatPercent(item.percent)}`,
    }))
    .filter((segment) => segment.share > 0),
)

/** 环的分段（classic）：零值项不画；顶部起顺时针，段间留 RING_GAP */
const ringSegments = computed(() => {
  const values = chartValues.value
  const shares = values.map((value) =>
    value > 0 && chartTotal.value > 0 ? Math.max(value / chartTotal.value, MIN_SHARE) : 0,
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

/** 环与比例条共用的读屏文案 */
const chartLabel = computed(() =>
  chartItems.value.length
    ? chartItems.value.map((item) => `${item.label} ${formatTokenCount(item.value)} tokens ${formatPercent(item.percent)}`).join('，')
    : t('omp.todayUsageEmpty'),
)

/** 只有真的能滚动时列表才是 tab 停靠点（与设置页 UsageDonut 图例同规则） */
const listScrollable = computed(
  () => dim.value === 'models' && modelItems.value.length > MODEL_ROWS_VISIBLE,
)

/* ---------- 刷新：固定节拍 + 可见性补拉 ---------- */

/** 今日用量的轮询间隔：本地文件扫描，与配额轮询完全解耦 */
const USAGE_REFRESH_MS = 30_000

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
  }, USAGE_REFRESH_MS)
}

/** 窗口重新可见 / 获得焦点时补拉：后台窗口的定时器会被浏览器节流，读数可能停在旧值 */
function refreshWhenVisible(): void {
  if (document.visibilityState === 'visible') void load()
}

onMounted(() => {
  void load()
  document.addEventListener('visibilitychange', refreshWhenVisible)
  window.addEventListener('focus', refreshWhenVisible)
})
onBeforeUnmount(() => {
  seq += 1
  if (timer !== null) clearTimeout(timer)
  document.removeEventListener('visibilitychange', refreshWhenVisible)
  window.removeEventListener('focus', refreshWhenVisible)
})
watch(usageRefreshTick, () => void load())
</script>

<template>
  <section class="wb-usage" :class="`is-${theme}`" :aria-label="t('omp.todayUsageTitle')">
    <template v-if="theme === 'classic'">
      <div class="wb-usage-total">
        <strong class="wb-usage-title">{{ t('omp.todayUsageTitle') }}</strong>
        <span class="wb-usage-total-value">{{ formatTokenCount(kinds.total) }}</span>
        <span class="wb-usage-total-unit">tokens</span>
        <span class="wb-usage-total-meta">{{ t('omp.todayUsageConversations', { n: kinds.messages }) }}</span>
      </div>
      <div class="wb-usage-side">
        <svg class="wb-usage-ring" viewBox="0 0 56 56" width="56" height="56" role="img" :aria-label="chartLabel">
          <circle class="wb-usage-ring-track" cx="28" cy="28" :r="RING_R" />
          <circle
            v-for="(segment, index) in ringSegments"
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
    </template>
    <template v-else>
      <div class="wb-usage-head">
        <span class="wb-usage-label">{{ t('omp.todayUsageTitle') }}</span>
        <div class="wb-usage-tabs">
          <button
            v-for="option in dimOptions"
            :key="option.value"
            type="button"
            class="wb-usage-tab"
            :class="{ 'is-on': dim === option.value }"
            :aria-pressed="dim === option.value"
            @click="onDimChange(option.value)"
          >
            {{ option.label }}
          </button>
        </div>
      </div>
      <div class="wb-usage-hero">
        <span class="wb-usage-hero-value">{{ formatTokenCount(kinds.total) }}</span>
        <span class="wb-usage-hero-unit">tokens</span>
        <span class="wb-usage-conv">{{ t('omp.todayUsageConversations', { n: kinds.messages }) }}</span>
      </div>
      <div class="wb-usage-bar" role="img" :aria-label="chartLabel">
        <i
          v-for="segment in barSegments"
          :key="segment.index"
          class="wb-usage-bar-seg"
          :title="segment.title"
          :style="{ flexGrow: segment.share, '--segment-color': colorOf(segment.index) }"
        />
      </div>
    </template>
    <ul class="wb-usage-list" :tabindex="listScrollable ? 0 : undefined">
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
          class="wb-usage-row is-model"
          :title="`${item.fullId} ${formatTokenCount(item.value)} tokens · ${formatPercent(item.percent)}`"
        >
          <span class="wb-usage-dot" :style="{ background: colorOf(index) }" />
          <span class="wb-usage-name">{{ item.name }}</span>
          <span v-if="item.provider" class="wb-usage-provider">{{ item.provider }}</span>
          <span class="wb-usage-value">{{ formatTokenCount(item.value) }}</span>
        </li>
      </template>
    </ul>
  </section>
</template>

<style scoped lang="scss">
/* 根节点用 grid：紧凑档单列流式；经典档两列（76px 侧列 + 明细），列表模板因此只写一份 */
.wb-usage {
  flex: none;
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  padding: $space-2 $space-3;
  border-top: 1px solid var(--border-subtle);
}

/* ============================ 紧凑档（默认） ============================ */

.wb-usage-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: $space-2;
  margin-bottom: 4px;
}

.wb-usage-label {
  font-size: $fs-xs;
  color: var(--text-tertiary);
}

/* 维度切换：文字 tab。不用实心分段控件——那一块的面积和总量相当，会把焦点抢走 */
.wb-usage-tabs {
  display: flex;
  gap: 10px;
}

.wb-usage-tab {
  appearance: none;
  padding: 0 0 3px;
  border: 0;
  border-bottom: 1.5px solid transparent;
  background: none;
  font: inherit;
  font-size: $fs-xs;
  line-height: 1;
  color: var(--text-tertiary);
  cursor: pointer;
  transition: color $duration-base $ease-out;

  &:hover {
    color: var(--text-secondary);
  }

  &.is-on {
    color: var(--text-primary);
    border-bottom-color: var(--accent);
  }

  &:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 2px;
    border-radius: $radius-sm;
  }
}

.wb-usage-hero {
  display: flex;
  align-items: baseline;
  gap: $space-1;
  margin-bottom: 4px;
  white-space: nowrap;
}

.wb-usage-hero-value {
  font-family: $font-mono;
  font-size: $fs-2xl;
  font-weight: 700;
  line-height: 1;
  color: var(--text-primary);
  font-variant-numeric: tabular-nums;
}

.wb-usage-hero-unit {
  font-size: $fs-xs;
  color: var(--text-tertiary);
}

.wb-usage-conv {
  margin-left: auto;
  font-size: $fs-xs;
  color: var(--text-tertiary);
  font-variant-numeric: tabular-nums;
}

/* 比例条只显示颜色分段；悬停分段查看模型名、用量与占比。 */
.wb-usage-bar {
  display: flex;
  gap: 2px;
  height: 6px;
  margin-bottom: 4px;
  border-radius: $radius-full;
  background: var(--bg-elevated);
  overflow: visible;
}

.wb-usage-bar-seg {
  position: relative;
  flex-basis: 0;
  flex-shrink: 1;
  min-width: 2px;
  border-radius: $radius-full;
  background: var(--segment-color);

  /* 条只有 6px 高：热区上下各扩 5px，悬停 title 才点得到。 */
  &::after {
    content: '';
    position: absolute;
    inset: -5px 0;
  }
}

/* ============================ 明细列表（两档共用） ============================ */

/* 容高 = 3 行单行模型（行高 1.6 × $fs-xs）+ 2px 间隙：3 行整行可见，第 4 行起内滚动。
   写死 px 会在大字号下滑杆调大后切掉半行 */
.wb-usage-list {
  min-width: 0;
  max-height: calc($fs-xs * 4.8 + 2px);
  margin: 0;
  padding: 0;
  list-style: none;
  display: flex;
  flex-direction: column;
  gap: 1px;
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
  min-height: calc($fs-xs * 1.6);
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
  color: var(--text-tertiary);
  white-space: nowrap;
}

.wb-usage-pct {
  width: 34px;
  text-align: right;
  color: var(--text-secondary);
}

.wb-usage-empty {
  margin: auto 0;
  font-size: $fs-xs;
  color: var(--text-tertiary);
}

/* 模型行：单行「点 / 模型 / 渠道 / 用量」。名称优先完整，渠道超长省略（title 有全文与占比） */
.wb-usage-row.is-model {
  .wb-usage-name {
    flex: 0 1 auto;
    max-width: 55%;
    font-weight: 500;
  }

  .wb-usage-value {
    color: var(--text-secondary);
  }
}

.wb-usage-provider {
  flex: 1 1 0;
  min-width: 0;
  color: var(--text-tertiary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* ============================ 经典档 ============================ */
/* 严格复原旧观感：总行与标题同行、56px 环、实心分段控件、22px 单行明细、70px 列表。
   所有覆盖都挂在 .is-classic 下，避免顶回紧凑档 */

.wb-usage.is-classic {
  grid-template-columns: 76px minmax(0, 1fr);
  column-gap: $space-2;
  align-items: center;

  .wb-usage-total {
    grid-column: 1 / -1;
    display: flex;
    align-items: baseline;
    gap: $space-1;
    margin-bottom: $space-2;
    white-space: nowrap;
  }

  .wb-usage-title {
    font-size: $fs-sm;
    font-weight: 600;
    color: var(--text-primary);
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

  /* 环在上、「类型 | 模型」切换在下；切换用 block 占满列宽、内边距收到 4px，
     76px 才放得下两个 13px 字 */
  .wb-usage-side {
    grid-column: 1;
    width: 100%;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 6px;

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

  .wb-usage-list {
    grid-column: 2;
    height: 70px;
    max-height: none;
  }

  .wb-usage-row {
    height: 22px;
    min-height: 0;
    gap: $space-1;
  }

  .wb-usage-value {
    color: var(--text-secondary);
  }

  .wb-usage-pct {
    width: 34px;
    color: var(--text-tertiary);
  }

  /* 右侧列只剩 ~150px：渠道在这里最多露出两三个字，没有信息量，
     让位给模型名（渠道在悬停 title 里） */
  .wb-usage-row.is-model .wb-usage-provider {
    display: none;
  }
}

/* 窄档（≤258px，与 .wb-sidebar 的 @container 阈值同源）：
   紧凑档总量与对话次数一行放不下 → 对话次数下沉为第二行；
   经典档放不下侧列 → 回落单列，环与切换居中、明细整宽 */
@container sidebar (max-width: 258px) {
  .wb-usage.is-compact .wb-usage-hero {
    flex-wrap: wrap;
    row-gap: 2px;
  }

  .wb-usage.is-compact .wb-usage-conv {
    flex-basis: 100%;
    margin-left: 0;
  }

  .wb-usage.is-classic {
    grid-template-columns: minmax(0, 1fr);
  }

  .wb-usage.is-classic .wb-usage-side {
    width: auto;
    justify-self: center;
  }

  .wb-usage.is-classic .wb-usage-list {
    grid-column: 1;
    width: 100%;
  }
}
</style>
