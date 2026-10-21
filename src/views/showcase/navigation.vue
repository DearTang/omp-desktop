<script setup lang="ts">
import { ref } from 'vue'
import ShowcasePage from '@/showcase/components/ShowcasePage.vue'
import DemoBlock from '@/showcase/components/DemoBlock.vue'
import { MyMenuTreeEditor } from '@/components/MyUI'
import type { MenuTreeItem } from '@/components/MyUI'
import { ArrowDown } from '@element-plus/icons-vue'

defineOptions({ name: 'ScNavigation' })

const activeTab = ref('list')

const steps = [
  { title: '提交申请', desc: '填写基本信息', icon: '' },
  { title: '审核中', desc: '管理员审核', icon: '' },
  { title: '完成', desc: '流程结束', icon: '' },
]
const stepActive = ref(1)

const menuActive = ref('1')

const editableMenus = ref<MenuTreeItem[]>([
  {
    id: 'system', title: '系统管理', path: '/system', icon: 'Setting', type: 'directory', children: [
      { id: 'users', title: '用户管理', path: '/system/users', icon: 'User', type: 'page' },
      { id: 'roles', title: '角色管理', path: '/system/roles', icon: 'Lock', type: 'page' },
    ],
  },
  {
    id: 'monitor', title: '监控中心', path: '/monitor', icon: 'Odometer', type: 'directory', children: [
      { id: 'security', title: '安全监控看板', path: '/showcase/pattern-security', icon: 'Warning', type: 'page' },
      { id: 'charts', title: '图表中心', path: '/showcase/charts', icon: 'TrendCharts', type: 'page' },
    ],
  },
  { id: 'docs', title: '组件文档', path: '/showcase/foundations', icon: 'Document', type: 'page' },
])
</script>

<template>
  <ShowcasePage title="导航组件" desc="导航菜单 / 下拉菜单 / 标签页 / 面包屑 / 步骤条。">
    <div class="panel showcase-section">
      <h2 class="section-title">菜单与下拉</h2>

      <DemoBlock title="水平菜单" desc="el-menu 水平模式（侧边栏的垂直菜单见 AppShell）">
        <el-menu :default-active="menuActive" mode="horizontal" class="demo-menu" @select="(k: string) => (menuActive = k)">
          <el-menu-item index="1">首页</el-menu-item>
          <el-menu-item index="2">选股推荐</el-menu-item>
          <el-sub-menu index="3">
            <template #title>策略分析</template>
            <el-menu-item index="3-1">策略胜率</el-menu-item>
            <el-menu-item index="3-2">条件回测</el-menu-item>
          </el-sub-menu>
          <el-menu-item index="4" disabled>未开放</el-menu-item>
        </el-menu>
      </DemoBlock>

      <DemoBlock title="下拉菜单" desc="el-dropdown：hover / click 触发，支持分隔与禁用">
        <div class="demo-row">
          <el-dropdown>
            <el-button>Hover 触发<el-icon><ArrowDown /></el-icon></el-button>
            <template #dropdown>
              <el-dropdown-menu>
                <el-dropdown-item>操作一</el-dropdown-item>
                <el-dropdown-item>操作二</el-dropdown-item>
                <el-dropdown-item divided disabled>禁用项</el-dropdown-item>
              </el-dropdown-menu>
            </template>
          </el-dropdown>
          <el-dropdown trigger="click">
            <el-button type="primary">Click 触发</el-button>
            <template #dropdown>
              <el-dropdown-menu>
                <el-dropdown-item>刷新</el-dropdown-item>
                <el-dropdown-item divided>退出</el-dropdown-item>
              </el-dropdown-menu>
            </template>
          </el-dropdown>
        </div>
      </DemoBlock>
    </div>

    <div class="panel showcase-section">
      <h2 class="section-title">菜单树管理</h2>
      <DemoBlock
        title="树 + 搜索 + 指针拖拽（v0.12 重做）"
        desc="节点上/下边缘的横线＝同级排序，目录中部的虚线框＝移入该目录（页面只能同级排序）；拖到列表空白处＝放到顶层末尾；拖拽浮签实时显示目标操作。开启手风琴聚焦后初始仅展示第一层，悬停目录自动展开并收起其它目录，适合深层菜单精确排序。"
      >
        <MyMenuTreeEditor v-model="editableMenus" auto-expand :auto-expand-delay="500" />
      </DemoBlock>
    </div>

    <div class="panel showcase-section">
      <h2 class="section-title">标签与步骤</h2>

      <DemoBlock title="选项卡 Tabs" desc="el-tabs：卡片风格；应用级多标签页见顶部 TabsBar">
        <el-tabs v-model="activeTab" type="card">
          <el-tab-pane label="列表" name="list">列表内容</el-tab-pane>
          <el-tab-pane label="图表" name="chart">图表内容</el-tab-pane>
          <el-tab-pane label="配置" name="config">配置内容</el-tab-pane>
        </el-tabs>
      </DemoBlock>

      <DemoBlock title="步骤条 Steps" desc="el-steps：横向流程；stepActive 可交互">
        <el-steps :active="stepActive" finish-status="success" align-center>
          <el-step v-for="s in steps" :key="s.title" :title="s.title" :description="s.desc" />
        </el-steps>
        <div class="demo-row" style="margin-top: 16px; justify-content: center">
          <el-button size="small" :disabled="stepActive === 0" @click="stepActive--">上一步</el-button>
          <el-button size="small" type="primary" :disabled="stepActive === 2" @click="stepActive++">下一步</el-button>
        </div>
      </DemoBlock>

      <DemoBlock title="面包屑" desc="el-breadcrumb：配合路由 meta 使用（顶栏已内置）">
        <el-breadcrumb separator="/">
          <el-breadcrumb-item>首页</el-breadcrumb-item>
          <el-breadcrumb-item>系统管理</el-breadcrumb-item>
          <el-breadcrumb-item>用户管理</el-breadcrumb-item>
        </el-breadcrumb>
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
.demo-menu {
  border-bottom: 1px solid var(--border-base);
}
.demo-row {
  display: flex;
  gap: $space-3;
  align-items: center;
  flex-wrap: wrap;
}
</style>
