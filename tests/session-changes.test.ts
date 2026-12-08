import { describe, expect, it } from 'vitest'
import type { ChatMessage, ToolCallView } from '@/services/omp/transcript'
import { collectSessionChanges, collectToolChanges, mergeSubagentChanges, sessionFileTarget } from '@/services/omp/session-changes'

const roots = [{ path: 'F:/demo' }, { path: 'F:/shared' }]

function tool(name: string, args: unknown, overrides: Partial<ToolCallView> = {}): ToolCallView {
  return {
    id: `t-${name}`,
    name,
    argsText: JSON.stringify(args),
    output: '',
    status: 'success',
    ...overrides,
  }
}

function messages(...tools: ToolCallView[]): ChatMessage[] {
  return [{ id: 'm1', role: 'assistant', text: '', thinking: '', tools, streaming: false }]
}

describe('会话文件变更', () => {
  it('相对主目录、绝对附加目录与 Windows 分隔符都能定位', () => {
    expect(sessionFileTarget('src\\a.ts', roots)).toEqual({ root: 'F:/demo', path: 'src/a.ts' })
    expect(sessionFileTarget('F:/shared/a.ts', roots)).toEqual({ root: 'F:/shared', path: 'a.ts' })
    expect(sessionFileTarget('f:/DEMO/a.ts', roots)).toEqual({ root: 'F:/demo', path: 'a.ts' })
    expect(sessionFileTarget('Dockerfile', roots)).toEqual({ root: 'F:/demo', path: 'Dockerfile' })
  })

  it.each([
    '../outside.ts',
    'F:/demo/../outside.ts',
    'F:/other/a.ts',
    'https://example.com/a.ts',
    '~/a.ts',
    'src/*.ts',
    'src/',
    '/absolute.ts',
    '\\\\server\\share\\a.ts',
  ])('拒绝不可预览或越界路径 %s', (path) => {
    expect(sessionFileTarget(path, roots)).toBeNull()
  })

  it('同文件多次编辑合并，最后一次状态与时间准确', () => {
    const state = messages(
      tool('edit', { file_path: 'a.ts' }, { id: 'one', endedAt: 100 }),
      tool('write', { path: './a.ts' }, { id: 'two', endedAt: 300, status: 'error' }),
    )
    expect(collectSessionChanges(state, roots)).toEqual({
      changes: [expect.objectContaining({ path: 'a.ts', root: 'F:/demo', count: 2, firstAt: 100, lastAt: 300, status: 'error', toolCallId: 'two' })],
      unmatched: 0,
    })
  })

  it('apply_patch 多文件段分别提取，重复路径只计一次', () => {
    const patch = '*** Begin Patch\n*** Update File: a.ts\n@@\n-old\n+new\n*** Add File: b.ts\n+1\n*** Update File: a.ts\n@@\n-x\n+y\n*** End Patch'
    const result = collectSessionChanges(messages(tool('apply_patch', { patch })), roots)
    expect(result.changes.map((item) => item.path)).toEqual(['a.ts', 'b.ts'])
    expect(result.changes.every((item) => item.count === 1)).toBe(true)
  })

  it('结构化的多文件 edits 与 str_replace_editor 实例可定位', () => {
    const result = collectSessionChanges(messages(
      tool('edit', { edits: [{ path: 'a.ts' }, { filePath: 'b.ts' }] }),
      tool('str_replace_editor', { patch: '[Tool: str_replace_editor]\nc.ts\nold\nnew' }),
    ), roots)
    expect(result.changes.map((item) => item.path).sort()).toEqual(['a.ts', 'b.ts', 'c.ts'])
  })

  it('bash、读取、运行中与无法解析的调用不猜文件', () => {
    const result = collectSessionChanges(messages(
      tool('bash', { command: 'echo x > a.ts' }),
      tool('read', { path: 'a.ts' }),
      tool('write', { path: 'a.ts' }, { status: 'running' }),
      tool('edit', {}, { id: 'bad' }),
    ), roots)
    expect(result.changes).toEqual([])
    expect(result.unmatched).toBe(1)
  })

  it('转录账本可直接提取，不需要构造消息对象', () => {
    const result = collectToolChanges([
      tool('edit', { path: 'a.ts' }, { endedAt: 200, output: 'large output' }),
    ], roots)
    expect(result.changes).toEqual([expect.objectContaining({ path: 'a.ts', lastAt: 200 })])
  })

  it('子智能体清单并入父会话并标明来源', () => {
    const main = collectSessionChanges(messages(tool('edit', { path: 'a.ts' })), roots)
    const sub = collectSessionChanges(messages(tool('edit', { path: 'a.ts' }), tool('write', { path: 'b.ts' })), roots)
    const result = mergeSubagentChanges(main, sub, 'scout')
    expect(result.changes.find((item) => item.path === 'a.ts')?.count).toBe(2)
    expect(result.changes.find((item) => item.path === 'b.ts')?.source).toBe('subagent:scout')
  })
})
