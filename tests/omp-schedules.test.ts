/**
 * 定时任务 store 的行为契约 + 到期判定（isScheduleDue）的触发语义。
 *
 * 到期语义的三个必须锁死的点：
 * 1. **不补跑**：lastFiredAt 之后超过迟到窗口的触发点不算到期（应用关闭错过 = 放弃）；
 * 2. **不漏发**：lastFiredAt 之后 90 秒内到期的触发点必须命中（tick 抖动兜底）；
 * 3. **不重发**：刚触发过（markFired 推进锚点后）同一触发点不再判到期。
 */
import { beforeEach, describe, expect, it } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import {
  RUNS_PER_SCHEDULE,
  isScheduleDue,
  useOmpSchedulesStore,
  type ScheduleTask,
} from '@/stores/modules/omp-schedules'

function makeTask(patch: Partial<ScheduleTask> = {}): ScheduleTask {
  return {
    id: 'sched-1',
    name: '每日摘要',
    cwd: 'F:/demo',
    cron: '30 9 * * *',
    prompt: '跑一遍构建并汇总',
    model: '',
    thinking: '',
    mode: 'edit',
    attachments: [],
    enabled: true,
    createdAt: Date.now(),
    lastFiredAt: 0,
    ...patch,
  }
}

describe('isScheduleDue', () => {
  it('到点命中：锚点之后的触发点不晚于 now', () => {
    // 锚点 = now-90s 窗口内，9:30 的触发点已过 → 到期
    const now = at(2026, 10, 18, 9, 30, 10).getTime()
    expect(isScheduleDue(makeTask(), now)).toBe(true)
  })

  it('未到点不命中', () => {
    const now = at(2026, 10, 18, 9, 20, 0).getTime()
    expect(isScheduleDue(makeTask(), now)).toBe(false)
  })

  it('不补跑：错过超过 90 秒的触发点放弃', () => {
    // 上次触发锚点在昨天；当前 9:31:30（触发点 9:30 已过 90 秒整，超窗）
    const now = at(2026, 10, 18, 9, 31, 30).getTime()
    const task = makeTask({ lastFiredAt: at(2026, 10, 17, 9, 30, 0).getTime() })
    expect(isScheduleDue(task, now)).toBe(false)
    // 但 9:31:29（窗口内）仍命中——tick 抖动兜底
    expect(isScheduleDue(task, at(2026, 10, 18, 9, 31, 29).getTime())).toBe(true)
  })

  it('不重发：刚触发过（锚点已推进）不再判到期', () => {
    const firedAt = at(2026, 10, 18, 9, 30, 5).getTime()
    const task = makeTask({ lastFiredAt: firedAt })
    expect(isScheduleDue(task, at(2026, 10, 18, 9, 30, 35).getTime())).toBe(false)
    // 下一周期到点后恢复命中
    expect(isScheduleDue(task, at(2026, 10, 19, 9, 30, 10).getTime())).toBe(true)
  })

  it('停用或 cron 非法一律不判到期', () => {
    const now = at(2026, 10, 18, 9, 30, 10).getTime()
    expect(isScheduleDue(makeTask({ enabled: false }), now)).toBe(false)
    expect(isScheduleDue(makeTask({ cron: '99 * * * *' }), now)).toBe(false)
  })
})

describe('omp-schedules store', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    localStorage.clear()
  })

  it('upsertTask 新增与原地更新', () => {
    const store = useOmpSchedulesStore()
    store.upsertTask(makeTask())
    expect(store.tasks).toHaveLength(1)
    store.upsertTask(makeTask({ name: '改名' }))
    expect(store.tasks).toHaveLength(1)
    expect(store.tasks[0].name).toBe('改名')
  })

  it('removeTask 连带清掉该任务的执行记录', () => {
    const store = useOmpSchedulesStore()
    store.upsertTask(makeTask())
    store.upsertTask(makeTask({ id: 'sched-2' }))
    const run = store.startRun('sched-1', 'cron')
    store.finishRun(run.id, 'succeeded')
    store.removeTask('sched-1')
    expect(store.tasks).toHaveLength(1)
    expect(store.runsOf('sched-1')).toHaveLength(0)
    expect(store.runs).toHaveLength(0)
    expect(run.id).toBeTruthy()
  })

  it('执行记录状态迁移：running → succeeded 落结束时间；非 running 不可再改', () => {
    const store = useOmpSchedulesStore()
    store.upsertTask(makeTask())
    const run = store.startRun('sched-1', 'manual')
    expect(run.status).toBe('running')
    store.setRunSession(run.id, 'sess-abc')
    store.finishRun(run.id, 'failed', 'boom')
    const saved = store.runsOf('sched-1')[0]
    expect(saved.status).toBe('failed')
    expect(saved.sessionId).toBe('sess-abc')
    expect(saved.error).toBe('boom')
    expect(saved.endedAt).toBeGreaterThan(0)
    // 已终结的记录再 finish 是 no-op（迟到回调不得改写历史）
    store.finishRun(run.id, 'succeeded')
    expect(store.runsOf('sched-1')[0].status).toBe('failed')
  })

  it('settleInterruptedRuns 把上次应用退出残留的 running 收尾成 failed', () => {
    const store = useOmpSchedulesStore()
    store.upsertTask(makeTask())
    store.startRun('sched-1', 'cron')
    store.settleInterruptedRuns('应用退出时中断')
    const run = store.runsOf('sched-1')[0]
    expect(run.status).toBe('failed')
    expect(run.error).toBe('应用退出时中断')
    expect(run.endedAt).toBeGreaterThan(0)
  })

  it('pruneRuns 每任务只保留最近 50 条', () => {
    const store = useOmpSchedulesStore()
    store.upsertTask(makeTask())
    for (let index = 0; index <= RUNS_PER_SCHEDULE; index += 1) {
      const run = store.startRun('sched-1', 'cron')
      store.finishRun(run.id, 'succeeded')
    }
    expect(store.runs).toHaveLength(RUNS_PER_SCHEDULE)
    // 保留的是最新的：首条 startedAt 不小于被裁掉那批
    const times = store.runsOf('sched-1').map((run) => run.startedAt)
    expect(times).toEqual([...times].sort((a, b) => b - a))
  })
})

/** 显式本地时刻（秒可非 0） */
function at(y: number, mo: number, d: number, h: number, mi: number, s: number): Date {
  return new Date(y, mo - 1, d, h, mi, s, 0)
}
