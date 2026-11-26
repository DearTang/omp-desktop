<script setup lang="ts">
/**
 * 项目下拉：首项「新建项目」（选文件夹作为项目根目录），其后为已有项目（当前项
 * selected 高亮）。触发元素由调用方通过默认插槽给出（会话窗口顶部行 / 新建任务卡的
 * chip 共用）。
 *
 * 分支选择不在这里：新建任务卡的分支 chip（GitBranchPicker）是唯一入口，
 * 下拉里再放一条「新会话（选分支…）」会让同一个动作出现两种入口。
 */
import { computed } from 'vue'
import { MyDropdown } from '@/components/MyUI'
import type { MyDropdownItem } from '@/components/MyUI'
import { useLocale } from '@/composables/useLocale'
import ProjectTypeBadge from './ProjectTypeBadge.vue'

/** 新建项目的哨兵 command（项目 path 以盘符或 / 开头，不会冲突） */
const CREATE_COMMAND = '__create_project__'

const props = defineProps<{
  options: Array<{ path: string; name: string; type: string }>
  currentPath: string
  placement?: 'bottom' | 'bottom-start' | 'bottom-end' | 'top' | 'top-start' | 'top-end'
}>()

const emit = defineEmits<{ select: [path: string]; create: [] }>()

const { t } = useLocale()

const menuItems = computed<MyDropdownItem[]>(() => [
  { command: CREATE_COMMAND, name: 'FolderAdd', label: t('omp.newProject') },
  ...props.options.map((project, index) => ({
    command: project.path,
    label: project.name,
    divided: index === 0,
    selected: project.path === props.currentPath,
  })),
])

function projectOf(item: MyDropdownItem) {
  const path = typeof item.command === 'string' ? item.command : ''
  return props.options.find((project) => project.path === path)
}

function onCommand(item: MyDropdownItem): void {
  if (item.command === CREATE_COMMAND) {
    emit('create')
    return
  }
  if (typeof item.command === 'string') emit('select', item.command)
}
</script>

<template>
  <!-- 项目多时列表会高过窗口（实测 10+ 项目），底部项目与「新建项目」被窗口
       裁掉。max-height 经 $attrs 透传到 ElDropdown 的内建 maxHeight，转成
       el-scrollbar 的 wrap maxHeight，由 EP 滚动条承接（全局已样式化）。 -->
  <MyDropdown
    :items="menuItems"
    :placement="props.placement ?? 'bottom-start'"
    max-height="min(60vh, 480px)"
    @command="onCommand"
  >
    <slot />
    <template #item="{ item }">
      <template v-if="projectOf(item)">
        <ProjectTypeBadge :type="projectOf(item)!.type" />
        <span class="project-option-name">{{ item.label }}</span>
      </template>
      <template v-else>{{ item.label }}</template>
    </template>
  </MyDropdown>
</template>

<style scoped lang="scss">
.project-option-name {
  max-width: 240px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
</style>
