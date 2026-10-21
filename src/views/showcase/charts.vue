<script setup lang="ts">
import ShowcasePage from '@/showcase/components/ShowcasePage.vue'
import ChartSection from '@/views/demo/sections/ChartSection.vue'
import MonitorChartSection from './components/MonitorChartSection.vue'

defineOptions({ name: 'ScCharts' })
</script>

<template>
  <ShowcasePage title="图表" desc="统一 ECharts 封装（暗/亮主题自动重建、resize、dispose）+ 按需加载的监控图表能力。">
    <ChartSection />
    <MonitorChartSection />
  </ShowcasePage>
</template>
