import { afterEach, describe, expect, it, vi } from 'vitest'
import { reactive } from 'vue'
import { createPinia, setActivePinia } from 'pinia'
import { createTranscriptState, type TranscriptState } from '@/services/omp/transcript'
import type { OmpSession } from '@/services/omp/rpc-client'
import { useOmpSettingsStore } from '@/stores/modules/omp-settings'
import {
  MAX_LIVE_SESSIONS,
  MAX_LIVE_SESSIONS_MIN,
  MAX_SESSION_SNAPSHOTS,
  MAX_SESSION_SNAPSHOT_CHARS,
  allSessions,
  disposeAllSessions,
  getSession,
  liveSessionLimit,
  liveSessionLimitArmed,
  registerSession,
  sessionRegistryCounts,
  sessionSnapshotTextChars,
  setUiCarrierPreferred,
} from '@/services/omp/session-registry'
import {
  appWorkingSetBytes,
  recordAppWorkingSetBytes,
  resetAppWorkingSetBytesForTest,
} from '@/services/omp/memory-pressure'

interface FakeSession {
  session: OmpSession
  dispose: ReturnType<typeof vi.fn>
  release: () => void
}

function fakeSession(tabId: string, text: string): FakeSession {
  let disposed = false
  const state = reactive(createTranscriptState())
  state.messages.push({
    id: `${tabId}-message`,
    role: 'assistant',
    text,
    thinking: '',
    tools: [],
    streaming: false,
  })
  const session = {
    tabId,
    state,
    get isDisposed() {
      return disposed
    },
    onRuntimeRelease: undefined as ((reason: string) => void) | undefined,
    refreshModels: vi.fn(async () => undefined),
    dispose: vi.fn(() => {
      disposed = true
      session.onRuntimeRelease?.('disposed')
    }),
  } as unknown as OmpSession
  return {
    session,
    dispose: session.dispose as ReturnType<typeof vi.fn>,
    release: () => {
      disposed = true
      session.onRuntimeRelease?.('exited')
    },
  }
}

afterEach(() => {
  disposeAllSessions()
  resetAppWorkingSetBytesForTest()
  setActivePinia(createPinia())
})

describe('会话注册表 runtime 边界', () => {
  it('超出 live 上限会把最旧 runtime 降级为可回看的 snapshot，而不是从 UI 消失', () => {
    const sessions = Array.from({ length: 9 }, (_, index) => fakeSession(`bounded-${index}`, `历史 ${index}`))

    for (const item of sessions) registerSession(item.session)

    const live = allSessions().filter((session) => !session.isDisposed)
    expect(live.length).toBeLessThanOrEqual(MAX_LIVE_SESSIONS)
    expect(sessionRegistryCounts().live).toBeLessThanOrEqual(MAX_LIVE_SESSIONS)
    expect(sessions[0].dispose).toHaveBeenCalledTimes(1)
    expect(getSession('bounded-0')?.state.messages[0]?.text).toBe('历史 0')
    expect(getSession('bounded-8')?.state.messages[0]?.text).toBe('历史 8')
  })

  it('当前 UI 会话即使是最旧项也不会被 live 回收，仍可直接回看', () => {
    const active = fakeSession('active-oldest', '当前 UI 历史')
    const others = Array.from({ length: 8 }, (_, index) => fakeSession(`other-${index}`, `其他 ${index}`))
    registerSession(active.session)
    setUiCarrierPreferred(active.session)
    for (const item of others) registerSession(item.session)

    expect(active.dispose).not.toHaveBeenCalled()
    expect(getSession('active-oldest')?.state.messages[0]?.text).toBe('当前 UI 历史')
    expect(sessionRegistryCounts().live).toBeLessThanOrEqual(MAX_LIVE_SESSIONS)
  })

  it('正在跑的会话不被回收（腰斩当前回合），改回收空闲的那个', () => {
    const busy = fakeSession('busy-oldest', '正在跑')
    busy.session.state.status.streaming = true
    const idle = fakeSession('idle-next', '空闲')
    registerSession(busy.session)
    registerSession(idle.session)
    // 会话数顶过上限：最旧的 busy 不能动，只能动空闲的
    for (let i = 0; i <= MAX_LIVE_SESSIONS; i += 1) {
      registerSession(fakeSession(`filler-${i}`, `填充 ${i}`).session)
    }

    expect(busy.dispose).not.toHaveBeenCalled()
    expect(idle.dispose).toHaveBeenCalledTimes(1)
    expect(busy.session.isDisposed).toBe(false)
  })

  it('全都忙时宁可暂时超限，也不腰斩任何回合', () => {
    const sessions = Array.from({ length: MAX_LIVE_SESSIONS + 1 }, (_, index) =>
      fakeSession(`all-busy-${index}`, `忙 ${index}`),
    )
    for (const item of sessions) item.session.state.status.streaming = true
    for (const item of sessions) registerSession(item.session)

    for (const item of sessions) expect(item.dispose).not.toHaveBeenCalled()
    expect(sessionRegistryCounts().live).toBeGreaterThan(MAX_LIVE_SESSIONS)
  })

  it('自然退出的会话保留 transcript，且 runtime 不再计入 live', () => {
    const item = fakeSession('natural-registry', '退出前仍可回看')
    registerSession(item.session)

    item.release()

    expect(item.session.isDisposed).toBe(true)
    expect(getSession('natural-registry')?.state.messages[0]?.text).toBe('退出前仍可回看')
    expect(allSessions().filter((session) => !session.isDisposed)).toHaveLength(0)
  })

  it('历史 snapshot 也有明确上限，不会随任务数量无限持有 OmpSession', () => {
    const sessions = Array.from({ length: 41 }, (_, index) => fakeSession(`snapshot-${index}`, `历史 ${index}`))
    for (const item of sessions) registerSession(item.session)

    expect(getSession('snapshot-0')).toBeUndefined()
    expect(sessionRegistryCounts().snapshots).toBeLessThanOrEqual(MAX_SESSION_SNAPSHOTS)
    expect(getSession('snapshot-7')?.state.messages[0]?.text).toBe('历史 7')
    expect(getSession('snapshot-39')?.state.messages[0]?.text).toBe('历史 39')
  })

  it('snapshot 总字符超预算时优先淘汰非当前页的最旧快照', () => {
    const sessions = Array.from({ length: 4 }, (_, index) =>
      fakeSession(`chars-${index}`, 'x'.repeat(Math.floor(MAX_SESSION_SNAPSHOT_CHARS / 2))),
    )
    for (const item of sessions) registerSession(item.session)
    setUiCarrierPreferred(sessions[1].session)
    // 三个非当前页依次降级：总字符超预算时淘汰它们中最旧的快照，preferred 保留。
    sessions[0].release()
    sessions[1].release()
    sessions[2].release()

    expect(sessionSnapshotTextChars()).toBeLessThanOrEqual(MAX_SESSION_SNAPSHOT_CHARS)
    expect(getSession('chars-0')).toBeUndefined()
    expect(getSession('chars-1')?.state.messages[0]?.text).toHaveLength(Math.floor(MAX_SESSION_SNAPSHOT_CHARS / 2))
    expect(getSession('chars-2')).toBeDefined()
  })

  it('只剩当前页时即使超总字符预算也不释放它', () => {
    const current = fakeSession('chars-only-current', 'x'.repeat(MAX_SESSION_SNAPSHOT_CHARS + 1))
    registerSession(current.session)
    setUiCarrierPreferred(current.session)
    current.release()

    expect(sessionRegistryCounts().snapshots).toBe(1)
    expect(sessionSnapshotTextChars()).toBe(MAX_SESSION_SNAPSHOT_CHARS + 1)
    expect(getSession('chars-only-current')).toBe(current.session)
  })
})

describe('存活会话上限可配（设置 → 会话管理，默认 4）', () => {
  it('默认值就是 4', () => {
    setActivePinia(createPinia())
    expect(useOmpSettingsStore().maxLiveSessions).toBe(MAX_LIVE_SESSIONS)
    expect(liveSessionLimit()).toBe(MAX_LIVE_SESSIONS)
  })

  it('设置里的值即时生效：调大就多留，调小立刻回收', () => {
    setActivePinia(createPinia())
    const settings = useOmpSettingsStore()
    settings.maxLiveSessions = 6
    const many = Array.from({ length: 8 }, (_, index) => fakeSession(`grow-${index}`, `会话 ${index}`))
    for (const item of many) registerSession(item.session)
    expect(sessionRegistryCounts().live).toBe(6)

    settings.maxLiveSessions = 2
    registerSession(fakeSession('shrink', '触发收敛').session)
    expect(sessionRegistryCounts().live).toBeLessThanOrEqual(2)
    // 记录没丢：被回收的会话仍可回看
    expect(getSession('grow-0')?.state.messages[0]?.text).toBe('会话 0')
  })

  it('低于下界时钳到下界（1 = 禁用后台会话，与产品形态矛盾）', () => {
    setActivePinia(createPinia())
    const settings = useOmpSettingsStore()
    settings.maxLiveSessions = 1
    expect(liveSessionLimit()).toBe(MAX_LIVE_SESSIONS_MIN)
    settings.maxLiveSessions = 0
    expect(liveSessionLimit()).toBe(MAX_LIVE_SESSIONS_MIN)
  })

  it('取不到设置 store 时回落默认值（早于 app.use(pinia) 的调用）', () => {
    setActivePinia(null as unknown as ReturnType<typeof createPinia>)
    expect(liveSessionLimit()).toBe(MAX_LIVE_SESSIONS)
  })
})

describe('内存闸门：总占用超过阈值才启用存活上限（默认 5 GB）', () => {
  it('默认阈值 5 GB；无读数时保守按「已超阈值」处理', () => {
    setActivePinia(createPinia())
    expect(useOmpSettingsStore().liveSessionMemoryThresholdGb).toBe(5)
    expect(appWorkingSetBytes()).toBeNull()
    expect(liveSessionLimitArmed()).toBe(true)
  })

  it('读数低于阈值：会话数超上限也不回收', () => {
    setActivePinia(createPinia())
    recordAppWorkingSetBytes(3 * 1024 ** 3)
    const sessions = Array.from({ length: 9 }, (_, index) => fakeSession(`gate-off-${index}`, `会话 ${index}`))
    for (const item of sessions) registerSession(item.session)

    expect(sessionRegistryCounts().live).toBe(9)
    for (const item of sessions) expect(item.dispose).not.toHaveBeenCalled()
  })

  it('读数超过阈值：按上限回收最旧的空闲会话', () => {
    setActivePinia(createPinia())
    recordAppWorkingSetBytes(6 * 1024 ** 3)
    const sessions = Array.from({ length: 9 }, (_, index) => fakeSession(`gate-on-${index}`, `会话 ${index}`))
    for (const item of sessions) registerSession(item.session)

    expect(sessionRegistryCounts().live).toBe(MAX_LIVE_SESSIONS)
    expect(sessions[0].dispose).toHaveBeenCalledTimes(1)
    // 记录没丢：被回收的会话仍可回看
    expect(getSession('gate-on-0')?.state.messages[0]?.text).toBe('会话 0')
  })

  it('阈值调整即时生效：调低到读数以下即恢复回收，调高则闭嘴', () => {
    setActivePinia(createPinia())
    const settings = useOmpSettingsStore()
    recordAppWorkingSetBytes(3 * 1024 ** 3)
    for (let index = 0; index < 6; index += 1) {
      registerSession(fakeSession(`gate-tune-${index}`, `会话 ${index}`).session)
    }
    expect(sessionRegistryCounts().live).toBe(6)

    settings.liveSessionMemoryThresholdGb = 1
    registerSession(fakeSession('gate-tune-trigger', '触发收敛').session)
    expect(sessionRegistryCounts().live).toBeLessThanOrEqual(MAX_LIVE_SESSIONS)
  })

  it('阈值越界按上下界钳制，非法值按「已超阈值」处理', () => {
    setActivePinia(createPinia())
    const settings = useOmpSettingsStore()
    recordAppWorkingSetBytes(2 * 1024 ** 3)

    // 下界 1 GB：2 GB 读数已超阈值 → 启用上限
    settings.liveSessionMemoryThresholdGb = 0.1
    expect(liveSessionLimitArmed()).toBe(true)
    // 上界 32 GB：2 GB 读数未超 → 不启用
    settings.liveSessionMemoryThresholdGb = 1000
    expect(liveSessionLimitArmed()).toBe(false)
    // 非法值回落保守行为
    settings.liveSessionMemoryThresholdGb = Number.NaN
    expect(liveSessionLimitArmed()).toBe(true)
  })
})
