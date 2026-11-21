/**
 * 完全访问档的 ask 拦截：会话收到 extension_ui_request(method:'ask') 时直接应答，
 * 不把提问卡片推进 uiRequests。
 *
 * 为什么必须在这一层测：ask 工具的 approval="read"，不经过审批档位判定——
 * 把对话档位映射成引擎 yolo 只关掉了工具审批弹窗，提问照旧。拦截点在帧入口
 * （OmpSession.onFrame），UiRequestDialog 是「已经入队之后」的组件，晚一步。
 */
import { describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { OmpSession } from '@/services/omp/rpc-client'
import { useOmpSettingsStore } from '@/stores/modules/omp-settings'
import type { RawFrame } from '@/api/omp/types'

vi.mock('@/api/omp/commands', () => ({
  sendAgentInput: vi.fn(async () => undefined),
  startAgent: vi.fn(async () => undefined),
  stopAgent: vi.fn(async () => undefined),
}))

vi.mock('@/api/omp/bridge', () => ({
  canInvokeCommands: () => true,
  // transcript 对每条 extension_ui_request 帧都记一行形状日志（logWarn →
  // logger），logger 在非 Tauri 分支读 isTauriRuntime：mock 缺这个导出时
  // applyFrame 的 catch 里二次抛错，帧直接丢，自动应答永远不触发。
  isTauriRuntime: () => false,
  listenChannel: vi.fn(async () => vi.fn()),
  parseFrame: vi.fn((text: string) => JSON.parse(text)),
}))

vi.mock('@/services/omp/pet-bridge', () => ({ notifyPetTool: vi.fn() }))

type Send = (type: string, payload?: Record<string, unknown>, timeoutMs?: number) => Promise<Record<string, unknown>>
type Call = { type: string; payload: Record<string, unknown> }

/** 拦截会话的 RPC 出口：真实 send 会等 ready 并写 stdin，单测只需要看它发了什么 */
function feed(session: OmpSession): Call[] {
  const calls: Call[] = []
  const send = vi.spyOn(session as unknown as { send: Send }, 'send')
  send.mockImplementation(async (type, payload = {}) => {
    calls.push({ type, payload })
    return {}
  })
  return calls
}

/** onFrame 是 private：测试从帧入口注入，正是生产里 Tauri 通道的位置 */
function dispatch(session: OmpSession, frame: RawFrame): void {
  const entry = session as unknown as { onFrame: (frame: RawFrame) => void }
  entry.onFrame(frame)
}

function askFrame(): RawFrame {
  return {
    type: 'extension_ui_request',
    id: 'ui-ask-full',
    method: 'ask',
    questions: [
      {
        id: 'q1',
        question: '用哪个数据库？',
        options: [{ label: 'SQLite' }, { label: 'Postgres' }],
        multi: false,
        recommended: 1,
      },
      {
        id: 'q2',
        question: '会话名怎么起？',
        options: [{ label: 'auto' }],
        multi: false,
      },
    ],
  }
}

describe('完全访问档自动应答 ask', () => {
  it('full 档：ask 帧不入队，直接回答案（有推荐项用推荐项，无则带说明）', async () => {
    setActivePinia(createPinia())
    const session = new OmpSession('tab-full-ask')
    session.chatMode = 'full'
    const calls = feed(session)

    dispatch(session, askFrame())
    await Promise.resolve()

    expect(session.state.uiRequests).toHaveLength(0)
    const answer = calls.find((call) => call.type === 'extension_ui_response')
    expect(answer).toBeDefined()
    expect(answer?.payload.id).toBe('ui-ask-full')
    const answers = answer?.payload.answers as Array<Record<string, unknown>>
    expect(answers.map((item) => item.id)).toEqual(['q1', 'q2'])
    expect(answers[0]).toEqual({ id: 'q1', selectedOptions: ['Postgres'] })
    expect(answers[1].selectedOptions).toEqual([])
    expect(String(answers[1].customInput)).toContain('完全访问')
  })

  it('非 full 档：ask 帧照常入队，等用户作答', async () => {
    for (const mode of ['plan', 'confirm', 'edit'] as const) {
      setActivePinia(createPinia())
      const session = new OmpSession(`tab-${mode}-ask`)
      session.chatMode = mode
      const calls = feed(session)

      dispatch(session, askFrame())
      await Promise.resolve()

      expect(session.state.uiRequests).toHaveLength(1)
      expect(session.state.uiRequests[0].kind).toBe('ask')
      expect(calls.some((call) => call.type === 'extension_ui_response')).toBe(false)
    }
  })

  it('会话未显式设档时回落全局默认：默认 full 也自动应答', async () => {
    setActivePinia(createPinia())
    useOmpSettingsStore().chatMode = 'full'
    const session = new OmpSession('tab-global-full')
    const calls = feed(session)

    dispatch(session, askFrame())
    await Promise.resolve()

    expect(session.state.uiRequests).toHaveLength(0)
    expect(calls.some((call) => call.type === 'extension_ui_response')).toBe(true)
  })

  it('只拦 ask：扩展自发的 select 帧在 full 档下仍要人工确认', async () => {
    setActivePinia(createPinia())
    const session = new OmpSession('tab-full-select')
    session.chatMode = 'full'
    const calls = feed(session)

    dispatch(session, {
      type: 'extension_ui_request',
      id: 'ui-select-1',
      method: 'select',
      title: 'OMP',
      message: 'Allow tool: bash',
      options: [{ label: 'Approve' }, { label: 'Deny' }],
    })
    await Promise.resolve()

    expect(session.state.uiRequests).toHaveLength(1)
    expect(calls.some((call) => call.type === 'extension_ui_response')).toBe(false)
  })
})
