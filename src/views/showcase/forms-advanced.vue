<script setup lang="ts">
import { ref } from 'vue'
import ShowcasePage from '@/showcase/components/ShowcasePage.vue'
import DemoBlock from '@/showcase/components/DemoBlock.vue'
import { useDateShortcuts } from '@/composables/useDateShortcuts'

defineOptions({ name: 'ScFormsAdvanced' })

const dateShortcuts = useDateShortcuts()

// 级联选择
const cascadeValue = ref<string[]>([])
const cascadeOptions = [
  { value: 'gd', label: '广东', children: [
    { value: 'gz', label: '广州', children: [
      { value: 'th', label: '天河区' },
      { value: 'by', label: '白云区' },
    ] },
    { value: 'sz', label: '深圳', children: [
      { value: 'ns', label: '南山区' },
      { value: 'ft', label: '福田区' },
    ] },
  ] },
  { value: 'zj', label: '浙江', children: [
    { value: 'hz', label: '杭州', children: [{ value: 'xh', label: '西湖区' }] },
  ] },
]

// 时间选择
const timeValue = ref('')
const dateTimeValue = ref('')

// 颜色
const color = ref('#409EFF')

// 滑块
const sliderRange = ref<[number, number]>([20, 60])

// 评分
const rate = ref(3.5)

// 穿梭框
const transferValue = ref([1]
)
const transferData = Array.from({ length: 8 }, (_, i) => ({ key: i + 1, label: `选项 ${i + 1}` }))

// 自动补全
const autoComplete = ref('')
const suggestions = ref<string[]>([])
function querySearch(qs: string, cb: (r: { value: string }[]) => void) {
  const pool = ['vue', 'vite', 'vitest', 'pinia', 'axios', 'echarts', 'sass', 'typescript']
  const res = qs ? pool.filter((s) => s.includes(qs.toLowerCase())).map((s) => ({ value: s })) : pool.map((s) => ({ value: s }))
  cb(res)
}
</script>

<template>
  <ShowcasePage title="高级表单" desc="级联 / 时间 / 颜色 / 范围滑块 / 评分 / 穿梭框 / 自动补全。">
    <div class="panel showcase-section">
      <h2 class="section-title">选择类</h2>

      <DemoBlock title="级联选择 Cascader" desc="省市区多级联动">
        <el-cascader v-model="cascadeValue" :options="cascadeOptions" placeholder="请选择地区" clearable style="width: 280px" />
        <p class="demo-value">选中：{{ cascadeValue.join(' / ') || '-' }}</p>
      </DemoBlock>

      <DemoBlock title="时间 / 日期时间" desc="时间选择器与日期时间范围（快捷项来自 useDateShortcuts）">
        <div class="demo-row">
          <el-time-picker v-model="timeValue" placeholder="选择时间" style="width: 160px" />
          <el-date-picker v-model="dateTimeValue" type="datetime" placeholder="选择日期时间" style="width: 220px" />
        </div>
      </DemoBlock>

      <DemoBlock title="颜色选择器" desc="ColorPicker">
        <div class="demo-row">
          <el-color-picker v-model="color" />
          <span class="num demo-value">{{ color }}</span>
        </div>
      </DemoBlock>
    </div>

    <div class="panel showcase-section">
      <h2 class="section-title">数值与列表类</h2>

      <DemoBlock title="范围滑块" desc="双滑块取区间">
        <el-slider v-model="sliderRange" range show-input :show-input-controls="false" style="max-width: 480px" />
      </DemoBlock>

      <DemoBlock title="评分" desc="支持半星">
        <el-rate v-model="rate" allow-half show-score />
      </DemoBlock>

      <DemoBlock title="穿梭框 Transfer" desc="双列表移动选择">
        <el-transfer v-model="transferValue" :data="transferData" :titles="['待选', '已选']" />
      </DemoBlock>

      <DemoBlock title="自动补全 Autocomplete" desc="输入 v/vite 试试">
        <el-autocomplete
          v-model="autoComplete"
          :fetch-suggestions="querySearch"
          clearable
          placeholder="输入框架名"
          style="width: 260px"
        />
      </DemoBlock>
    </div>
  </ShowcasePage>
</template>

<style scoped lang="scss">
.showcase-section {
  margin-bottom: $space-5;
}
.section-title {
  font-size: $fs-lg;
  font-weight: 600;
  color: var(--text-primary);
  margin: 0 0 $space-4;
}
.demo-row {
  display: flex;
  gap: $space-3;
  align-items: center;
  flex-wrap: wrap;
}
.demo-value {
  font-size: $fs-sm;
  color: var(--text-secondary);
  margin: $space-2 0 0;
}
</style>
