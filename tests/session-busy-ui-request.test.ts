/**
 * 回归：待应答 UI 请求把会话永久钉成「忙」。
 *
 * 现场（会话 01a0de30，2026-09-27 整晚）：一条 extension_ui_request 没人回答，
 * `isSessionBusy` 永远为真 → 空闲自动压缩与超时退出同时失效 →
 * 会话从 23:20 挂到次日 08:17 没被回收，上下文一路涨到 763,646 token，
 * 直到第二天恢复会话时才被引擎侧 snapcompact 一次性压掉。
 *
 * 这里锁住两件事：陈旧请求不再算忙；新鲜的仍在保护期内（不能为了修这个
 * 把「正卡在对话框上」的会话误判成闲置——那正是当初把它加进 isSessionBusy 的原因）。
 */
import { describe, expect, it, vi, afterEach } from 'vitest'
import { isSessionBusy, STALE_BUSY_MS, UI_REQUEST_LIVENESS_MS } from '@/services/omp/session-registry'
import type { OmpSession } from '@/services/omp/rpc-client'
import type { OmpUiRequest } from '@/api/omp/types'

function makeSession(overrides: Record<string, unknown> = {}): OmpSession {
  return {
    isDisposed: false,
    state: {
      status: { streaming: false, awaitingResponse: false, exitCode: null, queuedMessageCount: 0 },
      messages: [],
      subagents: [],
      uiRequests: [],
      ...overrides,
    },
  } as unknown as OmpSession
}

function makeRequest(requestedAt: number): OmpUiRequest {
  return {
    id: 'req-1',
    kind: 'confirm',
    title: 't',
    message: 'm',
    options: [],
    requestedAt,
  }
}

afterEach(() => {
  vi.useRealTimers()
})

describe('isSessionBusy 与待应答 UI 请求', () => {
  it('没有 UI 请求时不忙', () => {
    expect(isSessionBusy(makeSession())).toBe(false)
  })

  it('刚到的 UI 请求仍算忙（对话框正在等用户，不能当闲置杀掉）', () => {
    const session = makeSession({ uiRequests: [makeRequest(Date.now())] })
    expect(isSessionBusy(session)).toBe(true)
  })

  it('保护期内的 UI 请求仍算忙', () => {
    const age = UI_REQUEST_LIVENESS_MS - 1000
    const session = makeSession({ uiRequests: [makeRequest(Date.now() - age)] })
    expect(isSessionBusy(session)).toBe(true)
  })

  it('超过存活上界的陈旧请求不再把会话钉成忙', () => {
    // 核心回归：没有这条，整晚没人回答的请求会废掉自动压缩与超时退出。
    const session = makeSession({
      uiRequests: [makeRequest(Date.now() - UI_REQUEST_LIVENESS_MS - 1000)],
    })
    expect(isSessionBusy(session)).toBe(false)
  })

  it('多条请求时按最新一条判定，仍在保护期内就保持忙', () => {
    const now = Date.now()
    const session = makeSession({
      uiRequests: [makeRequest(now - UI_REQUEST_LIVENESS_MS - 60_000), makeRequest(now)],
    })
    expect(isSessionBusy(session)).toBe(true)
  })

  it('陈旧请求不掩盖真正的运行态', () => {
    const session = makeSession({
      status: { streaming: true, awaitingResponse: false, exitCode: null, queuedMessageCount: 0 },
      uiRequests: [makeRequest(Date.now() - UI_REQUEST_LIVENESS_MS - 1000)],
    })
    expect(isSessionBusy(session)).toBe(true)
  })

  it('存活上界必须长于超时退出时长，否则会先杀会话再谈回收', () => {
    // 5 分钟是设置页允许的最大超时退出时长；上界更短会让「用户对着对话框发呆」
    // 的会话被提前杀掉，违背把 UI 请求计入 isSessionBusy 的初衷。
    expect(UI_REQUEST_LIVENESS_MS).toBeGreaterThan(5 * 60_000)
  })
})

describe('isSessionBusy 与帧驱动判据的存活上界', () => {
  const now = Date.now()

  function session(overrides: Record<string, unknown> = {}) {
    return {
      isDisposed: false,
      state: {
        status: { streaming: false, awaitingResponse: false, exitCode: null, queuedMessageCount: 0 },
        messages: [],
        subagents: [],
        uiRequests: [],
        lastFrameAt: now,
        ...overrides,
      },
    } as unknown as OmpSession
  }

  it('刚起的工具仍在跑 → 忙（长耗时工具期间没有帧，靠工具自己的起始时刻）', () => {
    const s = session({
      lastFrameAt: now - 10 * 60_000, // 帧流已静默 10 分钟
      messages: [{ tools: [{ status: 'running', startedAt: now - 4 * 60_000 }] }],
    })
    expect(isSessionBusy(s)).toBe(true)
  })

  it('工具起始时刻超过上界仍未收尾 → 不再算忙', () => {
    const s = session({
      lastFrameAt: now - 60 * 60_000,
      messages: [{ tools: [{ status: 'running', startedAt: now - STALE_BUSY_MS - 1000 }] }],
    })
    expect(isSessionBusy(s)).toBe(false)
  })

  it('工具缺 startedAt 时退回会话帧流作锚点，帧流静默超时即视为卡死', () => {
    const stuck = session({
      lastFrameAt: now - STALE_BUSY_MS - 1000,
      messages: [{ tools: [{ status: 'running' }] }],
    })
    expect(isSessionBusy(stuck)).toBe(false)

    const fresh = session({
      lastFrameAt: now - 60_000,
      messages: [{ tools: [{ status: 'running' }] }],
    })
    expect(isSessionBusy(fresh)).toBe(true)
  })

  it('完全没有任何时间锚点时按「仍忙」处理，不因数据缺失误杀', () => {
    const s = session({ lastFrameAt: 0, messages: [{ tools: [{ status: 'running' }] }] })
    expect(isSessionBusy(s)).toBe(true)
  })

  it('后台子智能体推进中（帧流活跃）→ 忙', () => {
    const s = session({ lastFrameAt: now, subagents: [{ id: 'a', status: 'running' }] })
    expect(isSessionBusy(s)).toBe(true)
  })

  it('后台子智能体不按「跑了多久」判死，只按帧流静默判', () => {
    // detached 子智能体按设计可以脱离父回合跑很久，所以不能用裸时间界腰斩它。
    // 但帧流静默满 STALE_BUSY_MS 本身就是它已经消失的证据——原先这里完全没界，
    // 赌的是「get_subagents 归并会自愈」，该假设经核实不成立（refreshSubagents
    // 全仓只有会话启动与 SubagentPanel 挂载两个调用点，没有任何定时刷新）。
    const alive = session({
      lastFrameAt: now - 5 * 60_000,
      subagents: [{ id: 'a', status: 'running' }],
    })
    expect(isSessionBusy(alive)).toBe(true)

    const stuck = session({
      lastFrameAt: now - STALE_BUSY_MS - 1000,
      subagents: [{ id: 'a', status: 'running' }],
    })
    expect(isSessionBusy(stuck)).toBe(false)
  })

  it('omp 侧排队计数同样受上界约束', () => {
    const stuck = session({
      lastFrameAt: now - STALE_BUSY_MS - 1000,
      status: { streaming: false, awaitingResponse: false, exitCode: null, queuedMessageCount: 3 },
    })
    expect(isSessionBusy(stuck)).toBe(false)

    const live = session({
      lastFrameAt: now - 1000,
      status: { streaming: false, awaitingResponse: false, exitCode: null, queuedMessageCount: 3 },
    })
    expect(isSessionBusy(live)).toBe(true)
  })

  it('上界必须长于 Bash 工具的 300s 墙钟上限，否则会腰斩合法长任务', () => {
    expect(STALE_BUSY_MS).toBeGreaterThan(300_000)
  })
})
