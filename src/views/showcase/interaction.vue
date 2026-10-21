<script setup lang="ts">
import { ref } from 'vue'
import ShowcasePage from '@/showcase/components/ShowcasePage.vue'
import DemoBlock from '@/showcase/components/DemoBlock.vue'
import { MyButton, MyDropdown } from '@/components/MyUI'
import type { MyDropdownItem } from '@/components/MyUI'

defineOptions({ name: 'ScInteraction' })

// 无限加载（对应 layui flow）
const flowList = ref<number[]>(Array.from({ length: 12 }, (_, i) => i + 1))
const flowLoading = ref(false)
function loadMore() {
  if (flowLoading.value) return
  flowLoading.value = true
  setTimeout(() => {
    const start = flowList.value.length
    flowList.value.push(...Array.from({ length: 6 }, (_, i) => start + i + 1))
    flowLoading.value = false
  }, 800)
}

// MyDropdown：声明式菜单（command/label/icon/divided/disabled/danger/selected）
const actionLog = ref<string[]>([])
const projectItems: MyDropdownItem[] = [
  { command: 'open', label: '打开项目', name: 'FolderOpened' },
  { command: 'rename', label: '重命名', name: 'EditPen' },
  { command: 'pin', label: '固定到侧栏', selected: true },
  { command: 'export', label: '导出配置', disabled: true },
  { command: 'delete', label: '删除项目', danger: true, divided: true },
]
const viewItems: MyDropdownItem[] = [
  { command: 'list', label: '列表视图', selected: true },
  { command: 'grid', label: '网格视图' },
  { command: 'kanban', label: '看板视图' },
]
function onCommand(item: MyDropdownItem) {
  actionLog.value.push(String(item.command))
}
</script>

<template>
  <ShowcasePage title="交互组件" desc="气泡 / 提示 / 固定条（对应 layui Fixbar）/ 无限加载（对应 layui Flow）。">
    <div class="panel showcase-section">
      <h2 class="section-title">气泡与提示</h2>

      <DemoBlock title="Tooltip / Popover" desc="四种方向；浮层均为毛玻璃主题">
        <div class="demo-row">
          <el-tooltip content="顶部提示" placement="top"><el-button>Top</el-button></el-tooltip>
          <el-tooltip content="底部提示" placement="bottom"><el-button>Bottom</el-button></el-tooltip>
          <el-tooltip content="左侧提示" placement="left"><el-button>Left</el-button></el-tooltip>
          <el-popover placement="right" :width="240" title="气泡卡片" content="可以放更多说明内容，甚至是表单控件。">
            <template #reference><el-button type="primary">Popover</el-button></template>
          </el-popover>
        </div>
      </DemoBlock>

      <DemoBlock
        title="下拉菜单 MyDropdown"
        desc="声明式 items（command/label/icon/divided/disabled/danger/selected）；trigger 支持 click/hover/contextmenu，expose close() 供同屏互斥管理，#item 插槽可嵌自定义徽标"
      >
        <div class="demo-row">
          <MyDropdown :items="projectItems" @command="onCommand">
            <MyButton>项目操作</MyButton>
          </MyDropdown>
          <MyDropdown :items="viewItems" trigger="contextmenu" placement="right-start" @command="onCommand">
            <div class="ctx-zone">右键此区域</div>
          </MyDropdown>
        </div>
        <p v-if="actionLog.length" class="demo-tip">最近触发：{{ actionLog.slice(-3).join('、') }}</p>
      </DemoBlock>
    </div>

    <div class="panel showcase-section">
      <h2 class="section-title">固定条与加载</h2>

      <DemoBlock title="固定条（BackTop）" desc="对应 layui Fixbar：滚动页面后右下角出现回顶部按钮">
        <el-backtop :right="32" :bottom="32" />
        <p class="demo-tip">向下滚动本页，右下角会出现回顶部按钮。</p>
      </DemoBlock>

      <DemoBlock title="无限加载（v-infinite-scroll）" desc="对应 layui Flow：滚动到底自动追加">
        <div v-infinite-scroll="loadMore" :infinite-scroll-distance="20" class="flow-list">
          <div v-for="i in flowList" :key="i" class="flow-item">列表项 {{ i }}</div>
        </div>
        <p v-if="flowLoading" class="demo-tip" v-loading="true" style="height: 32px" />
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
  flex-wrap: wrap;
  align-items: center;
}
.demo-tip {
  font-size: $fs-xs;
  color: var(--text-tertiary);
  margin: $space-2 0 0;
}
.ctx-zone {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 120px;
  height: 36px;
  padding: 0 $space-3;
  border: 1px dashed var(--border-base);
  border-radius: $radius-md;
  color: var(--text-tertiary);
  font-size: $fs-sm;
  user-select: none;
}
.flow-list {
  height: 240px;
  overflow: auto;
  border: 1px solid var(--border-base);
  border-radius: $radius-md;
  padding: $space-2;
}
.flow-item {
  padding: $space-2 $space-3;
  border-bottom: 1px solid var(--border-subtle);
  color: var(--text-secondary);
  font-size: $fs-sm;
  &:last-child { border-bottom: none; }
}
</style>
