<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue'
import ShowcasePage from '@/showcase/components/ShowcasePage.vue'
import { MyPageHeader, MyStatCard } from '@/components/MyUI'
import { DashboardCell, DashboardGrid } from '@/components/MyUI'
import KLineWorkbench from '@/components/KLine/KLineWorkbench.vue'
import { getMockIndicators, getMockKLine, getMockSignals } from '@/api/kline'
import type { KLineBar, KLineIndicators, KLineSignal, SubIndicatorKey } from '@/utils/kline'
import { formatNumber } from '@/utils/format'

defineOptions({ name: 'ScKline' })

const bars = ref<KLineBar[]>([])
const indicators = ref<KLineIndicators>()
const signals = ref<KLineSignal[]>([])
const loading = ref(true)

const activeSubs = ref<SubIndicatorKey[]>(['macd', 'kdj'])
const showMa = ref(true)
const showBoll = ref(false)
const showVolumeProfile = ref(true)

const subOptions: { key: SubIndicatorKey; label: string }[] = [
  { key: 'macd', label: 'MACD' },
  { key: 'kdj', label: 'KDJ' },
  { key: 'rsi', label: 'RSI' },
]

async function load() {
  loading.value = true
  try {
    bars.value = await getMockKLine({ symbol: '300520', days: 240 })
    indicators.value = await getMockIndicators(bars.value)
    signals.value = await getMockSignals(bars.value)
  } finally {
    loading.value = false
  }
}

let timer: ReturnType<typeof setInterval> | undefined
onMounted(() => {
  void load()
})
onBeforeUnmount(() => {
  if (timer) clearInterval(timer)
})

const lastBar = () => bars.value[bars.value.length - 1]
const changePct = () => {
  const bar = lastBar()
  if (!bar) return 0
  const prev = bars.value[bars.value.length - 2]
  if (!prev) return 0
  return +(((bar.close - prev.close) / prev.close) * 100).toFixed(2)
}
</script>

<template>
  <ShowcasePage
    title="K 线工作台"
    desc="主图 K 线 + MA/BOLL 叠加 + 下附图（成交量/MACD/KDJ/RSI 共用十字线与缩放）+ 右副图量价与筹码分布。"
  >
    <MyPageHeader title="300520 科大国创" subtitle="创业板 · I65 软件和信息技术服务业 · 示例数据">
      <template #actions>
        <el-checkbox-group v-model="activeSubs" size="small">
          <el-checkbox-button v-for="opt in subOptions" :key="opt.key" :value="opt.key">{{ opt.label }}</el-checkbox-button>
        </el-checkbox-group>
        <el-checkbox v-model="showMa" size="small" label="MA" />
        <el-checkbox v-model="showBoll" size="small" label="BOLL" />
        <el-checkbox v-model="showVolumeProfile" size="small" label="量价分布" />
        <el-button size="small" :loading="loading" @click="load">刷新</el-button>
      </template>
    </MyPageHeader>

    <DashboardGrid :unit="88" :gap="16">
      <DashboardCell :span="6" :lg="3" :rows="2">
        <MyStatCard label="最新收盘" :value="lastBar()?.close ?? '--'" icon="TrendCharts" :trend="changePct()" />
      </DashboardCell>
      <DashboardCell :span="6" :lg="3" :rows="2">
        <MyStatCard label="当日最高" :value="lastBar()?.high ?? '--'" icon="Odometer" />
      </DashboardCell>
      <DashboardCell :span="6" :lg="3" :rows="2">
        <MyStatCard label="当日最低" :value="lastBar()?.low ?? '--'" icon="Histogram" />
      </DashboardCell>
      <DashboardCell :span="6" :lg="3" :rows="2">
        <MyStatCard label="成交量（手）" :value="lastBar() ? formatNumber(Math.round(lastBar()!.volume / 100)) : '--'" icon="Box" />
      </DashboardCell>

      <DashboardCell :span="12" :xs="12" :rows="8">
        <div v-loading="loading" class="panel kline-panel">
          <KLineWorkbench
            :data="bars"
            :indicators="indicators"
            :signals="signals"
            :sub-indicators="activeSubs"
            :show-ma="showMa"
            :show-boll="showBoll"
            :show-volume-profile="showVolumeProfile"
            aria-label="300520 日 K 线主图，含均线、下附图与量价分布"
          />
        </div>
      </DashboardCell>
    </DashboardGrid>
  </ShowcasePage>
</template>

<style scoped lang="scss">
.kline-panel {
  height: 100%;
  min-height: 0;
  padding: $space-3;
}
</style>
