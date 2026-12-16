/**
 * 会话列表合并：运行中会话 + 会话文件索引。
 *
 * 这两路来源的去重与优先级错了不会报错，只会让手机上出现两张同名卡片
 * （一张点了有响应、一张点了发不出消息），或者干脆整段历史都不显示。
 * 所以把它抽成纯函数并在这里钉住。
 */
import { describe, expect, it } from 'vitest'
import { buildRemoteIndex, buildSidebarSnapshot } from '@/services/omp/remote-index'
import type { SessionMeta } from '@/api/omp/types'
import type { OmpSession } from '@/services/omp/rpc-client'
import { claimSessionStart, disposeAllSessions, finishSessionStart } from '@/services/omp/session-registry'

/** 只提供 buildRemoteIndex 真正读到的字段（其余由 OmpSession 自己维护） */
function live(over: {
  tabId: string
  sessionId?: string
  cwd?: string
  streaming?: boolean
  chatMode?: string | null
  lastFrameAt?: number
}): OmpSession {
  return {
    tabId: over.tabId,
    cwd: over.cwd ?? 'F:/work/omp',
    chatMode: over.chatMode ?? 'edit',
    state: {
      status: {
        exited: false,
        sessionId: over.sessionId ?? '',
        sessionName: '',
        lastRunFailed: false,
        streaming: over.streaming ?? false,
        awaitingResponse: false,
        queuedMessageCount: 0,
        hasPendingAsyncWork: false,
      },
      messages: [],
      lastFrameAt: over.lastFrameAt ?? 1_700_000_000_000,
    },
  } as unknown as OmpSession
}

function meta(over: { id: string; cwd?: string; modified?: number; title?: string }): SessionMeta {
  return {
    id: over.id,
    title: over.title ?? '',
    cwd: over.cwd ?? 'F:/work/omp',
    file: `${over.id}.jsonl`,
    timestamp: '',
    modified: over.modified ?? 1_700_000_000,
    size: 0,
  }
}

describe('会话列表合并', () => {
  it('运行中会话的 id 是 tabId，数据帧才归档得进去', () => {
    const tabs = buildRemoteIndex([live({ tabId: 'wb-1', sessionId: 'sess-1' })], [])
    expect(tabs).toHaveLength(1)
    expect(tabs[0]!.id).toBe('wb-1')
    expect(tabs[0]!.sessionId).toBe('sess-1')
    expect(tabs[0]!.runtime).toBe('wb-1')
  })

  it('会话文件 id 与运行中会话重合时，历史条目让位', () => {
    // 同一会话出现两条时，手机用户会点中那条发不出消息的历史卡片
    const tabs = buildRemoteIndex(
      [live({ tabId: 'wb-1', sessionId: 'sess-1' })],
      [meta({ id: 'sess-1' })],
    )
    expect(tabs.map((tab) => tab.id)).toEqual(['wb-1'])
  })

  it('resume fork 后同时屏蔽源历史条目并下发源 id', async () => {
    const session = live({ tabId: 'wb-1', sessionId: 'sess-fork' })
    claimSessionStart('F:/work/omp', 'sess-source', 'wb-1')
    finishSessionStart('wb-1', session)
    try {
      const tabs = buildRemoteIndex(
        [session],
        [meta({ id: 'sess-fork' }), meta({ id: 'sess-source' })],
      )
      expect(tabs).toHaveLength(1)
      expect(tabs[0]).toMatchObject({ id: 'wb-1', sessionId: 'sess-fork', resumeId: 'sess-source' })
    } finally {
      disposeAllSessions()
    }
  })

  it('没在跑的历史会话带 stopped 与空 runtime', () => {
    const tabs = buildRemoteIndex([], [meta({ id: 'sess-9', modified: 1_700_000_123 })])
    expect(tabs[0]).toMatchObject({
      id: 'sess-9',
      sessionId: 'sess-9',
      runtime: '',
      status: 'stopped',
      // 秒 → 毫秒：手机端按毫秒时间戳排序与显示「更新于」
      updatedAt: 1_700_000_123_000,
    })
  })

  it('缺 cwd 的历史会话不下发：手机无从分组，恢复也会落到错误工作区', () => {
    expect(buildRemoteIndex([], [meta({ id: 'sess-9', cwd: '' })])).toEqual([])
  })

  it('归档会话与归档项目都被过滤', () => {
    const tabs = buildRemoteIndex(
      [live({ tabId: 'wb-1', sessionId: 'sess-1' }), live({ tabId: 'wb-2', sessionId: 'sess-2', cwd: 'F:/old' })],
      [meta({ id: 'sess-3' })],
      (sessionId, cwd) => sessionId === 'sess-3' || cwd === 'F:/old',
    )
    expect(tabs.map((tab) => tab.id)).toEqual(['wb-1'])
  })

  it('运行中会话带上桌面端当前档位', () => {
    const tabs = buildRemoteIndex([live({ tabId: 'wb-1', chatMode: 'plan' })], [])
    expect(tabs[0]!.mode).toBe('plan')
  })

  it('时间戳必须是整数毫秒：浮点过 Rust 侧 i64 会被整帧拒掉', () => {
    // 实锤回归：meta.modified 是 f64 秒，*1000 后带小数（如 1792305308895.952），
    // remote_publish_index 的 serde 反序列化直接报 invalid type: floating point，
    // index 从未发布——手机端列表恒空，日志每 2 秒刷一次错。
    const tabs = buildRemoteIndex(
      [live({ tabId: 'wb-1', sessionId: 'sess-1', lastFrameAt: 1_792_305_308_895.7 })],
      [meta({ id: 'sess-2', modified: 1_792_305_308.895952 })],
    )
    expect(tabs).toHaveLength(2)
    for (const tab of tabs) {
      expect(Number.isInteger(tab.createdAt)).toBe(true)
      expect(Number.isInteger(tab.updatedAt)).toBe(true)
    }
    expect(tabs[1]!.createdAt).toBe(1_792_305_308_896)
  })
})

describe('置顶下发', () => {
  it('置顶账本按侧栏行 id 命中：运行中与会话文件两条路都查得到', () => {
    const tabs = buildRemoteIndex(
      [live({ tabId: 'wb-1', sessionId: 'sess-1' })],
      [meta({ id: 'sess-9' })],
      () => false,
      () => [],
      (id) => id === 'sess-1' || id === 'sess-9',
    )
    expect(tabs.map((tab) => tab.pinned)).toEqual([true, true])
  })

  it('没置顶的会话 pinned = false（Rust 侧 skip_serializing_if，不占字节）', () => {
    const tabs = buildRemoteIndex([live({ tabId: 'wb-1', sessionId: 'sess-1' })], [])
    expect(tabs[0]!.pinned).toBe(false)
  })
})

describe('侧栏账本快照', () => {
  const full = {
    activeWorkspace: 'F:/work/omp',
    projectOrder: ['F:/work/omp', 'F:/work/pet'],
    pinnedSessionIds: ['sess-1'],
    archivedSessionIds: ['sess-3', 'sess-9'],
    archivedProjectPaths: ['F:/work/old'],
    sessionNames: { 'sess-1': 'MySQL 连接频繁失效' },
    handledFailures: { 'sess-3': 1_700_000_000_000 },
    worktreeOwners: { 'C:/Users/x/.omp/wt/main-abc': 'F:/work/omp' },
  }

  it('整份透传：远程端侧栏的排序/归档/置顶/改名全靠它', () => {
    expect(buildSidebarSnapshot(full)).toEqual(full)
  })

  it('缺字段不炸：逐项回落空值，远程端按「没有这条账本」处理', () => {
    const snapshot = buildSidebarSnapshot({
      activeWorkspace: '',
      projectOrder: [],
      pinnedSessionIds: [],
      archivedSessionIds: [],
      archivedProjectPaths: [],
      sessionNames: {},
      handledFailures: {},
    })
    expect(snapshot.projectOrder).toEqual([])
    expect(snapshot.sessionNames).toEqual({})
    expect(snapshot.handledFailures).toEqual({})
    expect(snapshot.worktreeOwners).toEqual({})
  })
})
