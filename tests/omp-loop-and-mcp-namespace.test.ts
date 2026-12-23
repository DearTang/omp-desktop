/**
 * 第二批对齐 omp 19.8.x 的单测：循环模式（loop）与 MCP 命名空间聚合。
 *
 * 契约来自 omp 19.8.11 的随包类型与探针实测：
 * - get_state / loop_updated 的 LoopState：{ state, limit?, condition? }，null 表示未开启；
 * - `mcp.namespaceThreshold`（默认 12）超阈值的服务器在系统提示词里只留一行
 *   `` - `mcp-probe13` — MCP server probe13: 13 tools as subcommands in groups auth, cloud ``，
 *   没有任何 `mcp__` 工具名。
 */
import { describe, expect, it } from 'vitest'
import { mount } from '@vue/test-utils'
import { i18n } from '@/languages'
import { applyFrame, applySnapshot, createTranscriptState, groupMcpTools, parseLoopState } from '@/services/omp/transcript'
import LoopChip from '@/views/workbench/components/LoopChip.vue'
import type { RawFrame } from '@/api/omp/types'

function frame(type: string, payload: Record<string, unknown> = {}): RawFrame {
  return { type, ...payload }
}

const rawLoop = {
  state: 'running',
  limit: { kind: 'iterations', initial: 5, remaining: 3 },
  condition: { command: 'bun test', until: true },
}

describe('loop 解析（parseLoopState）', () => {
  it('完整对象：状态、次数限制与 until 门禁', () => {
    expect(parseLoopState(rawLoop)).toEqual({
      state: 'running',
      limit: { kind: 'iterations', initial: 5, remaining: 3 },
      condition: { command: 'bun test', until: true },
    })
  })

  it('时长限制与 while 门禁；可选字段缺省不补空值', () => {
    expect(
      parseLoopState({
        state: 'waiting',
        limit: { kind: 'duration', durationMs: 600000, deadlineMs: 1700000000000 },
        condition: { command: 'bun test', until: false },
      }),
    ).toEqual({
      state: 'waiting',
      limit: { kind: 'duration', durationMs: 600000, deadlineMs: 1700000000000 },
      condition: { command: 'bun test', until: false },
    })
    expect(parseLoopState({ state: 'paused' })).toEqual({ state: 'paused' })
  })

  it('null 与结构非法一律按未开启处理；非法 limit/condition 被丢弃而不是编造', () => {
    expect(parseLoopState(null)).toBeNull()
    expect(parseLoopState({ state: 'bogus' })).toBeNull()
    expect(parseLoopState({ state: 'running', limit: { kind: 'iterations', initial: 5 } })).toEqual({ state: 'running' })
    expect(parseLoopState({ state: 'running', condition: { until: true } })).toEqual({ state: 'running' })
  })
})

describe('loop 帧与快照', () => {
  it('loop_updated 写入 state.loop，loop 为 null 时清空', () => {
    const state = createTranscriptState()
    applyFrame(state, frame('loop_updated', { loop: rawLoop }))
    expect(state.loop?.state).toBe('running')
    expect(state.loop?.limit).toEqual({ kind: 'iterations', initial: 5, remaining: 3 })
    applyFrame(state, frame('loop_updated', { loop: null }))
    expect(state.loop).toBeNull()
  })

  it('get_state 缺 loop 键不擦掉已有循环状态；显式 null 才清空', () => {
    const state = createTranscriptState()
    applyFrame(state, frame('loop_updated', { loop: rawLoop }))
    applySnapshot(state, { model: 'glm-5.3' })
    expect(state.loop?.state).toBe('running')
    applySnapshot(state, { loop: null })
    expect(state.loop).toBeNull()
  })
})

describe('MCP 命名空间聚合解析', () => {
  const systemPrompt = [
    '## More commands (help on demand)',
    '- `mcp-probe13` — MCP server probe13: 13 tools as subcommands in groups auth, cloud',
    '- `mcp-myshell` — MCP server myshell: 26 tools as subcommands in groups sftp, ssh, zmodem',
    '## MCP Tool Commands',
    '- `mcp__mem0_recall` (MCP tool "recall") — 按语义检索长期记忆库',
  ]

  it('系统提示词里的 mcp-<server> 命令行解析成 toolCount=N 的聚合条目，并保留普通 mcp__ 工具', () => {
    const state = createTranscriptState()
    applySnapshot(state, { systemPrompt })
    const byName = new Map(state.status.mcpMounted.map((entry) => [entry.name, entry]))
    expect(byName.get('mcp__probe13')).toEqual({ name: 'mcp__probe13', tokens: 0, toolCount: 13 })
    expect(byName.get('mcp__myshell')).toEqual({ name: 'mcp__myshell', tokens: 0, toolCount: 26 })
    expect(byName.get('mcp__mem0_recall')).toEqual({ name: 'mcp__mem0_recall', tokens: 0 })
  })

  it('groupMcpTools 把聚合条目归到配置原名，toolCount 求和而不是按条目数算', () => {
    const groups = groupMcpTools(
      [
        { name: 'mcp__probe13', tokens: 0, toolCount: 13 },
        { name: 'mcp__mem0_recall', tokens: 0 },
        { name: 'mcp__mem0_add', tokens: 0 },
      ],
      ['probe13', 'mem0'],
    )
    const byServer = new Map(groups.map((group) => [group.server, group]))
    expect(byServer.get('probe13')?.toolCount).toBe(13)
    expect(byServer.get('mem0')?.toolCount).toBe(2)
  })

  it('配置名带连字符时按清洗后的片段对齐命名空间服务器名', () => {
    const state = createTranscriptState()
    applySnapshot(state, { systemPrompt: ['- `mcp-chrome-devtools` — MCP server chrome-devtools: 20 tools as subcommands'] })
    const groups = groupMcpTools(state.status.mcpMounted, ['chrome-devtools'])
    expect(groups).toHaveLength(1)
    expect(groups[0]?.server).toBe('chrome-devtools')
    expect(groups[0]?.toolCount).toBe(20)
  })
})

describe('LoopChip 渲染', () => {
  it('次数限定：显示运行状态、剩余次数与 until 门禁；无循环时不渲染', () => {
    const session = {
      state: {
        loop: {
          state: 'running',
          limit: { kind: 'iterations', initial: 5, remaining: 3 },
          condition: { command: 'bun test', until: true },
        },
      },
    }
    const wrapper = mount(LoopChip, { props: { session: session as never }, global: { plugins: [i18n] } })
    const text = wrapper.text()
    expect(text).toContain('3')
    expect(text).toContain('bun test')
    wrapper.unmount()

    const hidden = mount(LoopChip, { props: { session: { state: { loop: null } } as never }, global: { plugins: [i18n] } })
    expect(hidden.text()).toBe('')
    hidden.unmount()
  })
})
