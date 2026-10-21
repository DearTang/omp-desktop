<script setup lang="ts">
import { computed, onBeforeMount, ref } from 'vue'
import Chart from '@/components/ECharts/index.vue'
import { DashboardCell, DashboardGrid } from '@/components/MyUI'
import { loadMonitorCharts } from '@/utils/echarts-geo'

defineOptions({ name: 'MonitorChartSection' })

const ready = ref(false)
onBeforeMount(() => {
  loadMonitorCharts()
  ready.value = true
})

const gaugeOption = computed(() => ({
  series: [{
    type: 'gauge',
    startAngle: 210,
    endAngle: -30,
    min: 0,
    max: 100,
    splitNumber: 5,
    progress: { show: true, width: 12 },
    axisLine: { lineStyle: { width: 12 } },
    axisTick: { show: false },
    splitLine: { length: 8, lineStyle: { width: 1 } },
    axisLabel: { distance: 20, fontSize: 10 },
    pointer: { length: '58%', width: 5 },
    anchor: { show: true, size: 9 },
    title: { offsetCenter: [0, '68%'], fontSize: 12 },
    detail: { valueAnimation: true, offsetCenter: [0, '36%'], formatter: '{value}%', fontSize: 24 },
    data: [{ value: 86, name: '防护健康度' }],
  }],
}))

const donutOption = computed(() => ({
  tooltip: { trigger: 'item' },
  legend: { bottom: 0 },
  series: [{
    name: '服务分布',
    type: 'pie',
    radius: ['48%', '72%'],
    center: ['50%', '46%'],
    avoidLabelOverlap: true,
    label: { formatter: '{b}\n{d}%' },
    data: [
      { name: 'sshd', value: 286 },
      { name: 'danted', value: 46 },
      { name: 'nginx', value: 31 },
      { name: '其他', value: 12 },
    ],
  }],
}))

const rankingOption = computed(() => ({
  tooltip: { trigger: 'axis', axisPointer: { type: 'shadow' } },
  grid: { left: 72, right: 28, top: 12, bottom: 24 },
  xAxis: { type: 'value' },
  yAxis: { type: 'category', inverse: true, data: ['荷兰', '中国', '美国', '德国', '新加坡'] },
  series: [{
    name: '攻击事件',
    type: 'bar',
    barWidth: 14,
    label: { show: true, position: 'right' },
    data: [270, 62, 31, 18, 11],
  }],
}))
</script>

<template>
  <section class="monitor-section" aria-labelledby="monitor-chart-title">
    <h2 id="monitor-chart-title">监控图表</h2>
    <p class="section-desc">按需扩展 Gauge / Pie / Top 排行，不进入基础 line/bar 图表包。</p>
    <DashboardGrid v-if="ready" :unit="88" :gap="16">
      <DashboardCell :span="4" :xs="12" :md="4" :rows="3">
        <div class="panel monitor-panel">
          <h3>防护健康度</h3>
          <div class="chart-body"><Chart :option="gaugeOption" height="100%" aria-label="防护健康度仪表盘，当前 86%" /></div>
        </div>
      </DashboardCell>
      <DashboardCell :span="4" :xs="12" :md="4" :rows="3">
        <div class="panel monitor-panel">
          <h3>服务分布</h3>
          <div class="chart-body"><Chart :option="donutOption" height="100%" aria-label="安全服务事件分布环形图" /></div>
        </div>
      </DashboardCell>
      <DashboardCell :span="4" :xs="12" :md="4" :rows="3">
        <div class="panel monitor-panel">
          <h3>来源国家 Top</h3>
          <div class="chart-body"><Chart :option="rankingOption" height="100%" aria-label="攻击来源国家 Top 排行条形图" /></div>
        </div>
      </DashboardCell>
    </DashboardGrid>
  </section>
</template>

<style scoped lang="scss">
.monitor-section {
  margin-top: $space-5;

  h2 {
    margin: 0;
    font-size: $fs-lg;
    color: var(--text-primary);
  }

  .section-desc {
    margin: $space-1 0 $space-4;
    font-size: $fs-sm;
    color: var(--text-tertiary);
  }
}

.monitor-panel {
  /* 库样式已移除 .db-cell > .panel 的全局高度规则，视图自身撑满单元格 */
  height: 100%;
  display: flex;
  flex-direction: column;
  min-height: 0;

  h3 {
    margin: 0 0 $space-2;
    font-size: $fs-sm;
    color: var(--text-secondary);
  }

  .chart-body {
    flex: 1;
    min-height: 0;
  }
}
</style>
