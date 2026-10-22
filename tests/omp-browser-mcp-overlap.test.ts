import { describe, expect, it } from 'vitest'
import { overlapsBuiltinBrowser } from '@/services/omp/browser-mcp-overlap'

describe('MCP 与内建 browser 能力重叠判定', () => {
  it('引擎名单里的浏览器 MCP 判为重叠', () => {
    for (const name of ['puppeteer', 'playwright', 'browserbase', 'browser-tools', 'browser-use', 'browser']) {
      expect(overlapsBuiltinBrowser({ name })).toBe(true)
      expect(overlapsBuiltinBrowser({ name: name.toUpperCase() })).toBe(true)
    }
  })

  it('chrome-devtools 也判为重叠——引擎的过滤名单没覆盖它，两套浏览器会并存', () => {
    expect(overlapsBuiltinBrowser({ name: 'chrome-devtools' })).toBe(true)
    expect(
      overlapsBuiltinBrowser({
        name: 'cdt',
        command: 'chrome-devtools-mcp',
        args: [],
      }),
    ).toBe(true)
  })

  it('包名出现在命令或参数里同样算重叠', () => {
    expect(overlapsBuiltinBrowser({ name: 'cdt', command: 'npx', args: ['-y', '@playwright/mcp'] })).toBe(true)
    expect(overlapsBuiltinBrowser({ name: 'cdt', command: 'npx', args: ['-y', 'puppeteer-mcp'] })).toBe(true)
    expect(overlapsBuiltinBrowser({ name: 'cdt', command: 'npx', args: ['-y', 'mcp-browser-use'] })).toBe(true)
  })

  it('与浏览器无关的服务器不判为重叠', () => {
    expect(overlapsBuiltinBrowser({ name: 'codegraph', command: 'codegraph', args: ['serve', '--mcp'] })).toBe(false)
    expect(overlapsBuiltinBrowser({ name: 'mem0', command: 'mem0-mcp.exe', args: [] })).toBe(false)
    expect(overlapsBuiltinBrowser({ name: 'myshell', command: 'myshell-mcp.exe', args: [] })).toBe(false)
    expect(overlapsBuiltinBrowser({ name: 'obsidian', command: 'npx', args: ['-y', 'obsidian-mcp', 'G:/vault'] })).toBe(false)
  })
})
