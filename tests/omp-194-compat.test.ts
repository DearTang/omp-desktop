import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { OMP_CLEAR_CONTEXT_MIN_VERSION, OMP_RECOMMENDED_VERSION } from '@/config/ompInstall'
import { compareVersions } from '@/services/omp/omp-version'
import { OMP_WIRE_APIS } from '@/stores/modules/omp-settings'
import { OmpSession } from '@/services/omp/rpc-client'
import { applyFrame, createTranscriptState, mergeHistoryPage } from '@/services/omp/transcript'
import MessageRow from '@/views/workbench/components/MessageRow.vue'
import { mount } from '@vue/test-utils'
import { i18n } from '@/languages'

function assistant(content: unknown[], extra: Record<string, unknown> = {}) {
  return { role: 'assistant', content, timestamp: 1_700_000_000_000, ...extra }
}

describe('omp 19.4 桌面适配', () => {
  it('建议版本在远端 JSON、前端兜底与 Rust 内嵌载体中一致', () => {
    const root = process.cwd()
    const remote = JSON.parse(readFileSync(resolve(root, 'omp-recommended.json'), 'utf8')) as {
      recommendedOmpVersion: string
    }
    expect(compareVersions(OMP_RECOMMENDED_VERSION, '19.4.1')).toBeGreaterThanOrEqual(0)
    expect(remote.recommendedOmpVersion).toBe(OMP_RECOMMENDED_VERSION)
    const rust = readFileSync(resolve(root, 'src-tauri/src/remote_host.rs'), 'utf8')
    expect(rust).toContain('include_str!("../../omp-recommended.json")')
  })

  it('实时与历史思考块保留引擎提供的 duration', () => {
    const state = createTranscriptState()
    applyFrame(state, {
      type: 'message_end',
      message: assistant([{ type: 'thinking', thinking: '先想', duration: 1234 }], { id: 'a1' }),
    })
    expect(state.messages[0].thinkingDurationMs).toBe(1234)

    const history = createTranscriptState()
    mergeHistoryPage(history, [assistant([{ type: 'thinking', thinking: '恢复', duration: 2345 }], { id: 'a2' })])
    expect(history.messages[0].thinkingDurationMs).toBe(2345)
  })

  it('回复中断标记进入消息视图，旧消息缺省为未标记', () => {
    const state = createTranscriptState()
    applyFrame(state, {
      type: 'message_end',
      message: assistant([{ type: 'text', text: '没写完' }], { id: 'a1', interrupted: true }),
    })
    applyFrame(state, {
      type: 'message_end',
      message: assistant([{ type: 'text', text: '完整' }], { id: 'a2' }),
    })
    expect(state.messages.map((message) => message.interrupted)).toEqual([true, false])

    const aborted = createTranscriptState()
    mergeHistoryPage(aborted, [assistant([{ type: 'text', text: '旧版中断' }], { id: 'a3', stopReason: 'aborted' })])
    expect(aborted.messages[0].interrupted).toBe(true)
  })

  it('消息行展示思考耗时与中断状态', () => {
    const wrapper = mount(MessageRow, {
      props: {
        message: {
          id: 'a1', role: 'assistant', text: '未完成', thinking: '思考', thinkingDurationMs: 1234,
          interrupted: true, tools: [], streaming: false,
        },
        summary: null, busy: false, pendingPlanId: null,
      },
      global: { plugins: [i18n] },
    })
    expect(wrapper.text()).toContain('1秒')
    expect(wrapper.text()).toContain('已中断')
  })

  it('clearContext 等待输入就绪并发送无参命令', async () => {
    const session = new OmpSession('tab-clear')
    const send = vi.fn().mockResolvedValue({ droppedCount: 2 })
    const ready = vi.fn().mockResolvedValue(undefined)
    ;(session as unknown as { send: unknown }).send = send
    ;(session as unknown as { waitForInputReady: unknown }).waitForInputReady = ready
    await expect(session.clearContext()).resolves.toBe(2)
    expect(ready).toHaveBeenCalledOnce()
    expect(send).toHaveBeenCalledWith('clear_context')
  })

  it('logout 返回撤销失败原因，旧版无该字段时为空', async () => {
    const session = new OmpSession('tab-logout-194')
    const send = vi.fn().mockResolvedValue({ remainingSource: '', signOutError: 'revocation denied' })
    ;(session as unknown as { send: unknown }).send = send
    await expect(session.logoutProvider('anthropic', 1)).resolves.toEqual({
      remainingSource: '', signOutError: 'revocation denied',
    })
    send.mockResolvedValue({})
    await expect(session.logoutProvider('anthropic', 1)).resolves.toEqual({ remainingSource: '', signOutError: '' })
  })

  it('清空能力门槛独立于建议版本，19.4.1 可用而 19.4.0 不可用', () => {
    expect(compareVersions('19.4.1', OMP_CLEAR_CONTEXT_MIN_VERSION)).toBeGreaterThanOrEqual(0)
    expect(compareVersions('19.4.0', OMP_CLEAR_CONTEXT_MIN_VERSION)).toBeLessThan(0)
  })

  it('模型线协议不再提供已下线的 google-gemini-cli', () => {
    expect(OMP_WIRE_APIS).not.toContain('google-gemini-cli')
    expect(OMP_WIRE_APIS).toContain('google-generative-ai')
  })
})
