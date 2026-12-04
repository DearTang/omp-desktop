<script setup lang="ts">
/**
 * 设置 → 使用统计。
 *
 * 数据源：Rust `get_usage_stats` 扫描 `~/.omp/agent/sessions` 的 JSONL 会话，
 * 聚合出「本地日期 × 模型 × 供应商 × 项目」的 token 桶（输入 / 输出 / 缓存读 /
 * 缓存写 / 思维链）；本面板负责区间过滤、维度透视与可视化，全部计算在
 * `@/utils/usage` 里，组件只管渲染。
 *
 * 布局（自上而下的阅读顺序）：
 * 1. 头部：数据范围 / 刷新时间 / 刷新按钮；
 * 2. 概览指标条：全部历史的关键数字（token / 峰值 / 最长会话 / 连续使用）；
 * 3. 活动热力图（全周期，与时间范围无关）；
 * 4. 时间范围 + Token 构成：先定范围，再看该范围内的构成；
 * 5. 每日趋势；
 * 6. 分模型 / 分供应商（并排两张环形图）；
 * 7. 分项目明细表。
 *
 * 注：Coding Plan 配额与使用统计无关，已迁至设置 → 基础（配额本身仍由托盘 /
 * 悬浮球消费，不在这里重复展示）。
 */
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useLocale } from '@/composables/useLocale'
import { useOmpProjectsStore } from '@/stores/modules/omp-projects'
import { useOmpSettingsStore } from '@/stores/modules/omp-settings'
import { MyButton, MyDateRangeField, MyEmpty, MySegmented } from '@/components/MyUI'
import { getUsageStats } from '@/api/omp/commands'
import { isTauriRuntime , canInvokeCommands } from '@/api/omp/bridge'
import type { UsageBucket, UsageStats } from '@/api/omp/types'
import { formatTokenCount, formatNumber, formatDateTime } from '@/utils/format'
import { formatIntlDate } from '@/utils/intl'
import { escapeHtml } from '@/utils/html'
import {
  OTHER_KEY,
  USAGE_PALETTE,
  activeDates,
  cacheHitRate,
  dailyModelSeries,
  dailyTotals,
  dayKeysBetween,
  durationParts,
  filterByRange,
  foldPivotRows,
  parseDayKey,
  peakDayTotal,
  pivot,
  quickRange,
  streaksOf,
  sumBuckets,
  usageColor,
  type UsageQuickRange,
} from '@/utils/usage'
import { usageRefreshTick } from '@/services/omp/usage-refresh'
import { resolveSemanticColor } from '@/styles/chart-palette'
import ECharts from '@/components/ECharts/index.vue'
import UsageDonut from './UsageDonut.vue'
import UsageHeatmap from './UsageHeatmap.vue'

defineOptions({ name: 'UsagePanel' })

const { t } = useLocale()
const projectsStore = useOmpProjectsStore()
const settingsStore = useOmpSettingsStore()

/**
 * 供应商 id → 展示名（models.yml 里的 alias）。
 *
 * 用量统计里的 provider 是 omp 写进会话的 provider **id**，不是别名：
 * 自建供应商（`minimax-wu`）没有内置预设名，原样显示 id 时用户根本认不出
 * 那是哪一家。models.yml 是 id 的真源，所以别名也从那里取——与模型选择器
 * 用的是同一张表（store 的 providerAliasMap）。
 */
const providerAliases = computed<Record<string, string>>(() => settingsStore.providerAliasMap)

const loading = ref(false)
const stats = ref<UsageStats | null>(null)
const errorText = ref('')
const refreshedAt = ref(0)

/* ---------- 时间范围（快捷 + 自定义） ---------- */

/** 空串 = 正在用自定义区间 */
const quick = ref<UsageQuickRange | ''>('7')
const customRange = ref<[string, string] | null>(null)

const quickOptions = computed(() => [
  { label: t('omp.usageRange1d'), value: '1' },
  { label: t('omp.usageRange7d'), value: '7' },
  { label: t('omp.usageRange30d'), value: '30' },
  { label: t('omp.usageRange90d'), value: '90' },
  { label: t('omp.usageRangeAll'), value: 'all' },
])

const resolvedRange = computed<[string, string]>(() => {
  if (quick.value === '' && customRange.value) return customRange.value
  return quickRange(quick.value === '' ? '7' : quick.value)
})

/**
 * 日期输入框里显示的值：快捷区间也把算出的起止日回填进框内。
 *
 * 之前只在框外写一行「起止 ~ 起止」，框里永远是两个占位符——同一个区间有两处
 * 表述，还占一行高度。`all` 没有下界，用数据首日兜底（无数据时留空）。
 */
const pickerValue = computed<[string, string] | null>(() => {
  if (quick.value === '' && customRange.value) return customRange.value
  const [from, to] = resolvedRange.value
  const start = from || stats.value?.firstDate || ''
  return start ? [start, to] : null
})

function onQuickChange(value: string | number | boolean): void {
  quick.value = String(value) as UsageQuickRange
  customRange.value = null
}

/** 选自定义区间即取消快捷按钮的选中态（分段控件无匹配项时自然不高亮） */
function onCustomChange(value: [string, string] | null): void {
  if (!value || !value[0] || !value[1]) return
  customRange.value = value
  quick.value = ''
}

/* ---------- 数据加载 ---------- */

async function load(): Promise<void> {
  loading.value = true
  errorText.value = ''
  try {
    stats.value = await getUsageStats()
    refreshedAt.value = Date.now()
  } catch (error) {
    stats.value = null
    errorText.value = error instanceof Error ? error.message : String(error)
  } finally {
    loading.value = false
  }
}

onMounted(() => {
  // 供应商别名来自 models.yml：设置页入口已读过，但面板可能被 keep-alive 之外的
  // 路径直接挂载（工作台跳转），读一次保证别名表不是空的
  void settingsStore.ensureProviders()
  void load()
  document.addEventListener('visibilitychange', reloadWhenVisible)
  window.addEventListener('focus', reloadWhenVisible)
})

onBeforeUnmount(() => {
  document.removeEventListener('visibilitychange', reloadWhenVisible)
  window.removeEventListener('focus', reloadWhenVisible)
})

/** 面板开着时统计不会自己变；切回窗口补拉一次（与手动刷新按钮同口径） */
function reloadWhenVisible(): void {
  if (document.visibilityState === 'visible' && !loading.value) void load()
}

// 设置页被 keep-alive 缓存：再次点「使用统计」入口不会重新挂载，靠信号重拉
watch(usageRefreshTick, () => {
  void load()
})

/* ---------- 派生数据 ---------- */

const allBuckets = computed<UsageBucket[]>(() => stats.value?.buckets ?? [])
const rangeBuckets = computed(() => filterByRange(allBuckets.value, resolvedRange.value[0], resolvedRange.value[1]))

const rangeDates = computed(() => {
  const [from, to] = resolvedRange.value
  const start = from || stats.value?.firstDate || ''
  return start ? dayKeysBetween(start, to) : []
})

const hasData = computed(() => allBuckets.value.length > 0)

/** 全部历史汇总（概览条不随时间范围变化） */
const totalsAll = computed(() => sumBuckets(allBuckets.value))
const streaks = computed(() => streaksOf(activeDates(allBuckets.value)))

/** 费用展示：omp 未回传计价时为 0，无数据用占位符 */
function costText(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '—'
  return `$${value.toFixed(value < 1 ? 4 : 2)}`
}

function durationText(ms: number): string {
  const { days, hours, minutes } = durationParts(ms)
  const parts: string[] = []
  if (days > 0) parts.push(`${days}${t('omp.usageUnitDay')}`)
  if (hours > 0) parts.push(`${hours}${t('omp.usageUnitHour')}`)
  if (days === 0 && minutes > 0) parts.push(`${minutes}${t('omp.usageUnitMinute')}`)
  return parts.length > 0 ? parts.join(' ') : `0${t('omp.usageUnitMinute')}`
}

/**
 * 概览指标：主指标（累计 token）单独突出，其余作为次级指标一行排开，
 * 避免五张等权卡片把最重要的数字淹没。
 */
const primaryMetric = computed(() => ({
  label: t('omp.usageTotalTokens'),
  value: formatTokenCount(totalsAll.value.total),
  hint: t('omp.usageAllTimeHint'),
}))

const secondaryMetrics = computed(() => {
  const sessions = stats.value?.sessions ?? []
  const longestSession = sessions.reduce((max, session) => Math.max(max, session.durationMs), 0)
  const hit = cacheHitRate(totalsAll.value)
  return [
    { key: 'peak', label: t('omp.usagePeakTokens'), value: formatTokenCount(peakDayTotal(allBuckets.value)), hint: t('omp.usagePeakHint') },
    { key: 'chat', label: t('omp.usageLongestChat'), value: durationText(longestSession), hint: t('omp.usageLongestChatHint') },
    { key: 'streak', label: t('omp.usageStreak'), value: t('omp.usageDays', { n: streaks.value.current }), hint: '' },
    { key: 'longest', label: t('omp.usageLongestStreak'), value: t('omp.usageDays', { n: streaks.value.longest }), hint: '' },
    { key: 'hit', label: t('omp.usageCacheHit'), value: `${hit.toFixed(1)}%`, hint: t('omp.usageCacheHitHint') },
    { key: 'cost', label: t('omp.usageCost'), value: costText(totalsAll.value.cost), hint: t('omp.usageAllTimeHint') },
  ]
})

const rangeText = computed(() => {
  const [from, to] = resolvedRange.value
  const start = from || stats.value?.firstDate || '—'
  return `${start} ~ ${to}`
})

/* ---------- 区间透视 ---------- */

const totalsRange = computed(() => sumBuckets(rangeBuckets.value))

const compositionRows = computed(() => {
  const tokens = totalsRange.value
  const parts = [
    { key: 'input', label: t('omp.sessionTokensInput'), value: tokens.input, color: usageColor(0) },
    { key: 'output', label: t('omp.sessionTokensOutput'), value: tokens.output, color: usageColor(1) },
    { key: 'cacheRead', label: t('omp.sessionTokensCacheRead'), value: tokens.cacheRead, color: usageColor(2) },
    { key: 'cacheWrite', label: t('omp.sessionTokensCacheWrite'), value: tokens.cacheWrite, color: usageColor(3) },
  ]
  const sum = parts.reduce((total, part) => total + part.value, 0)
  return parts.map((part) => ({ ...part, percent: sum > 0 ? (part.value / sum) * 100 : 0 }))
})

const compositionStats = computed(() => [
  { key: 'reasoning', label: t('omp.usageReasoning'), value: formatTokenCount(totalsRange.value.reasoning) },
  { key: 'messages', label: t('omp.usageMessages'), value: formatNumber(totalsRange.value.messages) },
])

const modelRows = computed(() =>
  foldPivotRows(pivot(rangeBuckets.value, 'model', t('omp.usageUnknownModel')), 5, t('omp.usageOther')),
)

const providerRows = computed(() =>
  // 供应商不折叠：折叠会让第 6 名起的小供应商彻底消失（本机 11 个供应商时
  // 第二家 MiniMax 会被折进「其他」，用户以为它没用量）。
  pivot(rangeBuckets.value, 'provider', t('omp.usageUnknownProvider'), providerAliases.value),
)

const projectRows = computed(() => pivot(rangeBuckets.value, 'project', t('omp.usageUnknownProject')))

/**
 * 项目行右侧的「已归档」标记。
 *
 * 统计只认 ~/.omp/agent/sessions 里的会话文件：归档项目只是把会话移进回收站、
 * 文件仍在盘上，所以用量继续可见；只有「彻底删除」才会真删文件、统计随之消失。
 * 这里标一下，避免用户看到已归档项目还出现在用量里以为数据没删干净。
 */
function isArchivedProject(key: string): boolean {
  return projectsStore.isProjectArchived(key)
}

/**
 * 该项目是否含「已删除会话」留下的用量（账本部分）。
 *
 * 统计是账本口径：会话文件被彻底删除后，它当时的用量仍计入总量（provider 那头
 * 照常计费，本地统计缩水会对不上）。这里给个项目级标记，用户看到数字比印象里大
 * 时知道差额来自哪里，而不是以为统计错了。
 *
 * 标记来自**同一个桶**：后端把账本那部分并进全局桶，并在桶上打 `archived`，
 * 不再单独下发一份归档数字——两份数字各自维护迟早漂移。
 */
function hasArchivedUsage(key: string): boolean {
  return allBuckets.value.some((bucket) => bucket.archived && bucket.project === key)
}

function modelLabel(key: string): string {
  return key === OTHER_KEY ? t('omp.usageOther') : key
}

/** 悬浮标题里的日期：中文「10月8日」、英文「Oct 8」 */
function dayLabel(key: string): string {
  const date = parseDayKey(key)
  if (!date) return key
  return formatIntlDate(date, { month: 'short', day: 'numeric' })
}

/**
 * 趋势图的悬浮提示：当日总量作标题，下面按用量降序列出**有用量**的模型。
 *
 * 与图例不同，零值模型不进列表——区间里没跑过的模型挂在图上只会把当日的真实
 * 构成冲淡；同时保留「当日总计」，一眼能看出这一天有多重。
 * 日总量线自身也从列表里剔除：标题已经是当日总计，再列一遍是重复信息。
 */
function trendTooltip(raw: unknown): string {
  const list = (Array.isArray(raw) ? raw : [raw]) as Array<{
    seriesName?: string
    value?: unknown
    marker?: string
    dataIndex?: number
  }>
  if (list.length === 0) return ''
  const rows = list
    .map((item) => ({
      label: modelLabel(String(item.seriesName ?? '')),
      value: Number(item.value ?? 0),
      marker: String(item.marker ?? ''),
    }))
    .filter((row) => row.value > 0 && row.label !== t('omp.usageDailyTotal'))
    .sort((a, b) => b.value - a.value)
  const day = rangeDates.value[list[0]?.dataIndex ?? 0] ?? ''
  const total = rows.reduce((sum, row) => sum + row.value, 0)
  const head = `<div style="font-weight:600;margin-bottom:4px">${escapeHtml(dayLabel(day))} - ${formatTokenCount(total)} tokens</div>`
  const body = rows
    .map(
      (row) =>
        `<div style="display:flex;align-items:center;gap:6px;line-height:18px">${row.marker}` +
        `<span style="flex:1;min-width:120px;color:var(--text-secondary)">${escapeHtml(row.label)}</span>` +
        `<span style="font-family:var(--font-mono)">${formatTokenCount(row.value)} tokens</span></div>`,
    )
    .join('')
  return `<div style="min-width:220px">${head}${body}</div>`
}

const trendOption = computed(() => {
  const dates = rangeDates.value
  if (dates.length === 0 || rangeBuckets.value.length === 0) return null
  const { series } = dailyModelSeries(rangeBuckets.value, dates, 8)
  // 单日区间只有一个类目：折线退化成点，必须显式画出来，且类目要居中
  const singleDay = dates.length === 1
  return {
    backgroundColor: 'transparent',
    color: USAGE_PALETTE,
    tooltip: {
      trigger: 'axis',
      confine: true,
      formatter: trendTooltip,
    },
    legend: { type: 'scroll', top: 0, itemWidth: 10, itemHeight: 10, textStyle: { fontSize: 11 } },
    grid: { left: 4, right: 14, top: 36, bottom: 0, containLabel: true },
    xAxis: {
      type: 'category',
      boundaryGap: singleDay,
      data: dates.map((date) => date.slice(5)),
      axisTick: { show: false },
      axisLabel: { fontSize: 10 },
    },
    yAxis: {
      type: 'value',
      axisLabel: { fontSize: 10, formatter: (value: number) => formatTokenCount(value) },
    },
    series: [
      ...series.map((item) => ({
        name: modelLabel(item.model),
        type: 'line',
        smooth: true,
        showSymbol: singleDay,
        symbolSize: singleDay ? 9 : 4,
        sampling: 'lttb',
        lineStyle: { width: 2 },
        emphasis: { focus: 'series' },
        data: item.data,
      })),
      // 日总量线：压在最上层（总量 >= 任一模型分量），回答「这一天总共烧了多少」
      {
        name: t('omp.usageDailyTotal'),
        type: 'line',
        smooth: true,
        showSymbol: singleDay,
        symbolSize: singleDay ? 9 : 4,
        sampling: 'lttb',
        z: 10,
        lineStyle: { width: 2, color: resolveSemanticColor('--text-primary') },
        itemStyle: { color: resolveSemanticColor('--text-primary') },
        emphasis: { focus: 'series' },
        data: dailyTotals(rangeBuckets.value, dates),
      },
    ],
  }
})
</script>


<template>
  <div class="usage-panel" v-loading="loading">
    <p v-if="!canInvokeCommands()" class="preview-note">{{ t('omp.previewBanner') }}</p>

    <div class="panel-head">
      <div class="panel-head-meta">
        <span class="meta-item">{{ t('omp.usageDataRange') }}：{{ stats?.firstDate || '—' }} ~ {{ stats?.lastDate || '—' }}</span>
        <span v-if="refreshedAt" class="meta-item">{{ t('omp.usageRefreshedAt') }}：{{ formatDateTime(refreshedAt) }}</span>
      </div>
      <MyButton variant="secondary" size="small" :loading="loading" @click="load">
        {{ t('common.refresh') }}
      </MyButton>
    </div>

    <section v-if="errorText && !loading" class="usage-error" role="alert">
      <div class="usage-error-copy">
        <strong>{{ t('omp.detectFail') }}</strong>
        <span>{{ errorText }}</span>
      </div>
      <MyButton variant="secondary" size="small" @click="load">
        {{ t('common.refresh') }}
      </MyButton>
    </section>

    <MyEmpty v-else-if="!hasData && !loading" :description="t('omp.usageEmpty')" :image-size="70" />

    <template v-else>
      <!-- 1. 概览：主指标单独突出，次级指标一行排开 -->
      <section class="usage-block">
        <div class="overview">
          <div class="overview-primary">
            <span class="overview-primary-label">{{ primaryMetric.label }}</span>
            <span class="overview-primary-value">{{ primaryMetric.value }}</span>
            <span class="overview-primary-hint">{{ primaryMetric.hint }}</span>
          </div>
          <div class="overview-grid">
            <div v-for="metric in secondaryMetrics" :key="metric.key" class="overview-metric">
              <span class="overview-metric-label">
                {{ metric.label }}
                <span v-if="metric.hint" class="overview-metric-hint">· {{ metric.hint }}</span>
              </span>
              <span class="overview-metric-value">{{ metric.value }}</span>
            </div>
          </div>
        </div>
      </section>

      <!-- 2. 活动热力图（全周期数据，与时间范围无关——放在范围选择之前，
              避免「全量数据」出现在「区间数据」下方造成阅读顺序倒挂） -->
      <UsageHeatmap :buckets="allBuckets" :first-date="stats?.firstDate" :last-date="stats?.lastDate" />

      <!-- 3. 时间范围 + 该范围内的 Token 构成（先定范围再看构成） -->
      <section class="usage-block">
        <div class="range-bar">
          <h3 class="block-title inline">{{ t('omp.usageRange') }}</h3>
          <MySegmented :model-value="quick" :options="quickOptions" size="small" @update:model-value="onQuickChange" />
          <!-- 包裹层承载宽度：MyDateRangeField 的 class 透传到 el-date-editor 后不带
               作用域属性，scoped 的 .range-picker 命中不了它 -->
          <div class="range-picker">
            <MyDateRangeField
              :model-value="pickerValue"
              :shortcuts="null"
              size="small"
              @update:model-value="onCustomChange"
            />
          </div>
        </div>

        <div class="block-head spaced">
          <h3 class="block-title">{{ t('omp.usageComposition') }}</h3>
        </div>
        <div class="composition-card">
          <div class="composition-total">
            <span class="composition-total-value">{{ formatTokenCount(totalsRange.total) }}</span>
            <span class="composition-total-label">tokens</span>
          </div>
          <div class="composition-list">
            <div v-for="part in compositionRows" :key="part.key" class="composition-item">
              <span class="composition-dot" :style="{ background: part.color }" />
              <span class="composition-label">{{ part.label }}</span>
              <span class="composition-value">{{ formatTokenCount(part.value) }}</span>
              <span class="composition-percent">{{ part.percent.toFixed(1) }}%</span>
            </div>
            <div v-for="item in compositionStats" :key="item.key" class="composition-item">
              <span class="composition-dot is-muted" />
              <span class="composition-label">{{ item.label }}</span>
              <span class="composition-value">{{ item.value }}</span>
              <span class="composition-percent" />
            </div>
          </div>
        </div>
        <p class="block-hint">{{ t('omp.usageCompositionHint') }}</p>
      </section>

      <!-- 4. 每日趋势（按模型） -->
      <section class="usage-block">
        <div class="block-head">
          <h3 class="block-title">{{ t('omp.usageDailyTrend') }}</h3>
          <span class="block-total">{{ rangeText }}</span>
        </div>
        <div v-if="trendOption" class="chart-card">
          <ECharts :option="trendOption" height="280px" />
        </div>
        <MyEmpty v-else :description="t('omp.usageEmptyRange')" :image-size="60" />
      </section>

      <!-- 5. 分模型 / 分供应商：并排，省掉一次纵向滚动 -->
      <section class="usage-block">
        <div class="donut-pair">
          <div class="donut-cell">
            <h3 class="block-title">{{ t('omp.usageByModel') }}</h3>
            <div class="chart-card">
              <UsageDonut
                :rows="modelRows"
                :center-value="formatTokenCount(totalsRange.total)"
                center-label="tokens"
                :empty-text="t('omp.usageEmptyRange')"
              />
            </div>
          </div>
          <div class="donut-cell">
            <h3 class="block-title">{{ t('omp.usageByProvider') }}</h3>
            <div class="chart-card">
              <UsageDonut
                :rows="providerRows"
                :center-value="formatTokenCount(totalsRange.total)"
                center-label="tokens"
                :empty-text="t('omp.usageEmptyRange')"
              />
            </div>
          </div>
        </div>
      </section>

      <!-- 6. 分项目：输入 / 输出 / 缓存读写明细 -->
      <section class="usage-block">
        <div class="block-head">
          <h3 class="block-title">{{ t('omp.usageByProject') }}</h3>
          <span class="block-total">{{ t('omp.usageProjectCount', { n: projectRows.length }) }}</span>
        </div>
        <MyEmpty v-if="projectRows.length === 0" :description="t('omp.usageEmptyRange')" :image-size="60" />
        <div v-else class="project-table-wrap">
          <table class="project-table">
            <thead>
              <tr>
                <th class="col-name">{{ t('omp.usageProjectName') }}</th>
                <th class="num">{{ t('omp.usageColTotal') }}</th>
                <th class="num">{{ t('omp.usageColInput') }}</th>
                <th class="num">{{ t('omp.usageColOutput') }}</th>
                <th class="num">{{ t('omp.usageColCacheRead') }}</th>
                <th class="num">{{ t('omp.usageColCacheWrite') }}</th>
                <th class="num">{{ t('omp.usageColMessages') }}</th>
                <th class="col-share">{{ t('omp.usageColShare') }}</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="row in projectRows" :key="row.key">
                <td class="col-name">
                  <span class="project-name">
                    <span class="project-name-text">{{ row.label }}</span>
                    <span v-if="isArchivedProject(row.key)" class="project-archived">{{ t('omp.usageProjectArchived') }}</span>
                    <span v-else-if="hasArchivedUsage(row.key)" class="project-archived" :title="t('omp.usageArchivedHint')">
                      {{ t('omp.usageArchivedTag') }}
                    </span>
                  </span>
                  <span class="project-path" :title="row.hint">{{ row.hint }}</span>
                </td>
                <td class="num mono">{{ formatTokenCount(row.tokens.total) }}</td>
                <td class="num mono">{{ formatTokenCount(row.tokens.input) }}</td>
                <td class="num mono">{{ formatTokenCount(row.tokens.output) }}</td>
                <td class="num mono">{{ formatTokenCount(row.tokens.cacheRead) }}</td>
                <td class="num mono">{{ formatTokenCount(row.tokens.cacheWrite) }}</td>
                <td class="num mono">{{ formatNumber(row.tokens.messages) }}</td>
                <td class="col-share">
                  <span class="share-bar">
                    <span class="share-bar-fill" :style="{ width: `${Math.max(2, row.percent)}%` }" />
                  </span>
                  <span class="share-text">{{ row.percent.toFixed(1) }}%</span>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>
    </template>
  </div>
</template>

<style scoped lang="scss">
.preview-note {
  margin: 0 0 $space-3;
  font-size: $fs-xs;
  color: var(--warning);
}

.panel-head {
  display: flex;
  align-items: center;
  gap: $space-3;
  margin-bottom: $space-4;
}

.panel-head-meta {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-wrap: wrap;
  gap: $space-3;
}

.meta-item {
  font-family: $font-mono;
  font-size: var(--font-size-metadata);
  color: var(--text-tertiary);
}

.usage-error {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: $space-4;
  padding: $space-4;
  border: 1px solid var(--danger);
  border-radius: $radius-md;
  background: var(--bg-surface);
}

.usage-error-copy {
  display: grid;
  gap: $space-1;
  min-width: 0;
  color: var(--text-secondary);
}

.usage-error-copy strong {
  color: var(--danger);
}

.usage-error-copy span {
  overflow-wrap: anywhere;
}

.usage-block {
  margin-bottom: $space-6;
}

.block-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: $space-3;
  margin-bottom: $space-3;

  /* 紧跟在时间范围条之后的标题（构成块）：与范围条拉开距离 */
  &.spaced {
    margin-top: $space-5;
  }
}

.block-title {
  margin: 0 0 $space-3;
  font-size: $fs-md;
  font-weight: 600;
  color: var(--text-primary);

  &.inline {
    margin: 0;
    font-size: $fs-sm;
  }

  .block-head & {
    margin-bottom: 0;
  }
}

.block-total {
  font-family: $font-mono;
  font-size: $fs-xs;
  color: var(--text-tertiary);
}

.block-hint {
  margin: $space-2 0 0;
  font-size: $fs-xs;
  color: var(--text-tertiary);
}

/* ---------- 概览：主指标 + 次级指标 ---------- */
.overview {
  display: grid;
  grid-template-columns: minmax(220px, 300px) minmax(0, 1fr);
  gap: $space-4;
  align-items: stretch;
}

@media (max-width: 900px) {
  .overview {
    grid-template-columns: minmax(0, 1fr);
  }
}

/* 主指标：唯一被强调的数字，左侧竖线 + 大字号 */
.overview-primary {
  display: flex;
  flex-direction: column;
  justify-content: center;
  gap: 2px;
  padding: $space-4;
  border: 1px solid var(--border-subtle);
  border-left: 3px solid var(--accent);
  border-radius: $radius-md;
  background: var(--bg-surface);
}

.overview-primary-label {
  font-size: $fs-xs;
  color: var(--text-tertiary);
}

.overview-primary-value {
  font-family: $font-mono;
  font-size: 32px;
  font-weight: 700;
  line-height: 1.15;
  color: var(--text-primary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.overview-primary-hint {
  font-size: var(--font-size-metadata);
  color: var(--text-tertiary);
}

/* 次级指标：无边框网格，靠间距与对齐区分，避免六张卡片视觉噪音 */
.overview-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: $space-3 $space-4;
  align-content: center;
  padding: $space-3 $space-4;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-md;
  background: var(--bg-surface);
}

@media (max-width: 1100px) {
  .overview-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}

.overview-metric {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.overview-metric-label {
  font-size: var(--font-size-metadata);
  color: var(--text-tertiary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.overview-metric-hint {
  color: var(--text-tertiary);
}

.overview-metric-value {
  font-family: $font-mono;
  font-size: $fs-md;
  font-weight: 600;
  color: var(--text-primary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

/* ---------- 时间范围 ---------- */
.range-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: $space-3;
  padding: $space-3 $space-4;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-md;
  background: var(--bg-surface);
}

.range-picker {
  width: 250px;
  margin-left: auto;

  /* el-date-editor 是内联弹性盒，宽度要显式下达 */
  :deep(.el-date-editor) {
    width: 100%;
  }
}

/* ---------- Token 构成：左侧总量大字，右侧各细项 ---------- */
.composition-card {
  display: grid;
  grid-template-columns: minmax(150px, 200px) minmax(0, 1fr);
  align-items: center;
  gap: $space-4;
  padding: $space-3 $space-4;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-md;
  background: var(--bg-surface);
}

@media (max-width: 720px) {
  .composition-card {
    grid-template-columns: minmax(0, 1fr);
  }
}

.composition-total {
  display: flex;
  align-items: baseline;
  gap: $space-1;
  min-width: 0;
}

.composition-total-value {
  font-family: $font-mono;
  font-size: $fs-lg;
  font-weight: 700;
  color: var(--text-primary);
  white-space: nowrap;
}

.composition-total-label {
  font-size: $fs-xs;
  color: var(--text-tertiary);
}

.composition-list {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(190px, 1fr));
  gap: $space-2 $space-4;
  min-width: 0;
}

.composition-item {
  display: flex;
  align-items: center;
  gap: $space-2;
  min-width: 0;
}

.composition-dot {
  flex-shrink: 0;
  width: 8px;
  height: 8px;
  border-radius: $radius-full;

  /* 非分段的补充指标（推理 token / 消息数）：用中性点，避免与构成色混淆 */
  &.is-muted {
    background: var(--text-disabled);
  }
}

.composition-label {
  flex: 1;
  min-width: 0;
  font-size: $fs-xs;
  color: var(--text-secondary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.composition-value {
  font-family: $font-mono;
  font-size: $fs-xs;
  color: var(--text-primary);
}

.composition-percent {
  width: 48px;
  text-align: right;
  font-family: $font-mono;
  font-size: var(--font-size-metadata);
  color: var(--text-tertiary);
}

/* 分模型 / 分供应商：并排展示，窄屏回落单列 */
.donut-pair {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: $space-4;
}

@media (max-width: 900px) {
  .donut-pair {
    grid-template-columns: minmax(0, 1fr);
  }
}

.donut-cell {
  min-width: 0;
}

/* ---------- 图表容器 ---------- */
.chart-card {
  padding: $space-2 $space-3;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-md;
  background: var(--bg-surface);
}

/* ---------- 项目表 ---------- */
.project-table-wrap {
  overflow-x: auto;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-md;
  background: var(--bg-surface);
}

.project-table {
  width: 100%;
  min-width: 720px;
  border-collapse: collapse;
  font-size: $fs-xs;

  th,
  td {
    padding: $space-2 $space-3;
    text-align: left;
    border-bottom: 1px solid var(--border-subtle);
    white-space: nowrap;
  }

  th {
    font-weight: 600;
    color: var(--text-tertiary);
    background: var(--bg-elevated);
  }

  tbody tr:last-child td {
    border-bottom: none;
  }

  tbody tr:hover td {
    background: var(--accent-subtle);
  }

  .num {
    text-align: right;
  }

  .mono {
    font-family: $font-mono;
    color: var(--text-primary);
  }

  .col-name {
    width: 23%;
  }

  .col-share {
    width: 130px;
  }
}

/* 名称与「已归档」标签同一行：此前 .project-name 是 block 级、标签是 inline-block，
   标签必然掉到第二行。项目名过长时整体省略，标签始终留在行内。 */
.project-name {
  display: flex;
  align-items: center;
  gap: $space-2;
  min-width: 0;
  color: var(--text-primary);
}

.project-name-text {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* 「已归档」标记：会话文件还在盘上，用量才继续出现在这里 */
.project-archived {
  flex-shrink: 0;
  padding: 0 $space-2;
  border-radius: $radius-sm;
  background: var(--bg-elevated);
  font-size: var(--font-size-metadata);
  color: var(--text-tertiary);
  line-height: 1.5;
}

.project-path {
  display: block;
  max-width: 320px;
  font-family: $font-mono;
  font-size: var(--font-size-metadata);
  color: var(--text-tertiary);
  overflow: hidden;
  text-overflow: ellipsis;
}

.share-bar {
  display: inline-block;
  width: 72px;
  height: 6px;
  margin-right: $space-2;
  border-radius: $radius-full;
  background: var(--bg-elevated);
  overflow: hidden;
  vertical-align: middle;
}

.share-bar-fill {
  display: block;
  height: 100%;
  background: var(--accent);
}

.share-text {
  font-family: $font-mono;
  font-size: var(--font-size-metadata);
  color: var(--text-tertiary);
}

</style>
