<script setup lang="ts">
/**
 * 项目下拉：首项「新建项目」（选文件夹作为项目根目录），首组末尾「新会话（选分支…）」，
 * 其后为已有项目（当前项 selected 高亮）。
 * 触发元素由调用方通过默认插槽给出（会话窗口顶部行 / 新建任务卡的 chip 共用）。
 *
 * 选分支入口挂在这里是因为顶栏原来的「+」下拉已删（新建任务与侧栏同名入口重复），
 * 而分支会话必须留一个入口。
 */
import { computed } from 'vue'
import { MyDropdown } from '@/components/MyUI'
import type { MyDropdownItem } from '@/components/MyUI'
import { useLocale } from '@/composables/useLocale'
import ProjectTypeBadge from './ProjectTypeBadge.vue'

/** 新建项目的哨兵 command（项目 path 以盘符或 / 开头，不会冲突） */
const CREATE_COMMAND = '__create_project__'
/** 「新会话（选分支…）」的哨兵 command（同上，不会与项目路径冲突） */
const BRANCH_COMMAND = '__branch_session__'

const props = defineProps<{
  options: Array<{ path: string; name: string; type: string }>
  currentPath: string
  placement?: 'bottom' | 'bottom-start' | 'bottom-end' | 'top' | 'top-start' | 'top-end'
}>()

const emit = defineEmits<{ select: [path: string]; create: []; branch: [] }>()

const { t } = useLocale()

const menuItems = computed<MyDropdownItem[]>(() => [
  { command: CREATE_COMMAND, name: 'FolderAdd', label: t('omp.newProject') },
  { command: BRANCH_COMMAND, name: 'Share', label: t('omp.newSessionBranchMenu') },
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
  if (item.command === BRANCH_COMMAND) {
    emit('branch')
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
