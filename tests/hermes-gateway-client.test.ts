import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { HermesGatewayClient } from '@/services/hermes/gateway-client'

class FakeSocket {
  static OPEN = 1
  static instances: FakeSocket[] = []
  readyState = 0
  sent: string[] = []
  onopen: (() => void) | null = null
  onerror: (() => void) | null = null
  onclose: (() => void) | null = null
  onmessage: ((message: { data: unknown }) => void) | null = null

  url: string
  protocol: string

  constructor(url: string, protocol: string) {
    this.url = url
    this.protocol = protocol
    FakeSocket.instances.push(this)
  }

  open(): void {
    this.readyState = FakeSocket.OPEN
    this.onopen?.()
  }

  message(value: unknown): void {
    this.onmessage?.({ data: JSON.stringify(value) })
  }

  close(): void {
    this.readyState = 3
    this.onclose?.()
  }

  send(data: string): void {
    this.sent.push(data)
  }
}

beforeEach(() => {
  vi.useFakeTimers()
  FakeSocket.instances = []
  vi.stubGlobal('WebSocket', FakeSocket)
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('HermesGatewayClient 连接清理', () => {
  it('连接中 disconnect 立即拒绝等待者，旧 socket 不再回调', async () => {
    const client = new HermesGatewayClient('ws://test')
    const connecting = client.connect().catch((error: unknown) => error)
    client.disconnect()
    expect(await connecting).toEqual(new Error('Hermes gateway 已断开'))
    const socket = FakeSocket.instances[0]
    expect(socket.onopen).toBeNull()
    expect(socket.onclose).toBeNull()
    expect(socket.onmessage).toBeNull()
  })

  it('gateway.ready 前断线立即结束，不等五秒静默窗口', async () => {
    const client = new HermesGatewayClient('ws://test')
    const connecting = client.connect().catch((error: unknown) => error)
    const socket = FakeSocket.instances[0]
    socket.open()
    socket.close()
    expect(await connecting).toEqual(new Error('Hermes gateway 已断开'))
    expect(client.connected).toBe(false)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('断线拒绝全部在途请求并清空定时器', async () => {
    const client = new HermesGatewayClient('ws://test')
    const connecting = client.connect()
    const socket = FakeSocket.instances[0]
    socket.open()
    socket.message({ method: 'event', params: { type: 'gateway.ready' } })
    await vi.advanceTimersByTimeAsync(0)
    expect(socket.sent.length).toBeGreaterThanOrEqual(1)
    const request = client.sessionList().catch((error: unknown) => error)
    socket.close()
    await expect(connecting).rejects.toThrow('Hermes gateway 已断开')
    expect(await request).toEqual(new Error('Hermes gateway 连接已断开'))
    expect(vi.getTimerCount()).toBe(0)
  })

  it('会话列表分页超过预算时失败，不无限拉取', async () => {
    const client = new HermesGatewayClient('ws://test')
    const connecting = client.connect().catch(() => undefined)
    const socket = FakeSocket.instances[0]
    socket.open()
    socket.message({ method: 'event', params: { type: 'gateway.ready' } })
    await vi.advanceTimersByTimeAsync(0)

    const pending = client.sessionList().catch((error: unknown) => error)
    for (let page = 0; page < 50; page += 1) {
      const frame = JSON.parse(socket.sent.at(-1) ?? '{}') as { id?: string; method?: string }
      expect(frame.method).toBe('session.list')
      socket.message({ id: frame.id, result: { sessions: [], next_cursor: `cursor-${page}` } })
      await vi.advanceTimersByTimeAsync(0)
    }
    expect(await pending).toEqual(new Error('Hermes 会话列表超过分页预算'))
    client.disconnect()
    await connecting
  })

  it('send 抛错时立即回收待完成请求，不留到 30s 超时', async () => {
    const client = new HermesGatewayClient('ws://test')
    const socket = new FakeSocket('ws://test', 'hermes-gateway-v1')
    socket.readyState = FakeSocket.OPEN
    const internals = client as unknown as {
      socket: FakeSocket
      pending: Map<string, unknown>
    }
    internals.socket = socket
    socket.send = () => { throw new Error('socket 已关闭') }

    await expect(client.sessionCreate()).rejects.toThrow('socket 已关闭')
    expect(internals.pending.size).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
  })
})
