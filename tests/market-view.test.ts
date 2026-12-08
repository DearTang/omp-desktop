/**
 * 市场面板展示换算的契约：来源启停、官方搜索门槛、配置命令串、审计徽标口径。
 *
 * 这些换算决定用户看到哪个来源、能不能点安装、看到的「将执行什么」是否完整，
 * 都值得钉住；组件渲染与 IPC 不在这里（Rust 侧 market.rs 的测试覆盖数据契约）。
 */
import { describe, expect, it } from 'vitest'
import {
  activeMarketSources,
  canInstallMcp,
  describeMcpDraft,
  marketDescription,
  MCP_MARKET_SOURCES,
  reportTone,
  searchReady,
  SKILL_MARKET_SOURCES,
  supportsBrowse,
  verdictTone,
} from '@/services/market/market-view'
import type { McpMarketDraft } from '@/api/omp/types'

describe('activeMarketSources', () => {
  it('剔除停用来源并保持原顺序', () => {
    expect(activeMarketSources(SKILL_MARKET_SOURCES, ['skillhub'])).toEqual(['modelscope'])
    expect(activeMarketSources(MCP_MARKET_SOURCES, ['official'])).toEqual(['modelscope'])
  })

  it('全部停用时回落默认源，避免市场空白', () => {
    expect(activeMarketSources(SKILL_MARKET_SOURCES, ['modelscope', 'skillhub'])).toEqual(['modelscope'])
  })

  it('未知 id 不影响结果', () => {
    expect(activeMarketSources(MCP_MARKET_SOURCES, ['nope'])).toEqual(['official', 'modelscope'])
  })
})

describe('searchReady / supportsBrowse', () => {
  it('官方注册表按名称搜索，至少 3 个非空字符', () => {
    expect(searchReady('official', 'ab')).toBe(false)
    expect(searchReady('official', '  ab  ')).toBe(false)
    expect(searchReady('official', 'abc')).toBe(true)
  })

  it('ModelScope 支持空查询浏览榜单；官方注册表不支持', () => {
    expect(searchReady('modelscope', '')).toBe(true)
    expect(supportsBrowse('modelscope')).toBe(true)
    expect(supportsBrowse('official')).toBe(false)
  })
})

describe('describeMcpDraft', () => {
  const base: McpMarketDraft = {
    name: 'demo',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@scope/pkg@1.2.3'],
    url: null,
    env: {},
    headers: {},
  }

  it('stdio 展示完整命令与每一个参数', () => {
    expect(describeMcpDraft(base)).toBe('npx -y @scope/pkg@1.2.3')
  })

  it('远程端点展示传输方式与 URL', () => {
    expect(describeMcpDraft({ ...base, transport: 'http', command: null, args: [], url: 'https://example.com/mcp' })).toBe(
      'http · https://example.com/mcp',
    )
  })

  it('缺 command 时不留下多余空格', () => {
    expect(describeMcpDraft({ ...base, command: null, args: [] })).toBe('')
  })
})

describe('marketDescription', () => {
  it('中文界面优先中文，缺译文时回落英文', () => {
    expect(marketDescription('中文', 'English', 'zh-CN')).toBe('中文')
    expect(marketDescription('', 'English', 'zh-CN')).toBe('English')
  })

  it('英文界面优先英文，缺译文时回落中文', () => {
    expect(marketDescription('中文', 'English', 'en-US')).toBe('English')
    expect(marketDescription('中文', '', 'en-US')).toBe('中文')
  })
})

describe('MCP 安装门禁', () => {
  it('高危条目必须显式接受风险后才能安装', () => {
    const preview = { verdict: 'risky' }
    expect(canInstallMcp(preview, false, 'demo')).toBe(false)
    expect(canInstallMcp(preview, true, 'demo')).toBe(true)
    expect(canInstallMcp({ verdict: 'blocked' }, true, 'demo')).toBe(false)
    expect(canInstallMcp({ verdict: 'clean' }, false, '  ')).toBe(false)
  })
})

describe('徽标口径', () => {
  it('平台报告状态映射到四种色调', () => {
    expect(reportTone('benign')).toBe('success')
    expect(reportTone('suspicious')).toBe('warning')
    expect(reportTone('scanning')).toBe('warning')
    expect(reportTone('malicious')).toBe('danger')
    expect(reportTone('whatever')).toBe('info')
  })

  it('审计结论：risky 与 blocked 都按危险呈现', () => {
    expect(verdictTone('clean')).toBe('success')
    expect(verdictTone('warn')).toBe('warning')
    expect(verdictTone('risky')).toBe('danger')
    expect(verdictTone('blocked')).toBe('danger')
  })
})
