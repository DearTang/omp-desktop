<script setup lang="ts">
import { computed, onActivated, onBeforeUnmount, onDeactivated, onMounted, ref } from 'vue'
import ShowcasePage from '@/showcase/components/ShowcasePage.vue'
import { MyIcon } from '@/components/MyUI'
import { DashboardCell, DashboardGrid } from '@/components/MyUI'
import Chart from '@/components/ECharts/index.vue'
import { getSecurityDashboard, type SecurityDashboardData } from '@/api/security-dashboard'
import { loadMapGeo, loadMonitorCharts, type GeoName } from '@/utils/echarts-geo'
import { formatDateTime } from '@/utils/format'
import { escapeHtml } from '@/utils/html'

defineOptions({ name: 'ScPatternSecurity' })

const data = ref<SecurityDashboardData | null>(null)
const loading = ref(true)
const mapLoading = ref(true)
const mapName = ref<GeoName>('world')
const refreshSeconds = 60
let refreshTimer: ReturnType<typeof setInterval> | undefined
let controller: AbortController | undefined

function toneColor(tone: string) {
  return ({ danger: '#ff5f65', primary: '#409eff', success: '#67e480', warning: '#f2ad45', purple: '#a46cff' } as Record<string, string>)[tone]
}

async function refresh() {
  controller?.abort()
  controller = new AbortController()
  loading.value = !data.value
  try {
    data.value = await getSecurityDashboard(controller.signal)
  } catch (error) {
    // 主动 abort 上一次请求会抛 AbortError：原来没有 catch，它以未处理拒绝冒出去，
    // 面板只表现为「静默失败」。其余错误同样要给用户看见
    if ((error as { name?: string } | null)?.name !== 'AbortError') {
      console.error('[security-dashboard] 刷新失败', error)
    }
  } finally {
    loading.value = false
  }
}

async function switchMap(name: GeoName) {
  mapLoading.value = true
  try {
    await loadMapGeo(name)
    mapName.value = name
  } finally {
    mapLoading.value = false
  }
}

function startTimer() {
  stopTimer()
  refreshTimer = setInterval(() => void refresh(), refreshSeconds * 1000)
}
function stopTimer() {
  if (refreshTimer) clearInterval(refreshTimer)
  refreshTimer = undefined
}

onMounted(async () => {
  // 定时器先起：原来放在 await Promise.all 之后，地图或看板任一加载失败
  // 就会让刷新定时器永远不启动
  startTimer()
  loadMonitorCharts()
  await Promise.all([refresh(), switchMap('world')])
})
onActivated(startTimer)
onDeactivated(stopTimer)
onBeforeUnmount(() => {
  stopTimer()
  controller?.abort()
})

const mapOption = computed(() => {
  const current = data.value
  const countries = current?.countries ?? []
  const target = current?.target ?? { name: '本机', coord: [104.07, 30.67] as [number, number] }
  const visibleCountries = mapName.value === 'china'
    ? countries.filter((item) => item.name === '中国')
    : countries
  const dataPoints = [...visibleCountries.map((item) => ({ name: item.name, value: [...item.coord, item.value] })), { name: target.name, value: [...target.coord, 0] }]
  return {
    tooltip: {
      trigger: 'item',
      // 字符串 formatter 会被 ECharts 以 innerHTML 注入；name 与数值都来自后端接口
      formatter: (params: { name?: string; value?: unknown[] }) =>
        `${escapeHtml(params.name)}${params.value?.[2] ? `<br/>${escapeHtml(String(params.value[2]))}` : ''}`,
    },
    geo: {
      map: mapName.value,
      roam: true,
      zoom: mapName.value === 'china' ? 1.15 : 1.05,
      itemStyle: { areaColor: '#151b22', borderColor: '#59616b', borderWidth: 0.7 },
      emphasis: { itemStyle: { areaColor: '#1e3038' }, label: { show: false } },
      select: { disabled: true },
    },
    series: [
      {
        name: '攻击来源',
        type: 'effectScatter',
        coordinateSystem: 'geo',
        rippleEffect: { scale: 4, brushType: 'stroke' },
        symbolSize: (value: number[]) => Math.max(8, Math.min(22, Math.sqrt(value[2] || 1) * 1.2)),
        itemStyle: { color: '#ff5f65', shadowBlur: 12, shadowColor: '#ff5f65' },
        data: dataPoints,
      },
      {
        name: '攻击动线',
        type: 'lines',
        coordinateSystem: 'geo',
        zlevel: 2,
        effect: { show: true, period: 5, trailLength: 0.25, symbol: 'arrow', symbolSize: 5 },
        lineStyle: { color: '#72a7ff', width: 1.5, opacity: 0.75, curveness: 0.2 },
        data: visibleCountries.map((item) => ({ fromName: item.name, toName: target.name, coords: [item.coord, target.coord], value: item.value })),
      },
    ],
  }
})

const trendOption = computed(() => ({
  tooltip: { trigger: 'axis' },
  legend: { data: ['攻击', '封禁'], top: 0 },
  grid: { left: 42, right: 14, top: 36, bottom: 32 },
  xAxis: { type: 'category', data: data.value?.trend.map((item) => item.date) ?? [] },
  yAxis: { type: 'value' },
  series: [
    { name: '攻击', type: 'line', smooth: true, symbolSize: 5, areaStyle: { opacity: 0.08 }, data: data.value?.trend.map((item) => item.attacks) ?? [] },
    { name: '封禁', type: 'line', smooth: true, symbolSize: 5, data: data.value?.trend.map((item) => item.bans) ?? [] },
  ],
}))

const countryOption = computed(() => ({
  tooltip: { trigger: 'axis', axisPointer: { type: 'shadow' } },
  grid: { left: 64, right: 28, top: 10, bottom: 24 },
  xAxis: { type: 'value' },
  yAxis: { type: 'category', inverse: true, data: data.value?.countries.map((item) => item.name) ?? [] },
  series: [{ type: 'bar', barWidth: 16, label: { show: true, position: 'right' }, data: data.value?.countries.map((item) => item.value) ?? [] }],
}))

const serviceOption = computed(() => ({
  tooltip: { trigger: 'item' },
  legend: { bottom: 0 },
  series: [{
    name: '服务分布',
    type: 'pie',
    radius: ['45%', '70%'],
    center: ['50%', '45%'],
    label: { formatter: '{b}' },
    data: data.value?.services ?? [],
  }],
}))

const updatedAt = computed(() => data.value ? formatDateTime(data.value.updatedAt) : '--')
</script>

<template>
  <ShowcasePage title="安全监控看板" desc="参考 fail2ban：来源地图、攻击动线、每日趋势、国家 Top、服务分布与 Top 攻击 IP。">
    <div class="security-head">
      <div>
        <h1>服务器安全看板</h1>
        <p>数据源示例：PostgreSQL events/geo · 每 {{ refreshSeconds }}s 刷新</p>
      </div>
      <el-button :loading="loading" @click="refresh">立即刷新</el-button>
    </div>

    <DashboardGrid :unit="88" :gap="16">
      <DashboardCell
        v-for="stat in data?.stats ?? []"
        :key="stat.key"
        :span="stat.key === 'attacks' || stat.key === 'bans' ? 6 : 6"
        :lg="stat.key === 'attacks' || stat.key === 'bans' ? 3 : 2"
        :rows="1"
      >
        <article class="panel security-stat" :style="{ '--stat-color': toneColor(stat.tone) }">
          <div class="security-stat__icon"><MyIcon :name="stat.icon" :size="20" decorative /></div>
          <div><p>{{ stat.label }}</p><strong class="num">{{ stat.value }}</strong></div>
        </article>
      </DashboardCell>

      <DashboardCell :span="7" :xs="12" :md="12" :lg="7" :rows="6">
        <section class="panel dashboard-panel map-panel">
          <header>
            <h2>攻击来源地图</h2>
            <el-radio-group :model-value="mapName" size="small" @update:model-value="(value: string | number | boolean | undefined) => switchMap(value as GeoName)">
              <el-radio-button value="world">世界地图</el-radio-button>
              <el-radio-button value="china">中国地图</el-radio-button>
            </el-radio-group>
          </header>
          <div class="chart-body"><Chart :option="mapOption" :loading="mapLoading" height="100%" aria-label="攻击来源与攻击动线地图" summary="涟漪点表示攻击来源，动线指向本机成都附近。" /></div>
          <p class="map-note">动线 = 来源国家/省份 → 本机（成都附近），点越亮 = 攻击越多。</p>
        </section>
      </DashboardCell>

      <DashboardCell :span="3" :xs="12" :md="6" :lg="3" :rows="3">
        <section class="panel dashboard-panel"><h2>每日趋势</h2><div class="chart-body"><Chart :option="trendOption" height="100%" aria-label="每日攻击与封禁趋势折线图" /></div></section>
      </DashboardCell>
      <DashboardCell :span="3" :xs="12" :md="6" :lg="3" :rows="3">
        <section class="panel dashboard-panel"><h2>来源国家 Top</h2><div class="chart-body"><Chart :option="countryOption" height="100%" aria-label="攻击来源国家 Top 排行" /></div></section>
      </DashboardCell>
      <DashboardCell :span="3" :xs="12" :md="6" :lg="3" :rows="3">
        <section class="panel dashboard-panel"><h2>服务分布</h2><div class="chart-body"><Chart :option="serviceOption" height="100%" aria-label="安全服务事件分布环形图" /></div></section>
      </DashboardCell>
      <DashboardCell :span="3" :xs="12" :md="6" :lg="3" :rows="3">
        <section class="panel dashboard-panel ip-panel">
          <h2>Top 攻击 IP</h2>
          <div class="ip-scroll" tabindex="0" role="region" aria-label="Top 攻击 IP 表格">
            <el-table :data="data?.topIps ?? []" size="small" max-height="210">
              <el-table-column prop="ip" label="IP" min-width="120" />
              <el-table-column prop="country" label="国家" width="66" />
              <el-table-column prop="region" label="省/市" min-width="150" />
              <el-table-column prop="count" label="次数" width="62" align="right" />
            </el-table>
          </div>
        </section>
      </DashboardCell>
    </DashboardGrid>

    <p class="refresh-note">最后更新：{{ updatedAt }} · 自动每 {{ refreshSeconds }}s 刷新</p>
  </ShowcasePage>
</template>

<style scoped lang="scss">
.security-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: $space-4;
  margin-bottom: $space-5;

  h1 { margin: 0; font-size: $fs-2xl; color: var(--text-primary); }
  p { margin: $space-1 0 0; font-size: $fs-sm; color: var(--text-tertiary); }
}

.security-stat {
  /* 库样式已移除 .db-cell > .panel 的全局高度规则，视图自身撑满单元格 */
  height: 100%;
  position: relative;
  display: flex;
  align-items: center;
  gap: $space-3;
  overflow: hidden;
  padding: $space-3 $space-4;

  &::before { content: ''; position: absolute; inset: 0 auto 0 0; width: 3px; background: var(--stat-color); }
  &__icon { display: grid; place-items: center; width: 36px; height: 36px; border-radius: $radius-md; color: var(--stat-color); background: color-mix(in srgb, var(--stat-color) 12%, transparent); flex-shrink: 0; }
  p { margin: 0 0 2px; font-size: $fs-xs; color: var(--text-tertiary); }
  strong { display: block; color: var(--stat-color); font-size: $fs-2xl; line-height: 1; }
}

.dashboard-panel {
  height: 100%;
  display: flex;
  flex-direction: column;
  min-height: 0;
  padding: $space-4;

  h2 { margin: 0 0 $space-2; font-size: $fs-sm; color: var(--text-primary); border-left: 3px solid var(--accent); padding-left: $space-2; }
  .chart-body { flex: 1; min-height: 0; }
}

.map-panel header { display: flex; justify-content: space-between; align-items: center; gap: $space-3; flex-shrink: 0; }
.map-note, .refresh-note { margin: $space-2 0 0; font-size: $fs-xs; color: var(--text-tertiary); }
.ip-panel { overflow: hidden; }
.ip-scroll { flex: 1; min-height: 0; overflow: auto; border-radius: $radius-sm; }
.ip-scroll:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; }
.refresh-note { margin-top: $space-4; }

@media (max-width: 767.98px) {
  .security-head { flex-direction: column; }
  .security-stat { padding-inline: $space-3; }
  .map-panel header { align-items: flex-start; flex-direction: column; }
}
</style>
