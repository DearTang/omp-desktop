<script setup lang="ts">
import { ref, computed, onMounted } from 'vue'
import { ElMessage, ElMessageBox } from 'element-plus'
import 'element-plus/es/components/message/style/css'
import 'element-plus/es/components/message-box/style/css'
import { usePagination } from '@/composables/usePagination'
import { useTableDrag } from '@/composables/useTableDrag'
import { formatPercent } from '@/utils/format'

defineOptions({ name: 'DemoTable' })

interface DemoRow {
  id: number
  symbol: string
  name: string
  price: number
  change_pct: number
  status: 'active' | 'paused'
}

const tableRef = ref()
useTableDrag(tableRef)

// 本地 mock 数据（真实页面从 api 模块拉取）
const allRows: DemoRow[] = Array.from({ length: 47 }, (_, i) => {
  const change = ((i * 37) % 23 - 8) / 100
  return {
    id: i + 1,
    symbol: String(600000 + i),
    name: `演示股份${i + 1}`,
    price: Number((10 + ((i * 13) % 90)).toFixed(2)),
    change_pct: Number(change.toFixed(4)),
    status: i % 4 === 0 ? 'paused' : 'active',
  }
})

const loading = ref(false)
const keyword = ref('')
const statusFilter = ref('')

const { page, pageSize, total, pageSizes, onPaginationChange, search } = usePagination(fetchData)

const filtered = computed(() =>
  allRows.filter(
    (r) =>
      (!keyword.value || r.name.includes(keyword.value) || r.symbol.includes(keyword.value)) &&
      (!statusFilter.value || r.status === statusFilter.value),
  ),
)

async function fetchData() {
  loading.value = true
  // 模拟网络延迟，展示 v-loading
  await new Promise((r) => setTimeout(r, 300))
  list.value = filtered.value.slice((page.value - 1) * pageSize.value, page.value * pageSize.value)
  total.value = filtered.value.length
  loading.value = false
}

const list = ref<DemoRow[]>([])

function handleReset() {
  keyword.value = ''
  statusFilter.value = ''
  search()
}

async function handleDelete(row: DemoRow) {
  try {
    await ElMessageBox.confirm(`确定删除 ${row.name}？`, '提示', { type: 'warning' })
    ElMessage.success('已删除（演示）')
  } catch {
    // 用户取消
  }
}

onMounted(fetchData)
</script>

<template>
  <div id="demo-table" class="panel demo-section">
    <h2 class="demo-section-title">表格与分页（标准页面骨架）</h2>
    <p class="demo-section-desc">
      04 规范的标准骨架：.toolbar → .table-panel → .pagination-wrap；分页一律 usePagination；列头可拖拽（useTableDrag）；涨跌列 class-name="up/down"，数字列 class-name="num"。
    </p>

    <div class="toolbar">
      <el-input v-model="keyword" placeholder="名称 / 代码" clearable style="width: 180px" @keyup.enter="search" />
      <el-select v-model="statusFilter" clearable placeholder="状态" style="width: 120px" @change="search">
        <el-option label="启用" value="active" />
        <el-option label="停用" value="paused" />
      </el-select>
      <el-button type="primary" @click="search">查询</el-button>
      <el-button @click="handleReset">重置</el-button>
    </div>

    <div class="table-panel">
      <el-table ref="tableRef" v-loading="loading" :data="list" stripe size="small">
        <el-table-column prop="id" label="ID" width="70" sortable class-name="num" />
        <el-table-column prop="symbol" label="代码" width="100" class-name="num" />
        <el-table-column prop="name" label="名称" min-width="140" show-overflow-tooltip />
        <el-table-column prop="price" label="价格" width="110" sortable class-name="num" />
        <el-table-column label="涨跌幅" width="120" sortable prop="change_pct">
          <template #default="{ row }">
            <span :class="row.change_pct >= 0 ? 'up' : 'down'">{{ formatPercent(row.change_pct) }}</span>
          </template>
        </el-table-column>
        <el-table-column label="状态" width="90">
          <template #default="{ row }">
            <el-tag :type="row.status === 'active' ? 'success' : 'info'" size="small" effect="plain">
              {{ row.status === 'active' ? '启用' : '停用' }}
            </el-tag>
          </template>
        </el-table-column>
        <el-table-column label="操作" width="140" fixed="right">
          <template #default="{ row }">
            <el-button link type="primary" size="small" @click="ElMessage.info(`编辑 ${row.name}`)">编辑</el-button>
            <el-button link type="danger" size="small" @click="handleDelete(row as unknown as DemoRow)">删除</el-button>
          </template>
        </el-table-column>
        <template #empty>
          <el-empty description="暂无数据" :image-size="60" />
        </template>
      </el-table>

      <div class="pagination-wrap">
        <el-pagination
          v-model:current-page="page"
          v-model:page-size="pageSize"
          :total="total"
          :page-sizes="pageSizes"
          layout="total, sizes, prev, pager, next"
          background
          @current-change="onPaginationChange"
          @size-change="onPaginationChange"
        />
      </div>
    </div>
  </div>
</template>
