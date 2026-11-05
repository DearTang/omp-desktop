/**
 * 引擎侧开关批次单测：/slow 低优先级、引擎自动压缩开关、自动重试退避可取消。
 *
 * 契约来源：真实 omp 18.8.6 bundle 逐串取证（RPC 命令表 + get_state 字段 + 事件帧字段
 * + abortRetry 的终态文案），不是文档推测。三处结论固化在这里，形状一变测试立刻失败，
 * 而不是等界面上表现为「点了没反应」或「明明失败却报成功」。
 */
import { describe, expect, it, vi } from 'vitest'
import { applyFrame, applySnapshot, createTranscriptState } from '@/services/omp/transcript'
// 静态导入：动态 import 会把模块加载耗时算进用例预算，本仓 rpc-client 首次加载
// 远超 15s 的 testTimeout，表现为「第一条用例超时、后面全过」的假失败
import { OmpSession } from '@/services/omp/rpc-client'
import type { RawFrame } from '@/api/omp/types'

function frame(type: string, payload: Record<string, unknown> = {}): RawFrame {
  return { type, ...payload }
}

/** 取最后一条系统行文本（pushSystem 追加的是 role='system' 的消息） */
function lastSystemText(state: ReturnType<typeof createTranscriptState>): string {
  const messages = state.messages.filter((m) => m.role === 'system')
  return messages[messages.length - 1]?.text ?? ''
}

describe('slow mode 状态归并（get_state.slowMode*）', () => {
  it('三个字段都从快照归并：支持位、开关位、生效范围', () => {
    const state = createTranscriptState()
    applySnapshot(state, { slowModeSupported: true, slowModeEnabled: true, slowModeScope: 'global' })
    expect(state.status.slowModeSupported).toBe(true)
    expect(state.status.slowModeEnabled).toBe(true)
    expect(state.status.slowModeScope).toBe('global')
  })

  it('session 范围也能归并（flex 家族按会话切换）', () => {
    const state = createTranscriptState()
    applySnapshot(state, { slowModeSupported: true, slowModeScope: 'session' })
    expect(state.status.slowModeScope).toBe('session')
  })

  it('字段缺省时清空（键缺失 = 当前模型不支持，不能把旧值留着）', () => {
    const state = createTranscriptState()
    applySnapshot(state, { slowModeSupported: true, slowModeEnabled: true, slowModeScope: 'global' })
    // 实测：非 anthropic / 无 flex 层时 omp 不下发这三个键（getSlowModeScope 返回 undefined
    // 被 JSON.stringify 丢掉）。留着旧值会让开关挂在不支持的模型上。
    applySnapshot(state, { isStreaming: true })
    expect(state.status.slowModeSupported).toBe(false)
    expect(state.status.slowModeEnabled).toBe(false)
    expect(state.status.slowModeScope).toBe('')
  })

  it('默认值：未上报时按「不支持 / 未开启 / 范围未知」', () => {
    const state = createTranscriptState()
    expect(state.status.slowModeSupported).toBe(false)
    expect(state.status.slowModeEnabled).toBe(false)
    expect(state.status.slowModeScope).toBe('')
  })

  it('支持位与开关位可以互相独立（支持但当前关闭）', () => {
    const state = createTranscriptState()
    applySnapshot(state, { slowModeSupported: true, slowModeEnabled: false })
    expect(state.status.slowModeSupported).toBe(true)
    expect(state.status.slowModeEnabled).toBe(false)
  })
})

describe('引擎自动压缩开关（get_state.autoCompactionEnabled）', () => {
  it('快照带该字段时归并', () => {
    const state = createTranscriptState()
    applySnapshot(state, { autoCompactionEnabled: false })
    expect(state.status.autoCompactionEnabled).toBe(false)
  })

  it('字段缺省时保持现值（旧版 omp 不上报）', () => {
    const state = createTranscriptState()
    applySnapshot(state, { autoCompactionEnabled: false })
    applySnapshot(state, { isStreaming: false })
    expect(state.status.autoCompactionEnabled).toBe(false)
  })

  it('默认开启（对齐 omp compaction.enabled 的 default: true）', () => {
    expect(createTranscriptState().status.autoCompactionEnabled).toBe(true)
  })

  it('非布尔值被忽略（不把字符串当开关）', () => {
    const state = createTranscriptState()
    applySnapshot(state, { autoCompactionEnabled: 'no' })
    expect(state.status.autoCompactionEnabled).toBe(true)
  })
})

describe('auto_compaction_end 的终态区分（修「失败也报完成」）', () => {
  it('正常结束报完成', () => {
    const state = createTranscriptState()
    applyFrame(state, frame('auto_compaction_end', { action: 'compact', aborted: false, skipped: false }))
    expect(lastSystemText(state)).toContain('压缩完成')
  })

  it('带 errorMessage 报失败并附原因（不再谎报完成）', () => {
    const state = createTranscriptState()
    applyFrame(
      state,
      frame('auto_compaction_end', { action: 'compact', aborted: false, errorMessage: 'provider returned 500' }),
    )
    const text = lastSystemText(state)
    expect(text).toContain('失败')
    expect(text).toContain('provider returned 500')
    expect(text).not.toContain('压缩完成')
  })

  it('aborted 时给中断回执（start 已推过进行中提示，不留悬空行）', () => {
    const state = createTranscriptState()
    applyFrame(state, frame('auto_compaction_start', { reason: 'threshold', action: 'compact' }))
    applyFrame(state, frame('auto_compaction_end', { action: 'compact', aborted: true }))
    expect(lastSystemText(state)).toContain('中断')
  })

  it('skipped 时说明无需压缩（不报「完成」，也不留悬空行）', () => {
    const state = createTranscriptState()
    applyFrame(state, frame('auto_compaction_start', { reason: 'threshold', action: 'compact' }))
    applyFrame(state, frame('auto_compaction_end', { action: 'compact', aborted: false, skipped: true }))
    const text = lastSystemText(state)
    expect(text).toContain('无需压缩')
    expect(text).not.toContain('压缩完成')
  })

  /**
   * 实测形态（omp 18.14.0，RPC compact 打真实引擎取证）：
   * `{skipped:true, errorMessage:"Nothing to compact (session too small)"}`。
   *
   * skipped 时 errorMessage 说的是**为什么跳过**，不是失败原因——先判 errorMessage
   * 会把「无需压缩」误报成「压缩失败」（引擎自己那次 compact 的 RPC 响应也是
   * success:false + 同一条文案，两处对不上更让人以为压失败了）。
   */
  it('skipped 与 errorMessage 同时在场时仍报「无需压缩」，并附上跳过原因', () => {
    const state = createTranscriptState()
    applyFrame(state, frame('auto_compaction_start', { reason: 'threshold', action: 'compact' }))
    applyFrame(
      state,
      frame('auto_compaction_end', { action: 'compact', aborted: false, skipped: true, errorMessage: 'Nothing to compact (session too small)' }),
    )
    const text = lastSystemText(state)
    expect(text).toContain('无需压缩')
    expect(text).toContain('Nothing to compact')
    expect(text).not.toContain('失败')
    expect(text).not.toContain('压缩完成')
  })

  it('起始帧报「正在压缩」', () => {
    const state = createTranscriptState()
    applyFrame(state, frame('auto_compaction_start', { reason: 'threshold', action: 'compact' }))
    expect(lastSystemText(state)).toContain('自动压缩')
  })
})

describe('自动重试退避：状态标记与终态文案', () => {
  it('auto_retry_start 置 retrying 标记并带次数与秒数', () => {
    const state = createTranscriptState()
    applyFrame(
      state,
      frame('auto_retry_start', { attempt: 2, maxAttempts: 5, delayMs: 8000, errorMessage: 'rate limited' }),
    )
    expect(state.status.retrying).toBe(true)
    const text = lastSystemText(state)
    expect(text).toContain('8 秒')
    expect(text).toContain('2/5')
  })

  it('delayMs 换算成秒并取整（毫秒直接展示会是一串无意义数字）', () => {
    const state = createTranscriptState()
    applyFrame(state, frame('auto_retry_start', { attempt: 1, maxAttempts: 3, delayMs: 4500 }))
    expect(lastSystemText(state)).toContain('5 秒')
  })

  it('缺 attempt/maxAttempts 时用占位符而不是 undefined', () => {
    const state = createTranscriptState()
    applyFrame(state, frame('auto_retry_start', {}))
    const text = lastSystemText(state)
    expect(text).not.toContain('undefined')
    expect(text).not.toContain('NaN')
  })

  it('auto_retry_end(success=true) 清标记并报「重试成功」', () => {
    const state = createTranscriptState()
    applyFrame(state, frame('auto_retry_start', { attempt: 1, maxAttempts: 3, delayMs: 1000 }))
    applyFrame(state, frame('auto_retry_end', { success: true, attempt: 1 }))
    expect(state.status.retrying).toBe(false)
    expect(lastSystemText(state)).toContain('成功')
  })

  it('auto_retry_end(success=false) 报失败并附最终原因（不再含糊报「结束」）', () => {
    const state = createTranscriptState()
    applyFrame(state, frame('auto_retry_start', { attempt: 1, maxAttempts: 3, delayMs: 1000 }))
    applyFrame(state, frame('auto_retry_end', { success: false, attempt: 3, finalError: 'quota exhausted' }))
    expect(state.status.retrying).toBe(false)
    const text = lastSystemText(state)
    expect(text).toContain('失败')
    expect(text).toContain('quota exhausted')
  })

  it('用户主动取消（finalError = "Retry cancelled"）报中性文案，不算失败', () => {
    const state = createTranscriptState()
    applyFrame(state, frame('auto_retry_start', { attempt: 1, maxAttempts: 3, delayMs: 30000 }))
    applyFrame(state, frame('auto_retry_end', { success: false, attempt: 1, finalError: 'Retry cancelled' }))
    expect(state.status.retrying).toBe(false)
    const text = lastSystemText(state)
    expect(text).toContain('取消')
    expect(text).not.toContain('失败')
  })

  it('success 缺失（undefined）报中性「结束」，不声明成败', () => {
    const state = createTranscriptState()
    applyFrame(state, frame('auto_retry_start', { attempt: 1, maxAttempts: 3, delayMs: 1000 }))
    // 修复轮引入的回归：缺失值曾落进「成功」分支——异常路径省略 success 时失败被正面误报
    applyFrame(state, frame('auto_retry_end', { attempt: 1 }))
    expect(state.status.retrying).toBe(false)
    const text = lastSystemText(state)
    expect(text).toContain('结束')
    expect(text).not.toContain('成功')
    expect(text).not.toContain('失败')
  })

  it('取消判定按前缀锚定：omp 自家文案加后缀仍是取消，上游拼接报错仍是失败', () => {
    // omp 未来若给终态文案加后缀（句点等），不应误报成失败
    const state = createTranscriptState()
    applyFrame(state, frame('auto_retry_start', { attempt: 1, maxAttempts: 3, delayMs: 1000 }))
    applyFrame(state, frame('auto_retry_end', { success: false, attempt: 1, finalError: 'Retry cancelled.' }))
    expect(lastSystemText(state)).toContain('取消')

    // 上游报错"以 Retry cancelled 之外的方式"含 canceled 字样的拼接报文不误判
    const state2 = createTranscriptState()
    applyFrame(state2, frame('auto_retry_start', { attempt: 1, maxAttempts: 3, delayMs: 1000 }))
    applyFrame(
      state2,
      frame('auto_retry_end', {
        success: false,
        attempt: 1,
        finalError: 'Retry continuation failed locally: upstream: context canceled. Original error: x',
      }),
    )
    const text = lastSystemText(state2)
    expect(text).toContain('失败')
    expect(text).not.toContain('取消')
  })

  it('success=false 且无 finalError 时也有兜底文案（不留空、不显示 undefined）', () => {
    const state = createTranscriptState()
    applyFrame(state, frame('auto_retry_start', { attempt: 1, maxAttempts: 3, delayMs: 1000 }))
    applyFrame(state, frame('auto_retry_end', { success: false, attempt: 1 }))
    const text = lastSystemText(state)
    expect(text.length).toBeGreaterThan(0)
    expect(text).not.toContain('undefined')
  })

  it('亚秒退避不再显示「0 秒」（首次退避 375~500ms 被 round 成 0 的回归）', () => {
    const state = createTranscriptState()
    applyFrame(state, frame('auto_retry_start', { attempt: 1, maxAttempts: 10, delayMs: 400 }))
    const text = lastSystemText(state)
    expect(text).toContain('1 秒')
    expect(text).not.toContain('0 秒')
  })

  it('auto_retry_start 写入退避到期时刻，auto_retry_end / agent_start 都会清掉', () => {
    const state = createTranscriptState()
    const before = Date.now()
    applyFrame(state, frame('auto_retry_start', { attempt: 1, maxAttempts: 3, delayMs: 8000 }))
    // 到期时刻 = 当前 + 退避时长（界面据此渲染实时倒计时）
    expect(state.status.retryDeadline).toBeGreaterThanOrEqual(before + 8000)
    applyFrame(state, frame('auto_retry_end', { success: true, attempt: 1 }))
    expect(state.status.retryDeadline).toBe(0)

    // 退避被新回合顶掉（auto_retry_end 永不到达）时，agent_start 兜底清掉
    applyFrame(state, frame('auto_retry_start', { attempt: 2, maxAttempts: 3, delayMs: 1000 }))
    expect(state.status.retryDeadline).toBeGreaterThan(0)
    applyFrame(state, frame('agent_start', { reason: 'automatic-retry' }))
    expect(state.status.retryDeadline).toBe(0)
  })

  it('默认不处于重试态', () => {
    expect(createTranscriptState().status.retrying).toBe(false)
  })

  /**
   * 重试 saga 的三元组：退避结束后界面还要靠它显示「正在重试（第 a/b 次），
   * 已等待 N 秒」。此前 agent_start 把 retrying/retryDeadline 一并清掉，
   * 于是「说好 1 秒后重试」之后整个等待期界面空白（用户报障）。
   */
  it('auto_retry_start 记录 saga 三元组，agent_start 只清退避不清 saga', () => {
    const state = createTranscriptState()
    applyFrame(state, frame('auto_retry_start', { attempt: 2, maxAttempts: 10, delayMs: 1000 }))
    expect(state.status.retryAttempt).toBe(2)
    expect(state.status.retryMaxAttempts).toBe(10)
    expect(state.status.retryStartedAt).toBeGreaterThan(0)
    expect(state.status.retryProduced).toBe(false)

    // 退避到点 → 重试回合开跑：退避窗口收掉，saga 仍在
    applyFrame(state, frame('agent_start', { reason: 'automatic-retry' }))
    expect(state.status.retrying).toBe(false)
    expect(state.status.retryDeadline).toBe(0)
    expect(state.status.retryStartedAt).toBeGreaterThan(0)

    // 同一 saga 的下一轮退避不重置起始时刻（否则「已等待 N 秒」每轮归零）
    const startedAt = state.status.retryStartedAt
    applyFrame(state, frame('auto_retry_start', { attempt: 3, maxAttempts: 10, delayMs: 1000 }))
    expect(state.status.retryStartedAt).toBe(startedAt)
    expect(state.status.retryAttempt).toBe(3)
  })

  it('auto_retry_end 与终结 agent_end 都收掉整套 saga', () => {
    const state = createTranscriptState()
    applyFrame(state, frame('auto_retry_start', { attempt: 1, maxAttempts: 3, delayMs: 1000 }))
    applyFrame(state, frame('auto_retry_end', { success: true, attempt: 1 }))
    expect(state.status.retryStartedAt).toBe(0)
    expect(state.status.retryMaxAttempts).toBe(0)

    // 不发 auto_retry_end 的终止路径：终结 agent_end 兜底，避免旧起点污染下一次失败
    applyFrame(state, frame('auto_retry_start', { attempt: 1, maxAttempts: 3, delayMs: 1000 }))
    applyFrame(state, frame('agent_start', { reason: 'automatic-retry' }))
    applyFrame(state, frame('agent_end', { isTerminal: true }))
    expect(state.status.retryStartedAt).toBe(0)
  })

  it('重试回合吐出可见内容时置 retryProduced', () => {
    const state = createTranscriptState()
    applyFrame(state, frame('auto_retry_start', { attempt: 1, maxAttempts: 3, delayMs: 500 }))
    applyFrame(state, frame('agent_start', { reason: 'automatic-retry' }))
    expect(state.status.retryProduced).toBe(false)
    applyFrame(state, frame('message_start', { message: { id: 'm1', role: 'assistant' } }))
    applyFrame(state, frame('message_update', { message: { id: 'm1', role: 'assistant' }, data: { type: 'text_delta', delta: '重试成功' } }))
    expect(state.status.retryProduced).toBe(true)
  })
})

describe('纯图片终态清掉流式残留（二次审计 L3）', () => {
  it('tool_execution_update 累积过 partial 后，纯图片终态会把 output 清空', () => {
    const state = createTranscriptState()
    // 流式期间吐过 partial（旧实现是 JSON dump 会整体覆盖；修复后纯图返回空串不再覆盖）
    applyFrame(state, frame('tool_execution_start', { toolCallId: 't-img', toolName: 'bash', args: '{}' }))
    applyFrame(state, frame('tool_execution_update', { toolCallId: 't-img', partialOutput: '{"type":"image","data":"AAAA' }))
    applyFrame(
      state,
      frame('tool_execution_end', {
        toolCallId: 't-img',
        toolName: 'bash',
        result: { type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgo=' },
        isError: false,
      }),
    )
    const tool = state.messages.flatMap((m) => m.tools).find((t) => t.id === 't-img')
    expect(tool?.status).toBe('success')
    expect(tool?.images).toHaveLength(1)
    // 关键：残留的半截 base64 不得与缩略图并存
    expect(tool?.output).toBe('')
  })

  it('混合结果（文本+图片）的文本仍保留，不受清空逻辑影响', () => {
    const state = createTranscriptState()
    applyFrame(state, frame('tool_execution_start', { toolCallId: 't-mix', toolName: 'read', args: '{}' }))
    applyFrame(
      state,
      frame('tool_execution_end', {
        toolCallId: 't-mix',
        toolName: 'read',
        result: {
          content: [
            { type: 'text', text: '这是截图说明' },
            { type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgo=' },
          ],
        },
        isError: false,
      }),
    )
    const tool = state.messages.flatMap((m) => m.tools).find((t) => t.id === 't-mix')
    expect(tool?.output).toContain('这是截图说明')
    expect(tool?.images).toHaveLength(1)
  })
})

describe('新 RPC 方法的命令名与载荷（对照 omp 命令表）', () => {
  it('三个方法都发到 omp 认识的命令名上', async () => {
    const session = new OmpSession('tab-switches')
    const calls: Array<{ type: string; payload: Record<string, unknown> }> = []
    const send = vi.fn(async (type: string, payload: Record<string, unknown> = {}) => {
      calls.push({ type, payload })
      return type === 'set_slow_mode' ? { enabled: true } : {}
    })
    ;(session as unknown as { send: unknown }).send = send

    await session.setSlowMode(true)
    await session.setAutoCompaction(false)
    await session.abortRetry()

    expect(calls[0]).toEqual({ type: 'set_slow_mode', payload: { enabled: true } })
    expect(calls[1]).toEqual({ type: 'set_auto_compaction', payload: { enabled: false } })
    expect(calls[2]).toEqual({ type: 'abort_retry', payload: {} })
  })

  it('set_slow_mode 返回 omp 的生效值（不是入参）', async () => {
    const session = new OmpSession('tab-slow')
    // 服务端拒绝开启时回 enabled:false —— 调用方据此校正乐观值
    ;(session as unknown as { send: unknown }).send = vi.fn().mockResolvedValue({ enabled: false })
    await expect(session.setSlowMode(true)).resolves.toBe(false)
    ;(session as unknown as { send: unknown }).send = vi.fn().mockResolvedValue({ enabled: true })
    await expect(session.setSlowMode(true)).resolves.toBe(true)
  })

  it('set_slow_mode 响应缺 enabled 时按未开启处理（不把 undefined 当成功）', async () => {
    const session = new OmpSession('tab-slow2')
    ;(session as unknown as { send: unknown }).send = vi.fn().mockResolvedValue({})
    await expect(session.setSlowMode(true)).resolves.toBe(false)
  })

  it('abort 同时下发 abort_bash（bash 并发于命令序列化，不单独中断就会跑完）', async () => {
    const session = new OmpSession('tab-abort')
    const internals = session as unknown as { started: boolean; markReady: () => void }
    internals.started = true
    internals.markReady()
    const calls: string[] = []
    const send = vi.fn(async (type: string) => {
      calls.push(type)
      return {}
    })
    ;(session as unknown as { send: unknown }).send = send

    await session.abort()

    expect(calls.sort()).toEqual(['abort', 'abort_bash'])
  })

  it('abort_bash 被拒（老版 omp 没有该命令）不影响 abort 生效', async () => {
    const session = new OmpSession('tab-abort-legacy')
    const internals = session as unknown as { started: boolean; markReady: () => void }
    internals.started = true
    internals.markReady()
    const send = vi.fn(async (type: string) => {
      if (type === 'abort_bash') throw new Error('Unknown command: abort_bash')
      return {}
    })
    ;(session as unknown as { send: unknown }).send = send

    await expect(session.abort()).resolves.toBeUndefined()
    // abort 走 send('abort') 的默认载荷（mock 记为 undefined），abort_bash 被拒但不影响它
    const sentTypes = send.mock.calls.map((call) => (call as [string])[0])
    expect(sentTypes).toContain('abort')
    expect(sentTypes).toContain('abort_bash')
  })

  it('abort_and_restore_queue 撤回两个队列的原文并同时 abort_bash', async () => {
    const session = new OmpSession('tab-restore')
    const internals = session as unknown as { started: boolean; markReady: () => void }
    internals.started = true
    internals.markReady()
    const calls: string[] = []
    const send = vi.fn(async (type: string) => {
      calls.push(type)
      if (type === 'abort_and_restore_queue') {
        return { steering: ['插话原文'], followUp: ['追问原文', '', '第二条追问'] }
      }
      return {}
    })
    ;(session as unknown as { send: unknown }).send = send

    const restored = await session.abortAndRestoreQueue()

    // stringsOf 会滤掉空串：回填的文本必须都是非空原文
    expect(restored).toEqual({ steering: ['插话原文'], followUp: ['追问原文', '第二条追问'] })
    // 撤回与 abort 在 omp 侧原子，不需要再补一条 abort；bash 仍要单独中止
    expect(calls.sort()).toEqual(['abort_and_restore_queue', 'abort_bash'])
  })

  it('老版本 omp 无 abort_and_restore_queue：退回裸 abort + abort_bash', async () => {
    const session = new OmpSession('tab-restore-legacy')
    const internals = session as unknown as { started: boolean; markReady: () => void }
    internals.started = true
    internals.markReady()
    const calls: string[] = []
    const send = vi.fn(async (type: string) => {
      calls.push(type)
      if (type === 'abort_and_restore_queue') throw new Error('Unknown command')
      return {}
    })
    ;(session as unknown as { send: unknown }).send = send

    await expect(session.abortAndRestoreQueue()).resolves.toBeNull()
    // 首轮 abort_bash 被 catch 吞掉（老版本没有它），回退分支会再发一次：
    // 两次都不影响 abort 生效，属已知降级
    expect(calls.sort()).toEqual(['abort', 'abort_and_restore_queue', 'abort_bash', 'abort_bash'])
  })

  it('set_todos 把待办写回引擎（resume 后不能只补界面态）', async () => {
    const session = new OmpSession('tab-todos')
    const send = vi.fn().mockResolvedValue({})
    ;(session as unknown as { send: unknown }).send = send

    await session.setTodos([
      { name: '重构', tasks: [{ content: '抽出适配器', status: 'in_progress' }] },
      { name: '验证', tasks: [{ content: '跑测试', status: 'pending' }, { content: '补用例', status: 'completed' }] },
    ])

    expect(send).toHaveBeenCalledWith('set_todos', {
      phases: [
        { name: '重构', tasks: [{ content: '抽出适配器', status: 'in_progress' }] },
        {
          name: '验证',
          tasks: [
            { content: '跑测试', status: 'pending' },
            { content: '补用例', status: 'completed' },
          ],
        },
      ],
    })
  })

  it('set_todos 只在任务真受阻时带 blocker（omp 的 TodoItem 契约）', async () => {
    const session = new OmpSession('tab-todos-blocker')
    const send = vi.fn().mockResolvedValue({})
    ;(session as unknown as { send: unknown }).send = send

    await session.setTodos([
      {
        name: '阶段一',
        tasks: [
          { content: '等待上游接口', status: 'blocked', blocker: '接口未就绪' },
          { content: '普通任务', status: 'pending' },
        ],
      },
    ])

    const call = send.mock.calls[0] as [string, Record<string, unknown>]
    const phases = call[1].phases
    expect(Array.isArray(phases)).toBe(true)
    const first = (phases as Array<{ tasks: Array<Record<string, unknown>> }>)[0]
    expect(first.tasks[0].blocker).toBe('接口未就绪')
    expect('blocker' in first.tasks[1]).toBe(false)
  })

  it('abortBash 只发 abort_bash，不打断回合（任务面板的「停止命令」用它）', async () => {
    const session = new OmpSession('tab-abort-bash-only')
    // 私有成员替身：本类没有公开注入点，测试里按已知形状赋值（非外部输入）
    const internals: { started: boolean; markReady: () => void } = session as never
    internals.started = true
    internals.markReady()
    const sentTypes: string[] = []
    const send = vi.fn(async (type: string) => {
      sentTypes.push(type)
      return {}
    })
    const target: { send: unknown } = session as never
    target.send = send

    await session.abortBash()

    // 只此一条：发了 abort 等于顺手把整个回合作废，与「只停命令」的语义相反
    expect(sentTypes).toEqual(['abort_bash'])
  })

  it('abortBash 失败向上抛（老版本无该命令时调用方要能说出原因）', async () => {
    const session = new OmpSession('tab-abort-bash-legacy')
    const internals: { started: boolean; markReady: () => void } = session as never
    internals.started = true
    internals.markReady()
    const target: { send: unknown } = session as never
    target.send = vi.fn().mockRejectedValue(new Error('Unknown command: abort_bash'))
    await expect(session.abortBash()).rejects.toThrow('abort_bash')
  })

  it('set_auto_compaction 不回写本地状态（写入只由调用方负责，避免同字段两个写者）', async () => {
    const session = new OmpSession('tab-autocompact')
    ;(session as unknown as { send: unknown }).send = vi.fn().mockResolvedValue({})
    expect(session.state.status.autoCompactionEnabled).toBe(true)
    await session.setAutoCompaction(false)
    // 客户端方法只负责下发；本地值由 TranscriptPane 的乐观写入 + 回滚管理
    expect(session.state.status.autoCompactionEnabled).toBe(true)
  })
})
