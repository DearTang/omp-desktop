/**
 * RPC send 竞态：响应帧可能先于 sendAgentInput 的 IPC 返回到达并 reject 请求
 * promise，此刻 promise 还没 return 给调用方——没有 rejection handler 会被浏览器
 * 判成未处理拒绝（2026-12-18 日志：RPC 响应失败 session_busy 同毫秒出现
 * 「未处理的 Promise 拒绝：Error: Cannot page messages while the session is changing」）。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as logger from '@/services/logger'
import * as commands from '@/api/omp/commands'
import { OmpSession } from '@/services/omp/rpc-client'
import type { RawFrame } from '@/api/omp/types'

class TestSession extends OmpSession {
  feed(value: RawFrame): void {
    this.onFrame(value)
  }

  request(type: string, payload: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    return this.send(type, payload)
  }

  ready(): void {
    this.started = true
    this.markReady()
  }
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('RPC send 竞态', () => {
  it('响应先于 sendAgentInput 返回到达时不触发未处理拒绝，调用方仍收到错误', async () => {
    vi.spyOn(logger, 'logError').mockImplementation(() => undefined)
    vi.spyOn(logger, 'logWarn').mockImplementation(() => undefined)
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason)
    }
    process.on('unhandledRejection', onUnhandled)
    try {
      const session = new TestSession('tab-race')
      session.ready()
      vi.spyOn(commands, 'sendAgentInput').mockImplementation(async (_tab: string, line: string) => {
        const request = JSON.parse(line) as { id: string }
        // 响应先于 IPC 写入返回到达（session_busy 是 omp 立即返回的错误帧）
        session.feed({
          type: 'response',
          id: request.id,
          ok: false,
          error: 'Cannot page messages while the session is changing',
          code: 'session_busy',
        })
      })
      await expect(session.request('get_messages_page')).rejects.toThrow(
        'Cannot page messages while the session is changing',
      )
      await new Promise((resolve) => setImmediate(resolve))
      expect(unhandled).toEqual([])
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
  })
})
