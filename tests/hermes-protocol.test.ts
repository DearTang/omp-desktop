import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  attach: vi.fn(),
  detach: vi.fn(),
  instances: [] as Array<{
    onEvent: ReturnType<typeof vi.fn>
    onServerRequest: ReturnType<typeof vi.fn>
    onState: ReturnType<typeof vi.fn>
    connect: ReturnType<typeof vi.fn>
    disconnect: ReturnType<typeof vi.fn>
    sessionResume: ReturnType<typeof vi.fn>
    sessionCreate: ReturnType<typeof vi.fn>
    sessionTranscript: ReturnType<typeof vi.fn>
    promptSubmit: ReturnType<typeof vi.fn>
    slashExec: ReturnType<typeof vi.fn>
    modelOptions: ReturnType<typeof vi.fn>
  }>,
}))

vi.mock('@/services/omp/remote-dev', () => ({
  attachHermesGateway: mocks.attach,
  detachHermesGateway: mocks.detach,
}))

vi.mock('@/services/hermes/gateway-client', () => ({
  HermesGatewayClient: class {
    onEvent = vi.fn(() => vi.fn())
    onServerRequest = vi.fn(() => vi.fn())
    onState = vi.fn(() => vi.fn())
    connect = vi.fn(async () => undefined)
    disconnect = vi.fn()
    sessionResume = vi.fn(async () => ({}))
    sessionCreate = vi.fn(async () => ({ sessionId: 's1' }))
    sessionTranscript = vi.fn(async () => ({ rows: [] }))
    promptSubmit = vi.fn(async () => undefined)
    slashExec = vi.fn(async () => undefined)
    modelOptions = vi.fn(async () => ({}))

    constructor() { mocks.instances.push(this) }
  },
}))

import { HermesSession } from '@/services/hermes/session'

function deferred<T>() {
  return Promise.withResolvers<T>()
}

async function started() {
  const session = new HermesSession('tab')
  await session.start({ cwd: 'C:/work' })
  const client = mocks.instances[0]
  const emit = client.onEvent.mock.calls[0][0] as (event: Record<string, unknown>) => void
  return { session, client, emit }
}

beforeEach(() => {
  vi.useRealTimers()
  mocks.attach.mockReset().mockResolvedValue({ tunnelId: 't1', wsUrl: 'ws://127.0.0.1/t1' })
  mocks.detach.mockReset().mockResolvedValue(undefined)
  mocks.instances.length = 0
})

describe('Hermes 会话协议', () => {
  it('按 turn/segment/offset 丢弃重放分片，turn 变更不串号，完成后清理', async () => {
    const { session, emit } = await started()
    emit({ type: 'message.start', payload: { turn_id: 1 } })
    emit({ type: 'message.delta', payload: { text: 'A', turn_id: 1, segment: 0, offset: 0 } })
    emit({ type: 'message.delta', payload: { text: 'A', turn_id: 1, segment: 0, offset: 0 } })
    emit({ type: 'message.delta', payload: { text: 'B', turn_id: 1, segment: 1, offset: 0 } })
    emit({ type: 'message.delta', payload: { text: 'A', turn_id: 1, segment: 0, offset: 0 } })
    expect(session.state.messages.map((message) => message.text)).toEqual(['AB'])

    emit({ type: 'message.complete', payload: { turn_id: 1, text: 'AB' } })
    emit({ type: 'message.delta', payload: { text: 'late', turn_id: 1, segment: 0, offset: 0 } })
    expect(session.state.messages.at(-1)?.text).toBe('AB')

    emit({ type: 'message.start', payload: { turn_id: 2 } })
    emit({ type: 'message.delta', payload: { text: 'C', turn_id: 2, segment: 0, offset: 0 } })
    expect(session.state.messages.at(-1)?.text).toBe('C')
    await session.dispose()
  })

  it('缺少任一数值重放字段时仍追加正文', async () => {
    const { session, emit } = await started()
    emit({ type: 'message.delta', payload: { text: 'A', turn_id: 1, offset: 0 } })
    emit({ type: 'message.delta', payload: { text: 'A', turn_id: 1, offset: 0 } })
    expect(session.state.messages.at(-1)?.text).toBe('AA')
    await session.dispose()
  })

  it('斜杠消息走 slash.exec，普通消息仍走 prompt.submit', async () => {
    const { session, client } = await started()
    await session.prompt('/model new-model')
    expect(client.slashExec).toHaveBeenCalledWith('s1', '/model new-model')
    expect(client.promptSubmit).not.toHaveBeenCalled()
    await session.prompt('普通消息')
    expect(client.promptSubmit).toHaveBeenCalledWith('s1', '普通消息')
    await session.dispose()
  })

  it('turn 变更不串号，完成后清理旧分片', async () => {
    const { session, emit } = await started()
    emit({ type: 'message.start', payload: { turn_id: 1 } })
    emit({ type: 'message.delta', payload: { text: 'A', turn_id: 1, segment: 0, offset: 0 } })
    emit({ type: 'message.start', payload: { turn_id: 2 } })
    emit({ type: 'message.delta', payload: { text: 'B', turn_id: 2, segment: 0, offset: 0 } })
    emit({ type: 'message.complete', payload: { turn_id: 2, text: 'B' } })
    expect(session.state.messages.at(-1)?.text).toBe('B')
    await session.dispose()
  })

  it('外部 pending 触发的历史刷新不吞掉等待 ready 期间的本地消息', async () => {
    const { session, client, emit } = await started()
    const transcript = deferred<{ rows: Array<Record<string, unknown>> }>()
    client.sessionTranscript.mockReturnValueOnce(transcript.promise)

    session.state.status.awaitingResponse = false
    emit({ type: 'session.info', payload: { pending: [{ prompt_id: 'p1' }] } })
    emit({ type: 'message.complete', payload: {} })
    const ready = deferred<void>()
    const wait = vi.spyOn(session, 'waitForInputReady').mockReturnValueOnce(ready.promise)
    const prompt = session.prompt('本地消息')
    wait.mockRestore()
    transcript.resolve({ rows: [{ id: 1, role: 'user', text: 'QQ 消息' }] })
    await Promise.resolve()
    ready.resolve()
    await prompt

    expect(session.state.messages.some((message) => message.role === 'user' && message.text === '本地消息')).toBe(true)
    await session.dispose()
  })

  it('历史 text 为空时从 content 恢复正文', async () => {
    const { session, client } = await started()
    client.sessionTranscript.mockResolvedValueOnce({
      rows: [{ id: 1, role: 'assistant', text: '', content: [{ type: 'text', text: 'content fallback' }] }],
    })
    await session.loadHistory()
    expect(session.state.messages.at(-1)?.text).toBe('content fallback')
    await session.dispose()
  })

  it('历史分页超过预算时失败，不无限拉取', async () => {
    const { session, client } = await started()
    client.sessionTranscript.mockImplementation(async (_sessionId: string, cursor?: string) => ({
      rows: [],
      next_cursor: cursor ? `cursor-${Number(cursor.slice(7)) + 1}` : 'cursor-1',
    }))
    await expect(session.loadHistory()).rejects.toThrow('Hermes 历史记录超过分页预算')
    await session.dispose()
  })

  it('恢复 pending secret / vault 提示时保留秘密输入形态', async () => {
    const { session, client } = await started()
    client.sessionResume.mockResolvedValueOnce({
      prompts: [
        { prompt_id: 'p1', kind: 'secret', prompt: 'Enter token', execution_generation: 1 },
        { prompt_id: 'p2', kind: 'vault.code', prompt: 'Enter vault code', execution_generation: 1 },
      ],
    })
    await session.refreshState()
    expect(session.state.uiRequests.map((request) => [request.kind, request.secret])).toEqual([
      ['input', true],
      ['input', true],
    ])
    await session.dispose()
  })

  it('断线立即拒绝在途 RPC 并撤掉全部监听与隧道', async () => {
    const { session, client } = await started()
    const pending = deferred<unknown>()
    client.sessionResume.mockReturnValueOnce(pending.promise)
    const request = session.refreshState()
    const stateListener = client.onState.mock.calls[0][0] as (state: string) => void
    client.disconnect.mockImplementationOnce(() => pending.reject(new Error('Hermes gateway 连接已断开')))
    stateListener('closed')
    await expect(request).rejects.toThrow('Hermes gateway 连接已断开')
    expect(client.disconnect).toHaveBeenCalledOnce()
    expect(mocks.detach).toHaveBeenCalledWith('t1')
    expect(session.isDisposed).toBe(true)
  })
})
