<script setup lang="ts">
/**
 * K 线主图工作台：主图 K 线 + 右副图（量价/筹码分布）+ 下附图（成交量/MACD/KDJ/RSI）。
 *
 * 结构参考 Sequoia-X K 线体系并按 MyUI 拆分：
 * - option 由 utils/kline-option 纯函数构建（可 SSR 单测）；
 * - 单 ECharts 实例内多 grid 管理主图与全部下附图 → 十字线与 dataZoom 天然联动；
 * - 右副图为独立坐标系（水平条形 + POC/现价标线），替代旧版像素级 graphic；
 * - 指标未提供时前端自算，复权口径与当前 K 线一致；
 * - 高度由外部（DashboardCell rows）决定，容器用 flex 铺满。
 */
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import { storeToRefs } from 'pinia'
import echarts from '@/utils/echarts'
import { loadKlineCharts } from '@/utils/echarts-kline'
import { buildKLineOption } from '@/utils/kline-option'
import { useGlobalStore } from '@/stores/modules/global'
import { useLocale } from '@/composables/useLocale'
import { calcChipDistribution, calcVolumeProfile } from '@/utils/volume-profile'
import { formatNumber } from '@/utils/format'
import type { KLineBar, KLineIndicators, KLineSignal, SubIndicatorKey } from '@/utils/kline'

interface Props {
  data: KLineBar[]
  indicators?: KLineIndicators
  signals?: KLineSignal[]
  /** 下附图（成交量之外） */
  subIndicators?: SubIndicatorKey[]
  /** 主图叠加均线（MA5/10/20/60） */
  showMa?: boolean
  showBoll?: boolean
  /** 右副图：量价分布（含筹码统计） */
  showVolumeProfile?: boolean
  ariaLabel?: string
}

const props = withDefaults(defineProps<Props>(), {
  subIndicators: () => ['macd'],
  showMa: true,
  showBoll: false,
  showVolumeProfile: false,
  // 留空则回落到 i18n 词条（组件内不再硬编码中文）
  ariaLabel: '',
})

const { t } = useLocale()

/** 图表无障碍标签：外部没传就用本地化默认值 */
const chartAriaLabel = computed(() => props.ariaLabel || t('omp.klineChartAria'))

const containerRef = ref<HTMLElement>()
const chartRef = ref<HTMLElement>()
const vpRef = ref<HTMLElement>()
const chart = shallowRef<echarts.ECharts>()
const vpChart = shallowRef<echarts.ECharts>()
let resizeObserver: ResizeObserver | null = null

const vpResult = computed(() => calcVolumeProfile(props.data))
const chipInfo = computed(() => {
  const last = props.data[props.data.length - 1]
  return last ? calcChipDistribution(vpResult.value.bins, last.close) : null
})

const globalStore = useGlobalStore()
const { isDark } = storeToRefs(globalStore)

const option = computed(() => buildKLineOption({
  data: props.data,
  indicators: props.indicators,
  signals: props.signals,
  subIndicators: props.subIndicators,
  showMa: props.showMa,
  showBoll: props.showBoll,
  showVolumeProfile: props.showVolumeProfile,
  dark: isDark.value,
}))

const vpOption = computed(() => {
  const { bins, maxVolume, pocPrice, priceLow, priceHigh } = vpResult.value
  const last = props.data[props.data.length - 1]
  if (!bins.length || !last) return null
  return {
    animation: false,
    backgroundColor: 'transparent',
    tooltip: {
      trigger: 'item',
      formatter: (params: unknown) => {
        const item = params as { value?: number[] }
        const [volume, price] = item.value ?? []
        // 成交是量能原始值（带小数），不给 digits 会 String(n) 直出 1,234.5678 这种噪声；
        // 原先的 toLocaleString 默认保留 3 位，这里对齐
        return `价格约 ${formatNumber(Number(price), 2)}<br/>成交 ${formatNumber(Number(volume), 3)}`
      },
    },
    grid: { left: 4, right: 34, top: 4, bottom: 18, containLabel: false },
    xAxis: { type: 'value', max: maxVolume, axisLabel: { show: false }, splitLine: { show: false }, axisLine: { show: false }, axisTick: { show: false } },
    yAxis: { type: 'value', min: priceLow, max: priceHigh, axisLabel: { show: false }, splitLine: { show: false }, axisLine: { show: false }, axisTick: { show: false } },
    series: [{
      type: 'bar',
      data: bins.map((bin) => {
        const mid = (bin.priceLow + bin.priceHigh) / 2
        return {
          value: [bin.volume, mid],
          itemStyle: {
            color: bin.isPoc ? 'rgba(45,212,191,0.75)' : mid <= last.close ? 'rgba(239,83,80,0.45)' : 'rgba(38,166,154,0.45)',
          },
        }
      }),
      barWidth: '92%',
      markLine: {
        symbol: 'none',
        silent: true,
        lineStyle: { color: '#2dd4bf', type: 'dashed', width: 1 },
        label: { show: true, position: 'end', formatter: () => last.close.toFixed(2), color: '#2dd4bf', fontSize: 10 },
        data: [{ yAxis: last.close }],
      },
    }],
    graphic: [{
      type: 'text',
      left: 6,
      bottom: 2,
      style: { text: `POC ${pocPrice.toFixed(2)}`, fill: '#2dd4bf', fontSize: 10 },
      silent: true,
    }],
  }
})

function renderAll() {
  if (!chartRef.value || !option.value) return
  if (!chart.value) chart.value = echarts.init(chartRef.value)
  chart.value.setOption(option.value as never, true)
}

function renderVp() {
  if (!props.showVolumeProfile) return
  if (vpRef.value && vpOption.value) {
    if (!vpChart.value) vpChart.value = echarts.init(vpRef.value)
    vpChart.value.setOption(vpOption.value as never, true)
  }
}

function disposeVp() {
  vpChart.value?.dispose()
  vpChart.value = undefined
}

function handleResize() {
  chart.value?.resize()
  vpChart.value?.resize()
}

onMounted(() => {
  loadKlineCharts()
  renderAll()
  renderVp()
  if (typeof ResizeObserver !== 'undefined' && containerRef.value) {
    resizeObserver = new ResizeObserver(handleResize)
    resizeObserver.observe(containerRef.value)
  }
})

// showVolumeProfile 必须在依赖里：它决定主图右侧留白（kline-option.ts 的 vpRight
// 18% / 3%）。漏掉它时切换副图只动副图，主图留白停在旧值，布局与实际状态不一致。
watch(
  () => [props.data, props.indicators, props.signals, props.subIndicators, props.showMa, props.showBoll, props.showVolumeProfile],
  () => renderAll(),
  { deep: true },
)
// flush:post 保证 showVolumeProfile 切换时 v-if 的容器已挂载，VP 副图能立即初始化
watch(() => [props.data, props.showVolumeProfile, vpOption.value], () => {
  if (props.showVolumeProfile) renderVp()
  else disposeVp()
}, { deep: true, flush: 'post' })
// 主题切换：option 已按 isDark 重建，直接重绘（无动画、成本低）
watch(isDark, () => {
  renderAll()
  renderVp()
})

onBeforeUnmount(() => {
  resizeObserver?.disconnect()
  resizeObserver = null
  chart.value?.dispose()
  disposeVp()
  chart.value = undefined
})

defineExpose({ chart, vpChart })
</script>

<template>
  <div ref="containerRef" class="kline-workbench" :class="{ 'with-vp': showVolumeProfile }">
    <div ref="chartRef" class="kline-workbench__main" role="img" :aria-label="chartAriaLabel" />
    <aside v-if="showVolumeProfile" class="kline-workbench__side" :aria-label="t('omp.klineVpAria')">
      <div ref="vpRef" class="kline-workbench__vp" />
      <dl v-if="chipInfo" class="kline-workbench__chip">
        <div><dt>{{ t('omp.klineProfitRatio') }}</dt><dd class="num">{{ (chipInfo.profitRatio * 100).toFixed(1) }}%</dd></div>
        <div><dt>{{ t('omp.klineAvgCost') }}</dt><dd class="num">{{ formatNumber(chipInfo.avgCost, 2) }}</dd></div>
        <div><dt>{{ t('omp.klineConcentration') }}</dt><dd class="num">{{ (chipInfo.concentration90 * 100).toFixed(1) }}%</dd></div>
      </dl>
    </aside>
  </div>
</template>

<style scoped lang="scss">
.kline-workbench {
  display: flex;
  gap: $space-2;
  width: 100%;
  height: 100%;
  min-height: 0;

  &__main {
    flex: 1;
    min-width: 0;
    min-height: 0;
  }

  &__side {
    display: flex;
    flex-direction: column;
    gap: $space-2;
    width: 17%;
    min-width: 150px;
    flex-shrink: 0;
    min-height: 0;
    border-left: 1px dashed var(--border-subtle);
    padding-left: $space-2;
  }

  &__vp {
    flex: 1;
    min-height: 0;
  }

  &__chip {
    display: grid;
    gap: 2px;
    margin: 0;

    div { display: flex; justify-content: space-between; gap: $space-2; }
    dt { color: var(--text-tertiary); font-size: $fs-xs; }
    dd { margin: 0; font-size: $fs-xs; color: var(--text-secondary); }
  }
}
</style>
