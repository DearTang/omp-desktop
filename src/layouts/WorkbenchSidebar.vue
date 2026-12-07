<script setup lang="ts">
/**
 * ZCode 式侧栏：顶部操作（新建任务/搜索/流程库/定时任务 + 回收站/设置）+ 按项目分组的任务列表。
 * 项目（分组头）：类型徽标 + 右键菜单（修改项目/提示词/统计/同步/置顶/标注/归档）；分组头下一排项目标签（编辑入口在「修改项目」弹窗内）；
 * 会话：右键菜单（归档会话/修改会话名称）；
 * 归档项进回收站（保留时长与开关见 设置 → 基础），回收站关闭时归档 = 彻底删除。
 *
 * 排序：按项目（可按住手柄拖动项目，顺序持久化）/ 按时间（打平所有会话，最近执行在前）/
 * 按标签（标签做顶层、项目做第二层，两层各可拖动排序，顺序按标签独立持久化）。
 * 三种视图只是归并方式不同：项目这一层的可操作项（右键菜单 / 三档状态计数 /
 * 标签编辑 / 新建会话）与会话行的能力在项目视图与标签视图完全一致；
 * 「显示更多」的展开态是视图内临时状态（切视图即收起回预览条数），
 * 且运行中的会话永不进「显示更多」——徽标数字与可见行永远对得上。
 */
import { computed, defineAsyncComponent, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { storeToRefs } from 'pinia'
import { useLocale } from '@/composables/useLocale'
import {
  MyButton,
  MyCheckbox,
  MyDialog,
  MyDraggableList,
  MyDropdown,
  MyIcon,
  MyInput,
  MyPopover,
  MyResultState,
  MySegmented,
  MyTag,
  MyTooltip,
  confirmDialog,
  promptDialog,
  toast,
} from '@/components/MyUI'
import type { MyDropdownItem } from '@/components/MyUI'
import { useOmpSettingsStore } from '@/stores/modules/omp-settings'
import { useGlobalStore } from '@/stores/modules/global'
import { projectScopeOf } from '@/stores/modules/omp-prompts'
import { relativeTimeKey, useOmpTasksStore } from '@/stores/modules/omp-tasks'
import { useOmpProjectsStore, type SidebarViewMode } from '@/stores/modules/omp-projects'
import {
  allSessions,
  displayRunState,
  idleLiveSessions,
  isSessionKeepAlive,
  isTaskAlive,
  getTaskSession,
  isTaskAwaitingInput,
  isTaskBusy,
  killSessionByTabId,
  killTaskSession,
  planViewedVersion,
  setSessionKeepAlive,
  visibleRunState,
  remoteIdentityOfTask,
  type TaskRunState,
} from '@/services/omp/session-registry'
import { getRunRecord, INTERRUPTED_REASON, pruneExpired, reconcileOnStart, reconcileUnfinishedSessions } from '@/services/omp/session-run-log'
import { adoptNewProjects, buildTagGroups, flattenByTime, mergeProjectOrder, mergeRegisteredProjects, orderProjects, UNTAGGED_KEY } from '@/services/omp/sidebar-order'
import { isLabelColor, labelColorVar, type LabelColor } from '@/services/omp/sidebar-labels'
import { nextCopyName } from '@/services/omp/session-copy-names'
import { pushOne, resolveProjectIdentity } from '@/services/omp/session-sync'
import { isTauriRuntime , canInvokeCommands } from '@/api/omp/bridge'
// 侧栏收起键用 myui 的 PanelLeftClose（v1.48.10 补入白名单的 lucide 原生名）：
// EP 的 Fold 语义是「折叠面板」，lucide 同名字形是上下双折角，与「侧栏收起」对不上。
import { requestUsageRefresh } from '@/services/omp/usage-refresh'
import { workflowCenterOpen } from '@/services/omp/workflow-center'
import { scheduleManagerOpen } from '@/services/omp/schedule-manager'
import { flowLibraryOpenRequest } from '@/services/omp/flow-library-request'
import { copySession, openInApp, pickFolder } from '@/api/omp/commands'
import { forgetWorkspaceAliasSource, rekeyWorkspacePath } from '@/services/omp/workspace-aliases'
import { isWorktreeWorkspace } from '@/services/omp/worktree-owners'
import { isRemoteProjectKey, parseRemoteProjectKey, type RemoteBackend } from '@/services/omp/remote-projects'
import { brandIconOf, brandNameOf } from '@/icons/brand'
import { rekeyProjectMemories } from '@/services/omp/session-memories'
import { logInfo } from '@/services/logger'
import { useBusinessTypeLabel } from '@/composables/useBusinessTypeLabel'
import { useAppPerf } from '@/composables/useAppPerf'
import { FILE_TREE_OPEN_EVENT, listProjectDir } from '@/services/omp/file-tree'
import { formatFileSize } from '@/utils/format'
import AppPerfPanel from './components/AppPerfPanel.vue'
import SidebarLabelSubmenu from './components/SidebarLabelSubmenu.vue'
import { useOmpPromptsStore } from '@/stores/modules/omp-prompts'
import { useOmpFlowLibraryStore } from '@/stores/modules/omp-flow-library'
import { appUpdateAvailable, appUpdateTag } from '@/services/omp/app-update-flag'
import { remoteEnabled } from '@/services/omp/remote-flag'
import ProjectTypeBadge from '@/views/workbench/components/ProjectTypeBadge.vue'
import TodayUsageWidget from '@/views/workbench/components/TodayUsageWidget.vue'
import ExpertTeamPicker from '@/views/workbench/components/ExpertTeamPicker.vue'
import RecycleBinDialog from '@/views/workbench/components/RecycleBinDialog.vue'
import SidebarSessionRow from './components/SidebarSessionRow.vue'

// 「关于」（含检查更新 / 更新历史）与「反馈」都按需加载：
// 入口 chunk 只留触发按钮，弹窗本体（及 CHANGELOG?raw）进异步 chunk
const AboutDialog = defineAsyncComponent(() => import('@/views/workbench/components/AboutDialog.vue'))
const AppFeedbackDialog = defineAsyncComponent(() => import('@/components/AppFeedbackDialog/index.vue'))
// 远程访问弹窗同理：页脚常驻的只有一个手机图标 + 一个着色用的布尔值
const RemoteAccessDialog = defineAsyncComponent(() => import('@/components/RemoteAccessDialog/index.vue'))
// 定时任务管理同理：侧栏入口只有一个按钮，弹窗（含 cron 辅助与模型目录）按需加载
const ScheduleManagerDialog = defineAsyncComponent(() => import('@/views/workbench/components/ScheduleManagerDialog.vue'))
const FlowLibraryDialog = defineAsyncComponent(() => import('@/views/workbench/components/FlowLibraryDialog.vue'))
const SessionStatsDialog = defineAsyncComponent(() => import('@/views/workbench/components/SessionStatsDialog.vue'))
const SessionSyncDialog = defineAsyncComponent(() => import('@/views/workbench/components/SessionSyncDialog.vue'))
const WorktreeListDialog = defineAsyncComponent(() => import('@/views/workbench/components/WorktreeListDialog.vue'))

const route = useRoute()
const router = useRouter()
const { t, locale } = useLocale()
const settings = useOmpSettingsStore()
const globalStore = useGlobalStore()
const tasksStore = useOmpTasksStore()
const projectsStore = useOmpProjectsStore()

const { groupedTasks } = storeToRefs(tasksStore)

// 「只显示桌面端开启的会话」切换后立即重扫：来源过滤发生在 setTasks 入库时，
// 不重扫最长要等 60s 定时器；关掉开关也不会让被隐藏的会话回来。
watch(
  () => projectsStore.onlyDesktopSessions,
  () => void tasksStore.loadTasks(true),
)

const activeTaskId = computed(() => String(route.query.task ?? ''))

/** 快捷键说明（顶排帮助按钮的弹层）：会话级与全局键混列——它们都属于这个应用 */
const shortcutRows = computed(() => [
  { keys: 'Enter', label: t('omp.shortcutSend') },
  { keys: 'Shift + Enter', label: t('omp.shortcutNewline') },
  { keys: 'Ctrl + Enter', label: t('omp.shortcutInterrupt') },
  { keys: 'Ctrl + V', label: t('omp.shortcutPasteImage') },
  { keys: '/', label: t('omp.shortcutSlash') },
  { keys: '@', label: t('omp.shortcutAtMention') },
  { keys: 'Ctrl + K', label: t('omp.shortcutSearch') },
  { keys: 'Ctrl + N', label: t('omp.shortcutNewTask') },
])

/**
 * 刷新要重新扫描会话列表：桌面走 Rust、远程 Web 走命令桥、`pnpm dev` 走 mock，
 * 三者都有去处；只有「生产构建且没装命令桥」的 Web 产物点了才会报错。
 * `canInvokeCommands()` 只覆盖前两者，浏览器预览的 mock 由 DEV 常量单独判。
 */
const canRefreshSessions = computed(() => canInvokeCommands() || import.meta.env.DEV)
/** 侧栏「今日用量」模块与页脚开关的去处：与 canRefreshSessions 同口径（桌面真命令 / 远程命令桥 / 预览 mock） */
const canShowUsageWidget = computed(() => canInvokeCommands() || import.meta.env.DEV)
// 测试包带 -test 后缀（__APP_FLAVOR__）：两个应用界面相同，光靠 v1.30.0 分不出谁是谁
const appVersion = __APP_FLAVOR__ ? `${__APP_VERSION__}-${__APP_FLAVOR__}` : __APP_VERSION__

const recycleVisible = ref(false)
const aboutOpen = ref(false)
const feedbackOpen = ref(false)
/** 远程访问配置弹窗（页脚手机图标入口） */
const remoteAccessOpen = ref(false)
/** 定时任务管理弹窗（流程库入口下方） */
const schedulesOpen = ref(false)
/** 流程库弹窗：可复用任务的统一入口 */
const flowLibraryOpen = ref(false)
/** 项目右键 → 会话统计弹窗（当前打开的项目路径） */
const statsDialog = ref<{ open: boolean; path: string }>({ open: false, path: '' })
/** 项目右键「查看 worktree 列表」：与统计弹窗同形状（open + 路径） */
const worktreesDialog = ref<{ open: boolean; path: string }>({ open: false, path: '' })
/** 会话同步弹窗：workspace 带上右键的项目，弹窗打开时预选它 */
const sessionSyncOpen = ref(false)
const sessionSyncTarget = ref('')
/** 远程分组的应用类型：优先项目登记；没登记的旧会话组看组里有没有 Hermes 会话 */
function remoteBackendOf(cwd: string, tasks: Array<{ backend?: string }>): RemoteBackend | undefined {
  if (!isRemoteProjectKey(cwd)) return undefined
  return projectsStore.remoteProjectOf(cwd)?.backend ?? (tasks.some((task) => task.backend === 'hermes') ? 'hermes' : 'omp')
}

/** 远程项目在侧栏统一带「（远程）」前缀：应用类型图标之外再给一层文字区分。 */
function projectGroupLabelOf(cwd: string): string {
  const name = projectsStore.projectNameOf(cwd)
  return isRemoteProjectKey(cwd) ? `${t('omp.remoteDev.labelPrefix')}${name}` : name
}

/** 归档过滤 + 名称覆盖后的可见分组；组内置顶优先（对齐 ZCode 任务列表） */
const visibleGroups = computed(() => {
  const groups = mergeRegisteredProjects(
    groupedTasks.value
      .filter((group) => !projectsStore.isProjectArchived(group.cwd))
      .map((group) => {
        const tasks = group.tasks
          .filter((task) => !projectsStore.isSessionArchived(task.id))
          .map((task) => ({ ...task, title: projectsStore.sessionTitleOf(task.id, task.title) }))
          .sort((a, b) => {
            const rank = (id: string) => (projectsStore.isSessionPinned(id) ? 0 : 1)
            return rank(a.id) - rank(b.id)
          })
        return {
          cwd: group.cwd,
          project: projectGroupLabelOf(group.cwd),
          type: projectsStore.projectTypeOf(group.cwd),
          tags: projectsStore.projectTagsOf(group.cwd),
          tasks,
          /** 磁盘上还有会话、只是全部进了回收站：项目保留显示（归不归档项目由用户决定） */
          allArchived: tasks.length === 0 && group.tasks.length > 0,
          /** 已登记但从未产生过会话的新项目：正文提示「还没有会话」而不是「全部已归档」 */
          fresh: false,
          remote: remoteBackendOf(group.cwd, tasks),
        }
      })
      // 项目不因「会话全部归档」从侧栏消失——那是隐性的项目归档，越过了用户的决定；
      // 只有显式归档项目（上面的 isProjectArchived）或会话文件全部消失后才不出现
      .filter((group) => group.tasks.length > 0 || group.allArchived),
    // 工作树目录不是项目：会话已经归到源项目，历史遗留的登记项也不再补成分组
    Object.keys(projectsStore.projects).filter((path) => !isWorktreeWorkspace(path)),
    (cwd) => projectsStore.isProjectArchived(cwd),
    (cwd) => ({
      cwd,
      project: projectGroupLabelOf(cwd),
      type: projectsStore.projectTypeOf(cwd),
      tags: projectsStore.projectTagsOf(cwd),
      tasks: [],
      allArchived: false,
      fresh: true,
      remote: remoteBackendOf(cwd, []),
    }),
  )
  // 项目顺序 = 用户拖出来的顺序；新出现的项目（顺序表里没有）置顶，见 orderProjects。
  // 置顶项目再分一段排在最前：段内仍按 projectOrder 排（不是按置顶的先后），
  // 用户拖出来的相对顺序不会被「谁先置顶」打乱。
  return [
    ...orderProjects(
      groups.filter((group) => projectsStore.isProjectPinned(group.cwd)),
      projectsStore.projectOrder,
      'first',
    ),
    ...orderProjects(
      groups.filter((group) => !projectsStore.isProjectPinned(group.cwd)),
      projectsStore.projectOrder,
      'first',
    ),
  ]
})

/**
 * 项目顺序快照维护：新出现的项目补到表头，置顶只发生一次，之后位置固定。
 *
 * 顺序表原先只在拖动时整体写入，之后新增的项目每次渲染都从 unlisted 分支插到
 * 顶部、段内顺序还随会话 mtime 变——用户看到的就是「顺序自己会变」。
 * 等首次扫描完成（loadedAt）再补：扫描前的列表只有已登记的占位分组，
 * 此时固化会把「登记顺序」当成用户排的顺序。
 */
watch(
  () => (tasksStore.loadedAt ? visibleGroups.value.map((group) => group.cwd) : null),
  (cwds) => {
    if (!cwds) return
    const next = adoptNewProjects(projectsStore.projectOrder, cwds)
    if (next) projectsStore.setProjectOrder(next)
  },
  { immediate: true },
)

/** 项目头三档计数的固定展示顺序：绿（运行中）→ 黄（运行完成）→ 红（失败） */
const PROJECT_STATE_ORDER = ['running', 'done', 'failed'] as const
type ProjectStateKey = (typeof PROJECT_STATE_ORDER)[number]

/** 档位 → i18n 键（徽标的 title / aria-label） */
const PROJECT_STATE_LABEL_KEY: Record<ProjectStateKey, string> = {
  running: 'omp.projectRunningCount',
  done: 'omp.projectDoneCount',
  failed: 'omp.projectFailedCount',
}

interface ProjectStateCounts {
  running: number
  done: number
  failed: number
}

const EMPTY_STATE_COUNTS: ProjectStateCounts = { running: 0, done: 0, failed: 0 }

/**
 * 各项目下按会话状态分档的会话数：项目头右侧三档徽标的数据源。
 *
 * 只统计**进程存活**的会话（isTaskAlive）：这个读数回答的是「该项目现在有几条
 * 会话在跑、各跑成什么样」，进程已退出的历史会话不在此列（它们的记录在行内）。
 * 状态取 visibleRunState——与行内状态点同源，所以三档数字与行里的点数
 * 永远对得上；stopped（存活但还没跑过回合）不进任何一档。
 *
 * 按项目缓存成 Map 而不是模板里现算：徽标挂在每个分组头上，模板一次渲染要
 * 对每组遍历全部会话；一个项目几十条会话时，每次重渲染都重扫一遍纯属浪费。
 * Map 按 cwd 索引，模板只做一次查找。
 */
const stateCountByProject = computed(() => {
  const counts = new Map<string, ProjectStateCounts>()
  for (const group of visibleGroups.value) {
    const entry: ProjectStateCounts = { running: 0, done: 0, failed: 0 }
    for (const task of group.tasks) {
      if (!isTaskAlive(task.id)) continue
      const state = visibleRunState(task.id)
      if (state === 'running' || state === 'done' || state === 'failed') entry[state] += 1
    }
    counts.set(group.cwd, entry)
  }
  return counts
})

/** 折叠分组的预览条数：两种视图共用（分组视图按组、时间视图按整体） */
const GROUP_PREVIEW = 6

/**
 * 应用标识（public/favicon.svg，index.html 的站点图标同一份）。
 * 刻意用 :src 动态绑定而不是 src="..."：静态属性会被 Vite 的资源插件接管去解析
 * 本地文件，而 public 目录的绝对路径在 vitest（无 public 服务）下解析会直接抛错，
 * 整个侧栏测试文件起不来。动态绑定不走那条转换，dev / 产物 / 测试三处都稳。
 */
const appMarkUrl = '/favicon.svg'

/** 时间视图：打平所有会话，最近执行在前（标题后带项目名作归属提示） */
const timeEntries = computed(() => flattenByTime(visibleGroups.value))

/**
 * 时间视图默认只渲染前 GROUP_PREVIEW 条（会话可能有几百条，一次性铺开既慢也没必要）。
 * 与分组视图的「显示更多」同一个阈值，收起状态下用户看到的信息量一致。
 */
const timeExpanded = ref(false)

const visibleTimeEntries = computed(() => {
  if (timeExpanded.value) return timeEntries.value
  // 与分组视图同一套预览规则（含「运行中的会话必须可见」），三个视图口径一致
  const keep = previewKeepIdsOf(timeEntries.value.map((entry) => entry.task))
  return timeEntries.value.filter((entry) => keep.has(entry.task.id))
})

const viewOptions = computed(() => [
  { label: t('omp.sidebarViewProject'), value: 'project' },
  { label: t('omp.sidebarViewTime'), value: 'time' },
  { label: t('omp.sidebarViewTag'), value: 'tag' },
])

function onViewChange(value: string | number | boolean): void {
  projectsStore.setSidebarView(value === 'time' ? 'time' : value === 'tag' ? 'tag' : 'project')
}

/**
 * 按标签视图：标签做顶层、项目做第二层（纯逻辑见 sidebar-order.buildTagGroups）。
 * 两级顺序各自持久化，与项目视图的 projectOrder 互不影响。
 */
const tagGroups = computed(() =>
  buildTagGroups(visibleGroups.value, projectsStore.tagOrder, projectsStore.tagProjectOrder),
)

/** 标签组展示名：未标签组换文案，真实标签原样展示 */
function tagLabel(tag: string): string {
  return tag === UNTAGGED_KEY ? t('omp.untaggedLabel') : tag
}

/** 拖动标签组：只重排可见标签，未提及的留在原位（与项目拖动同语义） */
function onTagReorder(items: Array<{ tag: string }>): void {
  projectsStore.setTagOrder(mergeProjectOrder(projectsStore.tagOrder, items.map((item) => item.tag)))
}

/** 拖动标签下的项目：顺序按标签独立记忆（同一项目在不同标签下各排各的） */
function onTagProjectReorder(tag: string, items: Array<{ cwd: string }>): void {
  projectsStore.setTagProjectOrder(
    tag,
    mergeProjectOrder(projectsStore.tagProjectOrder[tag] ?? [], items.map((item) => item.cwd)),
  )
}

/**
 * 全部收起 / 全部展开：按项目视图折项目分组，按标签视图折标签组（时间视图没有可折的层）。
 * 长度守卫不能省：空数组的 every() 恒为 true，会把空列表说成「已全部收起」。
 */
const allGroupsCollapsed = computed(
  () =>
    visibleGroups.value.length > 0 &&
    visibleGroups.value.every((group) => projectsStore.isGroupCollapsed(group.cwd)),
)

const allTagGroupsCollapsed = computed(
  () =>
    tagGroups.value.length > 0 &&
    tagGroups.value.every((tagGroup) => projectsStore.isTagCollapsed(tagGroup.tag)),
)

/** 工具行折叠按钮是否出现：只在按项目 / 按标签两种有层级的视图里出现（时间视图没有可折的层） */
const foldAllVisible = computed(() => {
  if (projectsStore.sidebarView === 'tag') return tagGroups.value.length > 0
  if (projectsStore.sidebarView === 'project') return visibleGroups.value.length > 0
  return false
})

/** 当前视图下是否已全部收起（决定按钮的图标与名称） */
const foldAllCollapsed = computed(() =>
  projectsStore.sidebarView === 'tag' ? allTagGroupsCollapsed.value : allGroupsCollapsed.value,
)

/** 作用于当前视图真正看到的那一份分组 */
function toggleFoldAll(): void {
  const collapse = !foldAllCollapsed.value
  if (projectsStore.sidebarView === 'tag') {
    const cwds = tagGroups.value.flatMap((tagGroup) => tagGroup.projects.map((item) => item.cwd))
    projectsStore.setTagsCollapsed(
      tagGroups.value.map((tagGroup) => tagGroup.tag),
      collapse,
    )
    // 两层一起收放：只折标签组的话，「全部展开」后组内项目仍各自折着，
    // 按钮说「展开」却什么都看不到。项目折叠状态与按项目视图共用，语义一致。
    projectsStore.setGroupsCollapsed(cwds, collapse)
    // 收起即结束这些项目的「显示更多」临时视图（同项目视图收起语义）
    if (collapse) clearGroupExpand(cwds)
    return
  }
  projectsStore.setGroupsCollapsed(
    visibleGroups.value.map((group) => group.cwd),
    collapse,
  )
  // 收起即结束该组的「显示更多」临时视图，否则再展开还是全量（见 expandedGroups 注释）
  if (collapse) clearGroupExpand(visibleGroups.value.map((group) => group.cwd))
}

/** 拖动项目：只重排可见项目，其余（归档 / 无会话）留在原位 */
function onProjectReorder(items: Array<{ cwd: string }>): void {
  projectsStore.setProjectOrder(mergeProjectOrder(projectsStore.projectOrder, items.map((item) => item.cwd)))
}

/* ---------- 分组折叠 + 「显示更多」（对齐 ZCode：组头折叠、超长列表分页） ---------- */

const expandedGroups = ref(new Set<string>())

/**
 * 预览保留集：前 GROUP_PREVIEW 条 + **全部运行中的会话**。
 *
 * 运行中的会话不允许被「显示更多」藏起来：开 7 个在跑的会话时，
 * 第 7 条也必须直接可见（哪怕组里已有 6 条更新的），否则用户会以为它没在跑。
 * 「运行中」取 isTaskAlive + visibleRunState，与项目头 running 计数徽标同一口径——
 * 徽标说「n 个在跑」时，列表里就一定能看到那 n 行，数字和可见行永远对得上。
 * 顺序保持原序（组内新→旧），运行中的行出现在它本来的位置上。
 */
function previewKeepIdsOf<T extends { id: string }>(items: T[]): Set<string> {
  const keep = new Set(items.slice(0, GROUP_PREVIEW).map((item) => item.id))
  // 条目没超阈值时预览集就是全量，没必要再扫一遍补集
  if (items.length <= GROUP_PREVIEW) return keep
  for (const item of items) {
    if (keep.has(item.id)) continue
    if (isTaskAlive(item.id) && visibleRunState(item.id) === 'running') keep.add(item.id)
  }
  return keep
}

/**
 * 分组默认只显示最近 GROUP_PREVIEW 条（外加运行中的会话），点「显示更多」看全部；
 * 批量归档选择态下不截断——不能让可选项藏在「显示更多」后面。
 *
 * 这份展开态是**临时视图**，不跨折叠记忆：项目收起时一并清掉，
 * 再展开回到预览条数。否则用户点过一次「显示更多」后，
 * 收起 / 展开（甚至批量收起 / 展开）都会原样铺满全量，看起来像阈值失效。
 */
function visibleTasksOf<T extends { id: string }>(group: { cwd: string; tasks: T[] }): T[] {
  if (expandedGroups.value.has(group.cwd) || batchCwd.value === group.cwd) return group.tasks
  const keep = previewKeepIdsOf(group.tasks)
  return group.tasks.filter((task) => keep.has(task.id))
}

/** 收起态下该分组还有没有藏在「显示更多」后面的会话（分页入口是否出现的唯一判据） */
function hasHiddenTasks(group: { cwd: string; tasks: Array<{ id: string }> }): boolean {
  return visibleTasksOf(group).length < group.tasks.length
}

function toggleGroupExpand(cwd: string): void {
  const next = new Set(expandedGroups.value)
  if (next.has(cwd)) next.delete(cwd)
  else next.add(cwd)
  expandedGroups.value = next
}

/** 清掉这些分组的展开态（折叠 / 批量收起时调用） */
function clearGroupExpand(cwds: string[]): void {
  const hit = cwds.filter((cwd) => expandedGroups.value.has(cwd))
  if (hit.length === 0) return
  const next = new Set(expandedGroups.value)
  for (const cwd of hit) next.delete(cwd)
  expandedGroups.value = next
}

/** 组头点击：切换折叠，并在收起时结束该组的「显示更多」 */
function toggleGroupCollapse(cwd: string): void {
  projectsStore.toggleGroupCollapsed(cwd)
  if (projectsStore.isGroupCollapsed(cwd)) clearGroupExpand([cwd])
}

/**
 * 「显示更多」是**视图内**的临时状态：切视图即结束。三个视图对同一项目
 * 各自从预览条数开始——在项目视图点开全量后切到标签视图，不该把全量铺开带过去。
 *
 * 时间视图的展开开关（timeExpanded）一并重置：它管的是打平后的整条列表，
 * 不重置的话「时间视图展开 → 切走 → 切回」仍铺全量，与注释声明的不变式相反。
 */
watch(
  () => projectsStore.sidebarView,
  () => {
    clearGroupExpand([...expandedGroups.value])
    timeExpanded.value = false
  },
)

/** aria-controls 需要稳定且合法的 DOM id；路径先编码，避免盘符/空格进入 id 语义。 */
function projectPanelId(cwd: string): string {
  return `project-group-${encodeURIComponent(cwd)}`
}

/** 标签视图的同一项目会挂在多个标签组下，id 必须带上标签，否则 aria-controls 撞车 */
function tagProjectPanelId(tag: string, cwd: string): string {
  return `tag-project-${encodeURIComponent(tag)}-${encodeURIComponent(cwd)}`
}

/** 失败红点的过期清理周期：保留期以天计，每小时查一次足够 */
const PRUNE_INTERVAL_MS = 3_600_000
let pruneTimer: number | null = null

/** 列表自动刷新周期：会话文件由外部进程持续改写，UI 侧没有事件源，只能定轮扫描 */
const LIST_REFRESH_MS = 60_000
let listRefreshTimer: number | null = null
/** 启动后延迟算沉淀候选的一次性定时器（卸载时清掉，避免已卸载组件继续拉文件） */
let suggestionsTimer: number | null = null

/** Esc 退出批量归档选择态（与各输入框的 Esc 行为不冲突：输入事件不会冒泡到 window 后误伤） */
function onGlobalKeydown(event: KeyboardEvent): void {
  if (event.key === 'Escape' && batchActive.value) exitBatchMode()
}

onMounted(() => {
  window.addEventListener('keydown', onGlobalKeydown)
  // 上次停在「进行中」的会话 = 没能跑完（应用被关 / 崩溃）：改判为失败，让它在侧栏可见。
  // 提示不在这里：启动时的「异常会话」弹窗在工作台统一出（侧栏只是把记录收成最终态），
  // 同一信息不能有两处呈现。
  reconcileOnStart()
  void tasksStore.loadTasks().then(() => {
    // 运行记录可能随强杀 / 更新安装丢失：用会话文件尾部补判，让红点不依赖单份落盘
    void reconcileUnfinishedSessions(
      tasksStore.tasks
        .filter((task) => !projectsStore.isSessionArchived(task.id))
        .map((task) => ({ id: task.id, file: task.file, modified: task.modified })),
    )
  })
  void projectsStore.purgeExpired()
  // 自动归档闲置会话（设置→基础→回收站可配置周期）：归档后 visibleGroups 响应式收敛
  void projectsStore.autoArchiveIdleSessions().then((count) => {
    if (count > 0) logInfo('archive', `自动归档闲置会话 ${count} 个（周期 ${projectsStore.autoArchiveDays} 天）`)
  })
  // 失败红点最多保留 1 天：应用长时间开着时靠这个定时器到期清掉（启动那次已在上面处理）
  pruneTimer = window.setInterval(() => pruneExpired(), PRUNE_INTERVAL_MS)
  // 列表每分钟自动刷新一次（不强制：命中 30s 节流时自然跳过，冲突时 store 自行排队补跑）
  listRefreshTimer = window.setInterval(() => void tasksStore.loadTasks(), LIST_REFRESH_MS)
  // 流程库提醒：启动后延迟算一次沉淀候选（24h 内不重算）。候选只进面板列表，
  // 侧栏只按数量显示徽标，不弹窗、不通知。
  suggestionsTimer = window.setTimeout(() => {
    suggestionsTimer = null
    if (!canInvokeCommands() && !import.meta.env.DEV) return
    if (flowStore.lastScanAt && Date.now() - flowStore.lastScanAt < 24 * 60 * 60 * 1000) return
    void flowStore.refreshSuggestions().catch(() => undefined)
  }, 3000)
})

onBeforeUnmount(() => {
  window.removeEventListener('keydown', onGlobalKeydown)
  if (pruneTimer !== null) window.clearInterval(pruneTimer)
  pruneTimer = null
  if (listRefreshTimer !== null) window.clearInterval(listRefreshTimer)
  listRefreshTimer = null
  if (suggestionsTimer !== null) window.clearTimeout(suggestionsTimer)
  suggestionsTimer = null
})

function newTask() {
  void router.push({ path: '/workbench', query: { task: 'new', t: String(Date.now()) } })
}

/**
 * 同一时刻只允许一个右键菜单展开：项目行与会话行各是一个独立 MyDropdown，
 * 右键另一行时前一个不会自动关闭，会出现菜单叠菜单。
 * 这里在某个菜单展开时显式关闭其余菜单（MyDropdown 暴露 close() 供互斥管理）。
 */
interface DropdownExposed {
  close?: () => void
}

const menuRefs = new Map<string, DropdownExposed>()

/**
 * 当前展开的右键菜单 key（'session:<id>' / 'project:<cwd>' / 'tag:<tag>:<cwd>'）。
 *
 * 只为「颜色标注」的二级色板服务：SidebarLabelSubmenu 内部又是一个完整的
 * MyDropdown（EP tooltip + scrollbar + roving focus group），30 行会话各挂一份
 * 会把侧栏渲染预算顶穿（实测 41 用例 182s → 480s 且 11 个超时）。
 * 只有展开中的那一行才渲染它——右键展开是低频动作，届时多一份子菜单无感。
 */
const openMenuKey = ref<string | null>(null)

function setMenuRef(key: string, instance: unknown): void {
  if (instance) menuRefs.set(key, instance as DropdownExposed)
  else menuRefs.delete(key)
}

function onMenuVisibleChange(visible: boolean, key: string): void {
  // 收起：清掉展开标记，二级色板随之卸载（它只在菜单展开时存在）
  if (!visible) {
    if (openMenuKey.value === key) openMenuKey.value = null
    return
  }
  openMenuKey.value = key
  for (const [otherKey, instance] of menuRefs) {
    if (otherKey !== key) instance.close?.()
  }
}

/**
 * 关掉所有右键菜单。
 *
 * 标注/置顶的确认框走 overlay（z-index 2000），而菜单弹层是 2300：菜单不关时
 * 会浮在确认框上方，窄屏（手机远程端）下菜单几乎铺满侧栏，把标题、正文与
 * 取消按钮全挡住（用户 2026-12-04 反馈「手机屏幕下内容会被遮住」）。
 * 选完颜色/清除项后菜单本来就该收起，不需要等 click-outside 慢慢判。
 */
function closeAllMenus(): void {
  openMenuKey.value = null
  for (const instance of menuRefs.values()) instance.close?.()
}

const projectMenuItems = (group: { tasks: unknown[]; cwd: string }): MyDropdownItem[] => {
  if (group.cwd.startsWith('remote:')) {
    return [
      { command: 'pin', label: projectsStore.isProjectPinned(group.cwd) ? t('omp.taskUnpin') : t('omp.taskPin') },
      ...labelMenuItems(projectsStore.projectLabelOf(group.cwd)),
      // 只有登记过的远程项目才谈得上「移除登记」；旧版本留下的会话组没有登记可移
      ...(projectsStore.remoteProjectOf(group.cwd)
        ? [{ command: 'removeRemote', label: t('omp.remoteDev.removeProject'), divided: true, danger: true }]
        : []),
    ]
  }
  const items: MyDropdownItem[] = [
    // 名称 / 类型 / 主目录地址 / 附加目录全在同一个弹窗里（类型在首屏、地址紧随其后），
    // 不再拆成三个菜单项——原来「改类型」「改名」「改路径」各开一次弹窗，同一处信息
    // 有三个入口，用户还得记住哪件事归哪个入口。
    { command: 'edit', label: t('omp.menuProjectSettings') },
    { command: 'projectPrompts', label: t('omp.promptManageProject') },
    { command: 'stats', label: t('omp.menuSessionStats') },
    // 会话同步：把本项目不在运行的会话推到远端（另一个项目入口在弹窗里）
    { command: 'sync', label: t('omp.menuSyncProject') },
    // worktree 列表：查看主检出与全部分支工作树，清理 omp 管理的残留
    { command: 'worktrees', label: t('omp.menuWorktreeList') },
  ]
  // 置顶与标注是「这一行本身」的属性，紧跟项目操作组之后
  items.push({
    command: 'pin',
    label: projectsStore.isProjectPinned(group.cwd) ? t('omp.taskUnpin') : t('omp.taskPin'),
  })
  items.push(...labelMenuItems(projectsStore.projectLabelOf(group.cwd)))
  // 有可见会话才有「归档会话」操作；全部归档的空分组仍可归档项目本身
  if (group.tasks.length > 0) {
    items.push({ command: 'batchArchive', label: t('omp.menuBatchArchive'), divided: true })
  }
  items.push({ command: 'archiveProject', label: t('omp.menuArchiveProject'), divided: group.tasks.length === 0 })
  return items
}

/**
 * 「颜色标注」一级项的哨兵 command（二级色板自己派发真正的 command）。
 *
 * 声明在 labelMenuItems 之前：它要在构造菜单时用。虽是渲染期才求值，
 * 但 const 提升不到函数体之前，顺序错了会在首帧抛 ReferenceError。
 */
const LABEL_SUBMENU_COMMAND = 'labelGroup'

/**
 * 「颜色标注」一级菜单项：色板收到二级面板里（SidebarLabelSubmenu）。
 *
 * 改成子菜单的理由是硬性的：8 个色名平铺时，会话菜单涨到 19 项，
 * 矮窗口下整体溢出视口、底部几项点不到（用户 2026-11-20 反馈）。
 *
 * 返回的是「占位项」：command 是哨兵字符串，点它不会触发任何 store 写入；
 * 真正的选择发生在二级色板的 @command（SidebarLabelSubmenu 自己派发）。
 * 已标注时再追加一项「取消颜色标注」：与二级色板末尾的清除入口一致，
 * 会话和项目都走同一个 labelMenuItems。
 *
 * 按当前色缓存整组（key = 当前色或 'none'）：侧栏每行渲染都要调一次，
 * 30 行时现构造对象会把「定位当前会话」的渲染预算顶穿
 * （实测无缓存 95s → 有缓存回到 40s 内，见 tests/omp-sidebar.test.ts）。
 * 数组内容是只读的（消费方只读 items），共享引用安全。
 */
const labelMenuCache = new Map<string, MyDropdownItem[]>()

function labelMenuItems(current: LabelColor | undefined): MyDropdownItem[] {
  // 键带语言码：label 是文案，切语言后必须重建（否则菜单停在旧语言）
  const key = `${locale.value}:${current ?? 'none'}`
  const cached = labelMenuCache.get(key)
  if (cached) return cached

  const items: MyDropdownItem[] = [
    {
      // 哨兵 command：进 onTaskCommand / onProjectCommand 的 switch 后没有任何
      // case 命中它（两个 switch 都不认 'labelGroup'），天然不写 store。
      command: LABEL_SUBMENU_COMMAND,
      label: t('omp.menuLabelColor'),
    },
  ]
  if (current) {
    items.push({ command: 'clearLabel', label: t('omp.labelClear'), divided: true })
  }
  labelMenuCache.set(key, items)
  return items
}

const sessionMenuItems = (taskId: string): MyDropdownItem[] => {
  const items: MyDropdownItem[] = []
  const remoteTask = tasksStore.remoteTasks.find((task) => task.id === taskId)
  // 只有后台还在跑的会话才给「停止会话」与「保活」：进程没了，
  // 前者无从结束、后者也无从保护。
  if (isTaskAlive(taskId)) {
    items.push(
      { command: 'stop', label: t('omp.menuStopSession') },
      { command: 'keepAlive', label: isSessionKeepAlive(taskId) ? t('omp.menuUnkeepAlive') : t('omp.menuKeepAlive') },
    )
  }
  items.push({
    command: 'pin',
    label: projectsStore.isSessionPinned(taskId) ? t('omp.taskUnpin') : t('omp.taskPin'),
  })
  items.push(...labelMenuItems(projectsStore.sessionLabelOf(taskId)))
  // 「继续上次中断的工作」只在**没在跑**且有失败/中断记录时给：
  // 它会重新跑那一回合（产生费用），对正在跑的会话点它没有意义。
  // `displayRunState` 可能返回 done（进程在册+空闲+有历史），此时 `isTaskAlive`
  // 必为 true，所以 done 分支在这里不可达——不可达的来源是 `!isTaskAlive` 这个合取支。
  if (!remoteTask && !isTaskAlive(taskId) && displayRunState(taskId) === 'failed') {
    items.push({ command: 'restore', label: t('omp.menuRestoreSession') })
  }
  items.push(
    { command: 'rename', label: t('omp.menuRenameSession') },
    // 会话标识：ID 供 RPC / 日志 / 反馈定位，文件路径供排查会话记录本身
    { command: 'copyId', label: t('omp.menuCopySessionId') },
  )
  if (!remoteTask) {
    items.push(
      { command: 'copyPath', label: t('omp.menuCopySessionPath') },
      // 复制会话：整段历史落成独立新会话文件，两条会话各自往下处理（不受运行状态限制）
      { command: 'copy', label: t('omp.menuCopySession') },
      // 单条会话同步：运行中的不给（文件在写，打包会拿到半截内容）
      { command: 'sync', label: t('omp.menuSyncSession') },
      { command: 'archive', label: t('omp.menuArchiveSession'), divided: true },
    )
  }
  return items
}

/** 会话运行结果 → 提示文案（行首状态点；没有运行结果的会话不展示状态点） */
const RUN_STATE_LABEL_KEY: Record<Exclude<TaskRunState, 'stopped'>, string> = {
  running: 'omp.sessionRunRunning',
  failed: 'omp.sessionRunFailed',
  done: 'omp.sessionRunDone',
}

/**
 * 侧栏展示的运行结果：进程在册时用实时状态，否则回落到持久化记录
 * （这样「上次失败 / 上次没跑完就关了」在重启后仍显示红点）。
 *
 * 走 `visibleRunState` 而不是 `displayRunState`：用户已经点进去看过的失败
 * 不再挂红点（那是「你还没处理」的提醒，看过了就该撤）。
 */
function sessionRunState(taskId: string): TaskRunState {
  return visibleRunState(taskId)
}

/**
 * 悬停说明：失败时把原因与错误码一并给出，省得为了看原因去翻会话 */
function sessionRunTitle(taskId: string): string {
  const state = sessionRunState(taskId)
  if (state === 'stopped') return ''
  const base = t(RUN_STATE_LABEL_KEY[state])
  if (state !== 'failed') return base

  const record = getRunRecord(taskId)
  if (!record) return base
  const reason = record.reason === INTERRUPTED_REASON ? t('omp.sessionRunInterrupted') : record.reason
  const withCode = record.code ? `${reason} · HTTP ${record.code}` : reason
  return withCode ? `${base}：${withCode}` : base
}

/**
 * 该会话启动时用的人格名（空串 = 未使用人格，侧栏不渲染徽标）。
 *
 * 取**并集**：新建会话先按临时 taskId 落库（那一刻 omp 还没铸出会话文件 id），
 * id 就位后 adoptSessionFileId 会再按正式 id 写一份。旧键不删，所以两边都要查。
 */
/**
 * 该会话启动时用的人格名（空串 = 未使用人格，侧栏不渲染徽标）。
 *
 * 取**并集**：新建会话先按临时 taskId 落库（那一刻 omp 还没铸出会话文件 id），
 * id 就位后 adoptSessionFileId 会再按正式 id 写一份。旧键不删，所以两边都要查。
 */
function sessionPersonaLabel(taskId: string): string {
  return projectsStore.sessionPersonaOf(taskId)
}

/**
 * 该会话是否在等用户应答（路径护栏授权、OAuth 登录等）。
 *
 * 侧栏行会据此加「待确认」标记：这类会话从外面看和普通空闲会话一模一样，
 * 用户既不知道它在等人点，也可能就把它晾在那儿（这正是空闲回收长期不触发的
 * 那个现场）。状态本身没有丢，只是没有任何一处把它呈现出来。
 */
function sessionAwaitingInput(taskId: string): boolean {
  // 读一下版本号：「已查看」记账是普通 Map（不可响应），没有这行的话
  // 用户点进会话后侧栏不会重算，标记会一直挂着（本次修的 bug）。
  void planViewedVersion()
  return isTaskAwaitingInput(taskId)
}

function remoteWorkspaceOfGroup(group: { cwd: string; tasks: Array<{ cwd: string; remoteHostId?: string; remoteWorkspace?: string }> }): string | undefined {
  if (!group.cwd.startsWith('remote:')) return undefined
  const task = group.tasks[0]
  return task?.remoteHostId ? task.remoteWorkspace || task.cwd : undefined
}

/**
 * 远程分组对应的「主机 + 服务器目录 + 应用类型」：优先项目登记；没登记的旧会话组从
 * 组内会话取。登记了但还没有会话的远程项目同样在侧栏成组，不能靠「找得到会话」判远程。
 */
function remoteProjectOfGroup(groupCwd: string): { hostId: string; workspace: string; backend: RemoteBackend } | undefined {
  if (!groupCwd.startsWith('remote:')) return undefined
  const registered = projectsStore.remoteProjectOf(groupCwd)
  const parsed = parseRemoteProjectKey(groupCwd)
  if (registered && parsed) return { hostId: registered.hostId, workspace: parsed.workspace, backend: registered.backend }
  const task = tasksStore.remoteTasks.find((item) => groupCwd === `remote:${item.remoteHostId}:${item.cwd}`)
  if (!task?.remoteHostId) return undefined
  return {
    hostId: task.remoteHostId,
    workspace: task.remoteWorkspace || task.cwd,
    backend: remoteBackendOf(groupCwd, tasksStore.remoteTasks) ?? 'omp',
  }
}

/**
 * 项目行「+」：进该项目的「新建任务」欢迎态（与侧栏顶排「新建任务」同一条路，
 * 只是顺带把项目切过去）。不再单独建会话进程——那会让「上一次没提交的输入」
 * 只活在内存快照里，重启即丢；欢迎态的草稿按项目键落 localStorage。
 */
function newSessionInProject(cwd: string, groupCwd = cwd) {
  const remote = remoteProjectOfGroup(groupCwd)
  if (remote) {
    void router.push({
      path: '/workbench',
      query: { task: 'new', remoteHostId: remote.hostId, cwd: remote.workspace, backend: remote.backend, t: String(Date.now()) },
    })
    return
  }
  forgetWorkspaceAliasSource(cwd)
  void router.push({ path: '/workbench', query: { task: 'new', cwd, t: String(Date.now()) } })
}

/**
 * 把某一行滚进视野并闪一下（视图切换与展开由调用方先做完）。
 *
 * 三处都不能省：
 * - 展开分组/「显示更多」后 DOM 要等下一帧才出现，早一帧查元素会静默拿到 null；
 * - 新会话刚建好、侧栏还没扫到文件时行确实不存在，得允许几帧后再判定失败；
 * - 只展开不闪一下，长列表里滚到的位置没有视觉落点，用户仍会觉得「没反应」。
 */
async function revealTaskRow(taskId: string): Promise<void> {
  for (let attempt = 0; attempt < 6; attempt += 1) {
    await nextTick()
    const row = document.getElementById(`wb-task-${taskId}`)
    if (row) {
      row.scrollIntoView({ block: 'center', behavior: 'smooth' })
      row.classList.add('is-located')
      window.setTimeout(() => row.classList.remove('is-located'), 1400)
      return
    }
    // 用定时器而不是 rAF：窗口不可见时 rAF 会被浏览器挂起，定位会静默卡死
    await new Promise<void>((resolve) => window.setTimeout(resolve, 16))
  }
  toast(t('omp.locateNotFound'), { type: 'info' })
}

/**
 * 项目文件树入口：请工作台展开副窗口的「项目」tab。
 *
 * 为什么不在这里直接改状态：副窗口的显隐与 tab 存在 `session-ui-state`
 * （按 tabId 隔离，键在会话上），侧栏拿不到那个 tabId；且副窗口只在会话态
 * 渲染（欢迎态没有那块 grid），该由工作台判定并提示。用一个 window 事件
 * 把「用户想打开哪个项目的文件树」送到工作台——与 `omp:context-changed`
 * 同款的轻量跨面板通道。
 */
function openFileTree(cwd: string, groupCwd = cwd): void {
  const remoteTask = tasksStore.remoteTasks.find((task) => task.remoteHostId && (task.remoteWorkspace || task.cwd) === cwd && (!groupCwd.startsWith('remote:') || `remote:${task.remoteHostId}:${task.cwd}` === groupCwd))
  if (remoteTask) {
    void router.push({ path: '/workbench', query: { task: remoteTask.id, cwd, files: '1', remoteHostId: remoteTask.remoteHostId, t: String(Date.now()) } })
    return
  }
  // 远程项目还没有会话：没有可挂副窗口的会话，先进它的新建任务页（那里有项目文件 tab）
  if (remoteProjectOfGroup(groupCwd)) {
    newSessionInProject(cwd, groupCwd)
    return
  }
  window.dispatchEvent(new CustomEvent<string>(FILE_TREE_OPEN_EVENT, { detail: cwd }))
}

/**
 * 定位当前会话（工具条按钮）。
 *
 * 视图是被叫出来的就不改它：用户在「按时间」里翻列表时被强行切回「按项目」，
 * 等于为了找一行重排整个侧栏。只在**当前视图里**把那一行露出来——
 * 时间视图展开「显示更多」，项目视图展开分组与「显示更多」。
 */
function locateActiveSession(): void {
  const target = activeTaskId.value
  if (!target) {
    toast(t('omp.locateNoSession'), { type: 'info' })
    return
  }
  const group = visibleGroups.value.find((item) => item.tasks.some((task) => task.id === target))
  if (!group) {
    // 新会话还在启动（文件未落盘）或已被归档：列表里没有可定位的条目
    toast(t('omp.locateNotFound'), { type: 'info' })
    return
  }
  if (projectsStore.sidebarView === 'time') {
    // 时间视图的截断是一条总开关：目标行只要不在前 GROUP_PREVIEW 条就会被切掉
    const index = timeEntries.value.findIndex((entry) => entry.task.id === target)
    if (index >= GROUP_PREVIEW) timeExpanded.value = true
  } else if (projectsStore.sidebarView === 'tag') {
    // 标签视图：同一项目可能出现在多个标签组下，全部展开再展开项目的「显示更多」
    for (const tagGroup of tagGroups.value) {
      if (tagGroup.projects.some((item) => item.cwd === group.cwd)) {
        if (projectsStore.isTagCollapsed(tagGroup.tag)) projectsStore.toggleTagCollapsed(tagGroup.tag)
        if (group.tasks.length > GROUP_PREVIEW && !expandedGroups.value.has(group.cwd)) {
          const next = new Set(expandedGroups.value)
          next.add(group.cwd)
          expandedGroups.value = next
        }
      }
    }
    // 项目子头可折叠（与项目视图共用 collapsedGroups）：折着就展开，否则定位过去看不到行
    if (projectsStore.isGroupCollapsed(group.cwd)) projectsStore.toggleGroupCollapsed(group.cwd)
  } else {
    if (projectsStore.isGroupCollapsed(group.cwd)) projectsStore.toggleGroupCollapsed(group.cwd)
    if (group.tasks.length > GROUP_PREVIEW && !expandedGroups.value.has(group.cwd)) {
      const next = new Set(expandedGroups.value)
      next.add(group.cwd)
      expandedGroups.value = next
    }
  }
  void revealTaskRow(target)
}

function openSearch() {
  router.push({ query: { ...route.query, palette: '1' } })
}

/** 流程库面板里的「打开定时任务」：本组件持有弹窗状态，外部只发信号 */
watch(scheduleManagerOpen, (open) => {
  if (!open) return
  schedulesOpen.value = true
  scheduleManagerOpen.value = false
})

/** 会话输入栏「存为流程」：打开流程库（面板会取走预填信息） */
watch(flowLibraryOpenRequest, (open) => {
  if (!open) return
  flowLibraryOpen.value = true
  flowLibraryOpenRequest.value = false
})

function openSettings() {
  void router.push({ path: '/settings' })
}

/**
 * 工作流中心：面板本体挂在工作台页（依赖当前工作区与它的懒加载链路），入口在全局侧栏。
 * 不在工作台时先回去——否则弹窗在缓存的页面里打开，用户看不到任何反馈。
 */
function openWorkflowCenter() {
  workflowCenterOpen.value = true
  if (route.path !== '/workbench') void router.push({ path: '/workbench' })
}

/** 用量统计：直达设置页的使用统计分区（与顶部快捷入口同一落点）；重复点击也重拉数据 */
function openUsage() {
  requestUsageRefresh()
  void router.push({ path: '/settings', query: { section: 'usage' } })
}

function openTask(id: string, cwd: string) {
  const remoteTask = tasksStore.remoteTasks.find((task) => task.id === id)
  if (remoteTask) {
    void router.push({ path: '/workbench', query: { task: id, cwd: remoteTask.cwd, remoteHostId: remoteTask.remoteHostId, t: String(Date.now()) } })
    return
  }
  // 同一任务被释放后 URL 可能完全不变；t 作为打开意图，强制工作台重新检查并恢复会话。
  void router.push({ path: '/workbench', query: { task: id, cwd, t: String(Date.now()) } })
}

/** 结束后台会话进程（释放内存）；会话记录保留，再点即恢复 */
function killSession(taskId: string) {
  killTaskSession(taskId)
  toast(t('omp.sessionKilled'), { type: 'info' })
}

/* ---------- 页脚：CPU / 内存占用 + 一键释放 ---------- */

/**
 * 应用占用读数（进程树口径，5 秒一拍）。
 *
 * 内存用**工作集**（与任务管理器「内存」列同源，用户能直接对照），提交量放在
 * tooltip 明细里。工作集不能当「释放成功」的判据：它能被 EmptyWorkingSet 压低
 * 而不释放任何真实内存（实测整树截断 2.9GB，提交量 4131MB→4131MB，代价是换页风暴，
 * 正在跑的会话直接卡顿）。
 *
 * 主读数是**整棵树**、不做排除：树里每个进程都是本应用拉起来的，其中
 * 「用户项目工具」（tsserver / 测试 worker / 编译器）也照算——它们此刻确实占着
 * 物理内存，剔掉只会让分类明细加起来对不上主读数。
 */
const perf = useAppPerf()
const perfAvailable = perf.available
const perfCpuText = perf.cpuText
const perfMemoryText = perf.memoryText
/** 面板抬头（无障碍名与面板共用一份） */
const perfHeadText = computed(() => t('omp.perfDetailHead', { n: perf.processCount.value }))
// 面板各读数：script setup 只解包顶层 ref，perf 的属性是 ref、必须在这里取出
const perfProcessCount = perf.processCount
const perfWorkingSetBytes = perf.workingSetBytes
const perfCommitBytes = perf.commitBytes
const perfCategories = perf.categories
const perfSessions = perf.sessions
const perfDaemonUnits = perf.daemonUnits
const perfDaemonAvailable = perf.daemonAvailable
const perfTop = computed(() => perf.snapshot.value?.top ?? [])

/** 释放进行中（避免重复点击叠加） */
const releasing = ref(false)

/**
 * 一键释放内存 = 结束**空闲**的后台会话进程。
 *
 * 只结束「活着但不忙」的会话（idleLiveSessions 已按 isSessionBusy 过滤）：
 * 正在流式输出、有工具在跑、有子代理在跑的会话一律不碰——结束它们会腰斩当前回合。
 * 会话记录保留，再点即 resume 重建。
 *
 * 没有候选时不能只说「没有可释放的」：用户点这个按钮的场景恰恰是「内存已经很高了」，
 * 而占满内存的往往是**正在跑**的会话（一次 `vitest run` 拉起 19 个 worker 约 3GB，
 * tsserver 两套约 2.6GB，每会话一套 MCP 约 170MB）。此时如实指认占用最大的那条
 * 会话与它的用量，用户才知道该等它跑完、还是自己去结束它——否则按钮看起来就是坏的。
 */
async function releaseIdleSessions(): Promise<void> {
  if (releasing.value) return
  // 确认框打开期间会话可能起跑，候选必须在确认之后再取一次。
  const candidates = idleLiveSessions()
  if (!candidates.length) {
    toastReleaseNothing()
    return
  }
  const confirmed = await confirmDialog({
    title: t('omp.perfReleaseTitle'),
    message: t('omp.perfReleaseConfirm', { n: candidates.length }),
    type: 'warning',
    confirmButtonText: t('omp.perfReleaseAction'),
    cancelButtonText: t('common.cancel'),
  })
  if (!confirmed) return

  releasing.value = true
  try {
    // 二次过滤：确认框期间这些会话可能已经起跑，起跑的就放过。
    const targets = idleLiveSessions()
    // 候选可能全在确认框期间起跑或自然退出：此时一个都没结束，
    // 不能报成功说「已结束 0 个」——确认框里承诺的是「将结束 N 个」，
    // 0 个还报成功是自相矛盾。
    if (!targets.length) {
      toastReleaseNothing()
      return
    }
    for (const session of targets) killSessionByTabId(session.tabId)
    toast(t('omp.perfReleaseDone', { n: targets.length }), { type: 'success' })
  } finally {
    releasing.value = false
  }
}

/**
 * 「没有可释放的」提示：能认出占用最大的会话就指认它，否则退回泛化说法。
 *
 * 占用取采样里已算好的各会话子树合计（引擎 / MCP / 浏览器 / 工具全算它的账），
 * 名字取侧栏标题。没有采样（首拍未到 / 平台不支持）时不编数据，说泛化那句。
 */
function toastReleaseNothing(): void {
  const top = [...perf.sessions.value].sort((a, b) => b.workingSetBytes - a.workingSetBytes)[0]
  if (!top) {
    toast(t('omp.perfReleaseNothing'), { type: 'info' })
    return
  }
  const name = perfSessionTitles.value[top.tabId]?.trim() || top.tabId
  toast(t('omp.perfReleaseNothingBusy', { top: `${name} ${formatFileSize(top.workingSetBytes, 1)}` }), {
    type: 'info',
  })
}

/**
 * 会话 tabId → 会话标题（占用面板「各会话占用」分区用）。
 *
 * 标题取侧栏同一份来源（projectsStore.sessionTitleOf，含用户改名），保证
 * 面板里看到的名字与侧栏一致；取不到时回落到引擎上报的会话名。
 *
 * 两段来源：
 * 1. 侧栏可见会话 —— 遍历可见分组，按 taskId 找到绑定的 tabId；
 * 2. 所有在跑的会话 —— 工作流 actor（后台任务）的 tabId 不在侧栏里，
 *    但同样占真实内存，不给它标题就会在面板里显示成裸 tabId。
 *    引擎上报的会话名（status.sessionName）这时是唯一的可读名字。
 */
const perfSessionTitles = computed<Record<string, string>>(() => {
  const titles: Record<string, string> = {}
  for (const group of visibleGroups.value) {
    for (const task of group.tasks) {
      const session = getTaskSession(task.id)
      if (!session) continue
      const name = projectsStore.sessionTitleOf(task.id, '') || session.state.status.sessionName
      if (name.trim()) titles[session.tabId] = name.trim()
    }
  }
  for (const session of allSessions()) {
    if (titles[session.tabId]) continue
    const name = session.state.status.sessionName
    if (name.trim()) titles[session.tabId] = name.trim()
  }
  return titles
})

function timeLabel(modified: number): string {
  const { key, n } = relativeTimeKey(modified)
  return t(key, { n })
}

/* ---------- 项目设置对话框 ---------- */

const projectDialog = ref<{ visible: boolean; path: string; name: string; type: string; expertAgentNames?: string[] }>({
  visible: false,
  path: '',
  name: '',
  type: 'dev',
})

/**
 * 打开弹窗时探测到的「不可访问」附加目录集合（不含可达的）。
 *
 * 判据借用现成的 `list_project_dir`：Rust 侧 `project_root` 已校验「绝对路径且是目录」，
 * 返回 null 表示这次没拿到（不存在 / 无权限 / 命令被拒），空数组才是「存在且为空」。
 * 不做新的 Rust 命令——探测只在弹窗打开时做一次，没有别的调用方。
 *
 * 为什么要探测：omp 起会话时对工作区与 `--add-dir` 目录**硬校验 is_dir**，磁盘上
 * 已经没了的目录在这里保存下来，用户要到下一次开会话时才收到一句报错。
 */
const projectDirsUnavailable = ref(new Set<string>())

/**
 * 主目录是否可达。默认 true：探测失败（预览模式 / 命令被拒）不能当成「目录不可用」，
 * 那是「不知道」，警示行会误导用户去改一个可能没问题的路径。
 */
const projectPathUnavailable = ref(false)

/**
 * 项目名与其他现存项目重名（只警示、不禁用保存）。
 *
 * 允许重名是有意的：不同目录的两个项目可以叫同一个显示名，用户靠侧栏标题 tooltip
 * 里的完整路径区分；硬拦会让这种用法无路可走。
 */
const projectNameConflict = computed(() => {
  const name = projectDialog.value.name.trim()
  if (!name) return ''
  const clash = Object.keys(projectsStore.projects).some(
    (path) => path !== projectDialog.value.path && projectsStore.projectNameOf(path) === name,
  )
  return clash ? t('omp.projectNameConflict', { name }) : ''
})

/** 附加目录里有任何一个不可访问：拦住保存，否则 omp 起会话必然失败 */
const projectDirsBlocked = computed(() => projectDirsDraft.value.some((dir) => projectDirsUnavailable.value.has(dir)))

/**
 * 编辑项目弹窗里的副目录草稿（omp `--add-dir` 的根）。
 *
 * 与主弹窗字段同一份 draft：打开时从 store 拷一份，保存时一次性写入，
 * 取消不落库（与标签草稿同一套模式）。
 * 主目录不在草稿里：它走 repathProject 的确认流程，不在本弹窗内直接改。
 */
const projectDirsDraft = ref<string[]>([])

/**
 * 编辑项目弹窗里的标签草稿（与副目录同模式：打开时拷一份，保存时一次性写入，
 * 取消不落库）。候选池 = 全部项目已用标签的并集，没有全局标签注册表。
 */
const projectTagsDraft = ref<string[]>([])
const projectTagsQuery = ref('')
const projectTagsTrimmed = computed(() => projectTagsQuery.value.trim())

/** 候选标签：全部标签里去掉已选，再按搜索词过滤（大小写不敏感） */
const projectTagCandidates = computed(() => {
  const keyword = projectTagsTrimmed.value.toLowerCase()
  return projectsStore.allTags.filter(
    (tag) => !projectTagsDraft.value.includes(tag) && (!keyword || tag.toLowerCase().includes(keyword)),
  )
})

/** 搜索词是全新名称时才给「新建」；已存在（无论在不在已选里）走添加即可 */
const projectTagCanCreate = computed(
  () =>
    projectTagsTrimmed.value !== '' &&
    !projectsStore.allTags.includes(projectTagsTrimmed.value) &&
    !projectTagsDraft.value.includes(projectTagsTrimmed.value),
)

function addProjectTag(tag: string): void {
  if (!tag || projectTagsDraft.value.includes(tag)) return
  projectTagsDraft.value = [...projectTagsDraft.value, tag]
}

function removeProjectTag(tag: string): void {
  projectTagsDraft.value = projectTagsDraft.value.filter((item) => item !== tag)
}

function createProjectTagFromQuery(): void {
  addProjectTag(projectTagsTrimmed.value)
  projectTagsQuery.value = ''
}

/** 业务类型选项：来自提示词 store 的动态类型（展示业务类型名称，而非内部编码） */
const promptsStore = useOmpPromptsStore()
const flowStore = useOmpFlowLibraryStore()
const { typeLabel } = useBusinessTypeLabel()
const typeOptions = computed(() => promptsStore.businessTypes.map((type) => ({ value: type, label: typeLabel(type) })))

/** 项目绑定的专家团成员数（>0 时项目名前显示机器人图标） */
function expertTeamCountOf(path: string): number {
  return projectsStore.projectExpertAgentsOf(path)?.length ?? 0
}

/** 项目标注与会话同款：整行铺底 + 左侧描边，色值仍只来自 --label-* 令牌。 */
function projectHeadStyle(path: string) {
  const color = projectsStore.projectLabelOf(path)
  return color ? { '--label-color': labelColorVar(color) } : undefined
}

function openProjectDialog(path: string) {
  if (path.startsWith('remote:')) {
    const task = tasksStore.remoteTasks.find((item) => path === `remote:${item.remoteHostId}:${item.cwd}`)
    if (task) {
      void router.push({ path: '/workbench', query: { task: task.id, cwd: task.cwd } })
      return
    }
  }
  projectDialog.value = {
    visible: true,
    path,
    name: projectsStore.projects[path]?.name ?? '',
    type: projectsStore.projectTypeOf(path),
    expertAgentNames: projectsStore.projectExpertAgentsOf(path),
  }
  projectDirsDraft.value = [...projectsStore.projectExtraDirsOf(path)]
  projectTagsDraft.value = [...projectsStore.projectTagsOf(path)]
  projectTagsQuery.value = ''
  projectPathUnavailable.value = false
  projectDirsUnavailable.value = new Set()
  void probeProjectDirs()
}

/**
 * 探测主目录与附加目录的可达性。
 *
 * shortcut: 只在弹窗打开时探测一次。弹窗开着期间目录才被移走，或刚「修改地址」
 * 换到的新目录不可访问，都不会立刻反映——弹窗开着时改状态需要把确认改成异步
 * （MyDialog 的 manualClose + confirmLoading），为一个极小窗口引入那套复杂度不划算。
 * 真要覆盖时：把探测搬进 saveProjectDialog，并把保存改写成 async + manualClose。
 */
async function probeProjectDirs(): Promise<void> {
  const path = projectDialog.value.path
  if (!path) return
  const unavailable = new Set<string>()
  // 主目录与附加目录分开问：主目录问不到只警示（它已经有「修改地址」这条出路），
  // 附加目录问不到要拦保存（用户能就地删掉那一行）。
  if ((await listProjectDir(path, '')) === null) projectPathUnavailable.value = true
  for (const dir of projectDirsDraft.value) {
    if ((await listProjectDir(dir, '')) === null) unavailable.add(dir)
  }
  projectDirsUnavailable.value = unavailable
}

function saveProjectDialog() {
  const dialog = projectDialog.value
  projectsStore.setProjectType(dialog.path, dialog.type)
  projectsStore.renameProject(dialog.path, dialog.name)
  projectsStore.setProjectExtraDirs(dialog.path, projectDirsDraft.value)
  projectsStore.setProjectTags(dialog.path, projectTagsDraft.value)
  projectsStore.setProjectExpertAgents(dialog.path, dialog.expertAgentNames)
  dialog.visible = false
  toast(t('omp.projectSaved'), { type: 'success' })
}

/* ---------- 副目录草稿操作（编辑项目弹窗内） ---------- */

/** 行显示名：目录 basename（两种分隔符都认，Windows 路径来自原生对话框） */
function projectDirName(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean)
  return parts.length ? parts[parts.length - 1] : path
}

function removeProjectDir(path: string): void {
  projectDirsDraft.value = projectDirsDraft.value.filter((item) => item !== path)
}

/** 选择文件进行中：防重复点击把同一个文件加两遍 */
const addingProjectDir = ref(false)

/** 主目录搬家中：禁用弹窗内的修改按钮，避免连点开出两个选择框 */
const repathing = ref(false)

/**
 * 添加副目录。
 *
 * 与主路径重复的由 store 的 setProjectExtraDirs 剔除（那一条判据只有一份）；
 * 草稿内部重复在这里就挡掉，省得用户看到两行一样的目录。
 */
async function addProjectDir(): Promise<void> {
  if (addingProjectDir.value) return
  addingProjectDir.value = true
  try {
    const picked = await pickFolder(t('omp.projectDirsPick'))
    if (!picked) return
    if (picked === projectDialog.value.path) {
      toast(t('omp.projectDirsMainDuplicate'), { type: 'warning' })
      return
    }
    if (projectDirsDraft.value.includes(picked)) {
      toast(t('omp.projectDirsDuplicate'), { type: 'warning' })
      return
    }
    projectDirsDraft.value = [...projectDirsDraft.value, picked]
  } finally {
    addingProjectDir.value = false
  }
}

/**
 * 打开一个目录（主目录 / 附加目录共用）。
 *
 * 走顶部栏「打开方式」同一个 `open_in_app(explorer)`：系统文件管理器 + 已存在的
 * 坏路径校验都在 Rust 侧，不另起一条打开通道。路径明显不可访问时直接不给点——
 * explorer 对坏路径是静默失败，点了没有任何反应。
 */
async function openProjectDir(path: string): Promise<void> {
  if (projectPathUnavailable.value && path === projectDialog.value.path) return
  if (projectDirsUnavailable.value.has(path)) return
  try {
    await openInApp('explorer', path)
  } catch (error) {
    toast(error instanceof Error ? error.message : t('omp.openFailed'), { type: 'error' })
  }
}

/**
 * 编辑项目弹窗内的「修改主目录地址」。
 *
 * 复用 repathProject 全流程（存活会话检查 / 冲突检查 / 确认框 / 过户 + 别名表），
 * 不在弹窗里直接改写路径——那套流程带确认与历史会话跟随，是「项目搬家」的既有契约。
 * 成功后路径已变，弹窗继续开着会让下面的副目录草稿指向旧项目，所以关掉重开。
 */
async function repathFromProjectDialog(): Promise<void> {
  if (repathing.value) return
  const path = projectDialog.value.path
  const group = visibleGroups.value.find((entry) => entry.cwd === path)
  if (!group) return
  repathing.value = true
  try {
    await repathProject(group)
    // repathProject 内部失败会 toast 并停在原路径；成功则路径已过户，弹窗该关
    if (projectsStore.projects[path] === undefined) projectDialog.value.visible = false
  } finally {
    repathing.value = false
  }
}

/**
 * 项目级提示词：打开设置页的提示词分区，作用域直接选中该项目。
 *
 * 走路由 query 而不是在侧栏弹第二个对话框：提示词管理面板是设置页的一块，
 * 从项目行直达等于「带着 cwd 跳到那一格」——与上下文文件面板的
 * `?section=context` 同一条路（见 settings/index.vue 的 section 处理）。
 * scope 用 `project:<cwd>` 前缀，PromptsPanel 按前缀还原路径。
 */
function openProjectPrompts(cwd: string) {
  if (!cwd) return
  router.push({ path: '/settings', query: { section: 'prompts', scope: projectScopeOf(cwd) } })
}

/* ---------- 项目 / 会话操作 ---------- */

function binConfirmMessage(name: string, count?: number): string {
  if (projectsStore.recycleBinEnabled) {
    return count === undefined
      ? t('omp.archiveProjectBinConfirm', {
          name,
          n: projectsStore.recycleRetentionDays,
          entry: t('omp.recycleBinEntry'),
        })
      : t('omp.archiveSessionsBinConfirm', {
          name,
          n: count,
          days: projectsStore.recycleRetentionDays,
          entry: t('omp.recycleBinEntry'),
        })
  }
  return count === undefined
    ? t('omp.archiveProjectNoBinConfirm', { name })
    : t('omp.archiveSessionsNoBinConfirm', { name, n: count })
}

/**
 * 修改项目文件夹路径（项目搬家 / 复制后改地址簿）：
 * 桌面端账本整体过户 + 记一条 cwd 别名。resume 的 `--cwd` 取自扫描结果，
 * 别名在 `listSessions` 出口统一换算，所以历史会话跟着新路径走（对话历史不丢）。
 * 有存活进程的会话不能过户（进程 cwd 已定）——先停止/关闭再改。
 */
async function repathProject(group: { cwd: string; project: string; tasks?: Array<{ id: string }> }) {
  const oldPath = group.cwd
  const alive = (group.tasks ?? []).filter((task) => isTaskAlive(task.id))
  if (alive.length) {
    toast(t('omp.repathProjectRunning', { n: alive.length }), { type: 'warning' })
    return
  }
  let picked = ''
  try {
    picked = (await pickFolder(t('omp.repathProjectPick'))) ?? ''
  } catch {
    // 选择框取消 / 失败：静默返回，与归档确认框取消同语义
    return
  }
  const newPath = picked.trim()
  if (!newPath || newPath === oldPath) return
  if (projectsStore.projects[newPath]) {
    toast(t('omp.repathProjectExists', { project: projectsStore.projectNameOf(newPath) }), { type: 'warning' })
    return
  }
  const confirmed = await confirmDialog({
    title: t('omp.menuRepathProject'),
    message: t('omp.repathProjectConfirm', { old: oldPath, path: newPath }),
    type: 'warning',
  })
  if (!confirmed) return
  rekeyWorkspacePath(oldPath, newPath)
  projectsStore.rekeyProject(oldPath, newPath)
  rekeyProjectMemories(oldPath, newPath)
  // 当前工作区 / 最近列表 / 模型目录缓存键跟到新路径：六个面板与模型目录随即按新项目刷新
  if (settings.activeWorkspace === oldPath) settings.activeWorkspace = newPath
  settings.recentWorkspaces = settings.recentWorkspaces.map((path) => (path === oldPath ? newPath : path))
  if (settings.modelCatalogWorkspace === oldPath) settings.modelCatalogWorkspace = newPath
  toast(t('omp.repathProjectDone', { project: projectsStore.projectNameOf(newPath) }), { type: 'success' })
}

/** 移除远程项目登记：只动这台电脑上的记录；该项目已打开的会话仍留在侧栏（由会话反推成组）。 */
async function removeRemoteProject(cwd: string): Promise<void> {
  const name = projectsStore.projectNameOf(cwd)
  const confirmed = await confirmDialog({
    title: t('omp.remoteDev.removeProjectTitle'),
    message: t('omp.remoteDev.removeProjectMessage', { name }),
    type: 'warning',
  })
  if (!confirmed) return
  projectsStore.removeRemoteProject(cwd)
  toast(t('omp.remoteDev.removed', { name }), { type: 'success' })
}

async function onProjectCommand(item: MyDropdownItem, cwd: string) {
  if (cwd.startsWith('remote:')) {
    const task = tasksStore.remoteTasks.find((entry) => cwd === `remote:${entry.remoteHostId}:${entry.cwd}`)
    if (item.command === 'pin') {
      projectsStore.toggleProjectPin(cwd)
      return
    }
    if (item.command === 'removeRemote') {
      void removeRemoteProject(cwd)
      return
    }
    // 远程项目同样支持标注（清除时顺带问是否取消置顶）；此前漏了这条，
    // 远程项目点「取消颜色标注」会落到末尾的「打开会话」分支
    if (item.command === 'clearLabel') {
      await applyProjectLabel(cwd, item)
      return
    }
    if (task) void router.push({ path: '/workbench', query: { task: task.id, cwd: task.cwd } })
    return
  }
  const group = visibleGroups.value.find((entry) => entry.cwd === cwd)
  if (!group) return
  switch (item.command) {
    case 'edit':
      openProjectDialog(cwd)
      break
    case 'projectPrompts':
      openProjectPrompts(cwd)
      break
    case 'stats':
      statsDialog.value = { open: true, path: cwd }
      break
    case 'sync':
      sessionSyncTarget.value = cwd
      sessionSyncOpen.value = true
      break
    case 'worktrees':
      worktreesDialog.value = { open: true, path: cwd }
      break
    case 'pin':
      projectsStore.toggleProjectPin(cwd)
      break
    case 'batchArchive':
      enterBatchMode(cwd)
      break
    case 'archiveProject':
      await archiveProject(group)
      break
    // 取消标注：与二级色板同一条写入路径（null = 删键）；已置顶时顺带问是否取消置顶
    case 'clearLabel':
      await applyProjectLabel(cwd, item)
      break
  }
}

/**
 * 归档一批会话（批量选择共用）：先结束后台进程再进回收站；
 * 回收站关闭时归档即彻底删除（调用方已做过强提示确认）。
 * 运行中的会话一律跳过（isTaskBusy 含 awaitingResponse 空窗：prompt 已发出、
 * 首个回应帧未到时杀进程同样打断执行）——全部运行时整批不做。
 */
async function archiveSessionList(
  tasks: Array<{ id: string; title: string; cwd: string; file: string }>,
): Promise<void> {
  const localTasks = tasks.filter((task) => !tasksStore.remoteTasks.some((remote) => remote.id === task.id))
  if (localTasks.length !== tasks.length) {
    toast(t('omp.remoteDev.remoteProjectLocalOnly'), { type: 'info' })
  }
  if (!localTasks.length) return
  tasks = localTasks
  const running = tasks.filter((task) => isTaskBusy(task.id))
  const rest = tasks.filter((task) => !isTaskBusy(task.id))
  if (running.length) {
    if (!rest.length) {
      toast(t('omp.archiveAllRunning'), { type: 'warning' })
      return
    }
    toast(t('omp.archiveSkippedRunning', { n: running.length }), { type: 'info' })
  }
  for (const task of rest) {
    // 归档会话前先结束后台进程（会话记录保留在回收站，恢复后可重新打开）
    killTaskSession(task.id)
    projectsStore.archiveSession(task)
  }
  if (projectsStore.recycleBinEnabled) {
    toast(t('omp.archivedToBin'), { type: 'success' })
  } else {
    for (const task of rest) {
      await projectsStore.deleteSessionForever(task.id)
    }
    toast(t('omp.deletedForever'), { type: 'info' })
  }
}

/* ---------- 批量归档：项目右键进入，会话行前出现选框，确认后整批归档 ---------- */

/** 批量归档选择态：batchCwd 为空 = 未进入；进入后该项目（含时间视图）的会话行带选框 */
const batchCwd = ref('')
const batchSelected = ref(new Set<string>())
const batchActive = computed(() => batchCwd.value !== '')

/** 批量归档目标项目的会话（时间视图操作条统计用；按 isTaskBusy 派生故随运行态重算） */
const batchGroup = computed(() => visibleGroups.value.find((group) => group.cwd === batchCwd.value))

/**
 * 该分组里**可被勾选**（不在跑）的会话数：批量操作条的「共 n」分母。
 *
 * 用可选数而非总数：运行中的会话勾不上，全选也选不到它们，拿总数当分母会
 * 让全选永远差几条、指示灯永远点不满，用户以为界面漏渲染了。
 */
function selectableTotalOf(group: { tasks: Array<{ id: string }> }): number {
  return group.tasks.filter((task) => !isTaskBusy(task.id)).length
}

/** 该分组里正在跑、因而被排除在批量归档之外的会话数（操作条上明示，让「少了谁」可见） */
function runningCountOf(group: { tasks: Array<{ id: string }> }): number {
  return group.tasks.filter((task) => isTaskBusy(task.id)).length
}

/**
 * 该分组的三档状态计数（项目头右侧徽标）。
 *
 * 判据用 isTaskAlive + visibleRunState，与行内状态点同一口径——数字和点数
 * 不一致，用户会以为界面漏渲染。计的是分组下**全部**会话（不受「显示更多」
 * 折叠影响），否则展开前后数字会跳。
 */
function stateCountsOf(group: { cwd: string }): ProjectStateCounts {
  return stateCountByProject.value.get(group.cwd) ?? EMPTY_STATE_COUNTS
}

/** 时间视图的操作条不在分组上下文里，用这两个 computed 读目标项目的统计 */
const batchSelectableTotal = computed(() => (batchGroup.value ? selectableTotalOf(batchGroup.value) : 0))
const batchRunningCount = computed(() => (batchGroup.value ? runningCountOf(batchGroup.value) : 0))

function enterBatchMode(cwd: string): void {
  batchCwd.value = cwd
  batchSelected.value = new Set()
}

function exitBatchMode(): void {
  batchCwd.value = ''
  batchSelected.value = new Set()
}

/**
 * 勾选/取消一个会话。**运行中的不可选**：归档要先杀进程，等于腰斩执行，
 * 所以在选择层就挡住，而不是让用户选完、点归档时才被 toast 拒绝。
 */
function toggleBatchSelect(id: string): void {
  const next = new Set(batchSelected.value)
  if (next.has(id)) {
    next.delete(id)
  } else {
    if (isTaskBusy(id)) {
      toast(t('omp.archiveSessionRunning'), { type: 'warning' })
      return
    }
    next.add(id)
  }
  batchSelected.value = next
}

/**
 * 全选 / 取消全选（作用于该项目的全部会话，不受「显示更多」折叠影响）。
 * 全选只选**不在跑**的那些：把运行中的会话带进选择集，等于让用户以为能归档它们。
 */
function setBatchSelectAll(group: { tasks: Array<{ id: string }> }, on: boolean): void {
  if (!on) {
    batchSelected.value = new Set()
    return
  }
  const selectable = group.tasks.filter((task) => !isTaskBusy(task.id))
  batchSelected.value = new Set(selectable.map((task) => task.id))
  const skipped = group.tasks.length - selectable.length
  if (skipped) toast(t('omp.archiveSkippedRunning', { n: skipped }), { type: 'info' })
}

async function confirmBatchArchive(): Promise<void> {
  const cwd = batchCwd.value
  if (!cwd) return
  const group = visibleGroups.value.find((entry) => entry.cwd === cwd)
  if (!group) {
    // 分组已不在（项目被归档等）：选择态随之作废
    exitBatchMode()
    return
  }
  const selected = group.tasks.filter((task) => batchSelected.value.has(task.id))
  if (!selected.length) {
    toast(t('omp.batchArchiveNone'), { type: 'info' })
    return
  }
  const confirmed = await confirmDialog({
    title: t('omp.menuBatchArchive'),
    message: binConfirmMessage(group.project, selected.length),
    type: projectsStore.recycleBinEnabled ? 'warning' : 'error',
  })
  if (!confirmed) return
  await archiveSessionList(selected)
  exitBatchMode()
}

async function archiveProject(group: { cwd: string; project: string; tasks?: Array<{ id: string; title: string; cwd: string; file: string }> }) {
  if (group.cwd.startsWith('remote:')) {
    toast(t('omp.remoteDev.remoteProjectLocalOnly'), { type: 'info' })
    return
  }
  const tasks = group.tasks ?? []
  // 预检只为确认文案正确；真正的划分在用户确认后重估（对话框期间会话可能起跑/结束）
  const preRunning = tasks.filter((task) => isTaskBusy(task.id))
  const confirmed = await confirmDialog({
    title: t('omp.menuArchiveProject'),
    message: preRunning.length
      ? t('omp.archiveProjectRunningConfirm', {
          name: group.project,
          running: preRunning.length,
          n: tasks.length - preRunning.length,
        })
      : binConfirmMessage(group.project),
    type: projectsStore.recycleBinEnabled ? 'warning' : 'error',
  })
  if (!confirmed) return
  // 确认后重估运行集
  const runningIds = new Set(tasks.filter((task) => isTaskBusy(task.id)).map((task) => task.id))
  // 全部会话都在运行：暂不归档（归档必杀进程，等于打断全部执行）
  if (runningIds.size && runningIds.size === tasks.length) {
    toast(t('omp.archiveProjectAllRunning'), { type: 'warning' })
    return
  }
  // 部分归档：运行中的会话保留（项目保持显示，等它们跑完再归档）
  if (runningIds.size) {
    const rest = tasks.filter((task) => !runningIds.has(task.id))
    for (const task of rest) killTaskSession(task.id)
    const archivedBefore = new Set(projectsStore.archivedSessions.map((item) => item.id))
    await projectsStore.archiveProject(group.cwd, rest, [...runningIds])
    if (projectsStore.recycleBinEnabled) {
      toast(t('omp.archiveProjectPartialDone', { n: rest.length, running: runningIds.size }), { type: 'success' })
    } else {
      // 只删除本次操作新归档的条目：扫盘可能命中侧栏 300 条窗口外或此前已归档的会话。
      const added = projectsStore.archivedSessions.filter(
        (item) => item.cwd === group.cwd && !archivedBefore.has(item.id),
      )
      for (const entry of added) await projectsStore.deleteSessionForever(entry.id)
      toast(t('omp.archiveProjectPartialDone', { n: added.length, running: runningIds.size }), { type: 'info' })
    }
    return
  }
  // 整组归档 = 该项目下所有会话都不可见：先停掉仍在后台跑的 omp 进程，别让它们白占内存
  for (const task of tasks) killTaskSession(task.id)
  // 整组收起：会话逐条进回收站（可逐条找回），项目再标记为不可用。
  // store 内部会扫盘取全量会话（侧栏列表只有最新 300 条），传入列表仅作扫盘失败的兜底
  await projectsStore.archiveProject(group.cwd, tasks)
  if (projectsStore.recycleBinEnabled) {
    toast(t('omp.archivedToBin'), { type: 'success' })
  } else {
    await projectsStore.deleteProjectForever(group.cwd)
    toast(t('omp.deletedForever'), { type: 'info' })
  }
}

async function onTaskCommand(item: MyDropdownItem, task: { id: string; title: string; cwd: string; file: string }) {
  // 远端会话只允许不触碰本机会话文件的动作；stop/keepAlive 仍走会话注册表。
  const remote = tasksStore.remoteTasks.some((item) => item.id === task.id)
  if (remote && ['copyPath', 'copy', 'sync', 'archive', 'restore'].includes(String(item.command))) return
  switch (item.command) {
    case 'stop':
      killSession(task.id)
      break
    case 'keepAlive': {
      // 切换后立即提示：反馈只有 6px 状态点变空心环，加一句 toast 才不用凑近看
      const next = !isSessionKeepAlive(task.id)
      setSessionKeepAlive(task.id, next)
      toast(next ? t('omp.sessionKeepAliveOn') : t('omp.sessionKeepAliveOff'), { type: 'success' })
      break
    }
    case 'pin':
      projectsStore.toggleSessionPin(task.id)
      break
    case 'restore':
      if (tasksStore.remoteTasks.some((remote) => remote.id === task.id)) return
      await restoreInterruptedSession(task)
      break
    case 'rename':
      await renameSession(task)
      break
    case 'copyId':
      await copySessionId(task)
      break
    case 'copyPath':
      await copySessionFilePath(task)
      break
    case 'copy':
      await copySessionTask(task)
      break
    case 'sync':
      await syncSingleSession(task)
      break
    case 'archive':
      await archiveSession(task)
      break
    // 取消标注：与二级色板同一条写入路径（null = 删键）；已置顶时顺带问是否取消置顶
    case 'clearLabel':
      await applyLabel(task, item)
      break
  }
}

/**
 * 应用颜色标注（会话 / 项目共用一套 payload）。
 *
 * 由二级色板 SidebarLabelSubmenu 直接派发，不经主菜单 switch：主菜单的
 * 「颜色标注」是哨兵项（command = 'labelGroup'），选中任何 case 都轮不到它。
 *
 * payload 非法时按清除处理：持久化可能被外部改写，渲染侧不能因此崩。
 * 这是此前「点了颜色不生效」的根因——旧代码在主菜单 switch 里写
 * `case 'label'`，而 command 是对象 `{ kind:'label', color }`，永远不相等，
 * 于是所有色项点了都没反应（测试只覆盖菜单构造与 store 读写，没覆盖派发链路）。
 *
 * 置顶联动：打色时（未置顶）问是否顺带置顶，清色时（已置顶）问是否顺带取消。
 * 只在动作会改变置顶状态时问——已置顶还问「要不要置顶」是纯噪音。
 * 标注先落库再问：提示里点「取消」只放弃置顶，刚选的颜色照常保留。
 */
async function applyLabel(task: { id: string; title: string }, item: MyDropdownItem): Promise<void> {
  closeAllMenus()
  const color = labelColorOfCommand(item.command)
  const pinned = projectsStore.isSessionPinned(task.id)
  projectsStore.setSessionLabel(task.id, color)
  const name = projectsStore.sessionTitleOf(task.id, task.title)
  if (color && !pinned) {
    if (await confirmPinWithLabel(name)) projectsStore.toggleSessionPin(task.id)
  } else if (!color && pinned) {
    if (await confirmUnpinWithLabel(name)) projectsStore.toggleSessionPin(task.id)
  }
}

/** 项目标注：payload 同上（远程项目也走这里，注释与置顶账本同键） */
async function applyProjectLabel(cwd: string, item: MyDropdownItem): Promise<void> {
  closeAllMenus()
  const color = labelColorOfCommand(item.command)
  const pinned = projectsStore.isProjectPinned(cwd)
  projectsStore.setProjectLabel(cwd, color)
  const name = projectsStore.projectNameOf(cwd)
  if (color && !pinned) {
    if (await confirmPinWithLabel(name)) projectsStore.toggleProjectPin(cwd)
  } else if (!color && pinned) {
    if (await confirmUnpinWithLabel(name)) projectsStore.toggleProjectPin(cwd)
  }
}

/** 打色后问是否顺带置顶（需求：颜色标注时提示置顶） */
async function confirmPinWithLabel(name: string): Promise<boolean> {
  return confirmDialog({
    title: t('omp.labelPinTitle'),
    message: t('omp.labelPinConfirm', { name }),
    confirmButtonText: t('omp.taskPin'),
    cancelButtonText: t('common.cancel'),
  })
}

/** 清色后问是否顺带取消置顶（仅已置顶时调用） */
async function confirmUnpinWithLabel(name: string): Promise<boolean> {
  return confirmDialog({
    title: t('omp.labelUnpinTitle'),
    message: t('omp.labelUnpinConfirm', { name }),
    confirmButtonText: t('omp.taskUnpin'),
    cancelButtonText: t('common.cancel'),
  })
}

/** 从菜单 command 载荷里取出标注色（非法值 → null = 清除） */
function labelColorOfCommand(command: MyDropdownItem['command']): LabelColor | null {
  if (typeof command !== 'object' || command === null) return null
  const color = (command as { kind?: unknown; color?: unknown }).color
  return isLabelColor(color) ? color : null
}

/**
 * 「继续上次中断的工作」（恢复会话 + RPC `/retry`）。
 *
 * 二次确认不是客套：这个动作会**重新跑**上次中断的那一回合，直接产生 token
 * 费用，用户此前并未授权这次调用。
 *
 * 意图经 URL 的 restore=1 传给工作台（侧栏不直接起进程，会话创建只有工作台一处）。
 */
async function restoreInterruptedSession(task: { id: string; cwd: string }) {
  const confirmed = await confirmDialog({
    title: t('omp.menuRestoreSession'),
    message: t('omp.restoreSessionConfirm'),
    type: 'warning',
    confirmButtonText: t('omp.restoreSessionConfirmAction'),
    cancelButtonText: t('common.cancel'),
  })
  if (!confirmed) return
  await router.push({
    path: '/workbench',
    query: { task: task.id, cwd: task.cwd, restore: '1', t: String(Date.now()) },
  })
}

async function renameSession(task: { id: string; title: string }) {
  const current = projectsStore.sessionTitleOf(task.id, task.title)
  const name = await promptDialog({
    title: t('omp.menuRenameSession'),
    message: t('omp.renameSessionPrompt'),
    inputValue: current,
    inputPlaceholder: current,
  })
  if (name === null || !name.trim() || name.trim() === current) return
  const trimmed = name.trim()
  projectsStore.setSessionName(task.id, trimmed)
  // 运行中的同名会话同步给 omp（set_session_name 持久化到会话文件）
  for (const session of allSessions()) {
    if (session.state.status.sessionId === task.id) {
      await session.renameSession(trimmed).catch(() => undefined)
      break
    }
  }
  toast(t('omp.sessionNameSaved'), { type: 'success' })
}

/**
 * 把文本写进剪贴板并给出结果反馈。
 *
 * 侧栏两个「复制」入口（会话 ID / 会话文件路径）共用：失败时必须让用户知道
 * （权限被拒、剪贴板不可用），否则点了没反应的菜单项等于没有。
 */
async function copyToClipboard(text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text)
    toast(t('message.copyOk'), { type: 'success' })
  } catch {
    toast(t('message.copyFail'), { type: 'warning' })
  }
}

/**
 * 「复制会话 ID」：会话的 omp 侧标识。
 *
 * 与侧栏行里的 task id 同一个值——扫描阶段按会话文件头解析，两者同源，
 * 复制哪一个结果都一样（反馈里只用一种说法，避免用户以为漏了一项）。
 */
async function copySessionId(task: { id: string }) {
  await copyToClipboard(task.id)
}

/**
 * 「复制会话文件路径」：这条会话记录在磁盘上的 .jsonl 绝对路径。
 *
 * 文件未落盘（新会话首轮之前、或扫描失败的记录）时明确告知，而不是复制
 * 一个空串到剪贴板——空串粘贴出来什么也看不出来，用户只会再点一次。
 */
async function copySessionFilePath(task: { id: string; file: string }) {
  if (!task.file) {
    toast(t('omp.copySessionNoFile'), { type: 'warning' })
    return
  }
  await copyToClipboard(task.file)
}

/**
 * 本次运行内刚分出去、可能还没进侧栏列表的副本名（`cwd\0name`）。
 * 连点两次「复制会话」时侧栏还在刷新，不记这个就会分出两个同名副本。
 */
const pendingCopyNames = new Set<string>()

/** 同项目内已占用的名字（列表里的 + 本次运行内刚分出的） */
function takenCopyNames(cwd: string): string[] {
  const names = tasksStore.tasks
    .filter((task) => task.cwd === cwd)
    .map((task) => projectsStore.sessionTitleOf(task.id, task.title))
  for (const key of pendingCopyNames) {
    const [scope, name] = key.split('\u0000')
    if (scope === cwd) names.push(name)
  }
  return names
}

/**
 * 复制会话：整段历史落成一份独立的新会话文件，随后立即打开副本。
 *
 * 与「另存为新会话」（omp fork）的区别：
 * - fork 把**当前进程**搬去新文件并写 `parentSession`，侧栏按家族折叠后只剩一条；
 * - 这里副本是独立根，原会话照常运行，两条都在侧栏、各自往下处理依赖同一份上下文的问题。
 *
 * 副本是文件快照：正在跑的会话末行若是半行会被丢弃（omp 正在 append）。
 */
async function copySessionTask(task: { id: string; title: string; cwd: string; file: string }) {
  if (!task.file) {
    toast(`${t('omp.copySessionFailed')}${t('omp.copySessionNoFile')}`, { type: 'error' })
    return
  }
  try {
    const meta = await copySession(task.file)
    // 副本文件名里的标题槽与原会话一致（定宽 256 字节不重排）：只能靠本地显示名区分两条
    const base = projectsStore.sessionTitleOf(task.id, task.title)
    const name = nextCopyName(base, takenCopyNames(task.cwd))
    projectsStore.setSessionName(meta.id, name)
    pendingCopyNames.add(`${task.cwd}\u0000${name}`)
    await tasksStore.loadTasks(true).catch(() => undefined)
    toast(t('omp.sessionCopied'), { type: 'success' })
    openTask(meta.id, meta.cwd || task.cwd)
  } catch (error) {
    toast(`${t('omp.copySessionFailed')}${error instanceof Error ? error.message : String(error)}`, { type: 'error' })
  }
}

/**
 * 单条会话同步：打包这一条并推到远端。
 *
 * 运行中的会话直接拒——文件正在被写，打包会拿到半截内容，落地后是残缺会话。
 * 这与「项目级同步」跳过运行中会话是同一条规则，只是这里给用户一个明确的提示。
 */
async function syncSingleSession(task: { id: string; title: string; cwd: string; file: string }) {
  if (!task.file) {
    toast(t('omp.sessionSyncNoFile'), { type: 'warning' })
    return
  }
  if (isTaskAlive(task.id)) {
    toast(t('omp.sessionSyncRunning'), { type: 'warning' })
    return
  }
  try {
    const identity = await resolveProjectIdentity(task.cwd)
    await pushOne({ id: task.id, title: task.title, cwd: task.cwd, file: task.file }, identity)
    toast(t('omp.sessionSyncOneDone'), { type: 'success' })
  } catch (error) {
    toast(`${t('omp.sessionSyncPushFailed')}：${error instanceof Error ? error.message : String(error)}`, {
      type: 'error',
    })
  }
}

async function archiveSession(task: { id: string; title: string; cwd: string; file: string }) {
  // 运行中的会话不允许归档（含 awaitingResponse 空窗）：归档要先杀进程，等于打断执行
  if (isTaskBusy(task.id)) {
    toast(t('omp.archiveSessionRunning'), { type: 'warning' })
    return
  }
  const confirmed = await confirmDialog({
    title: t('omp.menuArchiveSession'),
    message: projectsStore.recycleBinEnabled
      ? t('omp.archiveSessionBinConfirm', { name: task.title, n: projectsStore.recycleRetentionDays, entry: t('omp.recycleBinEntry') })
      : t('omp.archiveSessionNoBinConfirm', { name: task.title }),
    type: projectsStore.recycleBinEnabled ? 'warning' : 'error',
  })
  if (!confirmed) return
  // 确认框打开期间会话可能起跑；破坏性动作前必须按最新 busy 状态再拦一次。
  if (isTaskBusy(task.id)) {
    toast(t('omp.archiveSessionRunning'), { type: 'warning' })
    return
  }
  // 归档会话前先结束后台进程：归档后条目不可见，留着进程没有任何入口能关它
  killTaskSession(task.id)
  projectsStore.archiveSession(task)
  if (projectsStore.recycleBinEnabled) {
    toast(t('omp.archivedToBin'), { type: 'success' })
  } else {
    await projectsStore.deleteSessionForever(task.id)
    toast(t('omp.deletedForever'), { type: 'info' })
  }
}
</script>

<template>
  <div class="wb-sidebar">
    <!-- deep：整行空白处（含弹性占位）都是 Tauri 拖拽区，按钮/链接自动豁免 -->
    <div class="wb-logo" data-tauri-drag-region="deep">
      <!-- 应用标识：顶排左侧、弹性占位之前（唯一不参与交互的装饰位；侧栏过窄时按 @container 退场） -->
      <img class="wb-app-mark" :src="appMarkUrl" alt="" aria-hidden="true" />
      <span class="wb-logo-flex" />
      <!-- 顺序：主题切换 → 工作流中心 → 帮助 → 用量统计 → 回收站 → 设置 → 收起侧栏
           （工作流/帮助紧跟主题：都是「看一眼」类入口，收起放最外侧）。
           整组独立成 .wb-logo-tools：组内间距比行间距更紧，7 枚键才放得下。 -->
      <div class="wb-logo-tools">
        <MyTooltip :content="globalStore.isDark ? t('nav.switchDark') : t('nav.switchLight')" placement="bottom">
          <button
            type="button"
            class="wb-tool-btn"
            :aria-label="globalStore.isDark ? t('nav.switchDark') : t('nav.switchLight')"
            @click="globalStore.toggleTheme()"
          >
            <MyIcon :name="globalStore.isDark ? 'Sunny' : 'Moon'" />
          </button>
        </MyTooltip>
        <MyTooltip :content="t('omp.workflowCenterTitle')" placement="bottom">
          <button
            type="button"
            class="wb-tool-btn"
            :aria-label="t('omp.workflowCenterTitle')"
            @click="openWorkflowCenter"
          >
            <MyIcon name="List" />
          </button>
        </MyTooltip>
        <!-- 帮助 = 快捷键清单：一半条目是全局键，放顶排不依赖会话态 -->
        <MyPopover placement="bottom-start" trigger="click" :width="330">
          <button type="button" class="wb-tool-btn" :aria-label="t('omp.shortcuts')">
            <MyIcon name="Unknown" :label="t('omp.shortcuts')" />
          </button>
          <template #content>
            <div class="shortcut-list">
              <div v-for="row in shortcutRows" :key="row.keys" class="shortcut-row">
                <kbd>{{ row.keys }}</kbd>
                <span>{{ row.label }}</span>
              </div>
              <p class="shortcut-hint">{{ t('omp.shortcutsHint') }}</p>
            </div>
          </template>
        </MyPopover>
        <MyTooltip :content="t('omp.usageTitle')" placement="bottom">
          <button type="button" class="wb-tool-btn" :aria-label="t('omp.usageTitle')" @click="openUsage">
            <MyIcon name="DataLine" />
          </button>
        </MyTooltip>
        <MyTooltip :content="t('omp.recycleBin')" placement="bottom">
          <button type="button" class="wb-tool-btn" :aria-label="t('omp.recycleBin')" @click="recycleVisible = true">
            <MyIcon name="TrashRecycle" />
          </button>
        </MyTooltip>
        <MyTooltip :content="t('menu.settings')" placement="bottom">
          <button type="button" class="wb-tool-btn" :aria-label="t('menu.settings')" @click="openSettings">
            <MyIcon name="Setting" />
          </button>
        </MyTooltip>
        <MyTooltip :content="t('omp.sidebarCollapse')" placement="bottom">
          <button
            type="button"
            class="wb-tool-btn"
            :aria-label="t('omp.sidebarCollapse')"
            :aria-expanded="!globalStore.isCollapse"
            @click="settings.toggleSidebar()"
          >
            <MyIcon name="PanelLeftClose" />
          </button>
        </MyTooltip>
      </div>
    </div>

    <div class="wb-actions">
      <button type="button" class="wb-action" @click="newTask">
        <MyIcon name="Plus" class="wb-action-icon" />
        <span class="wb-action-label">{{ t('omp.newTask') }}</span>
        <kbd class="wb-kbd">Ctrl+N</kbd>
      </button>
      <button type="button" class="wb-action" @click="openSearch">
        <MyIcon name="Search" class="wb-action-icon" />
        <span class="wb-action-label">{{ t('omp.search') }}</span>
        <kbd class="wb-kbd">Ctrl+K</kbd>
      </button>
      <button type="button" class="wb-action" @click="flowLibraryOpen = true">
        <MyIcon name="Collection" class="wb-action-icon" />
        <span class="wb-action-label">{{ t('omp.flowLibrary') }}</span>
        <span v-if="flowStore.pendingCount" class="wb-action-badge">{{ flowStore.pendingCount }}</span>
      </button>
      <button type="button" class="wb-action" @click="schedulesOpen = true">
        <MyIcon name="AlarmClock" class="wb-action-icon" />
        <span class="wb-action-label">{{ t('omp.schedSidebar') }}</span>
      </button>
    </div>

    <!-- 排序规则：按项目（分组，可拖动排序）/ 按时间（打平，最近执行在前） -->
    <div class="wb-view">
      <div class="wb-view-seg">
        <MySegmented
          :model-value="projectsStore.sidebarView"
          :options="viewOptions"
          size="small"
          block
          @update:model-value="onViewChange"
        />
      </div>
      <!-- 定位当前会话：展开所属项目并滚动到那一行（多项目/长列表时快速找到当前会话）。
           纯本地操作（展开分组 + 滚动），不碰命令层，任何运行时都可用 -->
      <MyTooltip :content="t('omp.locateSession')" placement="bottom">
        <button type="button" class="wb-tool-btn" :aria-label="t('omp.locateSession')" @click="locateActiveSession">
          <MyIcon name="Aim" />
        </button>
      </MyTooltip>
      <!-- 手动刷新：与 60s 自动刷新同一条路径（强制重扫） -->
      <MyTooltip v-if="canRefreshSessions" :content="t('common.refresh')" placement="bottom">
        <button
          type="button"
          class="wb-tool-btn"
          :aria-label="t('common.refresh')"
          :disabled="tasksStore.refreshing"
          @click="tasksStore.loadTasks(true)"
        >
          <MyIcon
            :name="tasksStore.refreshing ? 'Loading' : 'Refresh'"
            :class="{ 'is-busy': tasksStore.refreshing }"
            :spin="tasksStore.refreshing"
          />
        </button>
      </MyTooltip>
      <!-- 全部收起 / 全部展开：同一枚按钮按状态自切换；按项目视图折项目、按标签视图折标签组，
           时间视图与空列表下不出现 -->
      <MyTooltip
        v-if="foldAllVisible"
        :content="foldAllCollapsed ? t('omp.expandAllProjects') : t('omp.collapseAllProjects')"
        placement="bottom"
      >
        <button
          type="button"
          class="wb-tool-btn"
          :aria-label="foldAllCollapsed ? t('omp.expandAllProjects') : t('omp.collapseAllProjects')"
          :aria-expanded="!foldAllCollapsed"
          @click="toggleFoldAll"
        >
          <MyIcon :name="foldAllCollapsed ? 'ChevronRight' : 'ChevronDown'" />
        </button>
      </MyTooltip>
    </div>

    <div class="wb-list" :aria-busy="tasksStore.loading || tasksStore.refreshing" v-loading="tasksStore.loading">
      <div v-if="tasksStore.error" class="wb-list-error" role="alert" aria-atomic="true">
        <span class="wb-list-error-text">{{ tasksStore.error }}</span>
        <MyButton
          v-if="tasksStore.retryable"
          size="small"
          variant="secondary"
          :loading="tasksStore.refreshing"
          @click="tasksStore.loadTasks(true)"
        >
          {{ t('common.retry') }}
        </MyButton>
      </div>

      <MyResultState
        v-if="!tasksStore.error && visibleGroups.length === 0"
        type="empty"
        :title="t('omp.noTasks')"
        description=""
        compact
      />

      <!-- 按项目：项目可按住手柄拖动排序（顺序持久化） -->
      <MyDraggableList
        v-if="projectsStore.sidebarView === 'project'"
        :model-value="visibleGroups"
        item-key="cwd"
        handle-only
        class="wb-groups"
        @update:model-value="onProjectReorder"
      >
        <template #default="{ item: group, dragging, handleProps }">
          <div class="wb-group" :class="{ 'is-dragging': dragging }">
            <MyDropdown
              :ref="(el: unknown) => setMenuRef('project:' + group.cwd, el)"
              :items="projectMenuItems(group)"
              trigger="contextmenu"
              @visible-change="(visible: boolean) => onMenuVisibleChange(visible, 'project:' + group.cwd)"
              @command="(item: MyDropdownItem) => onProjectCommand(item, group.cwd)"
            >
              <!-- 「颜色标注」一级项展开二级色板：8 个色名塞进主菜单会把整份菜单
                   顶出矮窗口（用户 2026-11-20 反馈），这里换成 hover 展开的二级面板。
                   挂在默认插槽下的 #item 作用域插槽里：MyDropdown 的 #item 每个菜单行
                   都会走一遍，只对哨兵项替换内容，其余行仍走 MyDropdown 的默认渲染。 -->
              <template #item="{ item }">
                <SidebarLabelSubmenu
                  v-if="item.command === LABEL_SUBMENU_COMMAND && openMenuKey === 'project:' + group.cwd"
                  :current="projectsStore.projectLabelOf(group.cwd)"
                  scope="project"
                  :label="item.label ?? ''"
                  @command="(sub: MyDropdownItem) => applyProjectLabel(group.cwd, sub)"
                />
                <template v-else>{{ item.label }}</template>
              </template>
              <div
                class="wb-group-head"
                :class="{ 'has-label': Boolean(projectsStore.projectLabelOf(group.cwd)) }"
                :style="projectHeadStyle(group.cwd)"
              >
                <!-- 拖动手柄与折叠按钮同级，避免 button 内再嵌交互控件。 -->
                <span class="drag-grip wb-group-grip" :title="t('omp.dragToReorder')" v-bind="handleProps" />
                <button
                  type="button"
                  class="wb-group-title"
                  :title="group.cwd"
                  :aria-expanded="!projectsStore.isGroupCollapsed(group.cwd)"
                  :aria-controls="projectPanelId(group.cwd)"
                  @click="toggleGroupCollapse(group.cwd)"
                >
                  <!-- 折叠箭头：展开朝下、折叠朝右（直接切图标，不再用 transform 旋转） -->
                  <MyIcon
                    :name="projectsStore.isGroupCollapsed(group.cwd) ? 'ChevronRight' : 'ChevronDown'"
                    class="wb-group-caret"
                  />
                  <ProjectTypeBadge v-if="!group.remote" :type="group.type" />
                  <MyIcon v-else :name="brandIconOf(group.remote)" class="wb-group-remote" :label="t('omp.remoteDev.iconLabel', { backend: brandNameOf(group.remote) })" :title="t('omp.remoteDev.iconLabel', { backend: brandNameOf(group.remote) })" />
                  <!-- 置顶标记紧跟类型标签，避免挤在项目名末尾（会话置顶同款 Top） -->
                  <MyIcon
                    v-if="projectsStore.isProjectPinned(group.cwd)"
                    name="Top"
                    class="wb-group-top"
                    :title="t('omp.taskPin')"
                  />
                  <span class="wb-group-name">{{ group.project }}</span>
                  <!-- 已绑定专家团：项目名前的机器人图标（悬停给出团成员数） -->
                  <MyIcon
                    v-if="expertTeamCountOf(group.cwd)"
                    name="Bot"
                    class="wb-group-bot"
                    role="img"
                    :title="t('omp.projectExpertTeamsBadge', { n: expertTeamCountOf(group.cwd) })"
                    :aria-label="t('omp.projectExpertTeamsBadge', { n: expertTeamCountOf(group.cwd) })"
                  />
                </button>
                <!-- 右侧读数区：三档状态计数（绿运行中 / 黄已完成 / 红失败）+ 会话总数，
                     整组顶到行尾。auto 外边距挂在这层：计数框自身的 auto 只能有一段
                     生效，徽标插进来后两组数字会被分开推到两端。
                     三档固定顺序，0 的档不占位；裸数字对读屏没有意义，故每档都给
                     对象化名称（点本身是装饰，aria-hidden）。 -->
                <span class="wb-group-metrics">
                  <template v-for="state in PROJECT_STATE_ORDER" :key="state">
                    <span
                      v-if="stateCountsOf(group)[state]"
                      class="wb-group-state"
                      :class="`is-${state}`"
                      role="img"
                      :aria-label="t(PROJECT_STATE_LABEL_KEY[state], { n: stateCountsOf(group)[state] })"
                      :title="t(PROJECT_STATE_LABEL_KEY[state], { n: stateCountsOf(group)[state] })"
                    >
                      <span
                        class="wb-group-state-dot"
                        :class="{ 'is-pulse': state === 'running' }"
                        aria-hidden="true"
                      />
                      {{ stateCountsOf(group)[state] }}
                    </span>
                  </template>
                  <!-- 会话数独立成框，钉在 + 号前：原来它挤在项目名尾巴上，量级与名字糊成一片 -->
                  <span class="wb-group-count">{{ group.tasks.length }}</span>
                </span>
                <!-- 项目文件树：展开副窗口的「项目」tab（标签编辑已并入「修改项目」弹窗）。 -->
                <MyTooltip :content="t('omp.openFileTree')" placement="bottom">
                  <button
                    type="button"
                    class="wb-group-tool"
                    :aria-label="`${t('omp.openFileTree')}: ${group.project}`"
                    @click="openFileTree(remoteWorkspaceOfGroup(group) ?? group.cwd, group.cwd)"
                  >
                    <MyIcon name="FileTree" />
                  </button>
                </MyTooltip>
                <MyTooltip :content="t('omp.newSessionInProject')" placement="bottom">
                  <button
                    type="button"
                    class="wb-group-add"
                    :aria-label="`${t('omp.newSessionInProject')}: ${group.project}`"
                    @click="newSessionInProject(remoteWorkspaceOfGroup(group) ?? group.cwd, group.cwd)"
                  >
                    <MyIcon name="Plus" />
                  </button>
                </MyTooltip>
              </div>
            </MyDropdown>
            <div :id="projectPanelId(group.cwd)" class="wb-group-panel">
              <template v-if="!projectsStore.isGroupCollapsed(group.cwd)">
                <!-- 项目标签行：只渲染标签本身，无标签时整行不占高度；
                     编辑入口在组头 + 号左侧，常驻可发现 -->
                <div v-if="batchCwd !== group.cwd && group.tags.length" class="wb-group-tags">
                  <span v-for="tag in group.tags" :key="tag" class="wb-group-tag">{{ tag }}</span>
                </div>
                <!-- 批量归档操作条：全选开关 + 已选计数 + 取消 / 归档所选。
                     分母是「可选数」而非总数：运行中的会话不可选，拿总数当分母会
                     让全选永远差几个、勾不到满，用户以为漏了。 -->
                <div v-if="batchCwd === group.cwd" class="wb-batch">
                  <MyCheckbox
                    :model-value="selectableTotalOf(group) > 0 && batchSelected.size === selectableTotalOf(group)"
                    :indeterminate="batchSelected.size > 0 && batchSelected.size < selectableTotalOf(group)"
                    :aria-label="t('omp.batchSelectAll')"
                    bare
                    @update:model-value="(value: boolean | Array<string | number | boolean>) => setBatchSelectAll(group, value === true)"
                  />
                  <span class="wb-batch-count">
                    {{ t('omp.batchSelectedCount', { n: batchSelected.size, total: selectableTotalOf(group) }) }}
                    <!-- 有运行中会话被排除时明说：用户看得见「为什么少了几条」 -->
                    <span v-if="runningCountOf(group)" class="wb-batch-running">
                      {{ t('omp.batchRunningExcluded', { n: runningCountOf(group) }) }}
                    </span>
                  </span>
                  <div class="wb-batch-actions">
                    <MyButton size="small" variant="ghost" @click="exitBatchMode">
                      {{ t('common.cancel') }}
                    </MyButton>
                    <MyButton size="small" :disabled="batchSelected.size === 0" @click="confirmBatchArchive">
                      {{ t('omp.batchArchiveSelected') }}
                    </MyButton>
                  </div>
                </div>
                <!-- 会话全部归档的空分组：项目保留在侧栏，归档与否由用户决定；
                     从未产生过会话的新项目走另一条文案（不是「归档」，是「还没开始」）。 -->
                <p v-else-if="group.tasks.length === 0" class="wb-group-empty">
                  <template v-if="group.fresh">
                    {{ t('omp.projectNoSessions') }}
                    <button type="button" class="wb-group-empty-link" @click="newSessionInProject(remoteWorkspaceOfGroup(group) ?? group.cwd, group.cwd)">
                      {{ t('omp.newSessionInProject') }}
                    </button>
                  </template>
                  <template v-else>
                    {{ t('omp.allSessionsArchived') }}
                    <button type="button" class="wb-group-empty-link" @click="recycleVisible = true">
                      {{ t('omp.recycleBin') }}
                    </button>
                  </template>
                </p>
                <SidebarSessionRow
                  v-for="task in visibleTasksOf(group)"
                  :key="task.id"
                  :task="task"
                  :active="activeTaskId === task.id"
                  :pinned="projectsStore.isSessionPinned(task.id)"
                  :label="projectsStore.sessionLabelOf(task.id)"
                  :alive="isTaskAlive(task.id)"
                  :awaiting-input="sessionAwaitingInput(task.id)"
                  :keep-alive="isSessionKeepAlive(task.id)"
                  :run-state="sessionRunState(task.id)"
                  :run-title="sessionRunTitle(task.id)"
                  :time-text="timeLabel(task.modified)"
                  :persona="sessionPersonaLabel(task.id)"
                  :remote-label="task.remoteHostName || remoteIdentityOfTask(task.id)?.hostId"
                  :remote-tip="task.remoteWorkspace || remoteIdentityOfTask(task.id)?.workspace"
                  :selectable="batchCwd === group.cwd"
                  :selected="batchSelected.has(task.id)"
                  :menu-items="sessionMenuItems(task.id)"
                  :register-menu="(el: unknown) => setMenuRef('session:' + task.id, el)"
                  :on-menu-visible="(visible: boolean) => onMenuVisibleChange(visible, 'session:' + task.id)"
                  @open="openTask(task.id, task.cwd)"
                  @select="toggleBatchSelect(task.id)"
                  @kill="killSession(task.id)"
                  @command="(item: MyDropdownItem) => onTaskCommand(item, task)"
                >
                  <template #menu-item="{ item }">
                    <SidebarLabelSubmenu
                      v-if="item.command === LABEL_SUBMENU_COMMAND && openMenuKey === 'session:' + task.id"
                      :current="projectsStore.sessionLabelOf(task.id)"
                      scope="session"
                      :label="item.label ?? ''"
                      @command="(sub: MyDropdownItem) => applyLabel(task, sub)"
                    />
                    <template v-else>{{ item.label }}</template>
                  </template>
                </SidebarSessionRow>
                <button
                  v-if="hasHiddenTasks(group) && !expandedGroups.has(group.cwd) && batchCwd !== group.cwd"
                  type="button"
                  class="wb-group-more"
                  @click="toggleGroupExpand(group.cwd)"
                >
                  {{ t('omp.showMoreTasks', { n: group.tasks.length }) }}
                </button>
                <button
                  v-else-if="expandedGroups.has(group.cwd)"
                  type="button"
                  class="wb-group-more"
                  @click="toggleGroupExpand(group.cwd)"
                >
                  {{ t('omp.showLessTasks') }}
                </button>
              </template>
            </div>
          </div>
        </template>
      </MyDraggableList>

      <!-- 按标签：标签做顶层（同级可拖动排序、可折叠），项目做第二层（同一标签下可拖动排序）。
           同一项目带多个标签会在多个标签组下重复出现；两层顺序各自持久化，互不影响。 -->
      <div v-else-if="projectsStore.sidebarView === 'tag'" class="wb-tagview">
        <MyDraggableList
          :model-value="tagGroups"
          item-key="tag"
          handle-only
          class="wb-tag-groups"
          @update:model-value="onTagReorder"
        >
          <template #default="{ item: tagGroup, dragging, handleProps }">
            <div class="wb-tag-group" :class="{ 'is-dragging': dragging }">
              <div class="wb-tag-head">
                <span class="drag-grip wb-group-grip" :title="t('omp.dragToReorder')" v-bind="handleProps" />
                <button
                  type="button"
                  class="wb-tag-title"
                  :aria-expanded="!projectsStore.isTagCollapsed(tagGroup.tag)"
                  @click="projectsStore.toggleTagCollapsed(tagGroup.tag)"
                >
                  <MyIcon
                    :name="projectsStore.isTagCollapsed(tagGroup.tag) ? 'ChevronRight' : 'ChevronDown'"
                    class="wb-group-caret"
                  />
                  <MyIcon v-if="tagGroup.tag !== UNTAGGED_KEY" name="CollectionTag" class="wb-tag-mark" />
                  <span class="wb-tag-name">{{ tagLabel(tagGroup.tag) }}</span>
                </button>
                <span class="wb-group-count">{{ tagGroup.projects.length }}</span>
              </div>
              <div v-if="!projectsStore.isTagCollapsed(tagGroup.tag)" class="wb-tag-body">
                <MyDraggableList
                  :model-value="tagGroup.projects"
                  item-key="cwd"
                  handle-only
                  class="wb-tag-projects"
                  @update:model-value="(items: Array<{ cwd: string }>) => onTagProjectReorder(tagGroup.tag, items)"
                >
                  <template #default="{ item: group, dragging: projectDragging, handleProps: projectHandle }">
                    <div class="wb-tag-project" :class="{ 'is-dragging': projectDragging }">
                      <MyDropdown
                        :ref="(el: unknown) => setMenuRef('tag:' + tagGroup.tag + ':' + group.cwd, el)"
                        :items="projectMenuItems(group)"
                        trigger="contextmenu"
                        @visible-change="
                          (visible: boolean) => onMenuVisibleChange(visible, 'tag:' + tagGroup.tag + ':' + group.cwd)
                        "
                        @command="(item: MyDropdownItem) => onProjectCommand(item, group.cwd)"
                      >
                        <template #item="{ item }">
                          <SidebarLabelSubmenu
                            v-if="
                              item.command === LABEL_SUBMENU_COMMAND &&
                              openMenuKey === 'tag:' + tagGroup.tag + ':' + group.cwd
                            "
                            :current="projectsStore.projectLabelOf(group.cwd)"
                            scope="project"
                            :label="item.label ?? ''"
                            @command="(sub: MyDropdownItem) => applyProjectLabel(group.cwd, sub)"
                          />
                          <template v-else>{{ item.label }}</template>
                        </template>
                        <div
                          class="wb-tag-project-head"
                          :class="{ 'has-label': Boolean(projectsStore.projectLabelOf(group.cwd)) }"
                          :style="projectHeadStyle(group.cwd)"
                          :title="group.cwd"
                        >
                          <span class="drag-grip wb-group-grip" :title="t('omp.dragToReorder')" v-bind="projectHandle" />
                          <!-- 项目子头与项目视图组头同语义：点击折叠/展开该项目下的会话。
                               右侧读数与操作入口也一一对齐（三档状态计数 + 会话总数 +
                               标签编辑铅笔 + 新建会话）——两个视图只是归并方式不同，
                               项目这一层的可操作项必须一致。 -->
                          <button
                            type="button"
                            class="wb-tag-project-title"
                            :aria-expanded="!projectsStore.isGroupCollapsed(group.cwd)"
                            :aria-controls="tagProjectPanelId(tagGroup.tag, group.cwd)"
                            @click="toggleGroupCollapse(group.cwd)"
                          >
                            <MyIcon
                              :name="projectsStore.isGroupCollapsed(group.cwd) ? 'ChevronRight' : 'ChevronDown'"
                              class="wb-group-caret"
                            />
                            <ProjectTypeBadge v-if="!group.remote" :type="group.type" />
                            <MyIcon v-else :name="brandIconOf(group.remote)" class="wb-group-remote" :label="t('omp.remoteDev.iconLabel', { backend: brandNameOf(group.remote) })" :title="t('omp.remoteDev.iconLabel', { backend: brandNameOf(group.remote) })" />
                            <!-- 与项目视图组头同款：置顶图标紧跟类型标签 -->
                            <MyIcon
                              v-if="projectsStore.isProjectPinned(group.cwd)"
                              name="Top"
                              class="wb-group-top"
                              :title="t('omp.taskPin')"
                            />
                            <span class="wb-tag-project-name">{{ group.project }}</span>
                            <MyIcon
                              v-if="expertTeamCountOf(group.cwd)"
                              name="Bot"
                              class="wb-group-bot"
                              role="img"
                              :title="t('omp.projectExpertTeamsBadge', { n: expertTeamCountOf(group.cwd) })"
                              :aria-label="t('omp.projectExpertTeamsBadge', { n: expertTeamCountOf(group.cwd) })"
                            />
                          </button>
                          <span class="wb-group-metrics">
                            <template v-for="state in PROJECT_STATE_ORDER" :key="state">
                              <span
                                v-if="stateCountsOf(group)[state]"
                                class="wb-group-state"
                                :class="`is-${state}`"
                                role="img"
                                :aria-label="t(PROJECT_STATE_LABEL_KEY[state], { n: stateCountsOf(group)[state] })"
                                :title="t(PROJECT_STATE_LABEL_KEY[state], { n: stateCountsOf(group)[state] })"
                              >
                                <span
                                  class="wb-group-state-dot"
                                  :class="{ 'is-pulse': state === 'running' }"
                                  aria-hidden="true"
                                />
                                {{ stateCountsOf(group)[state] }}
                              </span>
                            </template>
                            <span class="wb-group-count">{{ group.tasks.length }}</span>
                          </span>
                          <MyTooltip :content="t('omp.openFileTree')" placement="bottom">
                            <button
                              type="button"
                              class="wb-group-tool"
                              :aria-label="`${t('omp.openFileTree')}: ${group.project}`"
                              @click="openFileTree(remoteWorkspaceOfGroup(group) ?? group.cwd, group.cwd)"
                            >
                              <MyIcon name="FileTree" />
                            </button>
                          </MyTooltip>
                          <MyTooltip :content="t('omp.newSessionInProject')" placement="bottom">
                            <button
                              type="button"
                              class="wb-group-add"
                              :aria-label="`${t('omp.newSessionInProject')}: ${group.project}`"
                              @click="newSessionInProject(remoteWorkspaceOfGroup(group) ?? group.cwd, group.cwd)"
                            >
                              <MyIcon name="Plus" />
                            </button>
                          </MyTooltip>
                        </div>
                      </MyDropdown>
                      <div :id="tagProjectPanelId(tagGroup.tag, group.cwd)" class="wb-tag-project-body">
                        <template v-if="!projectsStore.isGroupCollapsed(group.cwd)">
                          <!-- 批量归档操作条与空态：与项目视图组内同款（此前挂在标签视图顶部，
                               目标项目的操作条离勾选行隔了整个标签组，改回随项目子头就地出现） -->
                          <div v-if="batchCwd === group.cwd" class="wb-batch">
                            <MyCheckbox
                              :model-value="selectableTotalOf(group) > 0 && batchSelected.size === selectableTotalOf(group)"
                              :indeterminate="batchSelected.size > 0 && batchSelected.size < selectableTotalOf(group)"
                              :aria-label="t('omp.batchSelectAll')"
                              bare
                              @update:model-value="(value: boolean | Array<string | number | boolean>) => setBatchSelectAll(group, value === true)"
                            />
                            <span class="wb-batch-count">
                              {{ t('omp.batchSelectedCount', { n: batchSelected.size, total: selectableTotalOf(group) }) }}
                              <span v-if="runningCountOf(group)" class="wb-batch-running">
                                {{ t('omp.batchRunningExcluded', { n: runningCountOf(group) }) }}
                              </span>
                            </span>
                            <div class="wb-batch-actions">
                              <MyButton size="small" variant="ghost" @click="exitBatchMode">
                                {{ t('common.cancel') }}
                              </MyButton>
                              <MyButton size="small" :disabled="batchSelected.size === 0" @click="confirmBatchArchive">
                                {{ t('omp.batchArchiveSelected') }}
                              </MyButton>
                            </div>
                          </div>
                          <p v-else-if="group.tasks.length === 0" class="wb-group-empty">
                            {{ t('omp.allSessionsArchived') }}
                            <button type="button" class="wb-group-empty-link" @click="recycleVisible = true">
                              {{ t('omp.recycleBin') }}
                            </button>
                          </p>
                          <SidebarSessionRow
                            v-for="task in visibleTasksOf(group)"
                            :key="task.id"
                            :task="task"
                            :active="activeTaskId === task.id"
                            :pinned="projectsStore.isSessionPinned(task.id)"
                            :label="projectsStore.sessionLabelOf(task.id)"
                            :alive="isTaskAlive(task.id)"
                            :awaiting-input="sessionAwaitingInput(task.id)"
                            :keep-alive="isSessionKeepAlive(task.id)"
                            :run-state="sessionRunState(task.id)"
                            :run-title="sessionRunTitle(task.id)"
                            :time-text="timeLabel(task.modified)"
                            :persona="sessionPersonaLabel(task.id)"
                            :remote-label="task.remoteHostName || remoteIdentityOfTask(task.id)?.hostId"
                            :remote-tip="task.remoteWorkspace || remoteIdentityOfTask(task.id)?.workspace"
                            :selectable="batchCwd === group.cwd"
                            :selected="batchSelected.has(task.id)"
                            :menu-items="sessionMenuItems(task.id)"
                            :register-menu="(el: unknown) => setMenuRef('session:' + task.id, el)"
                            :on-menu-visible="(visible: boolean) => onMenuVisibleChange(visible, 'session:' + task.id)"
                            @open="openTask(task.id, task.cwd)"
                            @select="toggleBatchSelect(task.id)"
                            @kill="killSession(task.id)"
                            @command="(item: MyDropdownItem) => onTaskCommand(item, task)"
                          >
                            <template #menu-item="{ item }">
                              <SidebarLabelSubmenu
                                v-if="item.command === LABEL_SUBMENU_COMMAND && openMenuKey === 'session:' + task.id"
                                :current="projectsStore.sessionLabelOf(task.id)"
                                scope="session"
                                :label="item.label ?? ''"
                                @command="(sub: MyDropdownItem) => applyLabel(task, sub)"
                              />
                              <template v-else>{{ item.label }}</template>
                            </template>
                          </SidebarSessionRow>
                          <button
                            v-if="hasHiddenTasks(group) && !expandedGroups.has(group.cwd) && batchCwd !== group.cwd"
                            type="button"
                            class="wb-group-more"
                            @click="toggleGroupExpand(group.cwd)"
                          >
                            {{ t('omp.showMoreTasks', { n: group.tasks.length }) }}
                          </button>
                          <button
                            v-else-if="expandedGroups.has(group.cwd)"
                            type="button"
                            class="wb-group-more"
                            @click="toggleGroupExpand(group.cwd)"
                          >
                            {{ t('omp.showLessTasks') }}
                          </button>
                        </template>
                      </div>
                    </div>
                  </template>
                </MyDraggableList>
              </div>
            </div>
          </template>
        </MyDraggableList>
      </div>

      <!-- 按时间：不分项目，全部会话按最近执行时间从新到旧（标题下标注所属项目） -->
      <div v-else class="wb-timeline">
        <!-- 批量归档选择态在时间视图同样生效：操作条置顶常驻，只有目标项目的行带选框 -->
        <div v-if="batchActive" class="wb-batch wb-batch--timeline">
          <span class="wb-batch-count">
            {{ t('omp.batchSelectedCount', { n: batchSelected.size, total: batchSelectableTotal }) }}
            <span v-if="batchRunningCount" class="wb-batch-running">
              {{ t('omp.batchRunningExcluded', { n: batchRunningCount }) }}
            </span>
          </span>
          <div class="wb-batch-actions">
            <MyButton size="small" variant="ghost" @click="exitBatchMode">
              {{ t('common.cancel') }}
            </MyButton>
            <MyButton size="small" :disabled="batchSelected.size === 0" @click="confirmBatchArchive">
              {{ t('omp.batchArchiveSelected') }}
            </MyButton>
          </div>
        </div>
        <SidebarSessionRow
          v-for="entry in visibleTimeEntries"
          :key="entry.task.id"
          :task="entry.task"
          :active="activeTaskId === entry.task.id"
          :pinned="projectsStore.isSessionPinned(entry.task.id)"
          :label="projectsStore.sessionLabelOf(entry.task.id)"
          :alive="isTaskAlive(entry.task.id)"
          :awaiting-input="sessionAwaitingInput(entry.task.id)"
          :keep-alive="isSessionKeepAlive(entry.task.id)"
          :run-state="sessionRunState(entry.task.id)"
          :run-title="sessionRunTitle(entry.task.id)"
          :time-text="timeLabel(entry.task.modified)"
          :persona="sessionPersonaLabel(entry.task.id)"
          :project-name="projectsStore.projectNameOf(entry.task.remoteHostId ? entry.task.cwd : entry.cwd)"
          :remote-label="entry.task.remoteHostName || remoteIdentityOfTask(entry.task.id)?.hostId"
          :remote-tip="entry.task.remoteWorkspace || remoteIdentityOfTask(entry.task.id)?.workspace"
          :selectable="batchCwd === entry.cwd"
          :selected="batchSelected.has(entry.task.id)"
          :menu-items="sessionMenuItems(entry.task.id)"
          :register-menu="(el: unknown) => setMenuRef('session:' + entry.task.id, el)"
          :on-menu-visible="(visible: boolean) => onMenuVisibleChange(visible, 'session:' + entry.task.id)"
          @open="openTask(entry.task.id, entry.cwd)"
          @select="toggleBatchSelect(entry.task.id)"
          @kill="killSession(entry.task.id)"
          @command="(item: MyDropdownItem) => onTaskCommand(item, entry.task)"
        >
          <template #menu-item="{ item }">
            <SidebarLabelSubmenu
              v-if="item.command === LABEL_SUBMENU_COMMAND && openMenuKey === 'session:' + entry.task.id"
              :current="projectsStore.sessionLabelOf(entry.task.id)"
              scope="session"
              :label="item.label ?? ''"
              @command="(sub: MyDropdownItem) => applyLabel(entry.task, sub)"
            />
            <template v-else>{{ item.label }}</template>
          </template>
        </SidebarSessionRow>
        <!-- 预览条数与分组视图同阈值（外加运行中的会话）：还有藏着的行才给分页入口 -->
        <button
          v-if="visibleTimeEntries.length < timeEntries.length && !timeExpanded"
          type="button"
          class="wb-group-more"
          @click="timeExpanded = true"
        >
          {{ t('omp.showMoreTasks', { n: timeEntries.length }) }}
        </button>
        <button
          v-else-if="timeExpanded"
          type="button"
          class="wb-group-more"
          @click="timeExpanded = false"
        >
          {{ t('omp.showLessTasks') }}
        </button>
      </div>

    </div>

    <!-- 今日用量（类型 / 模型）：页脚开关控制展开；收起即卸载、停止轮询 -->
    <TodayUsageWidget v-if="canShowUsageWidget && settings.usageWidgetOpen" />

    <!--
      页脚：版本号点击开「关于」/ 右侧信封开反馈。
      产品名已撤下，图形标识挪到本组件顶排最左端。
      版本号旁的小绿点表示「有新版本」（点版本号即可进入更新）。
      版本号右侧是本应用的 CPU / 内存占用（进程树口径），旁边一键释放空闲会话。
    -->
    <div class="wb-footer">
      <button
        type="button"
        class="wb-version"
        :aria-label="`${t('omp.aboutTitle')} v${appVersion}`"
        :title="t('omp.footerVersionHint')"
        @click="aboutOpen = true"
      >
        <span class="wb-version-text">v{{ appVersion }}</span>
      </button>
      <MyTooltip v-if="appUpdateAvailable" :content="t('omp.appUpdateDot', { version: appUpdateTag })" placement="top">
        <span class="wb-update-dot" />
      </MyTooltip>
      <!--
        占用读数：只读展示，不做点击动作（点击行为留给旁边的释放按钮）。
        CPU 首次采样没有基线，显示为「—」而不是假装 0。
        明细走 tooltip 的 content 插槽而不是纯文本 content：每项一行、名称与用量
        左右分开，纯文本气泡只能挤成一整段（单位也混在句子里读不出来）。
        底色走 effect="light"：跟随暗色/亮色与实心度设置，和下拉、对话框同一族。
      -->
      <el-tooltip
        v-if="perfAvailable"
        :trigger="['hover', 'focus']"
        placement="top-end"
        effect="light"
        popper-class="perf-panel-popper"
      >
        <!-- 可聚焦才能用键盘看到明细（hover-only 气泡对键盘用户不可达）。
             不加 role="button"：它不可点击，报成按钮反而误导。 -->
        <span class="wb-perf" tabindex="0" :aria-label="perfHeadText">
          <!-- Activity/Odometer 而不是 Cpu：仓库的图标契约把 Cpu 与人形图标
               同列黑名单（只有模型选择器与设置页两处白名单），页脚用不了。 -->
          <MyIcon name="Activity" />
          <span class="wb-perf-text">{{ perfCpuText }}</span>
          <MyIcon name="Odometer" />
          <span class="wb-perf-text">{{ perfMemoryText }}</span>
        </span>
        <!-- 内容走 content 插槽：tooltip 的 content 属性只能是一段文字，
             多行对齐的表格塞不进去。 -->
        <template #content>
          <AppPerfPanel
            :process-count="perfProcessCount"
            :working-set-bytes="perfWorkingSetBytes"
            :commit-bytes="perfCommitBytes"
            :categories="perfCategories"
            :top="perfTop"
            :sessions="perfSessions"
            :daemon-units="perfDaemonUnits"
            :daemon-available="perfDaemonAvailable"
            :session-titles="perfSessionTitles"
          />
        </template>
      </el-tooltip>
      <MyTooltip :content="t('omp.perfReleaseHint')" placement="top">
        <button
          type="button"
          class="wb-feedback"
          :disabled="releasing"
          :aria-label="t('omp.perfReleaseTitle')"
          @click="releaseIdleSessions"
        >
          <MyIcon name="Broom" />
        </button>
      </MyTooltip>
      <span class="wb-footer-flex" />
      <!-- 今日用量：展开 / 隐藏侧栏底部的用量模块（状态持久化）。展开时常驻强调色 + aria-pressed -->
      <MyTooltip
        v-if="canShowUsageWidget"
        :content="settings.usageWidgetOpen ? t('omp.todayUsageHide') : t('omp.todayUsageShow')"
        placement="top"
      >
        <button
          type="button"
          class="wb-feedback"
          :class="{ 'is-on': settings.usageWidgetOpen }"
          :aria-pressed="settings.usageWidgetOpen"
          :aria-label="settings.usageWidgetOpen ? t('omp.todayUsageHide') : t('omp.todayUsageShow')"
          @click="settings.usageWidgetOpen = !settings.usageWidgetOpen"
        >
          <MyIcon name="Histogram" />
        </button>
      </MyTooltip>
      <!--
        远程访问入口：默认灰色（未启用），启用后转绿。
        着色只读 remoteEnabled 这一个布尔，由 remote-index 的轮询快照写入，
        弹窗本体不进入口 chunk。
      -->
      <MyTooltip
        :content="remoteEnabled ? t('omp.remoteOn') : t('omp.remoteAccessEntry')"
        placement="top"
      >
        <button
          type="button"
          class="wb-feedback"
          :class="{ on: remoteEnabled }"
          :aria-label="t('omp.remoteAccessEntry')"
          @click="remoteAccessOpen = true"
        >
          <MyIcon name="MobilePhone" />
        </button>
      </MyTooltip>
      <MyTooltip :content="t('omp.feedbackTitle')" placement="top">
        <button type="button" class="wb-feedback" :aria-label="t('omp.feedbackTitle')" @click="feedbackOpen = true">
          <MyIcon name="Postcard" />
        </button>
      </MyTooltip>
    </div>

    <!-- 关于 / 反馈 / 远程访问：均为按需加载的弹窗（v-if 挂载，关闭即卸载） -->
    <AboutDialog v-if="aboutOpen" v-model="aboutOpen" />
    <AppFeedbackDialog v-if="feedbackOpen" v-model="feedbackOpen" />
    <RemoteAccessDialog v-if="remoteAccessOpen" v-model="remoteAccessOpen" />

    <MyDialog
      v-model="projectDialog.visible"
      :title="t('omp.menuProjectSettings')"
      width="min(620px, calc(100vw - 48px))"
      :confirm-text="t('common.save')"
      :cancel-text="t('common.cancel')"
      :confirm-disabled="projectDirsBlocked"
      @confirm="saveProjectDialog"
    >
      <div class="pd-field">
        <span class="pd-label">{{ t('omp.projectTypeLabel') }}</span>
        <div class="pd-types">
          <button
            v-for="option in typeOptions"
            :key="option.value"
            type="button"
            class="pd-type"
            :class="{ active: projectDialog.type === option.value }"
            @click="projectDialog.type = option.value"
          >
            <ProjectTypeBadge :type="option.value" />
          </button>
        </div>
      </div>
      <div class="pd-field">
        <span class="pd-label">{{ t('omp.projectNameLabel') }}</span>
        <div class="pd-main">
          <MyInput
            v-model="projectDialog.name"
            :placeholder="t('omp.projectNamePlaceholder')"
            maxlength="40"
          />
          <p v-if="projectNameConflict" class="pd-warn" role="status">{{ projectNameConflict }}</p>
        </div>
      </div>
      <div class="pd-field">
        <span class="pd-label">{{ t('omp.projectExpertTeamsLabel') }}</span>
        <ExpertTeamPicker v-model="projectDialog.expertAgentNames" :project-path="projectDialog.path" :active="projectDialog.visible" />
      </div>
      <div class="pd-field">
        <span class="pd-label">{{ t('omp.projectMainDirLabel') }}</span>
        <div class="pd-main">
          <p class="pd-hint" :title="projectDialog.path">{{ projectDialog.path }}</p>
          <p v-if="projectPathUnavailable" class="pd-warn" role="status">{{ t('omp.projectPathUnavailable') }}</p>
          <div class="pd-actions">
            <!-- 主目录只改地址不删除：它是项目的身份，删了项目就不存在。
                 走 repathProject 的完整搬家流程（确认 + 历史会话跟随）。 -->
            <MyButton size="small" variant="secondary" outline :disabled="repathing" @click="repathFromProjectDialog">
              {{ t('omp.menuRepathProject') }}
            </MyButton>
            <MyButton size="small" variant="ghost" outline :disabled="projectPathUnavailable" @click="openProjectDir(projectDialog.path)">
              {{ t('omp.projectDirsOpen') }}
            </MyButton>
          </div>
        </div>
      </div>
      <div class="pd-field">
        <span class="pd-label">{{ t('omp.projectDirsTitle') }}</span>
        <div class="pd-dirs">
          <p class="pd-dirs-hint">{{ t('omp.projectDirsHint') }}</p>
          <div v-if="projectDirsDraft.length" class="pd-dirs-list">
            <div v-for="dir in projectDirsDraft" :key="dir" class="pd-dir-row" :class="{ 'is-bad': projectDirsUnavailable.has(dir) }" :title="dir">
              <span class="pd-dir-name">{{ projectDirName(dir) }}</span>
              <span class="pd-dir-path">{{ dir }}</span>
              <MyButton
                size="small"
                variant="ghost"
                outline
                :disabled="projectDirsUnavailable.has(dir)"
                @click="openProjectDir(dir)"
              >
                {{ t('omp.projectDirsOpen') }}
              </MyButton>
              <MyButton
                size="small"
                variant="ghost-danger"
                :aria-label="t('omp.projectDirsRemove')"
                @click="removeProjectDir(dir)"
              >
                {{ t('omp.projectDirsRemove') }}
              </MyButton>
            </div>
            <p v-if="projectDirsBlocked" class="pd-warn" role="status">{{ t('omp.projectDirsUnavailable') }}</p>
          </div>
          <p v-else class="pd-dirs-empty">{{ t('omp.projectDirsEmpty') }}</p>
          <MyButton size="small" variant="secondary" outline :loading="addingProjectDir" @click="addProjectDir">
            {{ t('omp.projectDirsAdd') }}
          </MyButton>
        </div>
      </div>
      <!-- 标签：原「添加标签」独立弹窗并入这里（类型 / 名称 / 目录 / 标签同属一个项目的元数据，
           分三个入口只会让用户记不清哪件事归哪个入口）。 -->
      <div class="pd-field">
        <span class="pd-label">{{ t('omp.projectTagsTitle') }}</span>
        <div class="pd-tags">
          <MyInput
            v-model="projectTagsQuery"
            :placeholder="t('omp.projectTagsSearchPlaceholder')"
            maxlength="20"
          />
          <div v-if="projectTagsDraft.length" class="pd-tag-list">
            <MyTag v-for="tag in projectTagsDraft" :key="tag" size="small" closable @close="removeProjectTag(tag)">
              {{ tag }}
            </MyTag>
          </div>
          <span v-else class="pd-tags-empty">{{ t('omp.untaggedLabel') }}</span>
          <div v-if="projectTagCandidates.length" class="pd-tag-list">
            <button
              v-for="tag in projectTagCandidates"
              :key="tag"
              type="button"
              class="pd-tag-candidate"
              @click="addProjectTag(tag)"
            >
              + {{ tag }}
            </button>
          </div>
          <span v-else-if="!projectTagCanCreate" class="pd-tags-empty">{{ t('omp.projectTagsEmpty') }}</span>
          <MyButton v-if="projectTagCanCreate" size="small" variant="secondary" outline @click="createProjectTagFromQuery">
            {{ t('omp.projectTagsCreate', { name: projectTagsTrimmed }) }}
          </MyButton>
        </div>
      </div>
    </MyDialog>

    <RecycleBinDialog v-model="recycleVisible" />

    <!-- 流程库：可复用任务的统一入口（原 Agent 管理按钮位置） -->
    <FlowLibraryDialog
      v-if="flowLibraryOpen"
      v-model="flowLibraryOpen"
      :workspace="settings.activeWorkspace"
    />

    <!-- 定时任务管理：流程库入口下方按钮打开 -->
    <ScheduleManagerDialog v-model="schedulesOpen" />

    <!-- 项目右键 → 会话统计：该项目上下文 token 汇总 -->
    <SessionStatsDialog
      v-if="statsDialog.open"
      :model-value="statsDialog.open"
      :project-path="statsDialog.path"
      :project-name="projectsStore.projectNameOf(statsDialog.path)"
      @update:model-value="statsDialog.open = $event"
    />

    <!-- 会话同步：项目/会话右键「同步到远程」，或页脚入口（不带预选项目） -->
    <SessionSyncDialog
      v-if="sessionSyncOpen"
      :model-value="sessionSyncOpen"
      :workspace="sessionSyncTarget"
      @update:model-value="sessionSyncOpen = $event"
    />

    <!-- 项目右键 → 查看 worktree 列表：主检出 + 各分支工作树，可清理 omp 管理的目录 -->
    <WorktreeListDialog
      v-if="worktreesDialog.open"
      :model-value="worktreesDialog.open"
      :workspace="worktreesDialog.path"
      @update:model-value="worktreesDialog.open = $event"
    />
  </div>
</template>

<style scoped lang="scss">
.wb-sidebar {
  display: flex;
  flex-direction: column;
  height: 100%;
  /* 顶排要按「侧栏自身宽度」而不是视口宽度做响应式收缩（见下方 @container） */
  container-type: inline-size;
  container-name: sidebar;
  /* 玻璃底：与设置中心左侧分组菜单同源（--glass-bg、不叠 backdrop 模糊），
     壁纸/光晕原样透出。此前用 --glass-bg-strong + 24px 模糊，
     同一张壁纸下侧栏是糊掉的实底，穿透感明显弱于设置菜单 */
  background: var(--glass-bg);
  border-right: 1px solid var(--border-subtle);
}

/* 侧栏顶排：与项目栏 / 设置顶栏同高，三者拼成窗口最上面那一整排（可拖动） */
.wb-logo {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  gap: $space-2;
  height: var(--chrome-top-height);
  padding: 0 $space-3 0 $space-4;
  /* 窄视口下侧栏变成抽屉、贴到窗口最左边，顶排首当其冲被刘海/灵动岛压住。
     让位只加在窄视口：桌面侧栏不贴顶（外层壳层有自己的一排），
     无条件加会让桌面顶排与项目栏错位。必须写在 padding 简写之后，
     否则 padding-top 被简写重置回 0。 */
  @media (max-width: 820px) {
    flex-wrap: wrap;
    height: auto;
    min-height: calc(var(--chrome-top-height) + env(safe-area-inset-top, 0px));
    padding: env(safe-area-inset-top, 0px) $space-1 $space-1;
    padding-top: env(safe-area-inset-top, 0px);
  }
  font-size: $fs-md;
  font-weight: 700;
  color: var(--text-primary);
  letter-spacing: 0.02em;
}

.wb-logo-flex {
  flex: 1;
}

/* 顶排工具组：7 枚键依次排开，组内间距比行间距紧一档（$space-1=4px） */
.wb-logo-tools {
  display: flex;
  align-items: center;
  flex-shrink: 0;
  gap: $space-1;

  /* 24px 与项目栏的 .project-tool-btn 同高，也是 WCAG 2.2 的触控下限；
     沿用 26px 时默认 260px 侧栏放不下 7 枚（整排会溢出被外层裁掉） */
  button {
    width: 24px;
    height: 24px;
  }
}

/* 帮助弹层：快捷键清单（随入口一起从工作台项目栏搬来） */
.shortcut-list {
  display: flex;
  flex-direction: column;
  gap: $space-1;
  font-size: $fs-xs;
  color: var(--text-secondary);
}

.shortcut-row {
  display: flex;
  align-items: center;
  gap: $space-2;

  kbd {
    flex-shrink: 0;
    min-width: 96px;
    padding: 1px 6px;
    border: 1px solid var(--border-subtle);
    border-radius: $radius-sm;
    background: var(--bg-base);
    font-family: $font-mono;
    font-size: $fs-xs;
    color: var(--text-primary);
  }
}

.shortcut-hint {
  margin: $space-2 0 0;
  font-size: $fs-xs;
  color: var(--text-tertiary);
}

/* 应用标识：顶排最左端的品牌标记，20px 不超过右侧 24px 工具键，不参与交互 */
.wb-app-mark {
  flex-shrink: 0;
  width: 20px;
  height: 20px;
  object-fit: contain;
  user-select: none;
  // 标记自带辉光，深色底下靠它自己就立得住；这层描边只为浅色主题补一个边界
  filter: drop-shadow(0 0 1px rgb(0 0 0 / 45%));
}

/**
 * 顶排在窄侧栏下的收缩。
 * 品牌标识 + 7 枚 24px 工具键 + 内边距的最小内容宽约 248px：默认 260px 侧栏
 * （内容盒 259px）刚好放得下，但侧栏可拖到 220px，窄于此就会溢出，并被外层
 * .workbench-sidebar 的 overflow:hidden 直接裁掉。收缩分两步：先让品牌标识退场
 * （它是三者里唯一纯装饰的），再把左右内边距收到 8px——去掉标识后整排仍需
 * 212px，默认内边距 28px 在 220px 下限会差 5px。
 *
 * 阈值是 258px 而非 259px：容器查询比的是**内容盒**宽度，`.wb-sidebar` 宽 260px
 * 时内容盒只有 259px（差 1px 是纵向滚动条占位）——写 259px 会让默认宽度下
 * 这条收缩规则就命中，品牌标识与占用读数在正常宽度下全都不显示。
 * 本块必须排在上面那条真规则之后：契约测试的 cssBlock 按首次文本匹配取块。
 */
@container sidebar (max-width: 258px) {
  .wb-logo {
    gap: $space-1;
    padding-inline: $space-2;
  }

  .wb-app-mark {
    display: none;
  }
}

/* 页脚：版本号（开关于）+ 更新小绿点 + 反馈入口 */
.wb-footer {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  gap: $space-1;
  padding: $space-2 $space-4;
  border-top: 1px solid var(--border-subtle);
}

.wb-version {
  display: inline-flex;
  align-items: center;
  padding: 2px 6px;
  border: none;
  border-radius: $radius-sm;
  background: transparent;
  cursor: pointer;

  &:hover {
    background: var(--bg-elevated);

    .wb-version-text {
      color: var(--accent);
    }
  }

  &:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 1px;
  }
}

.wb-version-text {
  font-family: $font-mono;
  font-size: 10px;
  color: var(--text-tertiary);
}

/*
 * 页脚占用读数（CPU / 内存）。
 * 与版本号同一档字号与配色：它是常驻信息，不是操作入口。
 * 窄侧栏（<259px）时收起——那一档连品牌标识都退场了，读数比图标更占地方。
 */
.wb-perf {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  padding: 0 4px;
  color: var(--text-tertiary);
  font-size: 10px;
  cursor: default;

  &:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 1px;
    color: var(--text-secondary);
  }

  .wb-perf-text {
    font-family: $font-mono;
    font-size: 10px;
    margin-right: 2px;
  }
}

/*
 * 页脚多了一枚「今日用量」开关后，默认 260px 宽度下读数带着两个图标放不下
 * （「2.3 GB」折成两行）。读数是只读的低优先级信息：这一档收起图标只留数字
 * （「4% 2.3GB」仍可读，悬停明细照旧），侧栏拖宽到 300px 以上图标回来。
 * 必须排在下面 ≤258px 那条之前：同特异性，更窄的「整体收起」要后写才赢。
 */
@container sidebar (max-width: 300px) {
  .wb-perf {
    padding: 0;

    :deep(.my-icon) {
      display: none;
    }
  }
}

@container sidebar (max-width: 258px) {
  .wb-perf {
    display: none;
  }
}

/* 有新版本：版本号旁的小绿点（拒绝更新后仍亮 —— 新版本客观存在，点版本号可取回入口） */
.wb-update-dot {
  display: inline-block;
  flex-shrink: 0;
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--success);
  box-shadow: 0 0 6px var(--success);
}

.wb-footer-flex {
  flex: 1;
}

/* 反馈入口（信封图标） */
/* 反馈 / 远程访问入口（信封与手机图标） */
.wb-feedback {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  padding: 0;
  border: none;
  border-radius: $radius-sm;
  background: transparent;
  color: var(--text-tertiary);
  font-size: 15px;
  cursor: pointer;

  /* 远程访问已启用：绿点语义 = 「这条通道开着」。悬停仍回到强调色，
     不然 hover 一次就把「开着」这个状态盖掉，看不出当前态 */
  &.on {
    color: var(--success);

    &:hover {
      color: var(--success);
    }
  }

  &:hover {
    background: var(--bg-elevated);
    color: var(--accent);
  }

  &:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 1px;
  }
}

/* 今日用量开关：模块展开时常驻强调色（aria-pressed=true）。不用 .on 的绿——那是远程通道「开着」的语义 */
.wb-feedback.is-on,
.wb-feedback.is-on:hover {
  color: var(--accent);
}

/* 顶部工具：回收站 / 设置（原底部 footer 上移至此） */
.wb-tool-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  width: 26px;
  height: 26px;
  border: none;
  border-radius: $radius-md;
  background: transparent;
  color: var(--text-tertiary);
  font-size: $fs-sm;
  cursor: pointer;

  /* 悬停转强调色：与项目栏的 .project-tool-btn 同一口径。
     只换中性底色在玻璃面上几乎看不出变化，主题色才是「指到哪」的信号。 */
  &:hover {
    background: var(--bg-elevated);
    color: var(--accent);
  }

  &:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 1px;
  }

  /* 刷新进行中禁点：连点会连续触发强制重扫，图标已有旋转反馈 */
  &:disabled {
    cursor: default;
    opacity: 0.7;

    &:hover {
      background: transparent;
      color: var(--text-tertiary);
    }
  }
}

.wb-actions {
  flex-shrink: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 0 $space-2;
}

.wb-action {
  display: flex;
  align-items: center;
  gap: $space-2;
  padding: 0 $space-2;
  height: 34px;
  border: none;
  border-radius: $radius-md;
  background: transparent;
  color: var(--text-secondary);
  font-size: $fs-sm;
  cursor: pointer;
  text-align: left;
  transition: background $duration-fast $ease-out, color $duration-fast $ease-out;

  /* 悬停：底色 + 强调色文字，图标跟着 currentColor 一起变（与项目栏按钮同一口径） */
  &:hover {
    background: var(--bg-elevated);
    color: var(--accent);
  }

  &:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 1px;
  }
}

.wb-action-icon {
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
  width: 18px;
  /* 静止态维持比标签暗一档（原样）；悬停时改由下面这条跟随父级转强调色 */
  color: var(--text-tertiary);
  transition: color $duration-fast $ease-out;
}

/* 悬停时图标与文字同为强调色：只在图标上写 color 会挡住继承，
   所以由父级 hover 显式覆盖（特异性高于上面的单类选择器）。 */
.wb-action:hover .wb-action-icon {
  color: inherit;
}

.wb-action-label {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* 流程库待确认数量：仅数字，不改变行高（与 kbd 同宽档） */
.wb-action-badge {
  flex-shrink: 0;
  min-width: 18px;
  padding: 0 5px;
  border-radius: 9px;
  font-size: $font-size-metadata;
  line-height: 16px;
  text-align: center;
  background: var(--accent);
  color: var(--accent-fg);
}

.wb-kbd {
  flex-shrink: 0;
  padding: 1px 5px;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-sm;
  font-family: $font-mono;
  font-size: 10px;
  color: var(--text-tertiary);
}

/* 排序规则切换：分段控件占满剩余宽度，右侧让位给刷新 + 折叠按钮 */
.wb-view {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  gap: $space-1;
  padding: $space-3 $space-2 0;
}

/* flex-basis:0 让这一格吃掉剩余宽度，给右侧的折叠按钮腾出位置；
   block 带来的 width:100% 落在里面的 el-segmented 上，并不参与 flex 行的分配。
   三档视图（按项目/按时间/按标签）要塞进同一行剩余宽度：EP small 档默认
   14px 字号 + 7px 内边距，三档中文要 172px，而 260px 侧栏扣掉三枚工具按钮
   只剩 154px —— 文字会直接盖到按钮上。字号收到 $fs-sm、内边距收到 4px
   后三档共 145px，与上一版两档（116px）同一量级。
   min-width 归零是溢出防线：flex 项的默认 min-width:auto 会按 nowrap 文本
   撑到 239px，把整行顶出侧栏；归零后放不下时走省略号，不撑破容器。 */
.wb-view-seg {
  flex: 1 1 0;
  min-width: 0;
  overflow: hidden;

  :deep(.el-segmented) {
    min-width: 0;
  }

  :deep(.el-segmented__group) {
    min-width: 0;
  }

  :deep(.el-segmented--small) {
    font-size: $fs-sm;
  }

  :deep(.el-segmented--small .el-segmented__item) {
    padding: 0 $space-1;
  }
}

.wb-list {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: $space-3 $space-2;
  display: flex;
  flex-direction: column;
  gap: $space-3;
}

.wb-list-error {
  display: flex;
  align-items: center;
  gap: $space-2;
  padding: $space-2;
  border: 1px solid var(--danger);
  border-radius: $radius-md;
  background: var(--bg-surface);
  color: var(--danger);
  font-size: $fs-xs;
}

.wb-list-error-text {
  flex: 1;
  min-width: 0;
  overflow-wrap: anywhere;
}

/* 项目列表：MyDraggableList 自带 flex 纵向布局与 gap，这里只保证横向撑满 */
.wb-groups {
  width: 100%;
  min-width: 0;

  /* 组件把每项包了一层 .my-draggable-list__item：内部 flex 布局需要它撑满 */
  :deep(.my-draggable-list__item) {
    width: 100%;
    min-width: 0;
  }
}

/* 时间视图：不分组的平铺列表 */
.wb-timeline {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.wb-group {
  display: flex;
  flex-direction: column;
  gap: 2px;

  /* el-dropdown 是 inline-flex 的行向 flex 容器：子项默认只占内容宽，
     组头因此不会铺满整行，读数区上的 margin-left:auto 完全没有可分配的空白，
     「运行数 + 会话数 + 加号」会被项目名带在左边。改成块级，组头作为块级 flex 自然撑满。 */
  > :deep(.el-dropdown) {
    display: block;
    width: 100%;
    min-width: 0;
  }

  &.is-dragging {
    opacity: 0.4;
  }
}

/* 项目行的拖动手柄：贴在组头最左侧（六点握把样式来自全局 .drag-grip） */
.wb-group-grip {
  flex-shrink: 0;
  margin-left: $space-2;
  margin-right: -2px;
}

.wb-group-head {
  display: flex;
  align-items: center;
  gap: $space-1;
  width: 100%;
  min-width: 0;

  /* 与会话行同款：18% 标注色铺满组头，左侧 2px 描边补充边界。 */
  &.has-label {
    background: color-mix(in srgb, var(--label-color) 18%, transparent);
    box-shadow: inset 2px 0 0 var(--label-color);
  }
}

.wb-group-title {
  display: flex;
  align-items: center;
  gap: $space-1;
  // 不抢占剩余空间：弹性增长与右侧计数框的 margin-left:auto 抢同一块空白，
  // 结果计数框和 + 号被项目名带在左边。改成「按内容宽、可收缩」，
  // 由计数框的 auto 外边距把右侧两个控件整体顶到行尾。
  // 注意：不要在注释里写出下方那个 class 的字面量——ui-accessibility-contract
  // 的 cssBlock 按首次匹配取块，注释里出现同名选择器会挡住真规则。
  flex: 0 1 auto;
  min-width: 0;
  min-height: 26px;
  padding: $space-1 $space-2;
  border: none;
  background: transparent;
  /* 对齐 ZCode：项目名靠 600 字重压住整组；子行标题已升为 primary，头部刻意低一档色
     （secondary）拉开层级——颜色别再往上调，否则和会话行拉不开主次 */
  color: var(--text-secondary);
  font: inherit;
  font-size: $fs-sm;
  font-weight: 600;
  text-align: left;
  cursor: pointer;
  border-radius: $radius-sm;
  user-select: none;
  transition: background $duration-fast $ease-out, color $duration-fast $ease-out;

  /* 悬停转强调色：组头是项目名的唯一入口，只换底色在玻璃面上太弱 */
  &:hover {
    background: var(--bg-elevated);
    color: var(--accent);
  }

  &:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 1px;
  }
}

.wb-group-panel {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

/* 项目标签行：分组头下一排小标签。无标签时整行不渲染，不占高度 */
.wb-group-tags {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 2px;
  padding: 0 $space-1;
}

/* 项目标签：一枚带描边的小药丸。
   底色用 --surface-translucent（低色度跟随外观主题色，透明度跟随「界面不透明度」滑杆），
   描边用 --glass-border：此前是固定实色 --bg-elevated，壁纸模式下与玻璃侧栏叠成一块死灰，
   且不随外观设置变化。 */
.wb-group-tag {
  max-width: 90px;
  padding: 0 $space-1;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: $fs-xs;
  line-height: 16px;
  color: var(--text-tertiary);
  background: var(--surface-translucent);
  border: 1px solid var(--glass-border);
  border-radius: $radius-sm;
}

/* 组头工具入口（项目文件树）：与 + 号同尺同色，紧贴在它左侧 */
.wb-group-tool {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  width: 24px;
  height: 24px;
  padding: 0;
  border: none;
  background: transparent;
  color: var(--text-disabled);
  font-size: $fs-xs;
  border-radius: $radius-sm;
  cursor: pointer;
  transition: color $duration-fast $ease-out, background $duration-fast $ease-out;

  &:hover {
    color: var(--accent);
    background: var(--accent-subtle);
  }

  &:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 1px;
  }
}

/* 按标签视图：标签组为顶层（可拖动/折叠），项目为第二层 */
.wb-tag-group {
  display: flex;
  flex-direction: column;
  gap: 2px;

  &.is-dragging {
    opacity: 0.4;
  }
}

.wb-tag-head {
  display: flex;
  align-items: center;
  gap: $space-1;
  width: 100%;
  min-width: 0;
}

/* 标签视图的标签组标题：与项目视图的项目标签同一套令牌（描边 + 跟随外观的底色）。
   此前是透明无描边，标签名直接贴在玻璃侧栏上，扫一眼分不出哪行是分组头。 */
.wb-tag-title {
  display: flex;
  align-items: center;
  gap: $space-1;
  flex: 0 1 auto;
  min-width: 0;
  min-height: 26px;
  padding: $space-1 $space-2;
  border: 1px solid var(--glass-border);
  background: var(--surface-translucent);
  color: var(--text-secondary);
  font: inherit;
  font-size: $fs-sm;
  font-weight: 600;
  text-align: left;
  cursor: pointer;
  border-radius: $radius-sm;
  user-select: none;
  transition: background $duration-fast $ease-out, color $duration-fast $ease-out;

  &:hover {
    background: var(--surface-translucent-hover);
    color: var(--accent);
  }

  &:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 1px;
  }
}

/* 标签组小图标：强调色，与项目名拉开层级 */
.wb-tag-mark {
  flex-shrink: 0;
  font-size: $fs-xs;
  color: var(--accent);
}

.wb-tag-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.wb-tag-projects {
  display: flex;
  flex-direction: column;
}

.wb-tag-project {
  display: flex;
  flex-direction: column;
  gap: 2px;

  &.is-dragging {
    opacity: 0.4;
  }

  > :deep(.el-dropdown) {
    display: block;
    width: 100%;
    min-width: 0;
  }
}

.wb-tag-project-head {
  display: flex;
  align-items: center;
  gap: $space-1;
  width: 100%;
  min-width: 0;
  padding: $space-1 $space-2 $space-1 0;
  font-size: $fs-sm;
  color: var(--text-secondary);
  cursor: context-menu;

  &.has-label {
    background: color-mix(in srgb, var(--label-color) 18%, transparent);
    box-shadow: inset 2px 0 0 var(--label-color);
  }
}

/* 项目子头折叠按钮：与项目视图组头同款交互，只是去掉了 600 字重
   （标签视图里层级的重点是标签，项目名不该再压一层） */
.wb-tag-project-title {
  display: flex;
  align-items: center;
  gap: $space-1;
  flex: 0 1 auto;
  min-width: 0;
  min-height: 24px;
  padding: 0 $space-2 0 $space-1;
  border: none;
  background: transparent;
  color: inherit;
  font: inherit;
  text-align: left;
  cursor: pointer;
  border-radius: $radius-sm;
  user-select: none;
  transition: background $duration-fast $ease-out, color $duration-fast $ease-out;

  &:hover {
    background: var(--bg-elevated);
    color: var(--accent);
  }

  &:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 1px;
  }

  &:hover .wb-group-caret {
    color: inherit;
  }
}

/* 会话区：折叠时整块不渲染，与项目视图的 wb-group-panel 同语义 */
.wb-tag-project-body {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.wb-tag-project-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-weight: 500;
}

/* 折叠箭头：展开 ArrowDown、折叠 ArrowRight（图标随状态切换，无需 transform） */
.wb-group-caret {
  flex-shrink: 0;
  display: inline-flex;
  font-size: 12px;
  color: var(--text-disabled);
  transition: color $duration-fast $ease-out;
}

/* 悬停时箭头跟随整行转强调色（静止态保持比项目名更暗，不抢主次） */
.wb-group-title:hover .wb-group-caret {
  color: inherit;
}

/* 右侧读数区：三档状态计数 + 会话总数。margin-left:auto 挂在这层而不是
   计数框上——auto 只能有一段生效，徽标插进来后两组数字会被推到两端。
   计数框与 + 号仍在行尾，量级与名字不糊在一起。 */
.wb-group-metrics {
  margin-left: auto;
  display: inline-flex;
  align-items: center;
  gap: $space-1;
  flex-shrink: 0;
}

/* 项目头状态徽标：一颗实心点 + 数字，按会话状态着色（绿运行中 / 黄已完成 / 红失败）。
   与行内状态点同一语义、同一口径：都是实心，空心环只留给行内的保活标记。
   数字保持静态（闪动的数字读不出来），呼吸只由「运行中」那档的点负责。 */
.wb-group-state {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  height: 16px;
  padding: 0 6px;
  border-radius: $radius-full;
  font-family: $font-mono;
  font-size: 10px;
  font-variant-numeric: tabular-nums;
  line-height: 1;
  user-select: none;

  /* 三档配色与 status-semantics.ts 的 TASK_RUN_STATE_SEMANTICS 同源：
     running=success / done=warning / failed=danger */
  &.is-running {
    background: color-mix(in srgb, var(--success) 12%, transparent);
    color: var(--success);
  }

  &.is-done {
    background: color-mix(in srgb, var(--warning) 12%, transparent);
    color: var(--warning);
  }

  &.is-failed {
    background: color-mix(in srgb, var(--danger) 12%, transparent);
    color: var(--danger);
  }
}

/* 状态点：实心圆，颜色继承所在徽标。6px 与行内状态点同尺，缩到 0.82 也不糊。 */
.wb-group-state-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: currentColor;
  opacity: 0.9;
}

/* 分组任务数：独立成框钉在行尾 + 号前，一眼看到量级又不与项目名挤在一起。 */
.wb-group-count {
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 20px;
  height: 16px;
  padding: 0 5px;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-full;
  background: var(--bg-elevated);
  color: var(--text-tertiary);
  font-family: $font-mono;
  font-size: 10px;
  font-variant-numeric: tabular-nums;
  line-height: 1;
  user-select: none;
}

.wb-group-name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* 远程项目的应用类型图标：占位与类型徽标同级（远程项目不显示业务类型） */
.wb-group-remote {
  flex-shrink: 0;
  font-size: var(--font-size-metadata);
}

/* 项目置顶标记：与会话置顶同款 Top，标题字重补第二条置顶线索。 */
.wb-group-top {
  flex-shrink: 0;
  font-size: var(--font-size-metadata);
  color: var(--accent);
}

.wb-group-head:has(.wb-group-top) .wb-group-name,
.wb-tag-project-head:has(.wb-group-top) .wb-tag-project-name {
  font-weight: 600;
}

/* 已绑定专家团：项目名前的机器人图标（两处项目头共用同一个类） */
.wb-group-bot {
  flex-shrink: 0;
  font-size: var(--font-size-metadata);
  color: var(--text-2);
}

/* 项目行最右：在该项目下新建会话（靠左的读数区已用 margin-left:auto 占住 auto 外边距） */
.wb-group-add {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  width: 24px;
  height: 24px;
  border: none;
  border-radius: $radius-sm;
  background: transparent;
  color: var(--text-disabled);
  font-size: $fs-xs;
  cursor: pointer;

  &:hover {
    background: var(--accent-subtle);
    color: var(--accent);
  }

  &:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 1px;
  }
}

/* 「显示更多 / 收起」：组内超过预览条数时的分页入口（对齐 ZCode） */
.wb-group-more {
  align-self: flex-start;
  margin-left: $space-5;
  padding: 2px $space-2;
  border: none;
  border-radius: $radius-sm;
  background: transparent;
  font-size: 10px;
  color: var(--text-tertiary);
  cursor: pointer;
  transition: background $duration-fast $ease-out, color $duration-fast $ease-out;

  &:hover {
    background: var(--bg-elevated);
    color: var(--accent);
  }

  &:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 1px;
  }
}

/* 批量归档操作条：全选开关 + 已选计数 + 取消 / 归档所选（组内顶部 / 时间视图置顶）
   侧栏固定 210px（$sidebar-width），「取消 + 归档所选」两个中文按钮加计数放不进一行，
   所以允许换行：动作组带 margin-left:auto，放不下时整组落到第二行仍靠右，
   而不是把按钮顶出边框。 */
.wb-batch {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: $space-1 $space-2;
  margin: 0 $space-2 2px $space-5;
  padding: $space-1 $space-2;
  border: 1px solid var(--accent);
  border-radius: $radius-md;
  background: var(--accent-subtle);

  &--timeline {
    margin: 0 0 $space-1;
    position: sticky;
    top: 0;
    z-index: 1;
  }
}

/* 计数显式声明 nowrap，加上 flex item 默认的 min-width:auto，最小宽度即整段文字：
   空间不够时由它把动作组挤到下一行，而不是自己被压扁导致文字溢出 */
.wb-batch-count {
  font-size: $fs-xs;
  color: var(--text-secondary);
  white-space: nowrap;
}

/* 被排除的运行中会话数：与计数同一行，不另起一行挤走动作组 */
.wb-batch-running {
  margin-left: $space-1;
  color: var(--text-disabled);
}

/* 动作组：靠右且不参与收缩；一行放不下时整体换行，两个按钮始终成组 */
.wb-batch-actions {
  flex-shrink: 0;
  margin-left: auto;
  display: flex;
  align-items: center;
  gap: $space-1;
}

/* 会话全部归档的空分组提示：项目保留显示，引导去回收站找回 */
.wb-group-empty {
  display: flex;
  align-items: center;
  gap: $space-1;
  margin: 0 $space-2 2px $space-5;
  padding: 2px $space-2;
  border-radius: $radius-sm;
  font-size: 10px;
  color: var(--text-disabled);
  user-select: none;
}

.wb-group-empty-link {
  padding: 0;
  border: none;
  background: transparent;
  font-size: 10px;
  color: var(--accent);
  cursor: pointer;

  &:hover {
    text-decoration: underline;
  }

  &:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 1px;
  }
}

/* 项目设置对话框 */
.pd-field {
  display: flex;
  align-items: flex-start;
  gap: $space-3;
  margin-bottom: $space-4;
}

.pd-label {
  flex-shrink: 0;
  width: 64px;
  padding-top: 6px;
  font-size: $fs-sm;
  color: var(--text-secondary);
}

.pd-types {
  display: flex;
  gap: $space-2;
}

.pd-type {
  padding: $space-1 $space-2;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-md;
  background: transparent;
  cursor: pointer;

  &.active {
    border-color: var(--accent);
    background: var(--accent-subtle);
  }
}

.pd-hint {
  margin: 0;
  font-family: $font-mono;
  font-size: $fs-xs;
  color: var(--text-disabled);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* 主目录行：路径 + 「修改地址 / 打开目录」并排 */
.pd-main {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: $space-2;
  min-width: 0;
}

/* 一行按钮组：主目录的两个动作，与附加目录行内的按钮对齐 */
.pd-actions {
  display: flex;
  flex-wrap: wrap;
  gap: $space-2;
}

/* 警示行（重名 / 目录不可访问）：不阻断重名，只把话说清楚 */
.pd-warn {
  margin: 0;
  font-size: $fs-sm;
  line-height: 1.5;
  color: var(--warning);
}

/* 副目录区：说明 + 列表 + 添加按钮 */
.pd-dirs {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: $space-2;
  min-width: 0;
}

.pd-dirs-hint {
  margin: 0;
  font-size: $fs-sm;
  color: var(--text-tertiary);
  line-height: 1.5;
}

.pd-dirs-list {
  display: flex;
  flex-direction: column;
  gap: $space-1;
  width: 100%;
}

.pd-dir-row {
  display: flex;
  align-items: center;
  gap: $space-2;
  padding: $space-1 $space-2;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-sm;

  /* 目录不可访问：这一行是「保存被它拦住了」的根因，描边改警示色让它自己站出来 */
  &.is-bad {
    border-color: var(--warning);
  }
}

.pd-dir-name {
  flex: none;
  font-size: $fs-sm;
  color: var(--text-primary);
}

.pd-dir-path {
  flex: 1;
  min-width: 0;
  font-size: $fs-xs;
  color: var(--text-tertiary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.pd-dirs-empty {
  margin: 0;
  font-size: $fs-sm;
  color: var(--text-tertiary);
}

/* 标签区（原独立标签弹窗并入）：搜索框 + 已选药丸 + 候选按钮 */
.pd-tags {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: $space-2;
  min-width: 0;
  width: 100%;
}

.pd-tag-list {
  display: flex;
  flex-wrap: wrap;
  gap: $space-1;
}

.pd-tag-candidate {
  padding: 2px $space-2;
  font-size: $fs-sm;
  color: var(--text-primary);
  background: transparent;
  border: 1px solid var(--border-subtle);
  border-radius: $radius-sm;
  cursor: pointer;

  &:hover {
    color: var(--accent);
    border-color: var(--accent);
  }
}

.pd-tags-empty {
  font-size: $fs-sm;
  color: var(--text-tertiary);
}

/* 窄屏抽屉：顶排工具键改为 44px 触控目标；更窄时允许自然换行。 */
@media (max-width: 820px) {
  .wb-app-mark,
  .wb-logo-flex {
    display: none;
  }

  .wb-logo-tools {
    width: 100%;
    justify-content: space-between;
    gap: 0;
  }

  .wb-logo-tools button,
  .wb-tool-btn,
  .wb-group-tool,
  .wb-group-add,
  .wb-feedback {
    width: 44px;
    height: 44px;
  }

  .wb-action,
  .wb-version {
    min-height: 44px;
  }
}
</style>
