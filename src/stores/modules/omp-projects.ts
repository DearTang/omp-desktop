/**
 * 项目元数据与回收站（localStorage 持久化）。
 *
 * - 项目 = 工作区路径：类型（开发/设计/日常）、显示名覆盖、归档时间；
 *   归档项目 = 该项目会话逐条进回收站 + 项目标记不可用（「整组收起」）；
 *   恢复项目只清项目标记，不动已归档的会话（恢复项目 ≠ 恢复那批会话）；
 * - 会话归档按 sessionId 记录（隐藏显示，回收站可找回）；
 * - 回收站：默认开启、保留 30 天，到期由 purgeExpired 真正删除会话文件
 *   （Rust delete_sessions，仅允许删 agent sessions 目录内的 .jsonl）；
 * - 回收站关闭时归档 = 立即彻底删除（调用方负责强提示）。
 */
import { defineStore } from 'pinia'
import piniaPersistConfig from '@/stores/helper/persist'
import { isTauriRuntime } from '@/api/omp/bridge'
import { pruneSessionMemories, pruneSessionMemoriesForProject } from '@/services/omp/session-memories'
import { deleteSessions, listSessions } from '@/api/omp/commands'
import { projectNameOf as folderNameOf } from '@/stores/modules/omp-tasks'
import { isTaskBusy } from '@/services/omp/session-registry'
import {
  rekeyWorktreeOwners,
  sameWorkspacePath,
  worktreeOwnerOf,
  worktreePathsOwnedBy,
} from '@/services/omp/worktree-owners'
import { isLabelColor, type LabelColor } from '@/services/omp/sidebar-labels'
import { remoteProjectKey, type RemoteBackend } from '@/services/omp/remote-projects'

export interface ProjectMeta {
  path: string
  /** 业务类型（字符串：内置 dev/design/daily 或用户自建类型；自建类型被删除后保留旧值待重选） */
  type: string
  /**
   * 业务类型是否已由用户显式选定。
   * ensureMeta 会给每个新路径兜一个默认的 dev，但那不是用户的选择——选完新文件夹后
   * 靠这个标记区分「默认 dev」与「用户就想要 dev」，前者要弹窗补选业务类型。
   * 存量数据没有该字段，按未选定处理（不主动弹窗，只在用户再选该目录时提示一次）。
   */
  typeChosen?: boolean
  /** 显示名覆盖（空 = 用目录名） */
  name?: string
  /**
   * 新建任务上次选中的 Git 分支（仅项目元数据，不影响任何已开会话）。
   * 下次进入该项目的新建任务页时默认选中它；分支被删除 / 改名后由选择器回退。
   */
  lastBranch?: string
  /** 有值 = 已归档（回收站中） */
  archivedAt?: number
  /** 项目标签（无全局注册表：可用标签 = 各项目已用标签并集，全部移除即消失） */
  tags?: string[]
  /**
   * 附加工作区目录（omp `--add-dir`，绝对路径）。
   * 新会话启动时逐条挂给引擎，会话内不可增删——omp 没有对应的 RPC 查询通道，
   * 且引擎侧的会话级根目录不落盘，改这里之后重开会话才生效。
   */
  extraDirs?: string[]
  /**
   * 绑定的专家团成员（子智能体名白名单）。
   *
   * 有值 = 该项目只使用这些团队型子智能体（`team-` 前缀），其余团成员在本项目
   * 会话启动时写进 overlay 的 `task.disabledAgents` 被禁用；用户手写、按部门
   * 导入的散装角色、内置与插件角色不受影响。未设置 = 不控制（全部团可用）。
   */
  expertAgentNames?: string[]
  /**
   * 远程项目：所属主机与应用类型。有这个字段的项目，键由主机 id 与服务器上的
   * 绝对路径组成（见 services/omp/remote-projects），不是本机路径。
   */
  remote?: RemoteProjectRef
}

export interface RemoteProjectRef {
  hostId: string
  backend: RemoteBackend
}

export interface ArchivedSession {
  id: string
  title: string
  cwd: string
  /** 会话文件绝对路径（彻底删除用；历史记录缺失时可能为空） */
  file: string
  archivedAt: number
}

export const RECYCLE_RETENTION_OPTIONS = [7, 15, 30, 60] as const

/** 侧栏视图：按项目分组（可拖动排序）/ 按时间线 / 按标签（标签 → 项目两级） */
export type SidebarViewMode = 'project' | 'time' | 'tag'

const DAY_MS = 86_400_000

interface SessionFilesDeleteResult {
  ok: boolean
  requested: number
  /** IPC 抛错时无法确认实际删除数；正常返回但数量不足时为已知删除数。 */
  deleted: number | null
  error: string
}

function errorText(cause: unknown, fallback: string): string {
  if (cause instanceof Error && cause.message.trim()) return cause.message
  const text = String(cause ?? '').trim()
  return text || fallback
}

/**
 * 会话 cwd 是否归该项目：会话级 worktree 归它的源仓库根。
 * 归档 / 彻底删除项目必须按这个口径，否则工作树里的会话会留在侧栏成为孤儿。
 */
function sessionBelongsToProject(cwd: string, projectPath: string): boolean {
  return sameWorkspacePath(cwd, projectPath) || sameWorkspacePath(worktreeOwnerOf(cwd), projectPath)
}

/** 项目连同它的工作树目录一起清记忆（记忆按 cwd 目录记账） */
function pruneProjectMemories(path: string): void {
  pruneSessionMemoriesForProject(path)
  for (const worktree of worktreePathsOwnedBy(path)) pruneSessionMemoriesForProject(worktree)
}

/** 删除文件并给出可判定结果；调用方只有拿到 ok=true 才能提交回收站状态。 */
async function removeSessionFiles(files: string[]): Promise<SessionFilesDeleteResult> {
  const valid = [...new Set(files.map((file) => file.trim()).filter(Boolean))]
  if (!valid.length) return { ok: true, requested: 0, deleted: 0, error: '' }
  try {
    const deleted = await deleteSessions(valid)
    if (deleted !== valid.length) {
      return {
        ok: false,
        requested: valid.length,
        deleted,
        error: `会话文件删除不完整（${deleted}/${valid.length}）`,
      }
    }
    return { ok: true, requested: valid.length, deleted, error: '' }
  } catch (cause) {
    return {
      ok: false,
      requested: valid.length,
      deleted: null,
      error: errorText(cause, '会话文件删除失败'),
    }
  }
}

async function removeSessionFilesOrThrow(files: string[]): Promise<void> {
  const result = await removeSessionFiles(files)
  if (!result.ok) throw new Error(result.error)
}

export const useOmpProjectsStore = defineStore('ompdesktop-projects', {
  state: () => ({
    projects: {} as Record<string, ProjectMeta>,
    /** 会话显示名覆盖（sessionId → 名称） */
    sessionNames: {} as Record<string, string>,
    /**
     * 会话人格溯源（sessionId → 人格名）。
     *
     * 人格在会话启动那一刻注入系统提示词，之后没有地方再记录它是谁——
     * 开着两个不同人格的会话，过几天回去分不清哪个是哪个。这里补上记录。
     * 存**名称**而非人格 id：人格可改名、可删除，id 会失效，而名称是
     * 「这个会话当初用的是什么角色」的直接答案。
     */
    sessionPersonas: {} as Record<string, string>,
    /** 置顶会话（sessionId → true，组内置顶排序，对齐 ZCode 任务列表） */
    pinnedSessions: {} as Record<string, true>,
    /** 置顶项目（cwd → true，项目分组排在最前） */
    pinnedProjects: {} as Record<string, true>,
    /**
     * 会话颜色标注（sessionId → 调色板 id）。纯视图态：不写会话文件、不进 IPC。
     * 存调色板 id 而非色值，换肤或调 token 时颜色自动跟随（见 sidebar-labels.ts）。
     */
    sessionLabels: {} as Record<string, LabelColor>,
    /** 项目颜色标注（cwd → 调色板 id） */
    projectLabels: {} as Record<string, LabelColor>,
    /** 折叠的项目分组（cwd → true） */
    collapsedGroups: {} as Record<string, true>,
    /** 项目展示顺序（cwd 列表；拖拽重排后写入，未提及的项目追加在末尾） */
    projectOrder: [] as string[],
    /** 侧栏视图：按项目 / 按时间（持久化，默认按项目） */
    sidebarView: 'project' as SidebarViewMode,
    /** 按标签视图：顶层标签顺序（含未标签哨兵键；拖拽重排后写入） */
    tagOrder: [] as string[],
    /** 按标签视图：每个标签下独立的项目顺序（key = 标签名或哨兵键） */
    tagProjectOrder: {} as Record<string, string[]>,
    /** 折叠的标签分组（标签名或哨兵键 → true） */
    collapsedTags: {} as Record<string, true>,
    archivedSessions: [] as ArchivedSession[],
    recycleBinEnabled: true,
    recycleRetentionDays: 30,
    /** 自动归档：超过闲置周期没有新对话的会话，启动时批量归档 */
    autoArchiveEnabled: false,
    autoArchiveDays: 30,
    /**
     * 只显示桌面端启动/打开过的会话（白名单见 services/omp/desktop-sessions）。
     * 默认开：其他客户端（裸 `omp` CLI、直接调 cli.js 的工具）写在同一项目
     * 目录的会话不再混进侧栏。基线未建立时不过滤（宁可多显示，不丢历史）。
     */
    onlyDesktopSessions: true,
  }),
  getters: {
    /** 已归档项目列表（回收站展示，新→旧） */
    archivedProjectList(state): ProjectMeta[] {
      return Object.values(state.projects)
        .filter((meta) => meta.archivedAt)
        .sort((a, b) => (b.archivedAt ?? 0) - (a.archivedAt ?? 0))
    },
    /** 已归档会话列表（回收站展示，新→旧） */
    archivedSessionList(state): ArchivedSession[] {
      return [...state.archivedSessions].sort((a, b) => b.archivedAt - a.archivedAt)
    },
    /** 全部可用标签：各项目已用标签的并集，按名称排序（无全局注册表） */
    allTags(state): string[] {
      const tags = new Set<string>()
      for (const meta of Object.values(state.projects)) {
        for (const tag of meta.tags ?? []) tags.add(tag)
      }
      return [...tags].sort((a, b) => a.localeCompare(b))
    },
  },
  actions: {
    /* ---------- 项目元数据 ---------- */

    ensureMeta(path: string): ProjectMeta {
      const existing = this.projects[path]
      if (existing) return existing
      const created: ProjectMeta = { path, type: 'dev' }
      this.projects[path] = created
      return created
    },

    projectTypeOf(path: string): string {
      return this.projects[path]?.type ?? 'dev'
    },

    /** 新建任务上次选中的分支（未设置 = 空串，由选择器解析默认分支） */
    projectBranchOf(path: string): string {
      return this.projects[path]?.lastBranch?.trim() ?? ''
    },

    /** 记住新建任务的分支选择；空串删键 */
    setProjectBranch(path: string, branch: string): void {
      const meta = this.ensureMeta(path)
      const trimmed = branch.trim()
      if (trimmed) meta.lastBranch = trimmed
      else delete meta.lastBranch
    },

    /**
     * 项目显示名（只读派生，唯一来源）：
     * 1）项目设置对话框里保存的名称优先；
     * 2）未命名时用目录名（明确的文件夹名）。
     * 顶部项目栏 / 侧栏分组 / 项目下拉都走这里，保证同一项目各处名称一致；
     * 改名只经右键菜单 → 项目设置对话框，展示处不做就地编辑。
     */
    projectNameOf(path: string, fallback?: string): string {
      const named = this.projects[path]?.name?.trim()
      if (named) return named
      const given = fallback?.trim()
      return given || folderNameOf(path ?? '')
    },

    isProjectArchived(path: string): boolean {
      return Boolean(this.projects[path]?.archivedAt)
    },

    isSessionArchived(id: string): boolean {
      return this.archivedSessions.some((entry) => entry.id === id)
    },

    setProjectType(path: string, type: string): void {
      const meta = this.ensureMeta(path)
      meta.type = type
      // 走这个动作的都算「用户已经选过」，之后不再因缺类型弹窗
      meta.typeChosen = true
    },

    renameProject(path: string, name: string): void {
      const meta = this.ensureMeta(path)
      const trimmed = name.trim()
      if (trimmed) meta.name = trimmed
      else delete meta.name
    },

    /** 项目标签（未设置 = 空数组） */
    projectTagsOf(path: string): string[] {
      return this.projects[path]?.tags ?? []
    },

    /** 写入项目标签：trim / 去重保序；空数组删键（最后一个项目移除后标签自然消失） */
    setProjectTags(path: string, tags: string[]): void {
      const meta = this.ensureMeta(path)
      const seen = new Set<string>()
      const cleaned = tags
        .map((tag) => tag.trim())
        .filter((tag) => {
          if (!tag || seen.has(tag)) return false
          seen.add(tag)
          return true
        })
      if (cleaned.length) meta.tags = cleaned
      else delete meta.tags
    },

    /** 项目附加目录（未设置 = 空数组） */
    projectExtraDirsOf(path: string): string[] {
      return this.projects[path]?.extraDirs ?? []
    },

    /** 项目绑定的专家团成员（未设置 = 不收窄，全部团可用） */
    projectExpertAgentsOf(path: string): string[] | undefined {
      const names = this.projects[path]?.expertAgentNames
      return names?.length ? names : undefined
    },

    /**
     * 写入项目绑定的专家团成员：trim / 去重保序；空数组删键（= 恢复为不收窄）。
     *
     * 白名单语义：写了名单 = 该项目只用这些团成员。清空要回到「不控制」而不是
     * 「一个都不用」，所以空数组直接删字段。
     */
    setProjectExpertAgents(path: string, names: string[] | undefined): void {
      const meta = this.ensureMeta(path)
      const seen = new Set<string>()
      const cleaned: string[] = []
      for (const name of names ?? []) {
        const trimmed = name.trim()
        if (!trimmed || seen.has(trimmed)) continue
        seen.add(trimmed)
        cleaned.push(trimmed)
      }
      if (cleaned.length) meta.expertAgentNames = cleaned
      else delete meta.expertAgentNames
    },

    /**
     * 写入项目附加目录：trim / 去重保序 / 去掉与主路径相同的项；空数组删键。
     *
     * 与主路径相同要剔除：omp 会把重复根当同一个列两次（`/dirs` 实测如此），
     * 界面上也会出现一行和项目头一样的目录。
     */
    setProjectExtraDirs(path: string, dirs: string[]): void {
      const meta = this.ensureMeta(path)
      const seen = new Set<string>([path.trim()])
      const cleaned = dirs
        .map((dir) => dir.trim())
        .filter((dir) => {
          if (!dir || seen.has(dir)) return false
          seen.add(dir)
          return true
        })
      if (cleaned.length) meta.extraDirs = cleaned
      else delete meta.extraDirs
    },

    /**
     * 追加一个附加目录（worktree 目录自动登记用）：源项目未登记时不写，避免
     * 凭空建项目记录；按归一化路径去重并剔除主路径。返回写入后的列表。
     */
    addProjectExtraDir(path: string, dir: string): string[] {
      const existing = this.projectExtraDirsOf(path)
      const trimmed = dir.trim()
      if (!trimmed || !this.projects[path] || sameWorkspacePath(trimmed, path)) return existing
      if (existing.some((item) => sameWorkspacePath(item, trimmed))) return existing
      this.setProjectExtraDirs(path, [...existing, trimmed])
      return this.projectExtraDirsOf(path)
    },

    /** 移除指定附加目录（归一化比较）；空数组自动删键 */
    removeProjectExtraDir(path: string, dir: string): void {
      const existing = this.projectExtraDirsOf(path)
      if (!existing.length) return
      const next = existing.filter((item) => !sameWorkspacePath(item, dir))
      if (next.length === existing.length) return
      this.setProjectExtraDirs(path, next)
    },

    /* ---------- 远程项目 ---------- */

    /**
     * 登记远程项目并返回它的键。workspace 必须是服务器上的绝对路径（调用方先经
     * `resolveRemotePath` 解析），远端会话列表回传的 cwd 才与它同形、落进同一分组。
     * 重复登记同一目录只是更新应用类型与显示名。
     */
    addRemoteProject(input: { hostId: string; workspace: string; backend: RemoteBackend; name?: string }): string {
      const key = remoteProjectKey(input.hostId, input.workspace)
      const meta = this.ensureMeta(key)
      meta.remote = { hostId: input.hostId, backend: input.backend }
      const name = input.name?.trim()
      if (name) meta.name = name
      else delete meta.name
      delete meta.archivedAt
      return key
    },

    remoteProjectOf(key: string): RemoteProjectRef | undefined {
      return this.projects[key]?.remote
    },

    /** 该主机下已登记的远程项目键（移除主机时级联清理用） */
    remoteProjectKeysOfHost(hostId: string): string[] {
      return Object.keys(this.projects).filter((key) => this.projects[key]?.remote?.hostId === hostId)
    },

    /** 移除远程项目登记：只动这台电脑上的记录，服务器上的文件与会话不受影响。 */
    removeRemoteProject(key: string): void {
      if (!this.projects[key]?.remote) return
      delete this.projects[key]
      this.clearProjectViewState(key)
      this.projectOrder = this.projectOrder.filter((cwd) => cwd !== key)
      this.tagProjectOrder = Object.fromEntries(
        Object.entries(this.tagProjectOrder).map(([tag, order]) => [tag, order.filter((cwd) => cwd !== key)]),
      )
      const collapsed = { ...this.collapsedGroups }
      delete collapsed[key]
      this.collapsedGroups = collapsed
    },

    removeRemoteProjectsOfHost(hostId: string): number {
      const keys = this.remoteProjectKeysOfHost(hostId)
      for (const key of keys) this.removeRemoteProject(key)
      return keys.length
    },

    /**
     * 项目路径过户（右键「修改项目」→ 修改地址）：把按旧路径记账的全部状态改挂到新路径。
     * 会话记录本身不在这里改——扫描出口的别名表负责换算 cwd（见 workspace-aliases），
     * 这里只管桌面端自己的键：元数据 / 排序 / 折叠状态 / 归档会话的 cwd。
     */
    rekeyProject(oldPath: string, newPath: string): void {
      const from = oldPath.trim()
      const to = newPath.trim()
      if (!from || !to || from === to) return
      const meta = this.projects[from]
      if (meta) {
        // 键与 meta.path 必须同时过户：回收站、到期清理都拿 meta.path 当键
        // 回查 this.projects（见 archivedProjectList 的消费方），只改键会让
        // 这些查询落到「项目不存在」，归档项目既不能恢复也不能彻底删除。
        meta.path = to
        delete this.projects[from]
        this.projects[to] = meta
      }
      // 置顶与标注跟着项目路径过户：账号是按路径记的，不改键会连旧路径一起失效
      if (this.pinnedProjects[from]) {
        const next = { ...this.pinnedProjects }
        delete next[from]
        next[to] = true
        this.pinnedProjects = next
      }
      if (this.projectLabels[from]) {
        const next = { ...this.projectLabels }
        next[to] = this.projectLabels[from]
        delete next[from]
        this.projectLabels = next
      }
      this.projectOrder = this.projectOrder.map((path) => (path === from ? to : path))
      this.tagProjectOrder = Object.fromEntries(
        Object.entries(this.tagProjectOrder).map(([tag, order]) => [
          tag,
          order.map((path) => (path === from ? to : path)),
        ]),
      )
      if (this.collapsedGroups[from]) {
        const next = { ...this.collapsedGroups }
        delete next[from]
        next[to] = true
        this.collapsedGroups = next
      }
      for (const entry of this.archivedSessions) {
        if (sameWorkspacePath(entry.cwd, from)) entry.cwd = to
      }
      // 工作树会话归到源项目：归属账本里的 value 也一起过户
      rekeyWorktreeOwners(from, to)
    },

    /* ---------- 会话显示名 ---------- */

    sessionTitleOf(id: string, fallback: string): string {
      return this.sessionNames[id]?.trim() || fallback
    },

    setSessionName(id: string, name: string): void {
      const trimmed = name.trim()
      if (trimmed) this.sessionNames[id] = trimmed
      else delete this.sessionNames[id]
    },

    /* ---------- 会话人格溯源 ---------- */

    /** 该会话启动时用的人格名（没有记录或未使用人格 → 空串） */
    sessionPersonaOf(id: string): string {
      return this.sessionPersonas[id]?.trim() ?? ''
    },

    /**
     * 登记会话的人格。空名（未使用人格）时删键——与 setSessionName 同语义，
     * 免得「没用人格」也要占一个空串条目，列表遍历时还得再判一次。
     */
    setSessionPersona(id: string, name: string): void {
      const trimmed = name.trim()
      if (trimmed) this.sessionPersonas[id] = trimmed
      else delete this.sessionPersonas[id]
    },

    /* ---------- 置顶 / 分组折叠 ---------- */

    isSessionPinned(id: string): boolean {
      return Boolean(this.pinnedSessions[id])
    },

    toggleSessionPin(id: string): void {
      if (this.pinnedSessions[id]) delete this.pinnedSessions[id]
      else this.pinnedSessions[id] = true
    },

    /* ---------- 项目置顶 ---------- */

    isProjectPinned(cwd: string): boolean {
      return Boolean(this.pinnedProjects[cwd])
    },

    /** 置顶 = 项目分组排到最前（组内排序仍走 projectOrder），再点一次取消 */
    toggleProjectPin(cwd: string): void {
      if (this.pinnedProjects[cwd]) delete this.pinnedProjects[cwd]
      else this.pinnedProjects[cwd] = true
    },

    /* ---------- 颜色标注（纯视图态，见 sidebar-labels.ts） ---------- */

    /** 该会话的标注色 id（无标注或持久化里是脏值 → undefined） */
    sessionLabelOf(id: string): LabelColor | undefined {
      const value = this.sessionLabels[id]
      return isLabelColor(value) ? value : undefined
    },

    /** 项目标注色 id（同上） */
    projectLabelOf(cwd: string): LabelColor | undefined {
      const value = this.projectLabels[cwd]
      return isLabelColor(value) ? value : undefined
    },

    /** 设色 / 换色；传 null = 取消标注（删键，与 setSessionName 同语义） */
    setSessionLabel(id: string, color: LabelColor | null): void {
      if (color === null) delete this.sessionLabels[id]
      else this.sessionLabels[id] = color
    },

    setProjectLabel(cwd: string, color: LabelColor | null): void {
      if (color === null) delete this.projectLabels[cwd]
      else this.projectLabels[cwd] = color
    },

    /**
     * 清掉一个项目的「视图态附属信息」：颜色标注 + 置顶。
     *
     * 项目被彻底删除（进回收站到期清理）时两样都得清——路径相同的新项目
     * 重建时会继承旧记录，置顶尤其显眼（一个不存在的项目排在最前）。
     * 两处调用点（deleteProjectForever / purgeExpired）共用这一处，
     * 免得只改一头。
     */
    clearProjectViewState(cwd: string): void {
      this.setProjectLabel(cwd, null)
      if (this.pinnedProjects[cwd]) {
        const next = { ...this.pinnedProjects }
        delete next[cwd]
        this.pinnedProjects = next
      }
    },

    isGroupCollapsed(cwd: string): boolean {
      return Boolean(this.collapsedGroups[cwd])
    },

    toggleGroupCollapsed(cwd: string): void {
      if (this.collapsedGroups[cwd]) delete this.collapsedGroups[cwd]
      else this.collapsedGroups[cwd] = true
    },

    /**
     * 批量设置分组折叠（只作用于调用方传进来的可见分组）。
     * 收起时合并写入、展开时逐个删键：列表外的项目（归档等）不在本次操作范围内，
     * 它们的折叠状态与用户此刻看到的列表无关，不该被顺手改掉。
     */
    setGroupsCollapsed(cwds: string[], collapsed: boolean): void {
      // 整份换新引用：一次批量改动只发一轮响应式通知，语义上也比逐键增删清楚
      const next = { ...this.collapsedGroups }
      for (const cwd of cwds) {
        if (collapsed) next[cwd] = true
        else delete next[cwd]
      }
      this.collapsedGroups = next
    },

    /* ---------- 项目排序 / 侧栏视图 ---------- */

    /** 项目展示顺序整体写入（拖拽重排后调用；空数组 = 回到默认顺序） */
    setProjectOrder(order: string[]): void {
      this.projectOrder = [...order]
    },

    /* ---------- 远程同步写入（桌面端账本下发，手机/浏览器侧调用） ---------- */

    /**
     * 置顶会话表整体写入。
     *
     * 远程端（手机/浏览器）没有桌面那份 localStorage，用户在电脑上置顶的会话
     * 在手机上不置顶。桌面端把 `pinnedSessions` 的键集合随 index 帧推下来，
     * 这里整表替换——**桌面是唯一真源**，本地那几条约等于空，没有可保留的信息。
     */
    setPinnedSessions(ids: string[]): void {
      const next: Record<string, true> = {}
      for (const id of ids) next[id] = true
      this.pinnedSessions = next
    },

    /**
     * 归档会话 id 集合写入（远程同步用）。
     *
     * 整表写入而不是「过滤现有条目」：远程端本地那份 `archivedSessions` 一开始
     * 是空的，过滤空表永远是空——归档状态根本表达不出来（实测第一版就这么错的）。
     * 桌面端只推 id：归档条目里的标题 / 文件路径对侧栏过滤没有意义，少推几百个对象；
     * 缺的字段用空值补，回收站列表在远程端本来就不展示（它读的是桌面会话索引）。
     */
    setArchivedSessionsById(ids: string[]): void {
      this.archivedSessions = ids.map((id) => ({
        id,
        title: '',
        cwd: '',
        file: '',
        archivedAt: Date.now(),
      }))
    },

    /** 归档项目路径集合写入（远程同步用）：未在表中的项目一律恢复显示。 */
    setArchivedProjects(paths: string[]): void {
      const wanted = new Set(paths)
      for (const [path, meta] of Object.entries(this.projects)) {
        if (wanted.has(path)) {
          if (!meta.archivedAt) meta.archivedAt = Date.now()
        } else if (meta.archivedAt) {
          delete meta.archivedAt
        }
      }
      // 表里没有的路径也要建条目：否则 isProjectArchived 查不到，整组照样显示
      for (const path of wanted) {
        const meta = this.ensureMeta(path)
        if (!meta.archivedAt) meta.archivedAt = Date.now()
      }
    },

    /** 会话显示名覆盖整表写入（远程同步用）：桌面改名后手机要跟着变。 */
    setSessionNames(names: Record<string, string>): void {
      this.sessionNames = { ...names }
    },

    /** 按标签视图：顶层标签顺序写入（拖拽重排后调用；空数组 = 回到名称排序） */
    setTagOrder(order: string[]): void {
      this.tagOrder = [...order]
    },

    /** 按标签视图：某标签下项目顺序写入（同一项目在不同标签下顺序独立记忆） */
    setTagProjectOrder(tag: string, order: string[]): void {
      // 整份换新引用，动作里逐键改不会触发持久化与响应式
      this.tagProjectOrder = { ...this.tagProjectOrder, [tag]: [...order] }
    },

    setSidebarView(view: SidebarViewMode): void {
      this.sidebarView = view
    },

    isTagCollapsed(tag: string): boolean {
      return Boolean(this.collapsedTags[tag])
    },

    toggleTagCollapsed(tag: string): void {
      if (this.collapsedTags[tag]) delete this.collapsedTags[tag]
      else this.collapsedTags[tag] = true
    },

    /** 批量设置标签组折叠（工具行「全部收起/全部展开」用；语义同 setGroupsCollapsed） */
    setTagsCollapsed(tags: string[], collapsed: boolean): void {
      const next = { ...this.collapsedTags }
      for (const tag of tags) {
        if (collapsed) next[tag] = true
        else delete next[tag]
      }
      this.collapsedTags = next
    },

    /* ---------- 归档 / 恢复 ---------- */

    /**
     * 归档项目（「整组收起」语义）：
     * 1. 该项目下的**全部会话**逐条归档进回收站（回收站里能逐条找回或彻底删除）；
     * 2. 项目标记为不可用（archivedAt），侧栏不再出现该分组。
     *
     * excludeIds 非空 = 「部分归档」：运行中的会话被调用方保留（归档会打断执行），
     * 只归档其余会话，**不设项目标记**——保留的会话还要在侧栏显示，整组隐藏会把它们一起藏掉。
     *
     * 不依赖「项目标记屏蔽会话」来隐藏——那样之后在同一个目录新建的会话会被旧标记连坐，
     * 表现为「新建的项目和会话也进了归档」。归档就是归档当时这一批。
     *
     * 会话清单以扫盘为准（全量增量扫描）而非调用方已加载的侧栏列表——侧栏只加载最新
     * 300 条，超限部分不在列表里，但 30 天后 purgeExpired 仍会按项目全量删除它们：
     * 只按列表归档会出现「从未进过回收站、却被彻底删除」的会话。扫盘失败时直接拒绝，
     * 保留调用方参数仅用于兼容既有调用签名。
     */
    async archiveProject(
      path: string,
      _fallbackSessions: Array<{ id: string; title: string; cwd: string; file?: string }> = [],
      excludeIds: string[] = [],
    ): Promise<void> {
      const exclude = new Set(excludeIds)
      const sessions = await listSessions(1000, true)
      for (const session of sessions) {
        if (!sessionBelongsToProject(session.cwd, path)) continue
        if (exclude.has(session.id)) continue
        this.archiveSession(session)
      }
      // 有运行中的会话被保留：它们还要在侧栏显示，项目标记不能设（设了整组会被隐藏）
      if (exclude.size > 0) return
      this.ensureMeta(path).archivedAt = Date.now()
      // 归档后该项目不在侧栏出现，顺序表里留着只会是死键
      this.projectOrder = this.projectOrder.filter((cwd) => cwd !== path)
      this.tagProjectOrder = Object.fromEntries(
        Object.entries(this.tagProjectOrder).map(([tag, order]) => [tag, order.filter((cwd) => cwd !== path)]),
      )
    },

    /**
     * 恢复项目可用：**只清掉项目标记，不动已归档的会话**。
     *
     * 「恢复项目」表达的是「我要重新开发这个项目」，与之前归档的那批会话无关——
     * 那些会话留在回收站里，需要时逐条恢复或彻底删除即可（归档时它们已各自入回收站，
     * 不会因为项目恢复而重新出现在侧栏）。
     */
    restoreProject(path: string): void {
      const meta = this.projects[path]
      if (meta) delete meta.archivedAt
    },

    /**
     * 项目被归档后又在同目录新建了会话：自动恢复该项目可用。
     *
     * 「归档」是收起当时那一批，不是把目录永久设为不可用——用户在归档目录里
     * 继续开工（新建项目/新建会话）就说明它重新启用了，标记不该继续挡着。
     * 只清项目标记，已归档的旧会话仍留在回收站（恢复项目 ≠ 恢复那批会话）。
     * 返回是否发生了恢复（调用方可据此提示）。
     */
    restoreProjectIfArchived(path: string): boolean {
      const meta = this.projects[path]
      if (!meta?.archivedAt) return false
      this.restoreProject(path)
      return true
    },

    /** 归档会话：仅隐藏与记录，不动文件 */
    archiveSession(task: { id: string; title: string; cwd: string; file?: string }): void {
      if (this.isSessionArchived(task.id)) return
      this.archivedSessions.push({
        id: task.id,
        title: task.title,
        cwd: task.cwd,
        file: task.file ?? '',
        archivedAt: Date.now(),
      })
    },

    restoreSession(id: string): void {
      this.archivedSessions = this.archivedSessions.filter((entry) => entry.id !== id)
    },

    /* ---------- 彻底删除（真实删除会话文件） ---------- */

    /** 彻底删除单个归档会话；文件未确认全部删除前不移出回收站。 */
    async deleteSessionForever(id: string): Promise<void> {
      const entry = this.archivedSessions.find((item) => item.id === id)
      if (entry?.file) await removeSessionFilesOrThrow([entry.file])
      this.restoreSession(id)
      // 会话已不存在，挂着它的会话记忆与颜色标注也无处可挂
      pruneSessionMemories(id)
      this.setSessionLabel(id, null)
    },

    /** 彻底删除归档项目：删除归档时点之前产生的该工作区全部会话文件（归档后新产生的保留） */
    async deleteProjectForever(path: string): Promise<void> {
      const meta = this.projects[path]
      if (!meta?.archivedAt) return
      // 需要的是归档时点之前的「最老」会话，而索引缓存只保留最新的 300 条 → 强制全量增量扫描
      const sessions = await listSessions(1000, true)
      const cutoffSec = meta.archivedAt / 1000
      const files = sessions
        .filter((session) => sessionBelongsToProject(session.cwd, path) && session.file && session.modified <= cutoffSec)
        .map((session) => session.file)
      await removeSessionFilesOrThrow(files)
      // 扫盘与文件删除都成功后才提交回收站状态。
      this.archivedSessions = this.archivedSessions.filter((entry) => !sessionBelongsToProject(entry.cwd, path))
      delete this.projects[path]
      // 项目与它归档时那一批会话都不在了：置顶与标注一并清掉，免得同路径新建项目时继承
      this.clearProjectViewState(path)
      pruneProjectMemories(path)
    },

    /** 回收站到期清理：先扫齐全部目标并确认删除，再统一提交会话与项目状态。 */
    async purgeExpired(): Promise<void> {
      const now = Date.now()
      const retentionMs = this.recycleRetentionDays * DAY_MS
      const expiredSessions = this.archivedSessions.filter((entry) => now - entry.archivedAt >= retentionMs)
      const expiredProjects = this.archivedProjectList.filter((meta) => now - (meta.archivedAt ?? 0) >= retentionMs)
      const files = expiredSessions.map((entry) => entry.file)

      if (expiredProjects.length) {
        // 所有到期项目共用一次全量扫描；任一扫描失败时尚未删除文件或更新状态。
        const sessions = await listSessions(1000, true)
        for (const meta of expiredProjects) {
          const cutoffSec = (meta.archivedAt ?? 0) / 1000
          files.push(
            ...sessions
              .filter((session) => sessionBelongsToProject(session.cwd, meta.path) && session.file && session.modified <= cutoffSec)
              .map((session) => session.file),
          )
        }
      }

      await removeSessionFilesOrThrow(files)

      if (expiredSessions.length) {
        const expiredIds = new Set(expiredSessions.map((entry) => entry.id))
        this.archivedSessions = this.archivedSessions.filter((entry) => !expiredIds.has(entry.id))
        for (const id of expiredIds) {
          pruneSessionMemories(id)
          this.setSessionLabel(id, null)
        }
      }
      if (expiredProjects.length) {
        const expiredPaths = expiredProjects.map((meta) => meta.path)
        this.archivedSessions = this.archivedSessions.filter(
          (entry) => !expiredPaths.some((path) => sessionBelongsToProject(entry.cwd, path)),
        )
        for (const path of expiredPaths) {
          delete this.projects[path]
          // 与 deleteProjectForever 同口径：项目连同置顶一起清，否则同路径
          // 新建项目会继承一条指向已消失项目的置顶记录
          this.clearProjectViewState(path)
          pruneProjectMemories(path)
        }
      }
    },

    /**
     * 自动归档闲置会话：最后修改时间（= 最后一次对话）早于闲置周期的会话批量归档，
     * 归档动作与手动归档一致（受回收站开关与保留期约束）。返回本次归档条数。
     */
    async autoArchiveIdleSessions(): Promise<number> {
      if (!this.autoArchiveEnabled) return 0
      const cutoffSec = Date.now() / 1000 - this.autoArchiveDays * DAY_MS / 1000
      let archived = 0
      try {
        const sessions = await listSessions(1000, true)
        for (const session of sessions) {
          if (session.modified >= cutoffSec || this.isSessionArchived(session.id)) continue
          // 自动归档不能让仍在 streaming / awaitingResponse 的会话凭空消失。
          if (isTaskBusy(session.id)) continue
          this.archiveSession(session)
          archived += 1
        }
      } catch {
        // 浏览器预览 / 会话目录不可读：静默跳过
      }
      return archived
    },
  },
  // 桌面端真相在 Rust 状态文件（app-state.ts 同步）；浏览器预览/测试仍用 localStorage
  persist: isTauriRuntime() ? false : { ...piniaPersistConfig('ompdesktop-projects') },
})
