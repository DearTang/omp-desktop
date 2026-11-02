/**
 * 桌面端远程命令执行器的契约测试（remote-host 一半）。
 *
 * 钉住三件安全相关的事：
 * 1. deny 命令**不会**落到 invokeCommand（连尝试都不许）；
 * 2. view 档拒绝写命令，control 档放行；
 * 3. 事件订阅只对白名单通道建立监听，未知通道直接忽略。
 */
import { describe, expect, it, vi, beforeAll } from 'vitest'

const state = vi.hoisted(() => ({
  handlers: new Map<string, (payload: Record<string, unknown>) => void>(),
  unlistens: [] as Array<() => void>,
  invoked: [] as Array<{ cmd: string; args?: Record<string, unknown> }>,
  subscribed: [] as string[],
}))

vi.mock('@/api/omp/bridge', () => ({
  canInvokeCommands: () => true,
  isTauriRuntime: () => true,
  listenChannel: async (channel: string, handler: (payload: Record<string, unknown>) => void) => {
    state.handlers.set(channel, handler)
    state.subscribed.push(channel)
    const off = () => {
      state.handlers.delete(channel)
    }
    state.unlistens.push(off)
    return off
  },
  invokeCommand: async (cmd: string, args?: Record<string, unknown>) => {
    state.invoked.push({ cmd, args })
    if (cmd === 'remote_cmd_send') return undefined
    return { done: true }
  },
}))

const { startRemoteCmdHost } = await import('@/services/omp/remote-host')

beforeAll(() => {
  startRemoteCmdHost()
})

function request(frame: Record<string, unknown>): void {
  const handler = state.handlers.get('remote://cmd-request')
  if (!handler) throw new Error('未注册远程命令事件')
  handler(frame)
}

async function settle(): Promise<void> {
  // 执行器内部全是 await，没有真实定时器：只清空微任务队列即可落定
  for (let i = 0; i < 4; i += 1) await Promise.resolve()
}

function sentFrames(): Array<Record<string, unknown>> {
  return state.invoked
    .filter((item) => item.cmd === 'remote_cmd_send')
    .map((item) => JSON.parse(String(item.args?.payload ?? '{}')) as Record<string, unknown>)
}

describe('远程命令执行器', () => {
  it('deny 命令不触达 invokeCommand，只回拒绝文案', async () => {
    state.invoked.length = 0
    request({ t: 'cmd_request', reqId: 'r1', cmd: 'read_image_file', args: { path: 'C:/x.png' }, viewOnly: false })
    await settle()

    expect(state.invoked.some((item) => item.cmd === 'read_image_file')).toBe(false)
    const frames = sentFrames()
    expect(frames[0]).toMatchObject({ t: 'cmd_response', reqId: 'r1', ok: false })
    expect(String(frames[0].error)).toContain('read_image_file')
  })

  it('view 档拒绝写命令', async () => {
    state.invoked.length = 0
    request({ t: 'cmd_request', reqId: 'r2', cmd: 'save_omp_config', args: {}, viewOnly: true })
    await settle()

    expect(state.invoked.some((item) => item.cmd === 'save_omp_config')).toBe(false)
    expect(sentFrames()[0]).toMatchObject({ reqId: 'r2', ok: false })
  })

  it('control 档执行并回传结果', async () => {
    state.invoked.length = 0
    request({ t: 'cmd_request', reqId: 'r3', cmd: 'list_sessions', args: { limit: 5 }, viewOnly: true })
    await settle()

    expect(state.invoked).toContainEqual({ cmd: 'list_sessions', args: { limit: 5 } })
    expect(sentFrames()[0]).toMatchObject({ reqId: 'r3', ok: true, result: { done: true } })
  })

  it('事件订阅只监听白名单通道', async () => {
    state.subscribed.length = 0
    request({ t: 'event_subscribe', channels: ['omp-log', 'omp-frame', 'window://visibility'] })
    await settle()

    expect(state.subscribed).toContain('omp-log')
    expect(state.subscribed).not.toContain('omp-frame')
    expect(state.subscribed).not.toContain('window://visibility')
  })

  it('事件推送带原通道与载荷', async () => {
    state.invoked.length = 0
    request({ t: 'event_subscribe', channels: ['remote://status'] })
    await settle()
    const handler = state.handlers.get('remote://status')
    handler?.({ phase: 'active' })
    await settle()

    expect(sentFrames()[0]).toMatchObject({
      t: 'event_push',
      channel: 'remote://status',
      payload: { phase: 'active' },
    })
  })
})
