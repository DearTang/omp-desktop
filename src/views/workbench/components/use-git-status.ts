/**
 * 树 / 分支条共用的 workspace git 状态源：激活时 20s 轮询 + 事件驱动刷新。
 *
 * 与 GitPanel 的轮询各拉各的：git status 本地一次几十到两百毫秒，两个 20s
 * 周期互不干扰；合一份要引入共享缓存与引用计数，换来的节省不值。
 *
 * 生命周期对齐 GitPanel 的教训：工作台被 <keep-alive> 缓存，切到设置页只
 * 失活不卸载——onDeactivated 必须停轮询，否则 20s 一次的 git status 一路
 * 空跑到缓存被 LRU 淘汰。
 */
import { onActivated, onBeforeUnmount, onDeactivated, onMounted, ref, watch, type Ref } from 'vue'
import { canInvokeCommands } from '@/api/omp/bridge'
import { gitStatus } from '@/api/omp/commands'
import { remoteGitStatus, type RemoteFileScope } from '@/services/omp/remote-dev'
import {
  GIT_WORKSPACE_CHANGED_EVENT,
  buildDirCounts,
  workspaceStatusOf,
  type WorkspaceChange,
  type WorkspaceGitStatus,
  toWorkspaceRelative,
} from '@/services/omp/git-workspace'

const AUTO_REFRESH_MS = 20_000

/** useWorkspaceGitStatus 的返回契约（树 / 分支条消费） */
export interface WorkspaceGitStatusSource {
  /** workspace 视角的 git 快照；非仓库 / 未就绪为 null */
  status: Ref<WorkspaceGitStatus | null>
  /** 最近一次拉取失败（命令被拒 / git 崩了）；旧值保留不清空 */
  failed: Ref<boolean>
  /** 立即重拉（内建代数守卫，迟到响应丢弃） */
  refresh: () => Promise<void>
}

export function useWorkspaceGitStatus(cwd: () => string | undefined, scope?: () => RemoteFileScope | undefined): WorkspaceGitStatusSource {
  const status = ref<WorkspaceGitStatus | null>(null)
  const failed = ref(false)
  /** 拉取代数：迟到的旧工作区响应必须丢弃而不是覆盖新状态 */
  let generation = 0
  let timer: ReturnType<typeof setInterval> | null = null
  let running = false

  async function refresh(): Promise<void> {
    const dir = cwd()
    const remote = scope?.()
    if (!dir || (!remote && !canInvokeCommands())) {
      // 在途的旧工作区响应作废，否则迟到后会把刚清空的 status 盖回去
      generation += 1
      status.value = null
      return
    }
    const current = ++generation
    try {
      const next: WorkspaceGitStatus = remote
        ? await remoteGitStatus(remote).then((result) => {
            const changes = new Map<string, WorkspaceChange>()
            for (const change of result.changes) {
              const path = toWorkspaceRelative(result.repoRoot, remote.workspace, change.path)
              if (!path) continue
              changes.set(path, {
                path,
                kind: change.kind as WorkspaceChange['kind'],
                section: change.section as WorkspaceChange['section'],
                added: 0,
                removed: 0,
              })
            }
            return {
              isRepository: result.isRepository,
              branch: result.branch || null,
              detached: false,
              ahead: 0,
              behind: 0,
              operation: null,
              changes,
              dirCounts: buildDirCounts(changes.keys()),
            }
          })
        : workspaceStatusOf(await gitStatus(dir), dir)
      if (current !== generation) return
      status.value = next
      failed.value = false
    } catch {
      if (current !== generation) return
      failed.value = true
    }
  }

  function syncTimer(): void {
    if (timer !== null) {
      clearInterval(timer)
      timer = null
    }
    if (!running || scope?.()) return // 远程按需刷新，避免周期 SSH 连接
    timer = setInterval(() => {
      // 后台窗口不白跑；agent 批量写文件时轮询最吵（与 GitPanel 同口径）
      if (!document.hidden) void refresh()
    }, AUTO_REFRESH_MS)
  }

  function start(): void {
    // 首挂时 onMounted 与 onActivated 连着各调一次：第二次直接跳过，不多拉一遍 status
    if (running) return
    running = true
    void refresh()
    syncTimer()
  }

  function stop(): void {
    running = false
    generation += 1
    if (timer !== null) {
      clearInterval(timer)
      timer = null
    }
  }

  function onWorkspaceChanged(): void {
    if (running) void refresh()
  }

  onMounted(() => {
    window.addEventListener(GIT_WORKSPACE_CHANGED_EVENT, onWorkspaceChanged)
    // keep-alive 外（测试直挂）onActivated 不触发，这里兜一次；幂等
    start()
  })
  onActivated(start)
  onDeactivated(stop)
  onBeforeUnmount(() => {
    stop()
    window.removeEventListener(GIT_WORKSPACE_CHANGED_EVENT, onWorkspaceChanged)
  })

  watch(
    () => [cwd(), scope?.()?.hostId, scope?.()?.workspace] as const,
    () => {
      status.value = null
      failed.value = false
      if (!running) return
      void refresh()
      syncTimer()
    },
  )

  return { status, failed, refresh }
}
