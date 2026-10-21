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
 *
 * 格子边长不再由库内固定值决定（见样式里的 --contrib-cell）：库内是
 * `12px × --fs-scale`，整年 53～54 列在字号调大后必然宽过卡片，得拖横条才看得全。
 * 这里按卡片实际宽度反推，整年刚好铺满。
 */
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { useLocale } from '@/composables/useLocale'
import { useGlobalStore } from '@/stores/modules/global'
import { MyContributionGrid, MySelect } from '@/components/MyUI'
import type { UsageBucket } from '@/api/omp/types'
import { clampFontScale } from '@/utils/appearance'
import { formatTokenCount, formatNumber } from '@/utils/format'
import { dailyTotals, streaksOf, usageYears, weekColumns, yearDayKeys } from '@/utils/usage'

defineOptions({ name: 'UsageHeatmap' })

const props = defineProps<{
  buckets: UsageBucket[]
  /** 数据日期边界（后端给出；缺省时从 buckets 推断） */
  firstDate?: string
  lastDate?: string
}>()

const { t } = useLocale()
const globalStore = useGlobalStore()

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

/** 卡片内容宽度（contentRect 已排除内边距与边框；RO 首次回调即给出当前尺寸） */
const cardWidth = ref(0)
const cardRef = ref<HTMLElement | null>(null)
let observer: ResizeObserver | null = null

onMounted(() => {
  if (!cardRef.value) return
  if (typeof ResizeObserver === 'undefined') {
    // 无 RO 的环境（个别测试）：退化为一次性读数，减去卡片左右内边距
    cardWidth.value = Math.max(0, cardRef.value.clientWidth - 32)
    return
  }
  observer = new ResizeObserver((entries) => {
    cardWidth.value = entries[0]?.contentRect.width ?? 0
  })
  observer.observe(cardRef.value)
})

onBeforeUnmount(() => {
  observer?.disconnect()
  observer = null
})

/** 周几标签列宽（库内 min-width: 28px × --fs-scale） */
const WEEKDAY_COLUMN = 28
/** 标签列与网格之间的 flex 间距（库内 .my-contribution-grid__chart 的 gap） */
const CHART_GAP = 8

/**
 * 格子边长按卡片实测宽度反推，整年铺满一屏、不出横向滚动条。
 *
 * 库内 `--contrib-cell` 是 `cellSize × --fs-scale`，而整年有 53～54 列：默认
 * 12 在字号放大后单行 900px 上下，宽过卡片，必须拖横条才看得全。这里把卡片
 * 宽度扣掉标签列后均分给每一列，再除回 --fs-scale（库内会再乘一次）。
 *
 * 上限 12（宽屏不放大成方块）；窄窗口先压格子，压到 6 以下就把列间距从 3 收到 1，
 * 再不够才轮到 4px 下限——正常情况下整年始终一屏放得下。
 */
const heatLayout = computed(() => {
  const width = cardWidth.value
  const columns = weekColumns(heatWindow.value.start, heatWindow.value.end)
  if (!width || !columns) return { cell: 12, gap: 3 }
  const scale = clampFontScale(globalStore.uiFontScale)
  const fixed = WEEKDAY_COLUMN * scale + CHART_GAP
  // 每列留 0.5px 余量：格子宽是小数，浏览器逐列取整会累积出几像素的溢出，
  // 卡到边界时会凭空冒出一条横条
  const slack = columns * 0.5
  const fit = (gap: number) => (width - fixed - (columns - 1) * gap - slack) / columns / scale
  const roomy = fit(3)
  if (roomy >= 6) return { cell: Math.min(12, roomy), gap: 3 }
  return { cell: Math.min(12, Math.max(4, fit(1))), gap: 1 }
})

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

    <div ref="cardRef" class="heat-card">
      <MyContributionGrid
        :data="cells"
        :start="heatWindow.start"
        :end="heatWindow.end"
        :week-start="1"
        :cell-size="heatLayout.cell"
        :gap="heatLayout.gap"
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

  /*
   * 库内自带标题栏与卡片皮（1px 边框 + 16px 内边距 + 圆角）：这里已有一层卡片，
   * 再套一层既多一道边框，又白吃掉 34px 宽度（整年 53 列正是缺这点宽度才要拖动）。
   */
  :deep(.my-contribution-grid) {
    padding: 0;
    border: 0;
    border-radius: 0;
    background: transparent;
  }

  :deep(.my-contribution-grid__title) {
    display: none;
  }

  /* 反推后的格子铺满整行；只有窗口窄到触及 6px 下限时才退化为横向滚动 */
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
