# 04 · 页面骨架规范

## 标准列表页骨架

所有"筛选 + 表格 + 分页（+ 弹窗）"页面使用统一骨架。
完整可运行样板：`src/views/push-log/index.vue`（最精简）、`src/views/admin/UserManage.vue`（含弹窗与错误态）。

```vue
<script setup lang="ts">
import { ref, reactive, onMounted } from 'vue'
import { getDemos } from '@/api/demos'          // ① 只走 api 模块
import type { DemoItem } from '@/api/demos'
import { usePagination } from '@/composables/usePagination'  // ② 分页标准解
import { useTableDrag } from '@/composables/useTableDrag'
import { useDateShortcuts } from '@/composables/useDateShortcuts'
import { lastNDaysRange } from '@/utils/format' // ③ 格式化统一来源

defineOptions({ name: 'DemoList' })             // ④ 与路由 name 一致（keepAlive 依赖）

const tableRef = ref()
useTableDrag(tableRef)                          // 表格列拖拽（可选）
const dateShortcuts = useDateShortcuts()

const loading = ref(false)
const list = ref<DemoItem[]>([])                 // 类型化列表，禁止 Record<string, any>
const filter = reactive({ name: '', dateRange: [] as string[] })

const { page, pageSize, total, pageSizes, onPaginationChange, search } = usePagination(fetchData)

async function fetchData() {
  loading.value = true
  try {
    const res = await getDemos({
      page: page.value,
      page_size: pageSize.value,
      name: filter.name || undefined,            // 空参不传
      date_from: filter.dateRange?.[0],
      date_to: filter.dateRange?.[1],
    })
    list.value = res.items
    total.value = res.total
  } finally {
    loading.value = false
  }
}

function handleReset() {
  filter.name = ''
  filter.dateRange = []
  search()                                       // 重置到第 1 页再拉取
}

onMounted(() => {
  filter.dateRange = lastNDaysRange(7)           // 默认近 7 天
  fetchData()
})
</script>

<template>
  <div class="page-container">
    <!-- 筛选区：需要右侧操作按钮时用 toolbar between -->
    <div class="panel toolbar">
      <el-input v-model="filter.name" placeholder="名称" clearable style="width: 160px" @keyup.enter="search" />
      <el-date-picker v-model="filter.dateRange" type="daterange" value-format="YYYY-MM-DD"
        start-placeholder="开始" end-placeholder="结束" :shortcuts="dateShortcuts"
        style="width: 260px" @change="search" />
      <el-button @click="handleReset">重置</el-button>
    </div>

    <!-- 表格区 -->
    <div class="panel table-panel">
      <el-table ref="tableRef" v-loading="loading" :data="list" stripe size="small">
        <el-table-column prop="id" label="ID" width="70" sortable class-name="num" />
        <el-table-column prop="name" label="名称" min-width="150" show-overflow-tooltip />
        <el-table-column prop="created_at" label="时间" width="170" sortable class-name="num" />
      </el-table>

      <div class="pagination-wrap">
        <el-pagination v-model:current-page="page" v-model:page-size="pageSize" :total="total"
          :page-sizes="pageSizes" layout="total, sizes, prev, pager, next" background
          @current-change="onPaginationChange" @size-change="onPaginationChange" />
      </div>
    </div>
  </div>
</template>
```

## 骨架要点

1. **结构固定**：`.page-container` → `.panel.toolbar` → `.panel.table-panel` →（弹窗）。样式全部来自 utilities.scss，scoped 里**不写** `.toolbar` / `.table-panel` / `.pagination-wrap`（历史上 20+ 页面逐字复制这三段，已收敛为全局类）。
2. **usePagination**：`search()` = 查询/筛选变更/重置；`onPaginationChange` = 分页事件。禁止页面自建 page/pageSize/total 三件套。
3. **筛选即查**：select/date-picker `@change="search"`，input `@keyup.enter="search"`；"查询"按钮可选。
4. **表格规格**：`stripe size="small"`；长文本列 `show-overflow-tooltip`；操作列 `fixed="right"` + `el-button link size="small"`；数字/时间列 `class-name="num"`；涨跌列 `class-name="up"/"down"`；空值显示 `-`。
5. **弹窗**：新增/编辑共用一个 dialog，`editing` ref 区分；提交后关弹窗、toast、刷新列表。

## 日期处理（重要）

- 日期格式化/默认范围一律 `utils/format`：`formatDate` / `formatDateTime` / `lastNDaysRange(n)`。
- **禁止 `toISOString().slice(0, 10)`**：那是 UTC 日期，东八区每天 08:00 前会把"今天"算成"昨天"，
  导致筛选默认范围漏掉当天数据（日志页真实踩过）。`formatDate` 用本地时区。
- 禁止组件内自写 `fmt`/`formatDate` 局部函数（历史上 5+ 处重复实现，已收敛）。

## keepAlive 与页面缓存

页面要被缓存（标签页切换不丢状态）需三件事同时成立（框架已接线）：

1. `defineOptions({ name: 'XxxPage' })` **与路由 meta/name 完全一致**；
2. 菜单/路由 `meta.isKeepAlive = true`；
3. 组件内列表状态存 refs（keep-alive 只缓存组件实例，不持久化 store）。

提供 `inject('refresh')` 可整页重挂（AppMain 提供）。

## 非 表格页

仪表盘/详情页同样用 `.page-container`（详情可加 `.page-narrow`）+ `.panel`/`.glass-panel` 分区，
卡片间距用 `$space-4/5/6` 阶梯；图表用 `components/ECharts` 封装（见 05）。
