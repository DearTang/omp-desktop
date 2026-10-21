<script setup lang="ts">
import { computed } from 'vue'
import ShowcasePage from '@/showcase/components/ShowcasePage.vue'
import { MyPageHeader, MyStatCard } from '@/components/MyUI'
import { DashboardCell, DashboardGrid } from '@/components/MyUI'
import Chart from '@/components/ECharts/index.vue'

defineOptions({ name: 'ScPatternDashboard' })

const days = Array.from({ length: 14 }, (_, i) => `${i + 1}日`)
const lineOption = computed(() => ({
  tooltip: { trigger: 'axis' },
  legend: { data: ['访问量', '活跃用户'] },
  grid: { left: 48, right: 20, top: 40, bottom: 28 },
  xAxis: { type: 'category', data: days },
  yAxis: { type: 'value' },
  series: [
    { name: '访问量', type: 'line', smooth: true, areaStyle: { opacity: 0.15 }, data: days.map((_, i) => 320 + i * 41 + (i % 3) * 60) },
    { name: '活跃用户', type: 'line', smooth: true, data: days.map((_, i) => 180 + i * 23) },
  ],
}))

const barOption = computed(() => ({
  tooltip: { trigger: 'axis' },
  grid: { left: 48, right: 20, top: 24, bottom: 28 },
  xAxis: { type: 'category', data: ['周一', '周二', '周三', '周四', '周五', '周六', '周日'] },
  yAxis: { type: 'value' },
  series: [{ type: 'bar', barWidth: 16, data: [420, 382, 510, 334, 490, 230, 160] }],
}))
</script>

<template>
  <ShowcasePage
    title="仪表盘模式"
    desc="DashboardGrid 标准尺寸单元（高 = rows×unit + (rows-1)×gap）+ MyStatCard + ECharts；组件按列跨度与行高倍数布局，天然等高协调。"
  >
    <MyPageHeader title="运营总览" subtitle="示例数据 · 演示标准尺寸单元的仪表盘用法" />

    <!-- 统计卡：每张 span 3（宽 = 3 列 + 2 间隔）、rows 2（高 = 2×unit + gap），四张等大 -->
    <DashboardGrid :unit="88" :gap="16">
      <DashboardCell :span="6" :lg="3" :rows="2">
        <MyStatCard label="今日选股" :value="128" icon="Star" :trend="12.4" />
      </DashboardCell>
      <DashboardCell :span="6" :lg="3" :rows="2">
        <MyStatCard label="策略胜率" value="63.5" suffix="%" icon="TrendCharts" :trend="2.1" />
      </DashboardCell>
      <DashboardCell :span="6" :lg="3" :rows="2">
        <MyStatCard label="活跃用户" :value="3264" icon="User" :trend="-3.2" />
      </DashboardCell>
      <DashboardCell :span="6" :lg="3" :rows="2">
        <MyStatCard label="最大回撤" value="-12.4" suffix="%" icon="Warning" :trend="-0.8" />
      </DashboardCell>

      <!-- 图表区：8 列 × 4 行 与 4 列 × 4 行，等高一行 -->
      <DashboardCell :span="8" :xs="12" :rows="4">
        <div class="panel chart-panel">
          <p class="chart-title">近 14 天趋势</p>
          <div class="chart-body">
            <Chart :option="lineOption" height="100%" aria-label="近 14 天访问量与活跃用户趋势折线图" />
          </div>
        </div>
      </DashboardCell>
      <DashboardCell :span="4" :xs="12" :rows="4">
        <div class="panel chart-panel">
          <p class="chart-title">周访问分布</p>
          <div class="chart-body">
            <Chart :option="barOption" height="100%" aria-label="一周每日访问分布柱状图" />
          </div>
        </div>
      </DashboardCell>
    </DashboardGrid>
  </ShowcasePage>
</template>

<style scoped lang="scss">
.chart-panel {
  display: flex;
  flex-direction: column;
  height: 100%;

  .chart-title {
    font-size: $fs-sm;
    font-weight: 600;
    color: var(--text-secondary);
    margin: 0 0 $space-2;
    flex-shrink: 0;
  }

  .chart-body {
    flex: 1;
    min-height: 0;
  }
}
</style>
