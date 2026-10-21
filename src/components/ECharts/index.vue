<template>
  <div
    ref="chartRef"
    class="myui-chart"
    :style="{ width, height }"
    :role="ariaLabel ? 'img' : undefined"
    :aria-label="ariaLabel"
    :aria-hidden="ariaLabel ? undefined : 'true'"
  />
  <p v-if="summary" class="sr-only">{{ summary }}</p>
</template>

<script setup lang="ts">
import {
  ref,
  watch,
  onMounted,
  onUnmounted,
  onActivated,
  onDeactivated,
  nextTick,
  computed,
} from 'vue'
import echarts from '../../utils/echarts'
import { useGlobalStore } from '@/stores/modules/global'
import { defaultColor, darkColor } from './config'

interface Props {
  option: Record<string, unknown>
  width?: string
  height?: string
  loading?: boolean
  ariaLabel?: string
  summary?: string
  /** keep-alive 页面停用时释放 Canvas 和事件，降低后台资源占用。 */
  disposeOnDeactivate?: boolean
}

const props = withDefaults(defineProps<Props>(), {
  width: '100%',
  height: '400px',
  loading: false,
  ariaLabel: '',
  summary: '',
  disposeOnDeactivate: true,
})

const chartRef = ref<HTMLElement>()
let chartInstance: echarts.ECharts | null = null
let resizeObserver: ResizeObserver | null = null
let isActive = true

const globalStore = useGlobalStore()
const isDark = computed(() => globalStore.isDark)

function applyLoading() {
  if (!chartInstance) return
  props.loading ? chartInstance.showLoading() : chartInstance.hideLoading()
}

function updateChart() {
  if (!chartInstance) return
  chartInstance.setOption({
    color: isDark.value ? darkColor : defaultColor,
    ...props.option,
  }, true)
}

function handleResize() {
  chartInstance?.resize()
}

function startResizeObserver() {
  stopResizeObserver()
  if (!chartRef.value) return
  if (typeof ResizeObserver === 'undefined') {
    window.addEventListener('resize', handleResize)
    return
  }
  resizeObserver = new ResizeObserver(handleResize)
  resizeObserver.observe(chartRef.value)
}

function stopResizeObserver() {
  resizeObserver?.disconnect()
  resizeObserver = null
  window.removeEventListener('resize', handleResize)
}

function disposeChart() {
  chartInstance?.dispose()
  chartInstance = null
}

function initChart() {
  if (!chartRef.value || !isActive || chartInstance) return
  chartInstance = echarts.init(chartRef.value, isDark.value ? 'dark' : undefined)
  updateChart()
  applyLoading()
  startResizeObserver()
}

watch(() => props.option, updateChart, { deep: true })
watch(() => props.loading, applyLoading)
watch(isDark, async () => {
  disposeChart()
  if (isActive) {
    await nextTick()
    initChart()
  }
})

onMounted(async () => {
  isActive = true
  await nextTick()
  initChart()
})

onActivated(async () => {
  isActive = true
  await nextTick()
  if (props.disposeOnDeactivate) initChart()
  else {
    startResizeObserver()
    handleResize()
  }
})

onDeactivated(() => {
  isActive = false
  stopResizeObserver()
  if (props.disposeOnDeactivate) disposeChart()
})

onUnmounted(() => {
  isActive = false
  stopResizeObserver()
  disposeChart()
})

// 刻意不 defineExpose：chartInstance 是普通 let，暴露出去就是 setup 时刻的 null 快照，
// 父组件拿到后永远是 null（而它本身并不需要外部控制——resize 由组件内的
// ResizeObserver + window resize 自行驱动）。全仓也没有任何消费方。
// 将来真要对外暴露时，用 shallowRef 承载并全量改 .value 访问，不要暴露快照。
</script>

<style scoped>
.sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  padding: 0;
  margin: -1px;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
  white-space: nowrap;
  border: 0;
}
</style>
