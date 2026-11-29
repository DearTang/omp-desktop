/**
 * 推荐插件市场源。
 *
 * omp 没有插件热度榜：`omp plugin discover` 只列出「已配置市场」目录里的条目，
 * 既无下载量也无评分数据。因此桌面端的「发现热门插件」= 一键添加一个 curated
 * 市场源，再浏览该目录。这里内置官方与常用源，供「添加市场」对话框快捷填入。
 */
export interface OmpRecommendedMarketplace {
  /** 传给 `omp plugin marketplace add` 的源标识 */
  source: string
  /** 展示名（专有名词，不翻译） */
  label: string
  /** 说明文案的 i18n key */
  noteKey:
    | 'omp.pluginMarketOfficialNote'
    | 'omp.pluginMarketSkillsNote'
    | 'omp.pluginMarketAgentSkillsNote'
    | 'omp.pluginMarketCommunityNote'
    | 'omp.pluginMarketVoltagentNote'
  /** 该推荐源是否提供技能仓库；不要通过 noteKey 反推业务属性 */
  kind: 'skills' | 'plugins'
}

/**
 * 内置推荐源（可整体删除，也可用「恢复推荐源」一键补回）。
 * 前两个是技能仓库（配套安全扫描），后两个是插件目录：
 * 官方目录 + 社区综合目录（agents / skills / commands 一体，装一个插件即三样齐）。
 */
export const OMP_RECOMMENDED_MARKETPLACES: OmpRecommendedMarketplace[] = [
  {
    source: 'mattpocock/skills',
    label: 'Matt Pocock Skills',
    noteKey: 'omp.pluginMarketSkillsNote',
    kind: 'skills',
  },
  {
    source: 'anthropics/skills',
    label: 'Anthropic Agent Skills',
    noteKey: 'omp.pluginMarketAgentSkillsNote',
    kind: 'skills',
  },
  {
    source: 'anthropics/claude-plugins-official',
    label: 'Claude Plugins Official',
    noteKey: 'omp.pluginMarketOfficialNote',
    kind: 'plugins',
  },
  {
    // 实测 94 个插件，仓库整体含 200+ agents / 180+ skills / 100+ commands；
    // 走 Claude Code 市场格式（.claude-plugin/marketplace.json），omp 直接兼容。
    source: 'wshobson/agents',
    label: 'Wshobson Agent Workflows',
    noteKey: 'omp.pluginMarketCommunityNote',
    kind: 'plugins',
  },
  {
    // 实测 10 个类别插件、164 个 agent（语言 / 框架专家为主，与 agency 角色几乎不重叠：
    // 精确同名仅 3 个）。同样走 .claude-plugin/marketplace.json，omp 直接兼容。
    source: 'VoltAgent/awesome-claude-code-subagents',
    label: 'VoltAgent Subagents',
    noteKey: 'omp.pluginMarketVoltagentNote',
    kind: 'plugins',
  },
]

/** 推荐源里聚焦「技能仓库」的子集（技能安检相关的引导用） */
export const OMP_SKILL_REPO_MARKETPLACES: OmpRecommendedMarketplace[] = OMP_RECOMMENDED_MARKETPLACES.filter(
  (item) => item.kind === 'skills',
)
