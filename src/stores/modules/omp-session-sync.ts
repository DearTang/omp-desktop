/**
 * 会话同步的本地台账（localStorage 持久化）。
 *
 * ## 为什么不放进 projects store
 *
 * `omp-projects` 管的是「界面怎么分组、怎么归档」。同步台账是另一件事：
 * 它记的是「哪些会话已经推过、内容摘要是什么、远端项目对应本地哪个目录」。
 * 混进去会让那个 store 再多三个不相干的责任，而它已经不小了。
 *
 * ## 为什么记 sha256 而不是 mtime
 *
 * 「内容没变就不重推」必须看内容本身。mtime 在复制文件、切换分支、
 * 归档恢复时都会变而内容不变；反过来，同一秒内追加内容 mtime 可能不变
 * （文件系统时间戳精度）。sha256 是唯一可靠判据。
 */
import { defineStore } from 'pinia'
import piniaPersistConfig from '@/stores/helper/persist'

/** 一条已推送记录。 */
export interface SessionSyncRecord {
  /** 推送时明文归档的 sha256。与远端一致时跳过重推。 */
  sha256: string
  /** 明文归档字节数 */
  bytes: number
  /** 推送完成时刻（毫秒）。仅用于展示与「多久没同步了」。 */
  at: number
  /** 该会话归属的远端项目 key */
  projectKey: string
}

/** 一个本地项目的同步配置。 */
export interface ProjectSyncState {
  /**
   * 远端项目身份。优先是 git remote 规整值（`host/owner/repo`），
   * 非 git 项目退化成本地目录名。为空 = 还没算过。
   */
  projectKey: string
  /** 是否参与自动同步 */
  auto: boolean
}

export const useOmpSessionSyncStore = defineStore('ompdesktop-session-sync', {
  state: () => ({
    /** 会话 id → 已推送记录 */
    pushed: {} as Record<string, SessionSyncRecord>,
    /** 本地 cwd → 项目同步配置 */
    projects: {} as Record<string, ProjectSyncState>,
    /**
     * 远端项目 key → 本机对应目录。
     *
     * 这就是「路径对不上」的答案：远端会话带的是推送方的绝对路径，
     * 拉取时必须由用户指定本机目录。首次拉取时询问，之后自动复用。
     * 拉取路径由 `omp session unpack --cwd` 决定，与这条映射一一对应。
     */
    remoteProjects: {} as Record<string, string>,
    /** 自动同步开关。默认关：它会周期性地把会话推到远端。 */
    autoEnabled: false,
    /** 自动同步间隔（分钟）。 */
    autoIntervalMinutes: 15,
  }),
  actions: {
    /** 记录一次成功推送。 */
    markPushed(sessionId: string, record: SessionSyncRecord): void {
      this.pushed[sessionId] = record
    },

    /** 该会话是否需要重推。sha256 相同即跳过。 */
    needsPush(sessionId: string, sha256: string): boolean {
      return this.pushed[sessionId]?.sha256 !== sha256
    },

    /** 忘记一条推送记录（远端删除 / 本地会话被删）。 */
    forget(sessionId: string): void {
      delete this.pushed[sessionId]
    },

    /** 项目同步配置（含默认值兜底）。 */
    projectState(cwd: string): ProjectSyncState {
      return this.projects[cwd] ?? { projectKey: '', auto: false }
    },

    setProjectKey(cwd: string, projectKey: string): void {
      const current = this.projectState(cwd)
      this.projects[cwd] = { ...current, projectKey }
    },

    setProjectAuto(cwd: string, auto: boolean): void {
      const current = this.projectState(cwd)
      this.projects[cwd] = { ...current, auto }
    },

    /** 远端项目 → 本地目录。空串 = 还没映射。 */
    localPathOf(remoteKey: string): string {
      return this.remoteProjects[remoteKey] ?? ''
    },

    /** 记住「远端这个项目在本机哪个目录」。拉取时用它做 `--cwd`。 */
    bindRemoteProject(remoteKey: string, localPath: string): void {
      const key = remoteKey.trim()
      const path = localPath.trim()
      if (!key || !path) return
      this.remoteProjects = { ...this.remoteProjects, [key]: path }
    },

    unbindRemoteProject(remoteKey: string): void {
      if (!this.remoteProjects[remoteKey]) return
      const next = { ...this.remoteProjects }
      delete next[remoteKey]
      this.remoteProjects = next
    },

    /** 清理已不存在的本地会话记录，避免台账无限增长。 */
    pruneTo(knownSessionIds: Iterable<string>): number {
      const known = new Set(knownSessionIds)
      let removed = 0
      for (const id of Object.keys(this.pushed)) {
        if (known.has(id)) continue
        delete this.pushed[id]
        removed += 1
      }
      return removed
    },
  },
  persist: {
    ...piniaPersistConfig('ompdesktop-session-sync'),
  },
})
