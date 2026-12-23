/**
 * 空参工具调用提示：
 * - 判定：工具结束帧的结果文本是 omp 的参数校验失败，且收到的参数为空对象 `{}`；
 * - 行为：连续两次才提示一次，中间任何一次工具正常结束就归零；
 * - 重放：同一 toolCallId 的事件重放不重复计数。
 */
import { describe, expect, it } from 'vitest'
import { createTranscriptState } from '@/services/omp/transcript'
import { EMPTY_TOOL_ARGS_STREAK, isEmptyToolArgsFailure, reportEmptyToolArgs } from '@/services/omp/empty-tool-args'
import type { OmpSession } from '@/services/omp/rpc-client'

const REJECTED =
  'Validation failed for tool "bash":\n' +
  '  - command: command must be a string (was missing)\n\n' +
  '  Expected parameters: command (required), timeout (optional)\n\n' +
  '  Received arguments:\n  {}\n'

function endFrame(id: string, text = REJECTED, toolName = 'bash'): Record<string, unknown> {
  return {
    type: 'tool_execution_end',
    toolCallId: id,
    toolName,
    isError: true,
    result: { content: [{ type: 'text', text }] },
  }
}

function fakeSession(model = 'magpie/workbuddy/mimo-v2.6-pro'): OmpSession {
  const state = createTranscriptState()
  state.status.model = model
  return { state } as unknown as OmpSession
}

function systemTexts(session: OmpSession): string[] {
  return session.state.messages.filter((item) => item.role === 'system').map((item) => item.text)
}

describe('空参工具调用判定', () => {
  it('参数为空对象被校验拒绝 → 命中', () => {
    expect(isEmptyToolArgsFailure(endFrame('a'))).toBe(true)
  })

  it('带了参数但类型不对 → 不命中', () => {
    const typed =
      'Validation failed for tool "bash":\n  - command: command must be a string\n\n' +
      '  Received arguments:\n  {"command":1}\n'
    expect(isEmptyToolArgsFailure(endFrame('a', typed))).toBe(false)
  })

  it('普通成功 / 命令失败 → 不命中', () => {
    expect(isEmptyToolArgsFailure(endFrame('a', 'EXIT=1\ncommand not found'))).toBe(false)
    expect(isEmptyToolArgsFailure(endFrame('a', ''))).toBe(false)
  })

  it('老帧的结果直接放在 output 字符串 → 同样命中', () => {
    expect(isEmptyToolArgsFailure({ type: 'tool_execution_end', toolCallId: 'a', output: REJECTED })).toBe(true)
  })

  it('不是工具结束帧 → 不命中', () => {
    expect(isEmptyToolArgsFailure({ type: 'tool_execution_start', toolCallId: 'a', args: {} })).toBe(false)
  })
})

describe('空参工具调用提示', () => {
  it(`连续 ${EMPTY_TOOL_ARGS_STREAK} 次才提示，并点明次数、工具与当前模型`, () => {
    const session = fakeSession()
    reportEmptyToolArgs(session, endFrame('a'))
    expect(systemTexts(session)).toHaveLength(0)
    reportEmptyToolArgs(session, endFrame('b'))
    const lines = systemTexts(session)
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain(String(EMPTY_TOOL_ARGS_STREAK))
    expect(lines[0]).toContain('mimo-v2.6-pro')
    expect(lines[0]).toContain('bash')
  })

  it('同一段连续失败只提示一次', () => {
    const session = fakeSession()
    for (const id of ['a', 'b', 'c', 'd']) reportEmptyToolArgs(session, endFrame(id))
    expect(systemTexts(session)).toHaveLength(1)
  })

  it('中间有一次工具正常结束就归零，重新连续失败会再提示', () => {
    const session = fakeSession()
    reportEmptyToolArgs(session, endFrame('a'))
    reportEmptyToolArgs(session, endFrame('b'))
    reportEmptyToolArgs(session, endFrame('ok', 'EXIT=0'))
    reportEmptyToolArgs(session, endFrame('c'))
    expect(systemTexts(session)).toHaveLength(1)
    reportEmptyToolArgs(session, endFrame('d'))
    expect(systemTexts(session)).toHaveLength(2)
  })

  it('同一调用的事件重放不重复计数', () => {
    const session = fakeSession()
    reportEmptyToolArgs(session, endFrame('a'))
    reportEmptyToolArgs(session, endFrame('a'))
    expect(systemTexts(session)).toHaveLength(0)
  })

  it('拿不到模型名时提示仍然可用', () => {
    const session = fakeSession('')
    reportEmptyToolArgs(session, endFrame('a'))
    reportEmptyToolArgs(session, endFrame('b'))
    expect(systemTexts(session)[0]).not.toContain('undefined')
  })
})
