<script setup lang="ts">
/**
 * 项目下拉：顶部两个动作「新建项目」（选本机文件夹）「新建远程项目」（弹窗登记），
 * 其后按「本机项目」「远程项目」分组列出已有项目（当前项 selected 高亮）。
 * 触发元素由调用方通过默认插槽给出（会话窗口顶部行 / 新建任务卡共用）。
 *
 * 分支选择不在这里：新建任务卡的分支 chip（GitBranchPicker）是唯一入口，
 * 下拉里再放一条「新会话（选分支…）」会让同一个动作出现两种入口。
 *
 * 远程项不显示业务类型徽标：远程项目不选业务类型（远程会话不读本机提示词），
 * 用应用类型图标区分 omp 与 Hermes。
 */
import { computed } from 'vue'
import { MyDropdown, MyIcon } from '@/components/MyUI'
import type { MyDropdownItem } from '@/components/MyUI'
import { useLocale } from '@/composables/useLocale'
import { brandIconOf, brandNameOf } from '@/icons/brand'
import type { ProjectOption } from './workbench-types'
import ProjectTypeBadge from './ProjectTypeBadge.vue'

/** 动作与分组标题的哨兵 command（项目 path 不会以双下划线开头） */
const CREATE_COMMAND = '__create_project__'
const CREATE_REMOTE_COMMAND = '__create_remote_project__'
const LOCAL_GROUP_COMMAND = '__group_local__'
const REMOTE_GROUP_COMMAND = '__group_remote__'

const props = defineProps<{
  options: ProjectOption[]
  currentPath: string
  /** 是否提供「新建远程项目」：只有桌面端与浏览器预览能管理远程主机 */
  canCreateRemote?: boolean
  placement?: 'bottom' | 'bottom-start' | 'bottom-end' | 'top' | 'top-start' | 'top-end'
}>()

const emit = defineEmits<{ select: [path: string]; create: []; createRemote: [] }>()

const { t } = useLocale()

/** 分组标题（纯展示行，不可点）+ 组内项目项；空组整组不出现 */
function groupItems(command: string, label: string, projects: ProjectOption[], remote = false): MyDropdownItem[] {
  if (!projects.length) return []
  const prefix = remote ? t('omp.remoteDev.labelPrefix') : ''
  return [
    { command, label, disabled: true, divided: true },
    ...projects.map((project) => ({
      command: project.path,
      label: `${prefix}${project.name}`,
      selected: project.path === props.currentPath,
    })),
  ]
}

const menuItems = computed<MyDropdownItem[]>(() => [
  { command: CREATE_COMMAND, name: 'FolderAdd', label: t('omp.newProject') },
  ...(props.canCreateRemote ? [{ command: CREATE_REMOTE_COMMAND, name: 'Monitor', label: t('omp.remoteDev.newProject') }] : []),
  ...groupItems(LOCAL_GROUP_COMMAND, t('omp.remoteDev.groupLocal'), props.options.filter((project) => !project.remote)),
  ...groupItems(REMOTE_GROUP_COMMAND, t('omp.remoteDev.groupRemote'), props.options.filter((project) => project.remote), true),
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
  if (item.command === CREATE_REMOTE_COMMAND) {
    emit('createRemote')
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
      <template v-if="projectOf(item)?.remote">
        <MyIcon :name="brandIconOf(projectOf(item)!.remote!.backend)" class="project-option-brand" :label="t('omp.remoteDev.iconLabel', { backend: brandNameOf(projectOf(item)!.remote!.backend) })" />
        <span class="project-option-name">{{ item.label }}</span>
        <span class="project-option-detail" :title="`${projectOf(item)!.remote!.hostName} · ${projectOf(item)!.remote!.detail}`">{{ projectOf(item)!.remote!.hostName }} · {{ projectOf(item)!.remote!.detail }}</span>
      </template>
      <template v-else-if="projectOf(item)">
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

.project-option-brand {
  flex-shrink: 0;
}

/* 主机 · 目录：次要信息，窄了先截它 */
.project-option-detail {
  max-width: 220px;
  margin-left: auto;
  padding-left: $space-4;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--text-secondary);
  font-size: var(--font-size-metadata);
}
</style>
