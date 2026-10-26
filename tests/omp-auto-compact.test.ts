/**
 * 会话空闲回收评估逻辑（压缩阈值已移交 omp 引擎，这里只剩两件事）：
 * ① 越界兜底压缩：上下文超出当前模型窗口时立即压，不看任何开关；
 * ② 会话超时自动退出：空闲超过设定时长即释放进程。
 *
 * 锁的重点是「忙」的口径（isSessionBusy 用真实实现，mock 掉等于把被测逻辑一起 mock 没）
 * 与冷却兜底。会话注册表与 toast 均为 mock；设置与队列用真实 Pinia store。
 *
 * 压缩阈值相关的用例已随功能一并删除——那套本地阈值系统与引擎的
 * `compaction.modelThresholds` 各判各的还会互相打架，契约测试在
 * `tests/compact-tiers.test.ts`（纯函数层）。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'

vi.mock('@/services/omp/session-registry', async (importOriginal) => ({
  // isSessionBusy 用真实实现：本次回归盯的正是「忙」的口径本身，
  // mock 掉等于把被测逻辑一起 mock 没。
  ...(await importOriginal<typeof import('@/services/omp/session-registry')>()),
  allSessions: vi.fn(() => []),
  killSessionByTabId: vi.fn(),
  enforceLiveLimit: vi.fn(),
}))
vi.mock('@/components/MyUI', () => ({ toast: vi.fn() }))

import { allSessions, enforceLiveLimit, killSessionByTabId } from '@/services/omp/session-registry'
import { bindTaskSession, setSessionKeepAlive } from '@/services/omp/session-registry'
import { toast } from '@/components/MyUI'
import { effectiveSessionIdleExitMinutes, evaluateAutoCompactOnce, resetAutoCompactForTest } from '@/composables/useAutoCompact'
// evaluateAutoCompactOnce 现在会 import context-guard（其内部用到 toast/i18n），
// 本文件的 MyUI 已 mock，context-guard 无需额外处理
import { useOmpQueueStore } from '@/stores/modules/omp-queue'
import { useOmpSettingsStore } from '@/stores/modules/omp-settings'

function fakeSession(tabId: string, status: Record<string, unknown>, lastFrameAt: number) {
  return {
    tabId,
    isDisposed: false,
    // messages / subagents / uiRequests 是 isSessionBusy 的判据来源，真实
    // TranscriptState 恒有这三项，替身也必须给全（否则测的是替身缺字段，不是业务）
    state: { lastFrameAt, status, messages: [], subagents: [], uiRequests: [] },
    compact: vi.fn(async () => {}),
    refreshState: vi.fn(async () => {}),
    refreshSessionStats: vi.fn(async () => {}),
  }
}

/** 默认会话：占用 90%、空闲 11 分钟 */
function readySession(tabId = 'tab-1', percent = 90, idleMinutes = 11) {
  return fakeSession(
    tabId,
    {
      exited: false,
      streaming: false,
      exitCode: null,
      queuedMessageCount: 0,
      contextWindow: 0,
      contextTokens: 9000,
      contextPercent: percent,
      model: '',
    },
    Date.now() - idleMinutes * 60_000,
  )
}

/** 上下文 9000 tokens，新模型窗口只有 8000（越界） */
function overflowSession(tabId = 'tab-over') {
  const session = readySession(tabId, 90, 0)
  Object.assign(session.state.status, { contextWindow: 8_000, contextTokens: 9_000, contextPercent: 99 })
  session.state.lastFrameAt = Date.now()
  return session
}

/** 空转会话：不越界、未开启超时退出，用来确认「什么都不做」 */
function idleSession(tabId = 'tab-idle', idleMinutes = 6) {
  return readySession(tabId, 50, idleMinutes)
}

describe('空闲回收评估：压缩阈值已移交引擎，本地只做兜底与退出', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.clearAllMocks()
    resetAutoCompactForTest()
    vi.mocked(allSessions).mockReturnValue([])
  })

  it('桌面端不再持有任何压缩阈值设置（单一真源在引擎）', () => {
    const settings = useOmpSettingsStore()
    // 这三个字段随本地阈值系统一并删除；再出现就是两套阈值复活
    expect('autoCompactEnabled' in settings).toBe(false)
    expect('autoCompactIdleMinutes' in settings).toBe(false)
    expect('autoCompactThreshold' in settings).toBe(false)
  })

  it('高占用 + 空闲 + 无排队：本地不再自行压缩（交给引擎的分档阈值）', () => {
    const settings = useOmpSettingsStore()
    settings.sessionIdleExitEnabled = false
    const session = readySession('tab-high', 95, 11)
    vi.mocked(allSessions).mockReturnValue([session] as never)

    evaluateAutoCompactOnce()
    expect(session.compact).not.toHaveBeenCalled()
    expect(killSessionByTabId).not.toHaveBeenCalled()
  })

  it('本地有排队消息时不退出（用户正在连续作业）', () => {
    const settings = useOmpSettingsStore()
    settings.sessionIdleExitEnabled = true
    settings.sessionIdleExitMinutes = 5
    const queue = useOmpQueueStore()
    queue.items.push({ id: 'q1' } as never)
    const session = idleSession('tab-queued', 6)
    vi.mocked(allSessions).mockReturnValue([session] as never)

    evaluateAutoCompactOnce()
    expect(killSessionByTabId).not.toHaveBeenCalled()
  })
})

describe('会话超时自动退出', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.clearAllMocks()
    resetAutoCompactForTest()
    vi.mocked(allSessions).mockReturnValue([])
  })

  it('回合执行中（prompt 已发出未出帧）不被空闲超时杀掉', () => {
    const settings = useOmpSettingsStore()
    settings.sessionIdleExitEnabled = true
    settings.sessionIdleExitMinutes = 5
    const session = idleSession('tab-busy', 30)
    Object.assign(session.state.status, { streaming: true })
    vi.mocked(allSessions).mockReturnValue([session] as never)

    evaluateAutoCompactOnce()
    expect(killSessionByTabId).not.toHaveBeenCalled()
  })

  it('每拍扫完重新收敛 live 上限（注册表在「全都忙」时会暂时放过）', () => {
    const settings = useOmpSettingsStore()
    settings.sessionIdleExitEnabled = false
    const busy = idleSession('tab-busy', 30)
    Object.assign(busy.state.status, { streaming: true })
    vi.mocked(allSessions).mockReturnValue([busy] as never)

    evaluateAutoCompactOnce()
    // 忙的会话不参与回收，但上限仍要在这一拍后被重新检查一次
    expect(enforceLiveLimit).toHaveBeenCalledTimes(1)
    expect(enforceLiveLimit).toHaveBeenCalledWith()
  })

  it('卡在待应答 extension_ui_request 上时不释放（同样没有帧流入）', () => {
    const settings = useOmpSettingsStore()
    settings.sessionIdleExitEnabled = true
    settings.sessionIdleExitMinutes = 5
    const session = idleSession('tab-ui', 30)
    // 判据是 uiRequests[].requestedAt 未超过 UI_REQUEST_LIVENESS_MS（hasPendingUiRequest）
    session.state.uiRequests.push({ id: 'r1', requestedAt: Date.now() } as never)
    vi.mocked(allSessions).mockReturnValue([session] as never)

    evaluateAutoCompactOnce()
    expect(killSessionByTabId).not.toHaveBeenCalled()
  })

  it('子智能体还在后台跑时不释放（父回合早已收尾，看着像空闲）', () => {
    const settings = useOmpSettingsStore()
    settings.sessionIdleExitEnabled = true
    settings.sessionIdleExitMinutes = 5
    const session = idleSession('tab-sub', 30)
    // 判据是 subagents[].status === 'running' 且帧流未静默（hasRunningSubagent）
    session.state.subagents.push({ id: 's1', status: 'running' } as never)
    // 子智能体活着就在发帧：lastFrameAt 不能是 30 分钟前，否则按帧流静默判死
    session.state.lastFrameAt = Date.now()
    vi.mocked(allSessions).mockReturnValue([session] as never)

    evaluateAutoCompactOnce()
    expect(killSessionByTabId).not.toHaveBeenCalled()
  })

  it('仍有工具在执行时不释放（长耗时工具期间无帧流入）', () => {
    const settings = useOmpSettingsStore()
    settings.sessionIdleExitEnabled = true
    settings.sessionIdleExitMinutes = 5
    const session = idleSession('tab-tool', 30)
    // 判据在 messages[].tools[].status === 'running'（hasRunningTool）
    session.state.messages.push({ tools: [{ status: 'running', startedAt: Date.now() }] } as never)
    vi.mocked(allSessions).mockReturnValue([session] as never)

    evaluateAutoCompactOnce()
    expect(killSessionByTabId).not.toHaveBeenCalled()
  })

  it('生效时长下限为 1 分钟（压缩阈值移交引擎后，旧的「大于压缩发起时间」约束已删除）', () => {
    const settings = useOmpSettingsStore()
    settings.sessionIdleExitEnabled = true
    settings.sessionIdleExitMinutes = 0
    expect(effectiveSessionIdleExitMinutes(settings)).toBe(1)
    settings.sessionIdleExitMinutes = 5
    expect(effectiveSessionIdleExitMinutes(settings)).toBe(5)
  })

  it('空闲超过设定时长：释放会话并提示', () => {
    const settings = useOmpSettingsStore()
    settings.sessionIdleExitEnabled = true
    settings.sessionIdleExitMinutes = 5
    const session = idleSession('tab-idle', 6)
    vi.mocked(allSessions).mockReturnValue([session] as never)

    evaluateAutoCompactOnce()
    expect(killSessionByTabId).toHaveBeenCalledWith('tab-idle')
    expect(session.compact).not.toHaveBeenCalled()
  })

  it('空闲未超时不释放', () => {
    const settings = useOmpSettingsStore()
    settings.sessionIdleExitEnabled = true
    settings.sessionIdleExitMinutes = 5
    const session = idleSession('tab-fresh', 2)
    vi.mocked(allSessions).mockReturnValue([session] as never)

    evaluateAutoCompactOnce()
    expect(killSessionByTabId).not.toHaveBeenCalled()
  })

  it('开关关闭时不退出（高占用也不退出）', () => {
    const settings = useOmpSettingsStore()
    settings.sessionIdleExitEnabled = false
    const session = readySession('tab-off', 95, 60)
    vi.mocked(allSessions).mockReturnValue([session] as never)

    evaluateAutoCompactOnce()
    expect(killSessionByTabId).not.toHaveBeenCalled()
  })
})

describe('越界兜底压缩（切换小窗口模型）', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.clearAllMocks()
    resetAutoCompactForTest()
    vi.mocked(allSessions).mockReturnValue([])
  })

  it('不看任何开关，立即压缩（不压缩该会话已无法继续），并刷新用量', async () => {
    const settings = useOmpSettingsStore()
    settings.sessionIdleExitEnabled = false
    const session = overflowSession()
    vi.mocked(allSessions).mockReturnValue([session] as never)

    evaluateAutoCompactOnce()
    expect(session.compact).toHaveBeenCalledTimes(1)
    await vi.waitFor(() => {
      expect(session.refreshSessionStats).toHaveBeenCalledTimes(1)
      expect(toast).toHaveBeenCalledTimes(1)
    })
  })

  it('未越界（token 未超过窗口）时不触发强制压缩', () => {
    const session = overflowSession()
    Object.assign(session.state.status, { contextWindow: 200_000, contextTokens: 9_000, contextPercent: 5 })
    vi.mocked(allSessions).mockReturnValue([session] as never)

    evaluateAutoCompactOnce()
    expect(session.compact).not.toHaveBeenCalled()
  })

  it('流式中/已退出时不强制压缩（omp 会拒绝）', () => {
    const streaming = overflowSession('tab-stream')
    ;(streaming.state.status as Record<string, unknown>).streaming = true
    const exited = overflowSession('tab-exit')
    ;(exited.state.status as Record<string, unknown>).exited = true
    vi.mocked(allSessions).mockReturnValue([streaming, exited] as never)

    evaluateAutoCompactOnce()
    expect(streaming.compact).not.toHaveBeenCalled()
    expect(exited.compact).not.toHaveBeenCalled()
  })

  it('冷却期内不重复下发，失败解除冷却（压缩没能把占用降下来时兜底）', async () => {
    const settings = useOmpSettingsStore()
    settings.sessionIdleExitEnabled = false
    const session = overflowSession()
    session.compact = vi.fn(async () => {})
    vi.mocked(allSessions).mockReturnValue([session] as never)

    evaluateAutoCompactOnce()
    expect(session.compact).toHaveBeenCalledTimes(1)

    // 第二拍：仍在冷却窗口内，不下发
    evaluateAutoCompactOnce()
    expect(session.compact).toHaveBeenCalledTimes(1)
  })
})

describe('保活会话豁免空闲超时退出', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.clearAllMocks()
    resetAutoCompactForTest()
    vi.mocked(allSessions).mockReturnValue([])
  })

  it('标了保活的会话空闲超时也不释放，普通会话照旧释放', () => {
    const settings = useOmpSettingsStore()
    settings.sessionIdleExitEnabled = true
    settings.sessionIdleExitMinutes = 5
    const kept = idleSession('tab-kept', 30)
    const normal = idleSession('tab-normal', 30)
    vi.mocked(allSessions).mockReturnValue([kept, normal] as never)

    // 保活按会话 id 存、运行时按 tabId 查 → 绑定表是两者唯一的对照表
    bindTaskSession('task-kept', 'tab-kept')
    setSessionKeepAlive('task-kept', true)

    evaluateAutoCompactOnce()
    expect(killSessionByTabId).toHaveBeenCalledWith('tab-normal')
    expect(killSessionByTabId).not.toHaveBeenCalledWith('tab-kept')
  })

  it('取消保活后同一条会话重新纳入超时退出', () => {
    const settings = useOmpSettingsStore()
    settings.sessionIdleExitEnabled = true
    settings.sessionIdleExitMinutes = 5
    const kept = idleSession('tab-kept', 30)
    vi.mocked(allSessions).mockReturnValue([kept] as never)
    bindTaskSession('task-kept', 'tab-kept')
    setSessionKeepAlive('task-kept', true)

    evaluateAutoCompactOnce()
    expect(killSessionByTabId).not.toHaveBeenCalled()

    setSessionKeepAlive('task-kept', false)
    evaluateAutoCompactOnce()
    expect(killSessionByTabId).toHaveBeenCalledWith('tab-kept')
  })
})
