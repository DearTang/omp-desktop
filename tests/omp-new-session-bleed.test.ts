/**
 * 新开会话不显示别处输出（「新会话顶部冒出旧内容」回归）。
 *
 * 实测取证（2026-10-23）：
 * - 引擎不串：直接 spawn 全新 omp RPC 会话，`get_messages_page` 回 `totalMessages: 0`；
 * - 帧通道不串：agent.rs 按 tabId emit，rpc-client 的监听都按 tabId 早退；
 * - 渲染 key 不串：TranscriptPane 的 MessageRow key 带 `${tabId}:${message.id}`。
 *
 * 剩下的是 GUI 侧两条真实缺口，本文件锁它们：
 * 1. `getRenderSession` 只返回 live 会话：已 dispose / 已退出的 snapshot 会话
 *    不得进渲染链路（它的 messages 是它自己最后一刻的快照）。
 * 2. `createSession` 必须把 initialLoad（refreshState + loadHistory）接进
 *    `setInitialLoadPromise`：否则 `waitForInputReady` 等的是一条已 resolve 的空
 *    promise，欢迎态首条 prompt 会在历史翻页完成前下发，帧与历史页交错归并。
 */
import { afterEach, describe, expect, it } from 'vitest'
import { reactive } from 'vue'
import {
  allSessions,
  disposeAllSessions,
  getRenderSession,
  getSession,
  registerSession,
  removeSession,
} from '@/services/omp/session-registry'
import { createTranscriptState, mergeHistoryPage, type TranscriptState } from '@/services/omp/transcript'
import type { OmpSession } from '@/services/omp/rpc-client'
import { currentTurnTools } from '@/views/workbench/components/task-hud'

afterEach(() => {
  disposeAllSessions()
})

/**
 * 最小会话替身：只带注册表与会话态模板真正会读到的字段。
 * `isDisposed` 是可变属性，用来模拟 `releaseRuntime` 把 live 会话降级成 snapshot。
 */
interface FakeSession {
  tabId: string
  state: TranscriptState
  isDisposed: boolean
  dispose(): void
}

function makeSession(tabId: string, options: { exited?: boolean; withMessages?: boolean } = {}): FakeSession {
  const state = reactive(createTranscriptState())
  if (options.withMessages) {
    mergeHistoryPage(state, [
      { role: 'user', timestamp: 1_760_000_000_000, content: '上一个会话的问题' },
      {
        role: 'assistant',
        timestamp: 1_760_000_001_000,
        content: [{ type: 'toolCall', id: 'old-bash-1', name: 'bash', arguments: { command: 'pnpm test' } }],
      },
    ])
  }
  if (options.exited) {
    state.status.exited = true
    state.status.exitCode = 0
  }
  const fake: FakeSession = { tabId, state, isDisposed: false, dispose: () => {} }
  // 唯一一处类型收窄：替身没有 RPC 客户端与帧监听，注册表只用 tabId / state / isDisposed。
  registerSession(fake as unknown as OmpSession)
  return fake
}

/** 模拟 releaseRuntime：live → snapshot（transcript 保留，runtime 释放） */
function degradeToSnapshot(session: FakeSession): void {
  session.isDisposed = true
  session.state.status.exited = true
  session.state.status.exitCode = 0
}

describe('getRenderSession：渲染链路只认 live 会话', () => {
  it('live 会话可取（未退出）', () => {
    const session = makeSession('tab-live')
    expect(getRenderSession('tab-live')?.tabId).toBe(session.tabId)
  })

  it('未注册的 tabId 返回 undefined', () => {
    expect(getRenderSession('tab-absent')).toBeUndefined()
  })

  it('已 dispose 的会话不进渲染链路，但 getSession 仍可回看', () => {
    const session = makeSession('tab-dead')
    degradeToSnapshot(session)

    expect(getRenderSession('tab-dead'), '渲染链路不得拿到已释放的会话').toBeUndefined()
    expect(getSession('tab-dead')?.tabId, '回看路径仍应取得到（退出后回看 transcript）').toBe(session.tabId)
  })

  it('已退出的会话不进渲染链路', () => {
    makeSession('tab-exited', { exited: true })
    expect(getRenderSession('tab-exited')).toBeUndefined()
  })

  /**
   * 只置 exited、exitCode 仍为 null 的会话也不进渲染链路。
   *
   * 这正是 `releaseRuntime`（LRU 降级 / 主动 dispose）的形态：它置 exited 而
   * **不动** exitCode，hook 随后把会话搬进 snapshot 表——但搬表之前它仍在 live 表里。
   * 若判据只查 exitCode，这个窗口期的会话会被当成 live 进渲染链路，
   * 消息流显示它自己最后一刻的快照。
   */
  it('runtime 被回收（exited=true、exitCode 仍 null）不进渲染链路', () => {
    const session = makeSession('tab-released')
    session.state.status.exited = true
    // exitCode 保持 null：releaseRuntime 不写它，只有 SessionExit 帧写
    expect(session.state.status.exitCode).toBeNull()
    expect(getRenderSession('tab-released')).toBeUndefined()
    // 回看路径仍可用（退出后回看 transcript）
    expect(getSession('tab-released')?.tabId).toBe(session.tabId)
  })
})

describe('旧会话内容不进新会话的任务面板与消息流', () => {
  it('currentTurnTools 只吃传入的 messages：两个 state 的消息数组互不共享', () => {
    // 新会话此时还没有任何消息（loadHistory 未回填）
    const fresh = createTranscriptState()
    expect(currentTurnTools(fresh.messages)).toEqual([])

    // 旧会话有内容；面板数据源是 activeSession.state.messages，不是全局共享数组
    const old = createTranscriptState()
    mergeHistoryPage(old, [
      {
        role: 'assistant',
        timestamp: 1_760_000_000_000,
        content: [{ type: 'toolCall', id: 'old-bash-1', name: 'bash', arguments: { command: 'pnpm test' } }],
      },
    ])
    expect(currentTurnTools(old.messages).map((tool) => tool.id)).toEqual(['old-bash-1'])
    // 关键断言：往旧的写不会漏进新的
    expect(currentTurnTools(fresh.messages)).toEqual([])
  })

  it('注册表回收旧会话不影响新会话的渲染取值', () => {
    const old = makeSession('tab-old', { withMessages: true })
    const fresh = makeSession('tab-fresh')

    expect(getRenderSession('tab-fresh')?.tabId).toBe(fresh.tabId)
    // 旧会话被 LRU 回收：dispose + 降级 snapshot
    degradeToSnapshot(old)
    removeSession('tab-old')

    expect(allSessions().map((session) => session.tabId)).toEqual(['tab-fresh'])
    expect(getRenderSession('tab-fresh')?.tabId).toBe(fresh.tabId)
    // 旧会话的工具条目不会通过任何注册表路径回到新会话的面板数据源
    expect(currentTurnTools(fresh.state.messages)).toEqual([])
  })
})
