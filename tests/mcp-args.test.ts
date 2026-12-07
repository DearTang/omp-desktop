import { describe, expect, it } from 'vitest'
import { formatMcpArgs, parseMcpArgs } from '@/views/settings/components/mcp-args'

describe('MCP 参数编辑格式', () => {
  it('空格、逗号、引号与空参数都能无损往返', () => {
    const args = [
      '--config',
      'C:\\My Files\\config.json',
      'a,b',
      'say "hi"',
      "it's",
      '',
      'trailing\\',
    ]
    expect(parseMcpArgs(formatMcpArgs(args))).toEqual(args)
  })

  it('继续支持用空格或逗号分隔，引号内分隔符保留', () => {
    expect(parseMcpArgs('-y @scope/server .')).toEqual(['-y', '@scope/server', '.'])
    expect(parseMcpArgs('--a,value,"C:\\My Files\\x.json"')).toEqual([
      '--a',
      'value',
      'C:\\My Files\\x.json',
    ])
    expect(parseMcpArgs("--msg 'hello world'")).toEqual(['--msg', 'hello world'])
  })
})
