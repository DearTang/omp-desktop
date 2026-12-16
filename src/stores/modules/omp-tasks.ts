/**
 * 会话列表（ZCode 式侧栏）：omp 会话即任务，按项目（工作区）分组、带相对时间。
 */
import { defineStore } from 'pinia'
import { i18n } from '@/languages'
import { listSessions } from '@/api/omp/commands'
import type { SessionMeta } from '@/api/omp/types'
import { useOmpSettingsStore } from './omp-settings'
import { useOmpProjectsStore } from './omp-projects'
import { desktopBaselineAt, ensureDesktopBaseline } from '@/services/omp/desktop-sessions'
import { normalizeOwnerPath, resolveWorktreeOwners, sameWorkspacePath, worktreeOwnerOf } from '@/services/omp/worktree-owners'
import piniaPersistConfig from '@/stores/helper/persist'

/**
 * 子智能体会话的标题前缀（**与 Rust `sessions::SUBAGENT_SESSION_PREFIX` 同值**）。
 *
 * Rust 侧已在扫描阶段过滤并定期清理，这里是渲染层兜底：
 * 旧版本后端 / 预览 mock 可能把这类会话塞进来，侧栏与搜索面板都不该看到它们。
 */
export const SUBAGENT_SESSION_PREFIX = 'omp-subagent:'

export interface TaskItem {
  id: string
  title: string
  cwd: string
  /** 会话文件绝对路径（回收站彻底删除用） */
  file: string
  timestamp: string
  modified: number
  /**
   * 会话文件里最后一次 `model_change` 记录的模型选择器（`provider/id`）。
   * 空串 = 未知（会话文件里没有该事件），不能据此判定模型不匹配。
   * 只对**未运行**的会话有意义：运行中的会话以 omp 运行时上报的 model 为准。
   */
  model?: string
  /** 桌面端会话级精简标记（Rust 按 session-lean.json 回填） */
  lean?: boolean
  /** 当前会话所在主机；用于远端分组显示，不参与本机路径操作。 */
  remoteHostId?: string
  remoteHostName?: string
  backend?: 'omp' | 'hermes'
  remoteWorkspace?: string
  connectionLost?: boolean
}

export const useOmpTasksStore = defineStore('ompdesktop-tasks', {
  state: () => ({
    tasks: [] as TaskItem[],
    /** 已打开的远端会话；本机扫描不会覆盖，持久化用于重启后恢复侧栏。 */
    remoteTasks: [] as TaskItem[],
    loading: false,
    /** 后台增量刷新中（不遮罩已有列表） */
    refreshing: false,
    /** 刷新进行中收到的强制请求：当前扫描结束后合并补跑一次 */
    refreshQueued: false,
    /** 最近一次列表读取失败的原因；空字符串表示当前没有读取错误 */
    error: '',
    /** 最近一次列表读取失败时间（成功刷新后保留，供排障与展示） */
    lastFailedAt: 0,
    /** 最近一次失败是否可通过 loadTasks(true) 重试 */
    retryable: false,
    loadedAt: 0,
  }),
  persist: {
    ...piniaPersistConfig('ompdesktop-remote-tasks'),
    pick: ['remoteTasks'],
  },
  getters: {
    /** 按 cwd 分组（新→旧），组内按 modified 倒序 */
    groupedTasks(state): Array<{ project: string; cwd: string; tasks: TaskItem[] }> {
      const settings = useOmpSettingsStore()
      // 已登记项目的原始形态：worktree 归属路径来自 git（正斜杠）或选择框（反斜杠），
      // 同一目录可能两种写法，分组键对齐到登记表里的那一份，免得侧栏多出一个空分组
      const registered = new Map<string, string>()
      for (const path of Object.keys(useOmpProjectsStore().projects)) {
        registered.set(normalizeOwnerPath(path), path)
      }
      const groups = new Map<string, TaskItem[]>()
      const order: string[] = []
      const sorted = [...state.tasks, ...state.remoteTasks].sort((a, b) => b.modified - a.modified)
      for (const task of sorted) {
        // 会话级 worktree 归到源项目：隔离目录不是新项目，只是这条会话的工作目录
        const owner = worktreeOwnerOf(task.cwd)
        const home = owner ? registered.get(normalizeOwnerPath(owner)) || owner : ''
        const key = task.remoteHostId ? `remote:${task.remoteHostId}:${task.cwd}` : home || task.cwd || '/'
        if (!groups.has(key)) {
          groups.set(key, [])
          order.push(key)
        }
        groups.get(key)?.push(task)
      }
      // 当前工作区置顶
      order.sort((a, b) => {
        const aActive = sameWorkspacePath(a, settings.activeWorkspace) ? -1 : 0
        const bActive = sameWorkspacePath(b, settings.activeWorkspace) ? -1 : 0
        return aActive - bActive
      })
      return order.map((cwd) => ({
        cwd,
        project: projectNameOf(cwd),
        tasks: groups.get(cwd) ?? [],
      }))
    },
    /**
     * 会话文件里记录的模型选择器；未知（没有 model_change 事件）返回空串。
     *
     * 消费方是 `sessionSpawnModelArgs` 的撞名归一：引擎的 provider 索引大小写
     * 不敏感、models.yml 合并大小写敏感，自定义 provider id 与内置只差大小写时
     * `--resume` 必抛 `Could not restore model`（实测 `stepFun` vs 内置 `stepfun`）。
     * 把记录值按目录大小写归一后显式传给 `--model`，一次启动就成，不再走
     * 「exit 1 → 回退重开 → 弹提示」。
     *
     * getter 而非 action：侧栏列表已在内存，查找 O(n) 且只在开会话时发生。
     */
    recordedModelOf(state) {
      return (sessionId: string): string => {
        if (!sessionId) return ''
        return state.tasks.find((task) => task.id === sessionId)?.model?.trim() ?? ''
      }
    },
  },
  actions: {
    /**
     * 两段式加载（对齐 ZCode 的本地库直出思路）：
     * 1. 无数据时先读本地索引缓存直出（毫秒级，首屏不再空等全量扫描）；
     * 2. 随后做一次增量刷新（只解析 mtime/size 变化的文件）覆盖式更新。
     */
    async loadTasks(force = false): Promise<void> {
      if (this.loading || this.refreshing) {
        // 新建会话的补刷可能撞上首屏扫描；直接丢弃会让新文件直到手动刷新才出现
        if (force) this.refreshQueued = true
        return
      }
      if (!force && Date.now() - this.loadedAt < 30_000) return

      const hadTasks = this.tasks.length > 0
      if (!hadTasks) this.loading = true
      try {
        // 进入扫描即占位：建基线 / 读缓存都要 await，让出事件循环期间不能再放
        // 第二路扫描进来（强制刷新靠 refreshing 合并成一次补跑）
        this.refreshing = true
        // 先建基线再扫列表：本次扫描返回的 owned 才是对照白名单算出来的
        // （首屏并发点：settings 与侧栏会同时到达这里，ensure 内部单飞）
        await ensureDesktopBaseline()
        if (!hadTasks) {
          try {
            const cached = await listSessions(300, false)
            if (cached.length) this.setTasks(cached)
          } catch {
            // 缓存不可用（首次运行 / 预览模式）：走下面的全量刷新
          }
          this.loading = false
        }

        const sessions = await listSessions(300, true)
        this.setTasks(sessions)
        // 工作树会话归到源项目：历史会话 / omp CLI 建的 worktree 没有登记过归属，
        // 这里按需反查（只在形态像 ~/.omp/wt 的路径上跑，结果写回后 getter 自动归并）
        void resolveWorktreeOwners(this.tasks.map((task) => task.cwd))
        this.error = ''
        this.retryable = false
        this.loadedAt = Date.now()
      } catch (cause) {
        // 空列表可能是真实结果，也可能是桥接/权限失败；保留错误元数据，禁止伪装成成功空态。
        this.error = cause instanceof Error ? cause.message : String(cause ?? 'Unknown error')
        this.lastFailedAt = Date.now()
        this.retryable = true
      } finally {
        this.loading = false
        this.refreshing = false
        if (this.refreshQueued) {
          this.refreshQueued = false
          void this.loadTasks(true)
        }
      }
    },

    /** 登记已打开的远端任务；只驻留内存，本机扫描不会覆盖。 */
    upsertRemoteTask(task: TaskItem): void {
      const index = this.remoteTasks.findIndex((item) => item.id === task.id)
      if (index >= 0) this.remoteTasks[index] = task
      else this.remoteTasks.push(task)
    },

    removeRemoteTask(taskId: string): void {
      this.remoteTasks = this.remoteTasks.filter((task) => task.id !== taskId)
    },

    setTasks(sessions: SessionMeta[]) {
      // 基线没建起来（读盘失败 / 首次同步未完成）时不过滤：宁可多显示，不丢历史
      const onlyDesktop =
        useOmpProjectsStore().onlyDesktopSessions && desktopBaselineAt() > 0
      this.tasks = sessions
        .filter((session) => !onlyDesktop || session.owned === true)
        .filter((session) => !session.title.trimStart().startsWith(SUBAGENT_SESSION_PREFIX))
        .map((session) => ({
          id: session.id,
          // 会话文件的标题槽为空（omp 在 rpc 模式下不生成标题，且恢复历史会话时
          // 不触发命名）时显示「未命名会话 + 日期」：裸 ISO 时间戳既读不出内容，
          // 也和 fork 副本的默认标题一模一样，用户分不出哪条是哪条。
          title: session.title || unnamedTitle(session.timestamp),
          cwd: session.cwd,
          file: session.file,
          timestamp: session.timestamp,
          modified: session.modified,
          model: session.model,
          lean: session.lean === true ? true : undefined,
        }))
    },
  },
})

export function projectNameOf(cwd: string): string {
  const normalized = cwd.replaceAll('\\', '/').replace(/\/+$/, '')
  return normalized.split('/').filter(Boolean).pop() || normalized || '/'
}

/**
 * 标题槽为空的会话显示名：「未命名会话 + 日期」。
 *
 * 日期只取 `YYYY-MM-DD`：带上时分秒后一屏未命名会话的时间戳几乎全不一样，
 * 用户仍会把它们当成可区分的标题。同日多个未命名会话靠时间列（modified）区分。
 *
 * 时间戳取不到（老会话文件没有 header timestamp）时退化为纯文案。
 *
 * 导出：侧栏（setTasks）与回收站折叠副本分区（RecycleBinDialog）必须同口径，
 * 否则同一个未命名会话在两处显示成不同名字。
 */
export function unnamedTitle(timestamp: string): string {
  const label = i18n.global.t('omp.unnamedSession')
  const day = timestamp.slice(0, 10)
  return /^\d{4}-\d{2}-\d{2}$/.test(day) ? `${label} ${day}` : label
}

/** 相对时间文案键（复用 i18n 既有 date.* 命名空间） */
export function relativeTimeKey(modified: number): { key: string; n: number } {
  const diffMinutes = Math.max(1, Math.round((Date.now() / 1000 - modified) / 60))
  if (diffMinutes < 60) return { key: 'date.minutesAgo', n: diffMinutes }
  const diffHours = Math.round(diffMinutes / 60)
  if (diffHours < 24) return { key: 'date.hoursAgo', n: diffHours }
  const diffDays = Math.round(diffHours / 24)
  return { key: 'date.daysAgo', n: diffDays }
}
