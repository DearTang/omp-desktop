/**
 * 市场面板的展示辅助（纯函数）。
 *
 * 数据归一化在 Rust 侧完成（`src-tauri/src/market.rs`），这里只做界面需要、且
 * 不值得为它多一次 IPC 的换算：来源启停、搜索门槛、配置命令串、描述回落。
 */
import type { McpMarketDraft, McpMarketPreview, McpMarketSource, SkillMarketSource } from '@/api/omp/types'

export const SKILL_MARKET_SOURCES: readonly SkillMarketSource[] = ['modelscope', 'skillhub']
export const MCP_MARKET_SOURCES: readonly McpMarketSource[] = ['official', 'modelscope']

/** 启用的来源：全部停用时回落默认源，避免市场整页空白 */
export function activeMarketSources<T extends string>(all: readonly T[], disabled: readonly string[]): T[] {
  const active = all.filter((item) => !disabled.includes(item))
  return active.length > 0 ? active : [all[0]]
}

/** 搜索是否值得发请求：官方注册表只按名称搜，至少 3 个字符 */
export function searchReady(source: McpMarketSource, query: string): boolean {
  return source !== 'official' || query.trim().length >= 3
}

/** 空查询时可以浏览榜单（技能两个源都支持；MCP 官方源不支持） */
export function supportsBrowse(source: McpMarketSource): boolean {
  return source !== 'official'
}

/**
 * MCP 配置的完整命令串。
 *
 * 安全文档要求把将被执行的命令完整展示给用户：stdio 的命令与参数不经过 shell，
 * 但每个参数都可能是载荷，不能省略。
 */
export function describeMcpDraft(draft: McpMarketDraft): string {
  if (draft.url) return `${draft.transport} · ${draft.url}`
  return [draft.command ?? '', ...draft.args].filter(Boolean).join(' ')
}

/** 条目描述按界面语言取；没有译文时回落另一种语言 */
export function marketDescription(description: string, descriptionEn: string, locale: string): string {
  const zh = locale.toLowerCase().startsWith('zh')
  return (zh ? description || descriptionEn : descriptionEn || description) || ''
}

/** 平台报告口径的徽标类型（benign / suspicious / malicious / scanning / 其它） */
export function reportTone(status: string): 'success' | 'warning' | 'danger' | 'info' {
  if (status === 'benign') return 'success'
  if (status === 'suspicious' || status === 'scanning') return 'warning'
  if (status === 'malicious') return 'danger'
  return 'info'
}

/** 审计结论的徽标类型 */
export function verdictTone(verdict: string): 'success' | 'warning' | 'danger' | 'info' {
  if (verdict === 'clean') return 'success'
  if (verdict === 'warn') return 'warning'
  if (verdict === 'risky' || verdict === 'blocked') return 'danger'
  return 'info'
}

/** MCP 安装门禁：高危条目只有显式接受风险后才放行。 */
export function canInstallMcp(
  preview: Pick<McpMarketPreview, 'verdict'> | null,
  acceptRisky: boolean,
  serverName: string,
): boolean {
  if (!preview || preview.verdict === 'blocked') return false
  if (preview.verdict === 'risky' && !acceptRisky) return false
  return !!serverName.trim()
}
