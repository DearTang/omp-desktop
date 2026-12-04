import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import { invokeMock, subscribeMock } from '@/api/omp/mock'

interface MockFrame {
  tabId: string
  frame: {
    type?: string
    id?: string
    payload?: { state?: Record<string, unknown>; models?: Array<Record<string, unknown>> }
  }
}

const pending = new Map<string, MockFrame>()
const waiting = new Map<string, (frame: MockFrame) => void>()
const unsubscribe = subscribeMock('omp-frame', (event) => {
  const raw = event as unknown as { tabId: string; frame: string }
  const frame = { tabId: raw.tabId, frame: JSON.parse(raw.frame) as MockFrame['frame'] }
  const id = String(frame.frame.id ?? '')
  if (frame.frame.type === 'response' && id) {
    pending.set(id, frame)
    waiting.get(id)?.(frame)
    waiting.delete(id)
  }
})

async function request(tabId: string, type: string, payload: Record<string, unknown> = {}): Promise<MockFrame['frame']> {
  const id = `test-${type}-${tabId}`
  const response = new Promise<MockFrame['frame']>((resolve) => {
    const existing = pending.get(id)
    if (existing) {
      pending.delete(id)
      resolve(existing.frame)
    } else {
      waiting.set(id, (frame) => {
        pending.delete(id)
        resolve(frame.frame)
      })
    }
  })
  await invokeMock('agent_send', { tabId, line: JSON.stringify({ type, id, ...payload }) })
  return response
}

afterEach(() => {
  pending.clear()
  waiting.clear()
  vi.useRealTimers()
})

afterAll(() => unsubscribe())

describe('远端预览会话数据', () => {
  it('只给远端会话返回服务器模型与思考档位', async () => {
    vi.useFakeTimers()
    const tabId = 'remote-mock-session'
    await invokeMock('agent_start', { tabId, remoteHostId: 'preview-server' })
    await vi.advanceTimersByTimeAsync(200)
    const statePromise = request(tabId, 'get_state')
    const modelsPromise = request(tabId, 'get_available_models')
    await vi.advanceTimersByTimeAsync(30)
    const state = await statePromise
    const models = await modelsPromise

    expect(state.payload?.state).toMatchObject({
      model: 'remote-openai/qwen3-coder',
      thinkingLevel: 'high',
      thinkingLevels: ['low', 'high'],
    })
    expect(models.payload?.models?.map((model) => model.name)).toEqual(['Qwen3 Coder', 'Remote Reasoner'])
  })

  it('远端开关只更新对应会话，不影响本地状态', async () => {
    vi.useFakeTimers()
    const remoteTabId = 'remote-mock-session-switches'
    const otherRemoteTabId = 'remote-mock-session-other-switches'
    const localTabId = 'local-mock-session-switches'
    await Promise.all([
      invokeMock('agent_start', { tabId: remoteTabId, remoteHostId: 'preview-server' }),
      invokeMock('agent_start', { tabId: otherRemoteTabId, remoteHostId: 'preview-server' }),
      invokeMock('agent_start', { tabId: localTabId }),
    ])

    const localBeforePromise = request(localTabId, 'get_state')
    await vi.advanceTimersByTimeAsync(30)
    const localBefore = await localBeforePromise

    const slowModePromise = request(remoteTabId, 'set_slow_mode', { enabled: true })
    const autoCompactionPromise = request(remoteTabId, 'set_auto_compaction', { enabled: false })
    const remoteStatePromise = request(remoteTabId, 'get_state')
    await vi.advanceTimersByTimeAsync(30)
    await Promise.all([slowModePromise, autoCompactionPromise])
    const remoteState = await remoteStatePromise

    expect(remoteState.payload?.state).toMatchObject({
      slowModeEnabled: true,
      autoCompactionEnabled: false,
    })

    const localAfterPromise = request(localTabId, 'get_state')
    const otherRemoteStatePromise = request(otherRemoteTabId, 'get_state')
    await vi.advanceTimersByTimeAsync(30)
    const localAfter = await localAfterPromise
    const otherRemoteState = await otherRemoteStatePromise

    expect(localAfter.payload?.state).toMatchObject({
      slowModeEnabled: localBefore.payload?.state?.slowModeEnabled,
      autoCompactionEnabled: localBefore.payload?.state?.autoCompactionEnabled,
    })
    expect(otherRemoteState.payload?.state).toMatchObject({
      slowModeEnabled: false,
      autoCompactionEnabled: true,
    })
  })
})
