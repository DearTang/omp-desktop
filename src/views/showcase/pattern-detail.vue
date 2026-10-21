<script setup lang="ts">
import { ref } from 'vue'
import { useRouter } from 'vue-router'
import ShowcasePage from '@/showcase/components/ShowcasePage.vue'
import { MyPageHeader, MyRow, MyCol, MyStatusTag } from '@/components/MyUI'
import { Document, Picture } from '@element-plus/icons-vue'

defineOptions({ name: 'ScPatternDetail' })

const router = useRouter()
const stepActive = ref(2)
</script>

<template>
  <ShowcasePage
    title="详情页模式"
    desc="MyPageHeader(back) + 描述列表 + 步骤 + 时间线 + 两栏栅格的详情页骨架（page-narrow 限宽）。"
  >
    <div class="page-container page-narrow inner">
      <MyPageHeader back title="订单 SO-20261001" subtitle="详情页样板：基础信息 / 流程 / 动态" @back="router.back()">
        <template #actions>
          <el-button type="primary" size="small">审核通过</el-button>
          <el-button size="small">驳回</el-button>
        </template>
      </MyPageHeader>

      <div class="panel section">
        <h3 class="block-title">基本信息</h3>
        <el-descriptions :column="2" border>
          <el-descriptions-item label="订单号"><span class="num">SO-20261001</span></el-descriptions-item>
          <el-descriptions-item label="客户">客户 A1</el-descriptions-item>
          <el-descriptions-item label="金额">¥ 1,234.50</el-descriptions-item>
          <el-descriptions-item label="状态"><MyStatusTag status="running" /></el-descriptions-item>
          <el-descriptions-item label="创建时间">2026-09-10 09:00:00</el-descriptions-item>
          <el-descriptions-item label="更新时间">2026-09-10 10:30:00</el-descriptions-item>
        </el-descriptions>
      </div>

      <div class="panel section">
        <h3 class="block-title">处理流程</h3>
        <el-steps :active="stepActive" align-center>
          <el-step title="提交" description="2026-09-10 09:00" />
          <el-step title="初审" description="2026-09-10 09:40" />
          <el-step title="终审" description="进行中" />
          <el-step title="完成" description="" />
        </el-steps>
      </div>

      <MyRow :gutter="16">
        <MyCol :xs="12" :md="6">
          <div class="panel section">
            <h3 class="block-title">动态</h3>
            <el-timeline style="padding-left: 4px">
              <el-timeline-item timestamp="10:30" type="primary">进入终审</el-timeline-item>
              <el-timeline-item timestamp="09:40" type="success">初审通过</el-timeline-item>
              <el-timeline-item timestamp="09:00">客户提交订单</el-timeline-item>
            </el-timeline>
          </div>
        </MyCol>
        <MyCol :xs="12" :md="6">
          <div class="panel section">
            <h3 class="block-title">附件</h3>
            <ul class="file-list">
              <li><el-icon><Document /></el-icon> 合同扫描件.pdf <span class="text-tertiary">2.1 MB</span></li>
              <li><el-icon><Picture /></el-icon> 发票.png <span class="text-tertiary">480 KB</span></li>
            </ul>
          </div>
        </MyCol>
      </MyRow>
    </div>
  </ShowcasePage>
</template>

<style scoped lang="scss">
.inner {
  padding: 0;
}
.section {
  margin-bottom: $space-4;
}
.block-title {
  font-size: $fs-md;
  font-weight: 600;
  color: var(--text-primary);
  margin: 0 0 $space-3;
}
.file-list {
  list-style: none;
  margin: 0;
  padding: 0;
  li {
    display: flex;
    align-items: center;
    gap: $space-2;
    padding: $space-2 0;
    border-bottom: 1px solid var(--border-subtle);
    color: var(--text-secondary);
    font-size: $fs-sm;
    &:last-child { border-bottom: none; }
    .el-icon { color: var(--accent); }
    .text-tertiary { margin-left: auto; font-size: $fs-xs; }
  }
}
</style>
