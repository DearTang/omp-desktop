/**
 * 跨项目会话协作前端桥接：
 * 1. 将已登记的本机项目列表与跨项目设置同步给 Rust 本地桥接服务；
 * 2. 监听 `cross-session://started` 事件，复用 `mirrorRemoteSession` 把 B 项目会话挂进
 *    桌面端注册表、侧栏与运行中会话列表（用户可随时点进查看或人工介入）；
 * 3. 监听 `cross-session://awaiting-ui` 事件，通过右上角通知提醒用户前往 B 会话完成审批或问答。
 */
import { watch } from 'vue'
import { isTauriRuntime, listenChannel } from '@/api/omp/bridge'
import { crossSessionSyncConfig, type CrossSessionProjectEntry } from '@/api/omp/commands'
import { notify } from '@/components/MyUI'
import { i18n } from '@/languages'
import { useOmpSettingsStore } from '@/stores/modules/omp-settings'
import { useOmpProjectsStore, type ProjectMeta } from '@/stores/modules/omp-projects'
import { useOmpTasksStore } from '@/stores/modules/omp-tasks'
import { mirrorRemoteSession } from './remote-mirror'
import { getSession } from './session-registry'
import { logWarn } from '@/services/logger'

const EVENT_STARTED = 'cross-session://started'
const EVENT_AWAITING_UI = 'cross-session://awaiting-ui'

export interface CrossSessionBridgeOptions {
  /** 点击等待确认通知时打开目标会话（由宿主提供路由跳转） */
  openSession?: (taskId: string, cwd: string) => void
}

interface LocalProjectSource {
  projects: Record<string, ProjectMeta>
  projectNameOf: (cwd: string) => string
  isProjectArchived: (cwd: string) => boolean
  activeWorkspace: string
  recentWorkspaces: string[]
}

function collectLocalProjects(source: LocalProjectSource): CrossSessionProjectEntry[] {
  const seen = new Set<string>()
  const list: CrossSessionProjectEntry[] = []
  const push = (rawPath: string, customName?: string) => {
    const path = rawPath.trim()
    if (!path) return
    const key = path.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
    if (!key || seen.has(key)) return
    seen.add(key)
    list.push({
      path,
      name: customName?.trim() || source.projectNameOf(path),
    })
  }
  for (const meta of Object.values(source.projects)) {
    if (meta.archivedAt || meta.remote) continue
    push(meta.path, meta.name)
  }
  // 活跃工作区与近期工作区同样纳入（避免用户刚打开项目但尚未改元数据时查不到）
  if (source.activeWorkspace && !source.isProjectArchived(source.activeWorkspace)) {
    push(source.activeWorkspace)
  }
  for (const workspace of source.recentWorkspaces) {
    if (!source.isProjectArchived(workspace)) push(workspace)
  }
  return list
}

export async function startCrossSessionBridge(options: CrossSessionBridgeOptions = {}): Promise<() => void> {
  if (!isTauriRuntime()) return () => undefined
  const settingsStore = useOmpSettingsStore()
  const projectsStore = useOmpProjectsStore()
  const tasksStore = useOmpTasksStore()

  const sync = () => {
    const projects = collectLocalProjects({
      projects: projectsStore.projects,
      projectNameOf: (cwd) => projectsStore.projectNameOf(cwd),
      isProjectArchived: (cwd) => projectsStore.isProjectArchived(cwd),
      activeWorkspace: settingsStore.activeWorkspace,
      recentWorkspaces: settingsStore.recentWorkspaces,
    })
    void crossSessionSyncConfig({
      enabled: settingsStore.crossSessionEnabled,
      defaultMode: settingsStore.crossSessionDefaultMode,
      outputLanguage: settingsStore.outputLanguage,
      projects,
    }).catch((error) => {
      logWarn('cross-session', '同步跨项目协作配置失败', { message: String(error) })
    })
  }

  const stopWatch = watch(
    () => [
      settingsStore.crossSessionEnabled,
      settingsStore.crossSessionDefaultMode,
      settingsStore.outputLanguage,
      settingsStore.activeWorkspace,
      settingsStore.recentWorkspaces,
      projectsStore.projects,
    ],
    sync,
    { deep: true, immediate: true },
  )

  const unlisteners: Array<() => void> = []
  try {
    unlisteners.push(
      await listenChannel(EVENT_STARTED, (payload) => {
        const record = (payload ?? {}) as Record<string, unknown>
        const tabId = String(record.tabId ?? '').trim()
        const cwd = String(record.cwd ?? '').trim()
        const title = String(record.title ?? '').trim()
        if (!tabId || !cwd) return
        void mirrorRemoteSession({ tabId, cwd, title })
          .then((session) => {
            // null = 镜像没建起来（重复 tabId / 绑定失败）：侧栏不会出现该会话，
            // 留一条日志，别让「跨项目会话起来了但桌面上看不到」无从排查
            if (!session) logWarn('cross-session', '镜像跨项目会话失败', { tabId })
            void tasksStore.loadTasks(true).catch(() => undefined)
          })
          .catch((error) => {
            logWarn('cross-session', '镜像跨项目会话异常', { tabId, message: String(error) })
          })
      }),
    )
    unlisteners.push(
      await listenChannel(EVENT_AWAITING_UI, (payload) => {
        const record = (payload ?? {}) as Record<string, unknown>
        const tabId = String(record.tabId ?? '').trim()
        const cwd = String(record.cwd ?? '').trim()
        const project = (cwd ? projectsStore.projectNameOf(cwd) : '') || cwd
        const title = String(record.title ?? '').trim() || project
        // 镜像会话迁移后的正式 id 才是侧栏/路由认的 taskId；拿不到退回 tabId
        const taskId = (tabId ? getSession(tabId)?.state.status.sessionId : '') || tabId
        notify({
          title: i18n.global.t('omp.crossSessionAwaitingTitle'),
          message: i18n.global.t('omp.crossSessionAwaitingDesc', { title, project }),
          type: 'warning',
          ...(taskId && options.openSession
            ? { onClick: () => options.openSession?.(taskId, cwd) }
            : {}),
        })
      }),
    )
  } catch (error) {
    logWarn('cross-session', '注册跨项目协作事件监听失败', { message: String(error) })
  }

  return () => {
    stopWatch()
    for (const off of unlisteners.splice(0)) {
      try {
        off()
      } catch {
        // 清理阶段忽略单条反注册异常
      }
    }
  }
}
