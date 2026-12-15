<script setup lang="ts">
/**
 * 全局搜索弹窗（Ctrl+K）：MyCommandPalette 适配层。
 * 「操作 / 任务 / 历史问题」三个过滤域走 v0.15 的 scope pills（CommandItem.scope +
 * scopeOptions），命令执行体由本层持有（MyCommandPalette 只负责过滤与选中回调）。
 *
 * 历史问题跨**全部**会话（数据来自 Rust 的落盘索引，见 `prompt_index.rs`），
 * 点一条打开对应会话并定位到那条提问；会话内的历史问题面板仍是同一入口的
 * 单会话版本（`QuestionHistoryPanel`）。
 */
import { computed, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { useLocale } from '@/composables/useLocale'
import { MyCommandPalette, toast } from '@/components/MyUI'
import type { CommandItem, CommandScopeOption } from '@/components/MyUI'
import { logError } from '@/services/logger'
import { requestUsageRefresh } from '@/services/omp/usage-refresh'
import { listSessionPrompts, pickFolder } from '@/api/omp/commands'
import type { SessionPromptEntry } from '@/api/omp/types'
import { useOmpSettingsStore } from '@/stores/modules/omp-settings'
import { useOmpTerminalStore } from '@/stores/modules/omp-terminal'
import { projectNameOf, relativeTimeKey, useOmpTasksStore } from '@/stores/modules/omp-tasks'
import { setPendingJumpForTask } from '@/views/workbench/components/pending-jump'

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

/** 历史提问清单：打开面板时拉一次（Rust 侧有索引与节流，重复拉很便宜） */
const prompts = ref<SessionPromptEntry[]>([])
let promptsSeq = 0

async function loadPrompts(): Promise<void> {
  const seq = ++promptsSeq
  try {
    const entries = await listSessionPrompts()
    if (seq !== promptsSeq) return
    prompts.value = entries
  } catch (error) {
    // 失败只降级为「问题域没有内容」，不影响其它域与命令面板本身
    if (seq !== promptsSeq) return
    prompts.value = []
    const reason = error instanceof Error ? error.message : String(error ?? '')
    logError('palette', '历史提问清单加载失败', { operation: 'prompt_list_load', message: reason })
  }
}

/** 提问行的副标题：会话标题 · 项目 · 相对时间 */
function promptDescription(entry: SessionPromptEntry): string {
  const { key, n } = relativeTimeKey(entry.timestamp / 1000)
  return [entry.title, projectNameOf(entry.cwd), t(key, { n })].filter(Boolean).join(' · ')
}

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
  // 历史提问排在最后：空关键词时先给「操作 / 任务」（提问有三千条，铺开只会挤掉入口），
  // 输入关键词后过滤是全量参与的，搜得到每一条。
  ...prompts.value.map((entry, index) => ({
    id: `prompt-${index}`,
    scope: 'question',
    group: t('omp.paletteQuestions'),
    icon: 'ChatDotRound' as const,
    // 展示截到 120 字：命令面板一行放不下 240 字，全文在会话里能看到
    label: entry.text.length > 120 ? `${entry.text.slice(0, 120)}…` : entry.text,
    description: promptDescription(entry),
    // 会话标题与项目名也参与过滤：想按「某个会话里问过什么」筛也能用
    keywords: `${entry.title} ${projectNameOf(entry.cwd)}`,
    run: () => {
      // 定位意图按会话 id 暂存：--resume 会 fork 出新 id，路由 query 保不住它
      setPendingJumpForTask(entry.sessionId, { timestamp: entry.timestamp, text: entry.text })
      return router.push({
        path: '/workbench',
        query: { task: entry.sessionId, cwd: entry.cwd, t: String(Date.now()) },
      })
    },
  })),
])

const scopeOptions = computed<CommandScopeOption[]>(() => [
  { value: 'action', label: t('omp.paletteActions') },
  { value: 'task', label: t('omp.tasks') },
  { value: 'question', label: t('omp.paletteQuestions') },
])

watch(
  () => props.open,
  (open) => {
    if (open) {
      scope.value = ''
      void tasksStore.loadTasks()
      void loadPrompts()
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
    logError('palette', `命令执行失败：${item.id}`, { operation: 'command_run', message: reason })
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
