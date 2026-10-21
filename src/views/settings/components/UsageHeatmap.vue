<script setup lang="ts">
/**
 * Token 活动热力图（仓库贡献图式）：一列一周、一行一天，颜色深浅表示当日用量。
 *
 * 窗口固定为一整年：选定的年份从 1 月 1 日排到 12 月 31 日，列＝周（周一起算），
 * 月份轴从左到右铺满 1—12 月。之前是「滚动的最近 53 周」，列表会从去年的 10 月
 * 起跳到今年的 10 月，跨年且每月格数不均，读起来要把月份标签来回数。
 *
 * 渲染交给 MyUI 的 MyContributionGrid（v0.21.0）：日期网格、分级、月份轴、图例与
 * 统计都由库内纯函数承担，本组件只给出窗口与每日计数。
 */
import { computed, ref } from 'vue'
import { useLocale } from '@/composables/useLocale'
import { MyContributionGrid, MySelect } from '@/components/MyUI'
import type { UsageBucket } from '@/api/omp/types'
import { formatTokenCount, formatNumber } from '@/utils/format'
import { dailyTotals, streaksOf, usageYears, yearDayKeys } from '@/utils/usage'

defineOptions({ name: 'UsageHeatmap' })

const props = defineProps<{
  buckets: UsageBucket[]
  /** 数据日期边界（后端给出；缺省时从 buckets 推断） */
  firstDate?: string
  lastDate?: string
}>()

const { t } = useLocale()

const years = computed(() => usageYears(props.buckets, props.firstDate, props.lastDate))

const year = ref<number | null>(null)

/** 选中项：未选过时落到最新年份（列表末尾） */
const selectedYear = computed(() => {
  const list = years.value
  if (year.value !== null && list.includes(year.value)) return year.value
  return list[list.length - 1]
})

const yearOptions = computed(() =>
  [...years.value].reverse().map((item) => ({ label: String(item), value: item })),
)

/** 窗口＝整年：1 月 1 日 → 12 月 31 日（含），网格自行为两侧补齐整周 */
const heatWindow = computed(() => ({
  start: `${selectedYear.value}-01-01`,
  end: `${selectedYear.value}-12-31`,
}))

const dates = computed(() => yearDayKeys(selectedYear.value))

const values = computed(() => dailyTotals(props.buckets, dates.value))

/** 网格数据：日期 + 当日 token 数（库内自行分档，无需这里算等级） */
const cells = computed(() => dates.value.map((date, index) => ({ date, count: values.value[index] ?? 0 })))

/** 悬浮文案带上 token 单位（库内缺省只显示「日期：N 次」） */
function cellLabel(cell: { date: string; count: number }): string {
  return `${cell.date} · ${formatTokenCount(cell.count)} tokens`
}

/**
 * 自算统计，不用库内的那套。
 *
 * 库内「最近连续」以**区间末日**为准（末日无贡献即为 0），而这里的窗口是整年，
 * 末日永远是 12-31——当年还没过完时它必然为 0，看着像「连续中断」。改成以「今天」
 * 为基准算当前连续，年末未到不再自断。总量与天数同理换成 token / 天口径。
 */
const activeKeys = computed(() => dates.value.filter((_, index) => (values.value[index] ?? 0) > 0))

const heatStats = computed(() => {
  const total = values.value.reduce((sum, value) => sum + value, 0)
  const { current, longest } = streaksOf(activeKeys.value)
  return { total, activeDays: activeKeys.value.length, longest, current }
})

/** 无障碍摘要：网格本身只有 role="img"，读屏需要一个能概括这一年的句子 */
const ariaLabel = computed(
  () =>
    `${t('omp.usageActivity')} ${selectedYear.value}：${t('omp.usageHeatActiveDays', {
      n: formatNumber(activeKeys.value.length),
    })}`,
)
</script>

<template>
  <section class="usage-block">
    <div class="block-head">
      <h3 class="block-title">{{ t('omp.usageActivity') }}</h3>
      <div class="heat-year">
        <MySelect
          :model-value="selectedYear"
          :options="yearOptions"
          :filterable="false"
          :clearable="false"
          :aria-label="t('omp.usageHeatYear')"
          @update:model-value="(value: unknown) => (year = Number(value))"
        />
      </div>
    </div>

    <div class="heat-card">
      <MyContributionGrid
        :data="cells"
        :start="heatWindow.start"
        :end="heatWindow.end"
        :week-start="1"
        :title="t('omp.usageActivity')"
        :aria-label="ariaLabel"
        :cell-label="cellLabel"
        :thresholds="undefined"
        :show-stats="false"
      >
        <!-- 统计行自渲染：库内口径按区间末日算「最近连续」，整年窗口下恒为 0 -->
        <template #footer>
          <ul class="heat-stats">
            <li><span>{{ t('omp.usageHeatTotal') }}：</span><strong>{{ formatTokenCount(heatStats.total) }} tokens</strong></li>
            <li><span>{{ t('omp.usageHeatActiveLabel') }}：</span><strong>{{ heatStats.activeDays }}</strong></li>
            <li><span>{{ t('omp.usageHeatLongest') }}：</span><strong>{{ t('omp.usageDays', { n: heatStats.longest }) }}</strong></li>
            <li><span>{{ t('omp.usageHeatCurrent') }}：</span><strong>{{ t('omp.usageDays', { n: heatStats.current }) }}</strong></li>
          </ul>
        </template>
      </MyContributionGrid>
    </div>
  </section>
</template>

<style scoped lang="scss">
/*
 * 区块头自备样式：父面板的 .block-head / .block-title 是 scoped 的，只作用于子组件
 * 的**根元素**，穿不到这里面的标题行，抄一份才能保证标题与年份选择左右分列。
 */
.block-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: $space-3;
  margin-bottom: $space-3;
}

.block-title {
  margin: 0;
  font-size: $fs-md;
  font-weight: 600;
  color: var(--text-primary);
}

.heat-year {
  width: 108px;

  /* MySelect 的 class 透传到 el-select，不带 scope 属性：宽度只能从包裹层下达 */
  :deep(.el-select) {
    width: 100%;
  }
}

.heat-card {
  padding: $space-3 $space-4 $space-2;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-md;
  background: var(--bg-surface);

  /* 库内自带标题栏，这里已有区块标题，隐掉重复的一行 */
  :deep(.my-contribution-grid__title) {
    display: none;
  }

  /* 热力图本体横向可滚，避免窄容器下把面板撑宽 */
  :deep(.my-contribution-grid__scroll) {
    overflow-x: auto;
  }
}

/* 自渲染的统计行：对齐库内 .my-contribution-grid__stats 的排布（插槽内容带本组件
   作用域，无需 :deep） */
.heat-stats {
  display: flex;
  flex-wrap: wrap;
  gap: $space-4;
  margin: 0;
  padding: 0;
  list-style: none;

  span {
    font-size: $fs-xs;
    color: var(--text-tertiary);
  }

  strong {
    font-family: $font-mono;
    font-size: $fs-xs;
    font-weight: 600;
    color: var(--text-primary);
  }
}
</style>
