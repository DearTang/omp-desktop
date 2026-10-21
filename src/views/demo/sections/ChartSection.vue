<script setup lang="ts">
import { computed } from 'vue'
import Chart from '@/components/ECharts/index.vue'

defineOptions({ name: 'DemoCharts' })

const days = Array.from({ length: 14 }, (_, i) => `${i + 1}日`)
const lineOption = computed(() => ({
  tooltip: { trigger: 'axis' },
  legend: { data: ['策略净值', '基准'] },
  grid: { left: 40, right: 16, top: 40, bottom: 24 },
  xAxis: { type: 'category', data: days },
  yAxis: { type: 'value', scale: true },
  series: [
    { name: '策略净值', type: 'line', smooth: true, data: days.map((_, i) => Number((1 + i * 0.03 + (i % 3) * -0.01).toFixed(3))) },
    { name: '基准', type: 'line', smooth: true, data: days.map((_, i) => Number((1 + i * 0.012).toFixed(3))) },
  ],
}))

const months = ['1月', '2月', '3月', '4月', '5月', '6月']
const barOption = computed(() => ({
  tooltip: { trigger: 'axis' },
  legend: { data: ['月度收益'] },
  grid: { left: 48, right: 16, top: 40, bottom: 24 },
  xAxis: { type: 'category', data: months },
  yAxis: { type: 'value' },
  series: [
    {
      name: '月度收益',
      type: 'bar',
      barWidth: 18,
      data: [4.2, -1.8, 6.5, 3.1, -2.4, 8.9],
    },
  ],
}))
</script>

<template>
  <div id="demo-charts" class="panel demo-section">
    <h2 class="demo-section-title">图表</h2>
    <p class="demo-section-desc">
      统一使用 components/ECharts 封装（自动暗/亮主题重建 + resize + dispose），禁止页面直接 echarts.init。
      utils/echarts.ts 只注册基础 line/bar；雷达、K 线、热力等图表由业务页面按需注册，避免基础包持续膨胀。
    </p>

    <div class="demo-grid-2">
      <div class="panel">
        <p class="chart-card-title">折线图 · 净值曲线</p>
        <Chart
          :option="lineOption"
          height="260px"
          aria-label="近十四日策略净值与基准走势折线图"
          summary="策略净值整体高于基准并呈上升趋势。"
        />
      </div>
      <div class="panel">
        <p class="chart-card-title">柱状图 · 月度收益（红涨绿跌语义色）</p>
        <Chart
          :option="barOption"
          height="260px"
          aria-label="近六月收益率柱状图"
          summary="一月至六月收益有正有负，六月最高。"
        />
      </div>
    </div>
  </div>
</template>
