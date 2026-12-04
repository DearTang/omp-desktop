import { computed, ref, watch, type Ref } from 'vue'
import type { useRouter } from 'vue-router'
import { toast } from '@/components/MyUI'
import type { MyDropdownItem } from '@/components/MyUI'
import { openInApp, pickFolder } from '@/api/omp/commands'
import { canInvokeCommands } from '@/api/omp/bridge'
import type { useOmpSettingsStore } from '@/stores/modules/omp-settings'
import type { useOmpTasksStore } from '@/stores/modules/omp-tasks'
import type { useOmpProjectsStore } from '@/stores/modules/omp-projects'
import type { useOmpTerminalStore } from '@/stores/modules/omp-terminal'
import type { useOmpPromptsStore } from '@/stores/modules/omp-prompts'
import { isWorktreeWorkspace, worktreeOwnerOf } from '@/services/omp/worktree-owners'
import { OMP_OPEN_TARGETS, OPEN_TARGET_LABEL_KEYS, type OmpOpenTarget } from '@/config/ompOpen'
import { useBusinessTypeLabel } from '@/composables/useBusinessTypeLabel'
import { requestFlowCompose } from '@/services/omp/flow-library-request'
import type { RemoteFileScope, RemoteHost } from '@/services/omp/remote-dev'
import { parseRemoteProjectKey, sameRemotePath } from '@/services/omp/remote-projects'
import { useWorkspaceGitStatus } from './use-git-status'
import type { OpenTask, ProjectOption } from './workbench-types'

interface ProjectOptions {
  router: ReturnType<typeof useRouter>
  settings: ReturnType<typeof useOmpSettingsStore>
  tasksStore: ReturnType<typeof useOmpTasksStore>
  projectsStore: ReturnType<typeof useOmpProjectsStore>
  promptsStore: ReturnType<typeof useOmpPromptsStore>
  terminalStore: ReturnType<typeof useOmpTerminalStore>
  activeTask: Ref<OpenTask | null>
  activeRemoteScope: Ref<RemoteFileScope | undefined>
  /** 已配置的远程主机：远程项目在菜单里要显示主机名 */
  remoteHosts: Ref<RemoteHost[]>
  currentProjectPath: Ref<string>
  currentProjectHome: Ref<string>
  currentProjectName: Ref<string>
  currentProjectRemote: Ref<boolean>
  terminalOwnerKey: Ref<string>
  t: ReturnType<typeof import('@/composables/useLocale').useLocale>['t']
}

/** 项目选择、业务类型、顶栏工具与会话分支展示。 */
export function useWorkbenchProjects(options: ProjectOptions) {
  const {
    router,
    settings,
    tasksStore,
    projectsStore,
    promptsStore,
    terminalStore,
    activeTask,
    activeRemoteScope,
    remoteHosts,
    currentProjectPath,
    currentProjectHome,
    currentProjectName,
    currentProjectRemote,
    terminalOwnerKey,
    t,
  } = options

/** 业务类型标签：统一走 useBusinessTypeLabel（名称优先、内置走 i18n、自建回退编码） */
const { typeLabel: typeLabelOf } = useBusinessTypeLabel()

/** 弹窗提问：new = 刚选的新文件夹还没有业务类型；invalid = 原类型被删除需重选 */
type TypeChoiceReason = 'new' | 'invalid'

const typeChoice = ref<{ open: boolean; path: string; type: string; reason: TypeChoiceReason; expertAgentNames?: string[] }>({
  open: false,
  path: '',
  type: 'dev',
  reason: 'invalid',
})
/** 本会话内已提示过的项目（避免同一项目反复弹窗打扰） */
const typePromptedPaths = new Set<string>()
/** 正在等待类型确认的调用方（新建任务时要先定类型再建会话，故需要 await） */
let typeChoiceResolver: (() => void) | null = null

/**
 * 弹出业务类型选择；返回的 Promise 在弹窗关闭（确认或放弃）后 resolve。
 * 新建任务流程会 await 它，保证会话建立时类型已定（类型决定会话内展示哪些提示词）。
 */
function askProjectType(path: string, reason: TypeChoiceReason): Promise<void> {
  // 同一时刻只允许一个待选问题：先把上一个放行，避免其调用方永久 await
  typeChoiceResolver?.()
  typePromptedPaths.add(path)
  const current = projectsStore.projectTypeOf(path)
  typeChoice.value = {
    open: true,
    path,
    // 原类型还在就直接作为默认项，否则回退到第一个可用业务类型
    type: promptsStore.businessTypes.includes(current) ? current : (promptsStore.businessTypes[0] ?? 'dev'),
    reason,
    // 新建时才允许选团；重选业务类型不碰已绑定的专家团
    expertAgentNames: reason === 'new' ? projectsStore.projectExpertAgentsOf(path) : undefined,
  }
  return new Promise((resolve) => {
    typeChoiceResolver = resolve
  })
}

/** commit=false（用户放弃/关闭）时不落库：项目保留原类型，下次再选该目录还会提示 */
function closeTypeChoice(commit: boolean): void {
  const choice = typeChoice.value
  typeChoice.value = { open: false, path: '', type: choice.type, reason: 'invalid' }
  if (commit && choice.path) {
    projectsStore.setProjectType(choice.path, choice.type)
    // 只写用户显式选过的团：reason 不是 new 时这里是 undefined，别把已有绑定清掉
    if (choice.reason === 'new') projectsStore.setProjectExpertAgents(choice.path, choice.expertAgentNames)
  }
  const resolver = typeChoiceResolver
  typeChoiceResolver = null
  resolver?.()
}

function confirmTypeChoice(): void {
  closeTypeChoice(true)
}

/** 弹窗被关闭（X / 遮罩 / ESC）时走放弃分支：放行等待方，不写业务类型 */
function onTypeChoiceVisible(visible: boolean): void {
  if (!visible && typeChoice.value.open) closeTypeChoice(false)
}

/** 弹窗文案：两种提问原因给不同说明，避免「已被删除」出现在新项目上 */
const typeChoiceCopy = computed(() =>
  typeChoice.value.reason === 'new'
    ? { title: t('omp.promptTypeNewTitle'), hint: t('omp.promptTypeNewHint') }
    : { title: t('omp.promptTypeChooseTitle'), hint: t('omp.promptTypeChooseHint') },
)

watch(
  () => activeTask.value?.workspace,
  (workspace) => {
    if (!workspace) return
    // 工作树会话的业务类型记在源项目上（工作树目录每次都新，不能各自存一份）
    const cwd = worktreeOwnerOf(workspace) || workspace
    const type = projectsStore.projectTypeOf(cwd)
    if (promptsStore.businessTypes.includes(type) || typePromptedPaths.has(cwd)) return
    // 项目携带的业务类型已不存在（被删除）：弹窗要求重新选择
    void askProjectType(cwd, 'invalid')
  },
  { immediate: true },
)


/**
 * 会话态顶栏的分支条（只读）：复用文件树 / 分支条同一份 git 状态源，
 * 自带 20s 轮询 + GIT_WORKSPACE_CHANGED_EVENT 刷新（Git 面板切分支后自动跟上）。
 */
const sessionGit = useWorkspaceGitStatus(() => activeTask.value?.workspace, () => activeRemoteScope.value)
const sessionBranchLabel = computed(() => {
  const status = sessionGit.status.value
  if (!status?.isRepository) return ''
  return status.detached || !status.branch ? t('omp.gitDetached') : status.branch
})
/**
 * 会话是否跑在独立 worktree 里：worktree 目录不登记为项目（新建任务只登记项目根），
 * 用「工作区不在项目登记表」区分主检出会话与隔离会话。
 * shortcut: 用户手工把 worktree 路径登记成项目会判错，出现时改用 git_worktree_list 判定
 */
const sessionInWorktree = computed(() => {
  if (currentProjectRemote.value) return false
  const workspace = activeTask.value?.workspace
  return !!workspace && isWorktreeWorkspace(workspace)
})


/* ---------- 顶部栏工具：打开方式 / 底部终端 ---------- */

/** 顶栏「运行中会话」点行：与侧栏行同一条路由意图（t 令牌强制重开已释放的会话） */
function openLiveSession(payload: { id: string; cwd: string }): void {
  void router.push({ path: '/workbench', query: { task: payload.id, cwd: payload.cwd, t: String(Date.now()) } })
}

/** 顶部栏终端按钮：开关工作台底部内嵌终端（默认 cwd 为当前项目）。
 *  打开时当前归属名下没有终端则新建一个；已有关闭只收起，PTY 与输出全保留。 */
function toggleTerminal() {
  if (currentProjectRemote.value) {
    toast(t('omp.remoteDev.terminalLocalOnly'), { type: 'info' })
    return
  }
  terminalStore.toggle(terminalOwnerKey.value, currentProjectPath.value)
}

/** 任务面板「我的终端」行：打开底部终端面板（面板已收起时展开；不重复新建 tab） */
function openMyTerminal() {
  if (currentProjectRemote.value) {
    toast(t('omp.remoteDev.terminalLocalOnly'), { type: 'info' })
    return
  }
  if (!terminalStore.open) terminalStore.toggle(terminalOwnerKey.value, currentProjectPath.value)
}

/** 「存为流程」：把当前会话标题带进流程库新建草稿，正文由用户在编辑器里补 */
function onSaveFlow(): void {
  const title = activeTask.value?.title || t('omp.flowUnnamed')
  requestFlowCompose({
    title,
    description: t('omp.flowCaptureDesc', { title }),
  })
}

/**
 * 打开方式下拉：用系统文件管理器或 VS Code 打开当前项目。
 * VS Code 会以该目录作为工作区打开，同时把它对齐为当前工作区。
 */
async function openWith(target: OmpOpenTarget) {
  if (currentProjectRemote.value) {
    toast(t('omp.remoteDev.openWithLocalOnly'), { type: 'info' })
    return
  }
  settings.openTarget = target
  const path = currentProjectPath.value
  if (!path) {
    toast(t('omp.workspaceRequired'), { type: 'warning' })
    return
  }
  if (!canInvokeCommands()) {
    toast(t('omp.previewBanner'), { type: 'warning' })
    return
  }
  try {
    await openInApp(target, path)
    // 当前项目仍是源项目：会话在 worktree 里只说明这一条会话的工作目录，
    // 把 wt 目录设为 activeWorkspace 会让之后的欢迎态新会话落进隔离树
    if (target === 'vscode') settings.setActiveWorkspace(currentProjectHome.value || path)
    toast(t('omp.openedWith', { app: t(OPEN_TARGET_LABEL_KEYS[target]), name: currentProjectName.value }), {
      type: 'success',
    })
  } catch (error) {
    toast(error instanceof Error ? error.message : t('omp.openFailed'), { type: 'error' })
  }
}

/** 打开方式菜单：当前选项 selected 高亮（勾选标记由 MyDropdown 内建） */
const openWithItems = computed<MyDropdownItem[]>(() =>
  OMP_OPEN_TARGETS.map((target) => ({
    command: target,
    label: t(OPEN_TARGET_LABEL_KEYS[target]),
    selected: settings.openTarget === target,
  })),
)

function onOpenWithCommand(item: MyDropdownItem) {
  void openWith(String(item.command) as OmpOpenTarget)
}

/** 可选项目：当前项目 → 有会话的项目 → 最近工作区 → 已登记项目（去重、跳过归档） */
const projectOptions = computed(() => {
  const seen = new Set<string>()
  const options: ProjectOption[] = []
  const push = (path: string) => {
    const trimmed = (path ?? '').trim()
    // 远端分组键不是本机项目路径，不能进入项目选择器 / 最近工作区。
    if (!trimmed || trimmed.startsWith('remote:') || seen.has(trimmed) || projectsStore.isProjectArchived(trimmed)) return
    // 工作树目录不是项目：它的会话归到源项目，选择器里也不该出现
    if (isWorktreeWorkspace(trimmed)) return
    seen.add(trimmed)
    options.push({
      path: trimmed,
      name: projectsStore.projectNameOf(trimmed),
      type: projectsStore.projectTypeOf(trimmed),
    })
  }
  push(settings.activeWorkspace)
  for (const group of tasksStore.groupedTasks) push(group.cwd)
  for (const path of settings.recentWorkspaces) push(path)
  for (const path of Object.keys(projectsStore.projects)) push(path)
  // 远程项目：键里带着主机与服务器目录，菜单项用它拼出「主机 · 目录」
  for (const [key, meta] of Object.entries(projectsStore.projects)) {
    const remote = meta.remote
    const workspace = remote ? parseRemoteProjectKey(key)?.workspace : undefined
    if (!remote || !workspace || projectsStore.isProjectArchived(key)) continue
    options.push({
      path: key,
      name: projectsStore.projectNameOf(key),
      type: meta.type,
      remote: {
        hostName: remoteHosts.value.find((host) => host.id === remote.hostId)?.name ?? remote.hostId,
        backend: remote.backend,
        detail: workspace,
      },
    })
  }
  return options
})

async function onCreateProject() {
  await createProject()
}

/** 新建项目：打开文件夹选择框作为项目根目录，登记并切换为当前项目 */
async function createProject() {
  const picked = await pickFolder(t('omp.pickProjectFolder'))
  if (!picked) return
  projectsStore.ensureMeta(picked)
  // 选到已归档目录（含它自己归档过的）：新建即视为重新启用
  if (projectsStore.restoreProjectIfArchived(picked)) {
    toast(t('omp.projectReactivated', { project: projectsStore.projectNameOf(picked) }), { type: 'info' })
  }
  // 首次登记的目录只有 ensureMeta 兜的默认 dev，不是用户的选择：让用户定一次业务类型
  // （不 await：类型只影响提示词与徽标，欢迎态可以先切过去，弹窗盖在上面）
  if (!projectsStore.projects[picked]?.typeChosen) void askProjectType(picked, 'new')
  await switchProject(picked)
}

/**
 * 切换当前项目：设为当前工作区并回到该项目的欢迎态（新会话草稿）。
 * 不自动恢复历史会话——避免仅做一次切换就拉起无关的 omp 进程，历史会话仍从侧栏进入。
 */
async function switchProject(path: string) {
  const target = path.trim()
  if (!target) return
  const remote = projectsStore.remoteProjectOf(target)
  const workspace = parseRemoteProjectKey(target)?.workspace
  if (remote && workspace) {
    // 远程项目的欢迎态由路由驱动（use-workbench-remote 消费这三个 query）；
    // 服务器路径不能进本机的 activeWorkspace 与最近工作区
    await router.push({
      path: '/workbench',
      query: { task: 'new', remoteHostId: remote.hostId, cwd: workspace, backend: remote.backend, t: String(Date.now()) },
    })
    return
  }
  settings.setActiveWorkspace(target)
  if (target === activeTask.value?.workspace) return
  await router.push({ path: '/workbench', query: { task: 'new', cwd: target, t: String(Date.now()) } })
}

const remoteProjectDialogOpen = ref(false)

function onCreateRemoteProject(): void {
  remoteProjectDialogOpen.value = true
}

/** 弹窗里「去添加主机」：与侧栏用量统计同一个落点，直达设置页的对应分区 */
function openRemoteHostSettings(): void {
  remoteProjectDialogOpen.value = false
  void router.push({ path: '/settings', query: { section: 'remoteDev' } })
}

/**
 * 远程项目登记完成：把这台电脑上旧版本留下的远程会话并到新登记的项目下，再切过去。
 * 旧会话记的目录可能是 `~/x` 这类没展开的写法，与新登记的绝对路径不是同一个
 * 分组键；它们在服务器上是同一目录，不改的话侧栏会裂成两个组。
 */
function onRemoteProjectSaved(key: string): void {
  const remote = projectsStore.remoteProjectOf(key)
  const workspace = parseRemoteProjectKey(key)?.workspace
  if (remote && workspace) {
    for (const task of tasksStore.remoteTasks) {
      if (task.remoteHostId !== remote.hostId || !sameRemotePath(task.remoteWorkspace || task.cwd, workspace)) continue
      task.cwd = workspace
      task.remoteWorkspace = workspace
    }
  }
  void switchProject(key)
}


  return {
    promptsStore,
    typeLabelOf,
    typeChoice,
    typeChoiceCopy,
    confirmTypeChoice,
    onTypeChoiceVisible,
    sessionBranchLabel,
    sessionInWorktree,
    openLiveSession,
    toggleTerminal,
    openMyTerminal,
    onSaveFlow,
    openWithItems,
    onOpenWithCommand,
    projectOptions,
    onCreateProject,
    switchProject,
    remoteProjectDialogOpen,
    onCreateRemoteProject,
    onRemoteProjectSaved,
    openRemoteHostSettings,
  }
}
