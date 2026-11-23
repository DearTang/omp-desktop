<script setup lang="ts">
/**
 * 全局搜索弹窗（Ctrl+K）：MyCommandPalette 适配层。
 * 「操作 / 任务」两个过滤域走 v0.15 的 scope pills（CommandItem.scope + scopeOptions），
 * 命令执行体由本层持有（MyCommandPalette 只负责过滤与选中回调）。
 */
import { computed, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { useLocale } from '@/composables/useLocale'
import { MyCommandPalette, toast } from '@/components/MyUI'
import type { CommandItem, CommandScopeOption } from '@/components/MyUI'
import { logError } from '@/services/logger'
import { requestUsageRefresh } from '@/services/omp/usage-refresh'
import { pickFolder } from '@/api/omp/commands'
import { useOmpSettingsStore } from '@/stores/modules/omp-settings'
import { useOmpTerminalStore } from '@/stores/modules/omp-terminal'
import { projectNameOf, useOmpTasksStore } from '@/stores/modules/omp-tasks'

const props = defineProps<{ open: boolean }>()
const emit = defineEmits<{ 'update:open': [value: boolean] }>()

const router = useRouter()
const route = useRoute()
const { t } = useLocale()
const settings = useOmpSettingsStore()
const tasksStore = useOmpTasksStore()
const terminalStore = useOmpTerminalStore()

const scope = ref('')

/** 命令行：MyCommandPalette 只消费 CommandItem 字段，run 留在本层分发 */
type PaletteCommand = CommandItem & { run: () => void }

const commands = computed<PaletteCommand[]>(() => [
  {
    id: 'act-new',
    scope: 'action',
    group: t('omp.paletteActions'),
    icon: 'Plus',
    label: t('omp.newTask'),
    keywords: 'Ctrl+N',
    run: () => router.push({ path: '/workbench', query: { task: 'new', t: String(Date.now()) } }),
  },
  {
    id: 'act-open-workspace',
    scope: 'action',
    group: t('omp.paletteActions'),
    icon: 'FolderOpened',
    label: t('omp.pickWorkspace'),
    run: async () => {
      const picked = await pickFolder(t('omp.pickWorkspace'))
      if (picked) settings.setActiveWorkspace(picked)
    },
  },
  {
    id: 'act-agents',
    scope: 'action',
    group: t('omp.paletteActions'),
    icon: 'Ai',
    label: t('omp.agentAdmin'),
    run: () => router.push({ path: '/settings', query: { section: 'agents' } }),
  },
  {
    id: 'act-models',
    scope: 'action',
    group: t('omp.paletteActions'),
    icon: 'Cpu',
    label: t('omp.settingsModel'),
    run: () => router.push({ path: '/settings', query: { section: 'model' } }),
  },
  {
    id: 'act-usage',
    scope: 'action',
    group: t('omp.paletteActions'),
    icon: 'DataLine',
    label: t('omp.usageTitle'),
    run: () => {
      requestUsageRefresh()
      void router.push({ path: '/settings', query: { section: 'usage' } })
    },
  },
  {
    id: 'act-terminal',
    scope: 'action',
    group: t('omp.paletteActions'),
    icon: 'Terminal',
    label: t('omp.terminal'),
    // 终端页已移除：回工作台并展开底部终端面板（已展开则不重复开会话，
    // 打开时当前归属名下没有终端才新建一个）。归属键与 workbench/index.vue
    // 的 terminalOwnerKey 同口径：会话态取路由 task 参数，欢迎态用当前工作区。
    run: () => {
      void router.push('/workbench')
      const taskId = String(route.query.task ?? '')
      const ownerKey = taskId && taskId !== 'new' ? taskId : `welcome:${settings.activeWorkspace}`
      if (!terminalStore.open) terminalStore.toggle(ownerKey, settings.activeWorkspace)
    },
  },
  {
    id: 'act-settings',
    scope: 'action',
    group: t('omp.paletteActions'),
    icon: 'Setting',
    label: t('menu.settings'),
    run: () => router.push('/settings'),
  },
  ...tasksStore.groupedTasks.flatMap((group) =>
    group.tasks.map((task) => ({
      id: `task-${task.id}`,
      scope: 'task',
      group: t('omp.tasks'),
      icon: 'Document' as const,
      label: task.title,
      keywords: projectNameOf(task.cwd),
      run: () => router.push({ path: '/workbench', query: { task: task.id, cwd: task.cwd, t: String(Date.now()) } }),
    })),
  ),
])

const scopeOptions = computed<CommandScopeOption[]>(() => [
  { value: 'action', label: t('omp.paletteActions') },
  { value: 'task', label: t('omp.tasks') },
])

watch(
  () => props.open,
  (open) => {
    if (open) {
      scope.value = ''
      void tasksStore.loadTasks()
    }
  },
)

function onSelect(item: CommandItem) {
  const command = commands.value.find((entry) => entry.id === item.id)
  if (!command) return
  // 命令的 run() 多数是异步的：直接丢弃返回值会让失败变成未处理拒绝，
  // 用户只看到「点了没反应」，连日志都没有
  void Promise.resolve(command.run()).catch((error) => {
    const reason = error instanceof Error ? error.message : String(error ?? '')
    logError('palette', `命令执行失败：${item.id}`, { message: reason })
    toast(t('common.actionFailed', { reason }), { type: 'error' })
  })
}
</script>

<template>
  <MyCommandPalette
    :model-value="props.open"
    :items="commands"
    :placeholder="t('omp.palettePlaceholder')"
    :scope-options="scopeOptions"
    :scope="scope"
    :max-visible="50"
    :hotkey="false"
    @update:model-value="emit('update:open', $event)"
    @update:scope="scope = $event"
    @select="onSelect"
  />
</template>
