<script setup lang="ts">
import { useTableQuery } from '@/composables/useTableQuery'
import { useDateShortcuts } from '@/composables/useDateShortcuts'
import ShowcasePage from '@/showcase/components/ShowcasePage.vue'
import { MyPageHeader, MyFilterBar, MyDataTable, MyStatusTag, MyResultState } from '@/components/MyUI'
import type { PagedResponse } from '@/types/http'
import { formatMoney, formatPercent } from '@/utils/format'
import { Plus } from '@element-plus/icons-vue'

defineOptions({ name: 'ScPatternList' })

const dateShortcuts = useDateShortcuts()

interface OrderRow {
  id: number
  orderNo: string
  customer: string
  amount: number
  changePct: number
  status: 'active' | 'paused' | 'failed'
}

// 本地 mock 查询（真实项目换成 api 模块函数）
const ALL: OrderRow[] = Array.from({ length: 47 }, (_, i) => ({
  id: i + 1,
  orderNo: `SO-2026${String(1000 + i)}`,
  customer: `客户 ${String.fromCharCode(65 + (i % 26))}${i % 9}`,
  amount: Number((500 + i * 137.5).toFixed(2)),
  changePct: Number((((i * 17) % 23 - 8) / 100).toFixed(4)),
  status: (['active', 'paused', 'failed'] as const)[i % 3],
}))

const { list, total, loading, page, pageSize, pageSizes, filter, fetchData, onPaginationChange, search, resetFields } =
  useTableQuery<OrderRow, { kw: string; status: string }>(
    async (q): Promise<PagedResponse<OrderRow>> => {
      await new Promise((r) => setTimeout(r, 300)) // 模拟网络延迟
      const kw = String(q.kw ?? '')
      const status = String(q.status ?? '')
      const rows = ALL.filter(
        (r) => (!kw || r.customer.includes(kw) || r.orderNo.includes(kw)) && (!status || r.status === status),
      )
      const p = Number(q.page ?? 1)
      const ps = Number(q.page_size ?? 20)
      return { items: rows.slice((p - 1) * ps, p * ps), total: rows.length }
    },
    { filter: { kw: '', status: '' } },
  )

void fetchData
</script>

<template>
  <ShowcasePage
    title="标准列表页模式"
    desc="MyPageHeader + MyFilterBar + useTableQuery + MyDataTable + MyStatusTag 的完整组合——新项目列表页直接照此起步。"
  >
    <MyPageHeader title="订单管理" subtitle="页面模式样板：筛选 / 表格 / 分页 / 批量操作">
      <template #actions>
        <el-button type="primary"><el-icon><Plus /></el-icon> 新建</el-button>
        <el-button>导出</el-button>
      </template>
    </MyPageHeader>

    <MyFilterBar>
      <el-input v-model="filter.kw" placeholder="单号 / 客户" clearable style="width: 180px; max-width: 100%" @keyup.enter="search" />
      <el-select v-model="filter.status" clearable placeholder="状态" style="width: 120px; max-width: 100%" @change="search">
        <el-option label="启用" value="active" />
        <el-option label="停用" value="paused" />
        <el-option label="失败" value="failed" />
      </el-select>
      <el-date-picker type="daterange" placeholder="日期" start-placeholder="开始" end-placeholder="结束" :shortcuts="dateShortcuts" style="width: 240px; max-width: 100%" @change="search" />
      <el-button type="primary" @click="search">查询</el-button>
      <el-button @click="resetFields">重置</el-button>
      <template #actions>
        <el-button v-auth="'demo:batch'">批量操作</el-button>
      </template>
    </MyFilterBar>

    <MyDataTable
      v-model:page="page"
      v-model:page-size="pageSize"
      :data="list"
      :loading="loading"
      :total="total"
      :page-sizes="pageSizes"
      paginated
      @change="onPaginationChange"
    >
      <el-table-column prop="id" label="ID" width="70" sortable class-name="num" />
      <el-table-column prop="orderNo" label="单号" min-width="130" class-name="num" />
      <el-table-column prop="customer" label="客户" min-width="110" show-overflow-tooltip />
      <el-table-column prop="amount" label="金额" sortable class-name="num">
        <template #default="{ row }">{{ formatMoney(row.amount, { prefix: '¥' }) }}</template>
      </el-table-column>
      <el-table-column prop="changePct" label="变动" sortable class-name="num">
        <template #default="{ row }">
          <span :class="row.changePct >= 0 ? 'up' : 'down'">{{ formatPercent(row.changePct) }}</span>
        </template>
      </el-table-column>
      <el-table-column label="状态" width="90">
        <template #default="{ row }"><MyStatusTag :status="row.status" /></template>
      </el-table-column>
      <el-table-column label="操作" width="130" fixed="right">
        <template #default>
          <el-button link type="primary" size="small">编辑</el-button>
          <el-button link type="danger" size="small">删除</el-button>
        </template>
      </el-table-column>
      <template #empty>
        <MyResultState type="empty" description="没有符合条件的订单" />
      </template>
    </MyDataTable>
  </ShowcasePage>
</template>
