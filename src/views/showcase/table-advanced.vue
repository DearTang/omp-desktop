<script setup lang="ts">
import { ref } from 'vue'
import ShowcasePage from '@/showcase/components/ShowcasePage.vue'
import DemoBlock from '@/showcase/components/DemoBlock.vue'
import { MyDataTable, MyStatusTag } from '@/components/MyUI'
import { formatMoney, formatPercent } from '@/utils/format'

defineOptions({ name: 'ScTableAdvanced' })

interface Row {
  id: number
  name: string
  price: number
  changePct: number
  status: 'active' | 'paused' | 'failed'
  children?: Row[]
}

const base: Row[] = Array.from({ length: 8 }, (_, i) => ({
  id: i + 1,
  name: `演示数据 ${i + 1}`,
  price: Number((10 + i * 7.3).toFixed(2)),
  changePct: Number((((i * 13) % 21 - 6) / 100).toFixed(4)),
  status: (['active', 'paused', 'failed'] as const)[i % 3],
}))

// 选择
const selected = ref<Row[]>([])
function handleSelectionChange(rows: Record<PropertyKey, any>[]) {
  // 库的事件载荷是 Record<PropertyKey, any>[]（与 EP 同形，不携带行类型），
  // 消费方按自己的行类型收窄——这里数据源就是 base，断言安全
  selected.value = rows as Row[]
}

// 树表
const treeData: Row[] = [
  { ...base[0], children: [base[1], base[2]] },
  { ...base[3], children: [{ ...base[4], children: [base[5]] }] },
  base[6],
  base[7],
]

// 合计
function summary({ columns, data }: { columns: { property?: string }[]; data: Row[] }) {
  const res: Record<string, string> = {}
  columns.forEach((col, i) => {
    if (i === 0) return (res[i] = '合计')
    if (col.property === 'price') return (res[col.property!] = formatMoney(data.reduce((s, r) => s + r.price, 0)))
    if (col.property === 'changePct') return (res[col.property!] = formatPercent(data.reduce((s, r) => s + r.changePct, 0) / data.length))
  })
  return res
}
</script>

<template>
  <ShowcasePage title="表格进阶" desc="选择 / 排序 / 展开 / 合计 / 树表 / 固定列，基于 MyDataTable 自绘表格，列声明用 MyTableColumn。">
    <div class="panel showcase-section">
      <h2 class="section-title">选择与批量操作</h2>
      <DemoBlock title="多选表格" desc="勾选行并展示批量操作条">
        <el-alert v-if="selected.length" type="info" :closable="false" style="margin-bottom: 12px">
          已选 {{ selected.length }} 项：<el-button link type="danger" size="small">批量删除</el-button>
        </el-alert>
        <MyDataTable :data="base" @selection-change="handleSelectionChange">
          <el-table-column type="selection" width="46" />
          <el-table-column prop="id" label="ID" width="70" sortable class-name="num" />
          <el-table-column prop="name" label="名称" min-width="140" />
          <el-table-column prop="price" label="价格" sortable class-name="num" />
          <el-table-column label="涨跌幅" sortable prop="changePct">
            <template #default="{ row }">
              <span :class="row.changePct >= 0 ? 'up' : 'down'">{{ formatPercent(row.changePct) }}</span>
            </template>
          </el-table-column>
          <el-table-column label="状态">
            <template #default="{ row }"><MyStatusTag :status="row.status" /></template>
          </el-table-column>
        </MyDataTable>
      </DemoBlock>
    </div>

    <div class="panel showcase-section">
      <h2 class="section-title">展开与合计</h2>
      <DemoBlock title="展开行" desc="点击行首箭头查看明细">
        <MyDataTable :data="base" row-key="id">
          <el-table-column type="expand">
            <template #default="{ row }">
              <div class="expand-detail">ID {{ row.id }} · {{ row.name }} 的展开明细内容区</div>
            </template>
          </el-table-column>
          <el-table-column prop="id" label="ID" width="70" class-name="num" />
          <el-table-column prop="name" label="名称" min-width="160" />
          <el-table-column prop="price" label="价格" class-name="num" />
        </MyDataTable>
      </DemoBlock>

      <DemoBlock title="合计行" desc="show-summary + 自定义 summary-method">
        <MyDataTable :data="base" show-summary :summary-method="summary">
          <el-table-column prop="id" label="ID" width="70" class-name="num" />
          <el-table-column prop="name" label="名称" min-width="160" />
          <el-table-column prop="price" label="价格" sortable class-name="num" />
          <el-table-column label="涨跌幅" prop="changePct" class-name="num">
            <template #default="{ row }">{{ formatPercent(row.changePct) }}</template>
          </el-table-column>
        </MyDataTable>
      </DemoBlock>
    </div>

    <div class="panel showcase-section">
      <h2 class="section-title">树表与固定列</h2>
      <DemoBlock title="树形表格" desc="row-key + children 数据结构，自动渲染层级">
        <MyDataTable :data="treeData" row-key="id" default-expand-all>
          <el-table-column prop="id" label="ID" width="70" class-name="num" />
          <el-table-column prop="name" label="名称（树节点）" min-width="200" />
          <el-table-column prop="price" label="价格" class-name="num" />
        </MyDataTable>
      </DemoBlock>

      <DemoBlock title="固定列" desc="宽表格横向滚动 + 操作列 fixed right（fixed 列背景已做不透明处理）">
        <MyDataTable :data="base" row-key="id">
          <el-table-column prop="id" label="ID" width="70" fixed="left" class-name="num" />
          <el-table-column prop="name" label="名称" min-width="160" />
          <el-table-column prop="price" label="价格" min-width="140" class-name="num" />
          <el-table-column prop="changePct" label="涨跌幅" min-width="130" class-name="num" />
          <el-table-column prop="status" label="状态" min-width="110" />
          <el-table-column prop="name" label="备注" min-width="220" show-overflow-tooltip />
          <el-table-column label="操作" width="140" fixed="right">
            <template #default>
              <el-button link type="primary" size="small">编辑</el-button>
              <el-button link type="danger" size="small">删除</el-button>
            </template>
          </el-table-column>
        </MyDataTable>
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
.expand-detail {
  padding: $space-3 $space-4;
  color: var(--text-secondary);
  font-size: $fs-sm;
}
</style>
