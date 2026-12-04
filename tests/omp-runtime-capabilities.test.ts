import { describe, expect, it } from 'vitest'
import { deriveRuntimeCapabilities } from '@/services/omp/runtime-capabilities'

describe('omp 运行时能力派生', () => {
  it('工具已挂载时优先于命令可用，并识别五类底层能力', () => {
    const rows = deriveRuntimeCapabilities(
      [
        { name: 'browser', description: '浏览器' },
        { name: 'computer', description: '计算机' },
        { name: 'web_search', description: '搜索' },
        { name: 'memory_edit', description: '记忆' },
        { name: 'eval', description: '动态工作流' },
      ],
      [{ name: 'browser', description: '', source: 'builtin' }],
    )

    expect(rows.map((row) => [row.key, row.status])).toEqual([
      ['browser', 'tool'],
      ['computer', 'tool'],
      ['web', 'tool'],
      ['memory', 'tool'],
      ['workflow', 'tool'],
    ])
    expect(rows.find((row) => row.key === 'memory')?.action).toBe('/memory view')
    expect(rows.find((row) => row.key === 'workflow')?.action).toBe('/workflows')
    expect(rows.find((row) => row.key === 'browser')?.action).toBe('/browser')
    expect(rows.find((row) => row.key === 'computer')?.action).toBe('/computer')
    expect(rows.find((row) => row.key === 'web')?.action).toBe('/tools')
  })

  it('工具未挂载但命令存在时显示命令可用，并归一 skill: 前缀', () => {
    const rows = deriveRuntimeCapabilities(
      [],
      [
        { name: 'browser', description: '', source: 'builtin' },
        { name: 'computer', description: '', source: 'builtin' },
        { name: 'memory', description: '', source: 'builtin' },
        { name: 'skill:workflows', description: '', source: 'skill' },
      ],
    )

    expect(rows.map((row) => [row.key, row.status])).toEqual([
      ['browser', 'command'],
      ['computer', 'command'],
      ['web', 'unavailable'],
      ['memory', 'command'],
      ['workflow', 'command'],
    ])
  })

  it('MCP 工具不冒充内建运行时能力，未知能力保持未启用', () => {
    const rows = deriveRuntimeCapabilities(
      [{ name: 'mcp__browser_click', description: '' }],
      [],
    )
    expect(rows.every((row) => row.status === 'unavailable')).toBe(true)
  })
})
