import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import type { SessionMeta } from '@/api/omp/types'

const { listSessionsMock } = vi.hoisted(() => ({
  listSessionsMock: vi.fn(),
}))

vi.mock('@/api/omp/commands', () => ({
  listSessions: listSessionsMock,
  // loadTasks 先建会话白名单基线：没有这个 mock 会走真实命令桥并记一条失败日志
  desktopSessionsState: async () => ({ baselineAt: 0, count: 0 }),
}))

import { useOmpTasksStore } from '@/stores/modules/omp-tasks'

const oldSession: SessionMeta = {
  id: 'old',
  title: '旧会话',
  cwd: 'F:\\tmp',
  file: 'F:\\tmp\\old.jsonl',
  timestamp: '2026-09-24T06:00:00Z',
  modified: 100,
  size: 10,
}

const newSession: SessionMeta = {
  id: 'new',
  title: '帮我找找，jrebr',
  cwd: 'F:\\tmp',
  file: 'F:\\tmp\\new.jsonl',
  timestamp: '2026-09-24T07:10:28Z',
  modified: 200,
  size: 20,
}

beforeEach(() => {
  setActivePinia(createPinia())
  listSessionsMock.mockReset()
})

describe('未命名会话的标题兜底', () => {
  const unnamed: SessionMeta = {
    id: '01a16402-2450-7000-adef-1be266e14a26',
    // omp 在 rpc 模式下不写标题槽：扫描出来的 title 是空串
    title: '',
    cwd: 'F:\\tmp',
    file: 'F:\\tmp\\a.jsonl',
    timestamp: '2026-10-22T14:27:04.400Z',
    modified: 100,
    size: 10,
  }

  it('标题槽为空时显示「未命名会话 + 日期」，不再显示裸 ISO 时间戳', () => {
    const store = useOmpTasksStore()
    store.setTasks([unnamed])
    expect(store.tasks[0]!.title).toBe('未命名会话 2026-10-22')
  })

  it('omp 自己有名字的会话标题原样保留', () => {
    const store = useOmpTasksStore()
    store.setTasks([{ ...unnamed, title: '每日Token趋势及日总量线' }])
    expect(store.tasks[0]!.title).toBe('每日Token趋势及日总量线')
  })

  it('时间戳缺失时退化为纯文案', () => {
    const store = useOmpTasksStore()
    store.setTasks([{ ...unnamed, timestamp: '' }])
    expect(store.tasks[0]!.title).toBe('未命名会话')
  })
})

describe('会话列表刷新', () => {
  it('扫描进行中收到的强制刷新会合并补跑，避免新会话只靠手动刷新出现', async () => {
    let finishFirstScan!: (sessions: SessionMeta[]) => void
    const firstScan = new Promise<SessionMeta[]>((resolve) => {
      finishFirstScan = resolve
    })
    listSessionsMock.mockReturnValueOnce(firstScan).mockResolvedValueOnce([oldSession, newSession])

    const store = useOmpTasksStore()
    store.setTasks([oldSession])

    const running = store.loadTasks(true)
    expect(store.refreshing).toBe(true)

    // 新建会话会连续安排多次补刷；扫描未结束时不能把这些请求直接丢掉
    void store.loadTasks(true)
    void store.loadTasks(true)
    expect(store.refreshQueued).toBe(true)
    // 扫描在建基线之后才发起（loadTasks 里的 await）：等它真正开始再断言只有一次
    await vi.waitFor(() => expect(listSessionsMock).toHaveBeenCalledTimes(1))

    finishFirstScan([oldSession])
    await running
    await vi.waitFor(() => expect(listSessionsMock).toHaveBeenCalledTimes(2))

    expect(store.tasks.map((task) => task.id)).toEqual(['old', 'new'])
    expect(store.refreshQueued).toBe(false)
    expect(store.refreshing).toBe(false)
  })

  it('全量扫描失败时保留错误、时间与可重试标记，不伪装成成功空列表', async () => {
    listSessionsMock.mockRejectedValue(new Error('permission denied'))
    const store = useOmpTasksStore()

    await store.loadTasks(true)

    expect(store.tasks).toEqual([])
    expect(store.error).toBe('permission denied')
    expect(store.lastFailedAt).toBeGreaterThan(0)
    expect(store.retryable).toBe(true)
    expect(store.loadedAt).toBe(0)
  })

  it('后台刷新失败时保留已有任务，同时记录可重试错误', async () => {
    const store = useOmpTasksStore()
    store.setTasks([oldSession])
    listSessionsMock.mockRejectedValue(new Error('bridge unavailable'))

    await store.loadTasks(true)

    expect(store.tasks.map((task) => task.id)).toEqual(['old'])
    expect(store.error).toBe('bridge unavailable')
    expect(store.lastFailedAt).toBeGreaterThan(0)
    expect(store.retryable).toBe(true)
  })

  it('后续强制刷新成功时清除错误与可重试标记，并确认空列表是真实结果', async () => {
    listSessionsMock.mockRejectedValueOnce(new Error('bridge unavailable')).mockRejectedValueOnce(new Error('bridge unavailable'))
    const store = useOmpTasksStore()
    await store.loadTasks(true)
    expect(store.error).toBe('bridge unavailable')

    listSessionsMock.mockResolvedValueOnce([]).mockResolvedValueOnce([])
    await store.loadTasks(true)

    expect(store.tasks).toEqual([])
    expect(store.error).toBe('')
    expect(store.retryable).toBe(false)
    expect(store.lastFailedAt).toBeGreaterThan(0)
    expect(store.loadedAt).toBeGreaterThan(0)
  })

  it('缓存快取失败但全量刷新成功时不留下错误状态', async () => {
    listSessionsMock.mockRejectedValueOnce(new Error('cache unavailable')).mockResolvedValueOnce([])
    const store = useOmpTasksStore()

    await store.loadTasks(true)

    expect(store.tasks).toEqual([])
    expect(store.error).toBe('')
    expect(store.retryable).toBe(false)
  })
})
