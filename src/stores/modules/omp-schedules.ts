/**
 * 定时任务 store：任务定义 + 执行记录，localStorage 持久化。
 *
 * 触发判重锚点（lastFiredAt）存「触发点的分钟刻度」而不是 Date.now()：
 * 引擎按 nextCronRun(anchor) 与当前时间比较，锚点取触发点本身，
 * 错过一个周期以上不会连环补跑（详见 isScheduleDue 的迟到窗口）。
 */
import { defineStore } from 'pinia'
import piniaPersistConfig from '@/stores/helper/persist'
import { isTauriRuntime } from '@/api/omp/bridge'
import { nextCronRun, parseCron } from '@/services/omp/cron'
import type { OmpChatMode } from '@/config/ompPrompts'

export type ScheduleRunStatus = 'running' | 'succeeded' | 'failed' | 'skipped'
export type ScheduleTrigger = 'cron' | 'manual'

export interface ScheduleRunRecord {
  id: string
  scheduleId: string
  /** omp 会话文件 id（启动失败时为空串，无法回看） */
  sessionId: string
  trigger: ScheduleTrigger
  startedAt: number
  /** 0 = 进行中 */
  endedAt: number
  status: ScheduleRunStatus
  /** 失败原因（用户可读文本；空 = 无） */
  error: string
}

export interface ScheduleTask {
  id: string
  /** 任务标题（同时用作产生会话的会话名） */
  name: string
  /** 归属项目（工作区 cwd），会话在其下创建 */
  cwd: string
  /** 5 字段 cron 表达式 */
  cron: string
  /** 执行内容（发给 omp 的提示词正文） */
  prompt: string
  /** 模型选择器（provider/id；空 = 跟随全局默认） */
  model: string
  /** 思考强度（空 = 跟随全局默认） */
  thinking: string
  mode: OmpChatMode
  /** 附件绝对路径清单（omp 按路径读取） */
  attachments: string[]
  enabled: boolean
  createdAt: number
  /** 触发判重锚点（上次触发点的分钟刻度，ms） */
  lastFiredAt: number
}

/** 每个任务保留的执行记录条数（超出裁最旧） */
export const RUNS_PER_SCHEDULE = 50

export const useOmpSchedulesStore = defineStore('ompdesktop-schedules', {
  state: () => ({
    tasks: [] as ScheduleTask[],
    runs: [] as ScheduleRunRecord[],
  }),
  getters: {
    /** 某任务的执行记录（新在前） */
    runsOf(state) {
      return (scheduleId: string): ScheduleRunRecord[] =>
        state.runs.filter((run) => run.scheduleId === scheduleId).sort((a, b) => b.startedAt - a.startedAt)
    },
  },
  actions: {
    upsertTask(task: ScheduleTask): void {
      const index = this.tasks.findIndex((item) => item.id === task.id)
      if (index >= 0) this.tasks.splice(index, 1, task)
      else this.tasks.push(task)
    },
    removeTask(id: string): void {
      this.tasks = this.tasks.filter((item) => item.id !== id)
      this.runs = this.runs.filter((run) => run.scheduleId !== id)
    },
    markFired(id: string, firedAt: number): void {
      const task = this.tasks.find((item) => item.id === id)
      if (task) task.lastFiredAt = firedAt
    },
    /** 记一条「进行中」，返回记录本体（id 供后续 finishRun / setRunSession） */
    startRun(scheduleId: string, trigger: ScheduleTrigger): ScheduleRunRecord {
      const run: ScheduleRunRecord = {
        id: `run-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        scheduleId,
        sessionId: '',
        trigger,
        startedAt: Date.now(),
        endedAt: 0,
        status: 'running',
        error: '',
      }
      this.runs.push(run)
      return run
    },
    setRunSession(runId: string, sessionId: string): void {
      const run = this.runs.find((item) => item.id === runId)
      if (run) run.sessionId = sessionId
    },
    finishRun(runId: string, status: Exclude<ScheduleRunStatus, 'running'>, error = ''): void {
      const run = this.runs.find((item) => item.id === runId)
      if (!run || run.status !== 'running') return
      run.status = status
      run.endedAt = Date.now()
      run.error = error
      this.pruneRuns()
    },
    /** 引擎启动时收尾上次应用退出中断的「进行中」记录 */
    settleInterruptedRuns(reason: string): void {
      for (const run of this.runs) {
        if (run.status === 'running') {
          run.status = 'failed'
          run.endedAt = run.endedAt || Date.now()
          run.error = reason
        }
      }
    },
    pruneRuns(): void {
      for (const task of this.tasks) {
        const mine = this.runs
          .filter((run) => run.scheduleId === task.id)
          .sort((a, b) => b.startedAt - a.startedAt)
        if (mine.length > RUNS_PER_SCHEDULE) {
          const dropped = new Set(mine.slice(RUNS_PER_SCHEDULE).map((run) => run.id))
          this.runs = this.runs.filter((run) => !dropped.has(run.id))
        }
      }
    },
  },
  // 桌面端真相在 Rust 状态文件（app-state.ts 同步）；浏览器预览/测试仍用 localStorage
  persist: isTauriRuntime() ? false : { ...piniaPersistConfig('ompdesktop-schedules') },
})

/** 到期判定的迟到窗口：超过它的到期触发点不再算数（引擎 tick 为 30s，只兜抖动不补跑） */
export const SCHEDULE_LATE_WINDOW_MS = 90_000

/**
 * 到期判定（纯函数，可单测）：anchor = max(lastFiredAt, now - 迟到窗口)，
 * anchor 之后最近触发点不晚于 now 即到期。锚点由引擎在触发时推进（markFired），
 * 应用关闭期间错过的周期因此**不补跑**——重开后等下一个到点。
 */
export function isScheduleDue(task: ScheduleTask, now: number): boolean {
  if (!task.enabled) return false
  const fields = parseCron(task.cron)
  if (!fields) return false
  const anchor = Math.max(task.lastFiredAt, now - SCHEDULE_LATE_WINDOW_MS)
  const due = nextCronRun(fields, new Date(anchor))
  return !!due && due.getTime() <= now
}
