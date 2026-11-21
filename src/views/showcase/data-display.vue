<script setup lang="ts">
import { ref } from 'vue'
import ShowcasePage from '@/showcase/components/ShowcasePage.vue'
import DemoBlock from '@/showcase/components/DemoBlock.vue'
import { Bell } from '@element-plus/icons-vue'
import { MyCollapse, MyAvatar, MyRate, MyTransfer } from '@/components/MyUI'
import type { MyCollapseItem, TransferOption } from '@/components/MyUI'

defineOptions({ name: 'ScDataDisplay' })

const activeCollapse = ref<string[]>(['1'])
const collapseItems: MyCollapseItem[] = [
  { name: '1', title: '一致性 Consistency' },
  { name: '2', title: '反馈 Feedback' },
]

const rateValue = ref(3.5)
const transferValue = ref<(string | number)[]>([2])
const transferOptions: TransferOption[] = [
  { key: 1, label: '备选项一' },
  { key: 2, label: '备选项二' },
  { key: 3, label: '备选项三（禁用）', disabled: true },
  { key: 4, label: '备选项四' },
]
const timelineReverse = ref(false)
const calendarValue = ref(new Date())

const treeData = [
  { id: 1, label: '系统管理', children: [
    { id: 11, label: '用户管理' },
    { id: 12, label: '角色管理' },
  ] },
  { id: 2, label: '数据展示', children: [
    { id: 21, label: '表格' },
    { id: 22, label: '图表' },
  ] },
]
const treeCheckKeys = ref<number[]>([])

const treeSelectValue = ref()
</script>

<template>
  <ShowcasePage title="展示组件" desc="描述列表 / 统计 / 时间线 / 折叠面板 / 进度 / 徽标 / 日历 / 轮播 / 树形控件；图片与视频请查看媒体页。">
    <div class="panel showcase-section">
      <h2 class="section-title">信息承载</h2>

      <DemoBlock title="描述列表 Descriptions" desc="详情页信息区块的标准写法">
        <el-descriptions title="账户信息" :column="2" border>
          <el-descriptions-item label="用户名">mockadmin</el-descriptions-item>
          <el-descriptions-item label="角色"><el-tag size="small" effect="plain">管理员</el-tag></el-descriptions-item>
          <el-descriptions-item label="邮箱">admin@myui.dev</el-descriptions-item>
          <el-descriptions-item label="状态"><el-tag size="small" type="success" effect="plain">正常</el-tag></el-descriptions-item>
        </el-descriptions>
      </DemoBlock>

      <DemoBlock title="统计数值 Statistic" desc="大数字展示">
        <div class="demo-row">
          <el-statistic title="选股数" :value="128" />
          <el-statistic title="胜率" :value="63.5" suffix="%" />
          <el-statistic title="回撤" :value="-12.4" suffix="%" />
        </div>
      </DemoBlock>

      <DemoBlock title="时间线 Timeline" desc="操作/流程记录，可倒序">
        <el-switch v-model="timelineReverse" active-text="倒序" style="margin-bottom: 12px" />
        <el-timeline :reverse="timelineReverse" style="padding-left: 4px">
          <el-timeline-item timestamp="2026-09-10 09:00" type="success">任务执行成功</el-timeline-item>
          <el-timeline-item timestamp="2026-09-10 06:00" type="primary">数据采集完成</el-timeline-item>
          <el-timeline-item timestamp="2026-09-09 22:30" type="warning">推送部分失败</el-timeline-item>
        </el-timeline>
      </DemoBlock>
    </div>

    <div class="panel showcase-section">
      <h2 class="section-title">折叠与树形</h2>

      <DemoBlock title="折叠面板 MyCollapse" desc="声明式 items + v-model 展开项；#title/#item 作用域插槽可自定义，accordion 开手风琴">
        <MyCollapse v-model="activeCollapse" :items="collapseItems">
          <template #item="{ item }">
            <div>{{ item.name === '1' ? '与整体风格一致，令牌驱动。' : '操作有即时视觉反馈。' }}</div>
          </template>
        </MyCollapse>
      </DemoBlock>

      <DemoBlock title="树 Tree" desc="复选 + 默认展开">
        <el-tree
          :data="treeData"
          show-checkbox
          node-key="id"
          default-expand-all
          :default-checked-keys="treeCheckKeys"
          @check-change="() => {}"
        />
      </DemoBlock>

      <DemoBlock title="长尾控件 MyAvatar / MyRate / MyTransfer" desc="声明式薄封装：头像首字母回退、评分 label 行、穿梭框 options 驱动">
        <div class="demo-row" style="margin-bottom: 12px; align-items: center">
          <MyAvatar name="zhangsan" />
          <MyAvatar name="王小明" :size="40" />
          <MyAvatar src="https://dummyimage.com/80" name="图" :size="40" alt="示例头像" shape="square" />
          <MyRate v-model="rateValue" label="界面评分" allow-half show-text />
        </div>
        <MyTransfer
          v-model="transferValue"
          :options="transferOptions"
          filterable
          :titles="['可选权限', '已授权限']"
        />
      </DemoBlock>

      <DemoBlock title="树选择 TreeSelect" desc="表单中的层级选择">
        <el-tree-select
          v-model="treeSelectValue"
          :data="treeData"
          node-key="id"
          :props="{ value: 'id', label: 'label', children: 'children' }"
          check-strictly
          placeholder="选择节点"
          style="width: 240px"
        />
      </DemoBlock>
    </div>

    <div class="panel showcase-section">
      <h2 class="section-title">其他</h2>

      <DemoBlock title="进度与徽标">
        <div class="demo-col">
          <el-progress :percentage="38" />
          <el-progress :percentage="72" status="success" :stroke-width="10" striped striped-flow />
          <div class="demo-row" style="margin-top: 8px">
            <el-badge :value="12"><el-button>消息</el-button></el-badge>
            <el-badge value="new"><el-button>公告</el-button></el-badge>
            <el-badge is-dot><el-button circle><el-icon><Bell /></el-icon></el-button></el-badge>
          </div>
        </div>
      </DemoBlock>

      <DemoBlock title="日历 Calendar" desc="已映射暗色主题">
        <el-calendar v-model="calendarValue" />
      </DemoBlock>

      <DemoBlock title="轮播 Carousel" desc="指示器 + 切换箭头">
        <el-carousel height="140px" :interval="4000" arrow="hover" indicator-position="outside">
          <el-carousel-item v-for="i in 3" :key="i">
            <div class="carousel-cell" :data-i="i">轮播第 {{ i }} 页</div>
          </el-carousel-item>
        </el-carousel>
      </DemoBlock>

      <DemoBlock title="图片与视频" desc="正式媒体示例已集中到独立页面">
        <el-link href="#/showcase/media" type="primary">前往媒体页查看 MyImage、图片预览、视频与本地文件预览</el-link>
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
  gap: $space-4;
  align-items: center;
  flex-wrap: wrap;
}
.demo-col {
  display: flex;
  flex-direction: column;
  gap: $space-3;
  max-width: 480px;
}
.carousel-cell {
  height: 100%;
  display: flex;
  align-items: center;
  justify-content: center;
  background: var(--accent-subtle);
  color: var(--accent);
  border-radius: $radius-md;
  font-weight: 600;
}
</style>
