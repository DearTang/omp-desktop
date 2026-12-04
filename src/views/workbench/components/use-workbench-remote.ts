import { computed, onActivated, onMounted, ref, watch } from 'vue'
import type { useRoute, useRouter } from 'vue-router'
import { toast } from '@/components/MyUI'
import type { useOmpSettingsStore } from '@/stores/modules/omp-settings'
import type { useOmpTasksStore } from '@/stores/modules/omp-tasks'
import type { useOmpProjectsStore } from '@/stores/modules/omp-projects'
import { HermesGatewayClient } from '@/services/hermes/gateway-client'
import {
  attachHermesGateway,
  detachHermesGateway,
  listRemoteHosts,
  listRemoteSessions,
  type RemoteFileScope,
  type RemoteHost,
  type RemoteSessionMeta,
} from '@/services/omp/remote-dev'
import {
  isRemoteProjectKey,
  parseRemoteProjectKey,
  remoteProjectKey,
  type RemoteBackend,
} from '@/services/omp/remote-projects'
import { worktreeOwnerOf } from '@/services/omp/worktree-owners'
import { brandNameOf } from '@/icons/brand'
import type { CreateSessionOptions, CreatedSession, OpenTask } from './workbench-types'

interface RemoteOptions {
  route: ReturnType<typeof useRoute>
  router: ReturnType<typeof useRouter>
  settings: ReturnType<typeof useOmpSettingsStore>
  tasksStore: ReturnType<typeof useOmpTasksStore>
  projectsStore: ReturnType<typeof useOmpProjectsStore>
  getActiveTask: () => OpenTask | null
  createSession: (options: CreateSessionOptions) => Promise<CreatedSession>
  startFailedToast: (error: unknown) => void
  t: ReturnType<typeof import('@/composables/useLocale').useLocale>['t']
}

/**
 * 远程主机、会话选择与项目文件域；本机路径与远程路径始终分开。
 *
 * 欢迎态「选了哪个远程项目」不在这里直接编辑，全部由「新建任务」路由驱动：
 * 项目菜单把项目表里的主机、目录、应用类型写进 query，下面的 watcher 再落成状态。
 */
export function useWorkbenchRemote(options: RemoteOptions) {
  const { route, router, settings, tasksStore, projectsStore, getActiveTask, createSession, startFailedToast, t } = options

  const selectedRemoteHostId = ref('')
  const remoteWorkspace = ref('')
  const hermesMode = ref(false)
  const welcomeDraftScope = computed(() => ({
    hostId: selectedRemoteHostId.value || undefined,
    backend: hermesMode.value ? 'hermes' as const : 'omp' as const,
  }))
  const hermesSessionsOpen = ref(false)
  const remoteHosts = ref<RemoteHost[]>([])
  const remoteIdentityHosts = computed(() => new Map(remoteHosts.value.map((host) => [host.id, host.name])))
  const hermesSessions = ref<Array<{ id: string; title?: string; cwd?: string }>>([])
  const hermesSessionsLoading = ref(false)
  const remoteOmpSessions = ref<RemoteSessionMeta[]>([])
  const remoteOmpSessionsOpen = ref(false)
  const remoteOmpSessionsLoading = ref(false)
  const remoteOmpSessionsHostId = ref('')
  const hermesSessionsScope = ref<RemoteFileScope | null>(null)

  const welcomeRemote = computed(() => !!selectedRemoteHostId.value)

  async function openHermesSessions(): Promise<void> {
    const hostId = selectedRemoteHostId.value
    const workspace = remoteWorkspace.value
    if (!hostId || !workspace) return
    hermesSessionsLoading.value = true
    hermesSessions.value = []
    hermesSessionsScope.value = null
    try {
      const connection = await attachHermesGateway(hostId)
      const client = new HermesGatewayClient(connection.wsUrl)
      try {
        await client.connect()
        const sessions = await client.sessionList(workspace)
        if (selectedRemoteHostId.value !== hostId || remoteWorkspace.value !== workspace) return
        hermesSessions.value = sessions
        hermesSessionsScope.value = { hostId, workspace }
        hermesSessionsOpen.value = true
      } finally {
        client.disconnect()
        await detachHermesGateway(connection.tunnelId).catch(() => undefined)
      }
    } catch (error) {
      toast(error instanceof Error ? error.message : String(error), { type: 'warning' })
    } finally {
      hermesSessionsLoading.value = false
    }
  }

  async function openRemoteOmpSessions(): Promise<void> {
    const scope = welcomeRemoteScope.value
    if (!scope) return
    remoteOmpSessionsLoading.value = true
    remoteOmpSessionsHostId.value = scope.hostId
    try {
      const sessions = await listRemoteSessions(scope)
      if (selectedRemoteHostId.value !== scope.hostId || remoteWorkspace.value !== scope.workspace) return
      remoteOmpSessions.value = sessions
      for (const session of sessions) {
        tasksStore.upsertRemoteTask({
          id: session.id,
          title: session.title || t('omp.unnamedSession'),
          cwd: session.cwd || scope.workspace,
          file: '',
          timestamp: session.timestamp,
          modified: session.modified,
          remoteHostId: scope.hostId,
          remoteWorkspace: session.cwd || scope.workspace,
          remoteHostName: remoteHosts.value.find((host) => host.id === scope.hostId)?.name,
        })
      }
      remoteOmpSessionsOpen.value = true
    } catch (error) {
      toast(error instanceof Error ? error.message : String(error), { type: 'warning' })
    } finally {
      remoteOmpSessionsLoading.value = false
    }
  }

  /** 历史会话入口：按当前应用类型打开远端的 omp 或 Hermes 会话列表 */
  function openRemoteSessions(): void {
    if (hermesMode.value) void openHermesSessions()
    else void openRemoteOmpSessions()
  }

  async function chooseRemoteOmpSession(session: RemoteSessionMeta): Promise<void> {
    const hostId = remoteOmpSessionsHostId.value || selectedRemoteHostId.value
    const workspace = session.cwd || remoteWorkspace.value
    if (!hostId || !workspace) return
    remoteOmpSessionsOpen.value = false
    remoteOmpSessionsHostId.value = ''
    const taskId = session.id
    try {
      await createSession({ taskId, title: session.title || t('omp.unnamedSession'), resumeId: session.id, workspace, remoteHostId: hostId, remoteWorkspace: workspace })
      await router.push({ path: '/workbench', query: { task: taskId, cwd: workspace } })
    } catch (error) {
      startFailedToast(error)
    }
  }

  async function chooseHermesSession(sessionId: string): Promise<void> {
    const scope = hermesSessionsScope.value
    if (!scope) return
    // taskId 直接用服务端的会话 ID：Hermes 的 resume 就是同一个会话（不像 omp
    // --resume 会 fork 新 id），用临时 id 会让路由查不到 openTask——用户看到
    // 欢迎态而不是刚打开的会话。
    const taskId = sessionId
    const title = hermesSessions.value.find((item) => item.id === sessionId)?.title || t('omp.unnamedSession')
    hermesSessionsOpen.value = false
    try {
      await createSession({
        taskId,
        title,
        workspace: scope.workspace,
        remoteHostId: scope.hostId,
        remoteWorkspace: scope.workspace,
        resumeId: sessionId,
        hermesMode: true,
      })
      await router.push({ path: '/workbench', query: { task: taskId, cwd: scope.workspace } })
    } catch (error) {
      startFailedToast(error)
    }
  }

  const activeRemoteScope = computed(() => {
    const task = getActiveTask()
    if (!task?.remoteHostId) return undefined
    return { hostId: task.remoteHostId, workspace: task.remoteWorkspace || task.workspace }
  })

  const currentProjectPath = computed(() => {
    const task = getActiveTask()
    return selectedRemoteHostId.value && task?.remoteHostId === selectedRemoteHostId.value
      ? task?.remoteWorkspace || remoteWorkspace.value
      : task?.workspace || (selectedRemoteHostId.value ? remoteWorkspace.value : settings.activeWorkspace)
  })

  const welcomeRemoteScope = computed<RemoteFileScope | undefined>(() => {
    if (getActiveTask()) return undefined
    return selectedRemoteHostId.value && remoteWorkspace.value
      ? { hostId: selectedRemoteHostId.value, workspace: remoteWorkspace.value }
      : undefined
  })

  /**
   * 当前项目的键：本机是工作区路径，远程是 `remote:<主机>:<目录>`（与项目表、侧栏
   * 分组同形）。项目菜单靠它高亮当前项；远程键绝不写进本机的 activeWorkspace。
   */
  const currentProjectKey = computed(() => {
    const task = getActiveTask()
    if (task?.remoteHostId) return remoteProjectKey(task.remoteHostId, task.remoteWorkspace || task.workspace)
    return selectedRemoteHostId.value
      ? remoteProjectKey(selectedRemoteHostId.value, remoteWorkspace.value)
      : currentProjectPath.value
  })
  const currentProjectRemote = computed(() => isRemoteProjectKey(currentProjectKey.value))
  /** 当前项目的应用类型：会话态看会话自己记的，其次看项目登记，最后看引擎开关 */
  const currentProjectBackend = computed<RemoteBackend>(
    () =>
      getActiveTask()?.backend ??
      projectsStore.remoteProjectOf(currentProjectKey.value)?.backend ??
      (hermesMode.value ? 'hermes' : 'omp'),
  )

  const currentProjectHome = computed(() => {
    const path = currentProjectPath.value
    if (!path) return ''
    return getActiveTask()?.remoteHostId || welcomeRemoteScope.value ? path : worktreeOwnerOf(path) || path
  })
  const currentProjectName = computed(() => {
    const key = currentProjectKey.value
    const remote = isRemoteProjectKey(key)
    const name = remote ? projectsStore.projectNameOf(key) : currentProjectHome.value ? projectsStore.projectNameOf(currentProjectHome.value) : ''
    if (!name) return t('omp.selectProject')
    return remote ? `${t('omp.remoteDev.labelPrefix')}${name}` : name
  })
  /** 项目按钮上应用类型图标的可访问名称：图标对读屏不可见，「这是哪个远程引擎」靠它说明 */
  const currentProjectIconLabel = computed(() => t('omp.remoteDev.iconLabel', { backend: brandNameOf(currentProjectBackend.value) }))
  const currentProjectType = computed(() => projectsStore.projectTypeOf(currentProjectHome.value))
  const currentProjectTitle = computed(() => {
    const key = currentProjectKey.value
    const parsed = parseRemoteProjectKey(key)
    if (!parsed) return currentProjectPath.value ? `${currentProjectName.value} · ${currentProjectPath.value}` : t('omp.selectProject')
    const hostName = remoteHosts.value.find((host) => host.id === parsed.hostId)?.name ?? parsed.hostId
    return `${currentProjectName.value} · ${hostName} · ${parsed.workspace}`
  })

  // 换主机 = 换项目：上一台主机的会话列表不再有效
  watch(selectedRemoteHostId, () => {
    hermesSessionsScope.value = null
    hermesSessions.value = []
    hermesSessionsOpen.value = false
    remoteOmpSessionsHostId.value = ''
  })

  /**
   * 「新建任务」路由是欢迎态所选项目的唯一来源：带 remoteHostId 的是远程项目
   * （主机、目录、应用类型三个 query 都由项目表给出），不带的是本机项目。
   * 所以从远程项目切回本机项目时远程状态要在这里清掉——
   * 新动线没有「本机 / 主机」下拉可以手动切回。
   */
  watch(
    () => [route.query.task, route.query.cwd, route.query.remoteHostId, route.query.backend] as const,
    ([task, cwd, remoteHostId, backend]) => {
      if (route.path !== '/workbench' || task !== 'new') return
      if (!remoteHostId) {
        selectedRemoteHostId.value = ''
        return
      }
      selectedRemoteHostId.value = String(remoteHostId)
      remoteWorkspace.value = String(cwd ?? '')
      hermesMode.value = backend === 'hermes'
    },
    { immediate: true },
  )

  // 工作台是 keep-alive：从设置页新增/改名主机回来要重拉，否则项目菜单与标题
  // 一直显示旧名字（或主机 id）。首次挂载时 activated 紧跟 mounted，已用标记去重。
  let hostsLoaded = false
  async function refreshRemoteHosts(): Promise<void> {
    try {
      remoteHosts.value = await listRemoteHosts()
    } catch {
      remoteHosts.value = []
    }
    hostsLoaded = true
  }
  onMounted(refreshRemoteHosts)
  onActivated(() => {
    if (hostsLoaded) void refreshRemoteHosts()
  })

  return {
    selectedRemoteHostId,
    remoteWorkspace,
    hermesMode,
    hermesSessionsOpen,
    remoteHosts,
    remoteIdentityHosts,
    hermesSessions,
    hermesSessionsLoading,
    remoteOmpSessions,
    remoteOmpSessionsOpen,
    remoteOmpSessionsLoading,
    remoteOmpSessionsHostId,
    hermesSessionsScope,
    welcomeRemote,
    welcomeDraftScope,
    openHermesSessions,
    openRemoteOmpSessions,
    openRemoteSessions,
    chooseRemoteOmpSession,
    chooseHermesSession,
    activeRemoteScope,
    currentProjectPath,
    currentProjectKey,
    currentProjectRemote,
    currentProjectBackend,
    currentProjectIconLabel,
    welcomeRemoteScope,
    currentProjectHome,
    currentProjectName,
    currentProjectType,
    currentProjectTitle,
  }
}
