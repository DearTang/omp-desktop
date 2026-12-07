/**
 * 启动兜底：运行记录（localStorage）丢失时，用会话文件尾部补判「上次回合没跑完」。
 *
 * 判定本身在 Rust 侧（`get_session_tail_state`），这里只验证编排：
 * 没有记录 → 探测 → 补 failed；有记录 / 已探测 / 无法判定 → 不补。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const tailState = vi.fn<(file: string) => Promise<boolean | null>>()

vi.mock('@/api/omp/commands', () => ({
  getSessionTailState: (file: string) => tailState(file),
}))
vi.mock('@/api/omp/bridge', () => ({
  isTauriRuntime: () => true,
}))

async function loadRunLog() {
  // 动态 import 是测试边界需要：模块顶层会从 localStorage 注水（且运行记录是模块级
  // 单例），静态 import 无法在用例间重置这份状态。
  vi.resetModules()
  const mod = await import('@/services/omp/session-run-log')
  mod.resetRunLogForTest()
  return mod
}

const NOW_SEC = Math.floor(Date.now() / 1000)

beforeEach(() => {
  tailState.mockReset()
  localStorage.clear()
})

describe('启动时用会话文件兜底识别未跑完的回合', () => {
  it('没有运行记录时，尾部未完成会补出 failed 记录', async () => {
    const log = await loadRunLog()
    log.reconcileOnStart()
    tailState.mockResolvedValue(true)

    await log.reconcileUnfinishedSessions([{ id: 'a', file: 'a.jsonl', modified: NOW_SEC - 60 }])

    expect(tailState).toHaveBeenCalledWith('a.jsonl')
    expect(log.getRunRecord('a')).toMatchObject({ status: 'failed', reason: '@interrupted' })
    expect(log.failedRunRecords().map((item) => item.taskId)).toContain('a')
  })

  it('尾部是正常收尾时不留记录（用户关标签不算失败）', async () => {
    const log = await loadRunLog()
    log.reconcileOnStart()
    tailState.mockResolvedValue(false)

    await log.reconcileUnfinishedSessions([{ id: 'b', file: 'b.jsonl', modified: NOW_SEC - 60 }])

    expect(log.getRunRecord('b')).toBeUndefined()
  })

  it('无法判定（null）时跳过', async () => {
    const log = await loadRunLog()
    tailState.mockResolvedValue(null)

    await log.reconcileUnfinishedSessions([{ id: 'c', file: 'c.jsonl', modified: NOW_SEC - 60 }])

    expect(log.getRunRecord('c')).toBeUndefined()
  })

  it('已有运行记录、同一文件已探测过时不再读文件', async () => {
    const log = await loadRunLog()
    log.markRunStarted('d')
    tailState.mockResolvedValue(true)

    await log.reconcileUnfinishedSessions([{ id: 'd', file: 'd.jsonl', modified: NOW_SEC }])
    expect(tailState).not.toHaveBeenCalled()

    await log.reconcileUnfinishedSessions([{ id: 'e', file: 'e.jsonl', modified: NOW_SEC }])
    await log.reconcileUnfinishedSessions([{ id: 'e', file: 'e.jsonl', modified: NOW_SEC }])
    expect(tailState).toHaveBeenCalledTimes(1)
  })

  it('旧的失败记录早于文件最后写入时仍会重新探测', async () => {
    const log = await loadRunLog()
    // 旧失败发生在 5 分钟前，文件 1 分钟前又被写过：说明之后还跑过一回合
    log.markRunFailed('f', 500, '旧失败', (NOW_SEC - 300) * 1000)
    tailState.mockResolvedValue(true)

    await log.reconcileUnfinishedSessions([{ id: 'f', file: 'f.jsonl', modified: NOW_SEC - 60 }])

    expect(tailState).toHaveBeenCalledWith('f.jsonl')
    expect(log.getRunRecord('f')?.at).toBe((NOW_SEC - 60) * 1000)
    expect(log.getRunRecord('f')?.reason).toBe('@interrupted')
  })

  it('用户主动停止过的会话不被文件兜底标红', async () => {
    const log = await loadRunLog()
    log.markRunStarted('s')
    log.clearRunningRecord('s') // 主动停止（关标签 / 停止按钮）
    tailState.mockResolvedValue(true)

    await log.reconcileUnfinishedSessions([{ id: 's', file: 's.jsonl', modified: NOW_SEC - 60 }])

    expect(tailState).not.toHaveBeenCalled()
  })

  it('按修改时间倒序只探测最近 maxItems 个', async () => {
    const log = await loadRunLog()
    tailState.mockResolvedValue(false)

    await log.reconcileUnfinishedSessions(
      [
        { id: 'old', file: 'old.jsonl', modified: NOW_SEC - 300 },
        { id: 'new', file: 'new.jsonl', modified: NOW_SEC - 10 },
      ],
      1,
    )

    expect(tailState).toHaveBeenCalledTimes(1)
    expect(tailState).toHaveBeenCalledWith('new.jsonl')
  })
})
