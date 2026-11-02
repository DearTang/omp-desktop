/**
 * 远程命令桥的契约测试（手机端一半）。
 *
 * 钉住三件容易静默坏掉的事：
 * 1. `cmd_request` 的 reqId 配对：应答必须 resolve 对应 Promise，超时后
 *    再来的应答不能复活它；
 * 2. 失败应答走 reject，错误文案原样透传（远程端要能给用户看原因）；
 * 3. 会话 data 帧反向适配成桌面事件形状（`{tabId, frame}` /
 *    `{tabId, code}`）——形状错了桌面组件不报错，只是永远不更新。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  REMOTE_CMD_TAB,
  bindCmdTransport,
  failAllPendingCmd,
  feedSessionFrameEvent,
  handshakeWithDesktop,
  ingestCmdFrame,
  installRemoteCmdBridge,
  resetHandshakeForTest,
} from '@/mobile/cmd-bridge'
import type { RemoteTransport } from '@/mobile/transport'
import { listenChannel, invokeCommand } from '@/api/omp/bridge'

function fakeTransport() {
  const sent: Array<{ tab: string; payload: string }> = []
  const transport = {
    sendToTab: (tab: string, payload: string) => {
      sent.push({ tab, payload })
    },
  } as unknown as RemoteTransport
  return { transport, sent }
}

afterEach(() => {
  failAllPendingCmd('测试结束')
  vi.restoreAllMocks()
  vi.useRealTimers()
  // desktopHello 是模块级缓存：不重置的话，前一个测试的握手结果会让
  // 后一个测试的 handshakeWithDesktop 直接返回缓存值（连帧都不发）
  resetHandshakeForTest()
})

describe('命令代理帧', () => {
  it('保留 tab 与 Rust 侧同值', () => {
    expect(REMOTE_CMD_TAB).toBe('__cmd__')
  })

  it('cmd_request 成对送达：reqId 配对后 resolve 结果', async () => {
    const { transport, sent } = fakeTransport()
    bindCmdTransport(transport)
    installRemoteCmdBridge(() => undefined)

    const pending = invokeCommand<{ ok: boolean }>('list_sessions', { limit: 1 })
    // 帧已发出，且落在保留 tab 上
    expect(sent.length).toBe(1)
    expect(sent[0].tab).toBe(REMOTE_CMD_TAB)
    const frame = JSON.parse(sent[0].payload) as { t: string; reqId: string; cmd: string }
    expect(frame.t).toBe('cmd_request')
    expect(frame.cmd).toBe('list_sessions')

    ingestCmdFrame(JSON.stringify({ t: 'cmd_response', reqId: frame.reqId, ok: true, result: { ok: true } }))
    await expect(pending).resolves.toEqual({ ok: true })
  })

  it('失败应答 reject，错误文案原样透传', async () => {
    const { transport, sent } = fakeTransport()
    bindCmdTransport(transport)
    installRemoteCmdBridge(() => undefined)

    const pending = invokeCommand('agent_start', { tabId: 't1' })
    const frame = JSON.parse(sent[0].payload) as { reqId: string }
    ingestCmdFrame(
      JSON.stringify({ t: 'cmd_response', reqId: frame.reqId, ok: false, error: '需要可控制权限' }),
    )
    await expect(pending).rejects.toThrow('需要可控制权限')
  })

  it('断线清空在途请求：按失败收尾而不是挂到超时', async () => {
    const { transport } = fakeTransport()
    bindCmdTransport(transport)
    installRemoteCmdBridge(() => undefined)

    const pending = invokeCommand('list_sessions')
    failAllPendingCmd('与桌面端的连接已断开')
    await expect(pending).rejects.toThrow('与桌面端的连接已断开')
  })

  it('浏览器替身优先：替身能处理的命令不发远程', async () => {
    const { transport, sent } = fakeTransport()
    bindCmdTransport(transport)
    installRemoteCmdBridge((cmd) => (cmd === 'open_url' ? Promise.resolve('local') : undefined))

    await expect(invokeCommand('open_url', { url: 'https://example.com' })).resolves.toBe('local')
    expect(sent.length).toBe(0)
  })
})

describe('会话帧反向适配', () => {
  it('omp-frame 重组成桌面事件形状 {tabId, frame}', async () => {
    const seen: Array<Record<string, unknown>> = []
    installRemoteCmdBridge(() => undefined)
    const off = await listenChannel('omp-frame', (payload) => seen.push(payload))

    feedSessionFrameEvent('tab-1', '{"type":"message_update"}')
    expect(seen).toEqual([{ tabId: 'tab-1', frame: '{"type":"message_update"}' }])
    off()
  })

  it('omp_exit 合成帧重组为 {tabId, code}', async () => {
    const seen: Array<Record<string, unknown>> = []
    installRemoteCmdBridge(() => undefined)
    const off = await listenChannel('omp-exit', (payload) => seen.push(payload))

    feedSessionFrameEvent('tab-2', '{"type":"omp_exit","tabId":"tab-2","code":137}')
    expect(seen).toEqual([{ tabId: 'tab-2', code: 137 }])
    off()
  })

  it('普通会话帧不会伪造成退出事件', async () => {
    const seen: Array<Record<string, unknown>> = []
    installRemoteCmdBridge(() => undefined)
    const off = await listenChannel('omp-exit', (payload) => seen.push(payload))

    feedSessionFrameEvent('tab-3', '{"type":"message_complete"}')
    expect(seen).toEqual([])
    off()
  })
})

describe('桌面端版本握手', () => {
  it('握手成功：返回桌面端版本与能力集，并发出握手帧', async () => {
    const { transport, sent } = fakeTransport()
    bindCmdTransport(transport)
    installRemoteCmdBridge(() => undefined)

    const pending = handshakeWithDesktop()
    const frame = JSON.parse(sent[0].payload) as { t: string; client: string; version: string }
    expect(frame.t).toBe('cmd_handshake')
    expect(frame.client).toBe('web')
    expect(frame.version).toBeTruthy()
    expect(sent[0].tab).toBe(REMOTE_CMD_TAB)

    ingestCmdFrame(
      JSON.stringify({
        t: 'cmd_hello',
        hello: { version: '1.76.0', capabilities: ['cmd-proxy', 'settings-panel'] },
      }),
    )
    const hello = await pending
    expect(hello?.version).toBe('1.76.0')
    expect(hello?.capabilities).toContain('cmd-proxy')
  })

  it('握手超时返回 null（旧桌面端不认识握手帧）', async () => {
    vi.useFakeTimers()
    try {
      const { transport, sent } = fakeTransport()
      bindCmdTransport(transport)
      installRemoteCmdBridge(() => undefined)

      const pending = handshakeWithDesktop()
      expect(sent.length).toBe(1)
      // 桌面端没有任何应答（旧版本把 __cmd__ 当未知 tab 丢弃）
      vi.advanceTimersByTime(9_000)
      await expect(pending).resolves.toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it('并发握手共享同一次请求', async () => {
    const { transport, sent } = fakeTransport()
    bindCmdTransport(transport)
    installRemoteCmdBridge(() => undefined)

    const a = handshakeWithDesktop()
    const b = handshakeWithDesktop()
    expect(sent.length).toBe(1)

    const frame = JSON.parse(sent[0].payload) as Record<string, unknown>
    void frame
    // 通过 reqId 无法关联握手（它无 reqId），这里只验证两个等待者都被唤醒
    ingestCmdFrame(JSON.stringify({ t: 'cmd_hello', hello: { version: '1.76.0', capabilities: [] } }))
    await expect(a).resolves.toMatchObject({ version: '1.76.0' })
    await expect(b).resolves.toMatchObject({ version: '1.76.0' })
    expect(sent.length).toBe(1)
  })

  it('已握手过的不再重发', async () => {
    const { transport, sent } = fakeTransport()
    bindCmdTransport(transport)
    installRemoteCmdBridge(() => undefined)

    ingestCmdFrame(JSON.stringify({ t: 'cmd_hello', hello: { version: '1.76.0', capabilities: [] } }))
    const hello = await handshakeWithDesktop()
    expect(hello?.version).toBe('1.76.0')
    expect(sent.length).toBe(0)
  })
})
