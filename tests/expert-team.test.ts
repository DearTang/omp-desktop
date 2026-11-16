/**
 * 专家团三件套生成器的纯函数行为：
 * - 命名：team- 前缀隔离跨团队重名 id（市场里 7 个成员 id 被两个团队共用）；
 * - 正文：市场原文保留，末尾追加 omp 运行时覆盖段（盖掉 WorkBuddy 平台工具话术）；
 * - 工作流：context → 成员并行 → 主理人收口 → artifact，生成结果必须过真校验器；
 * - 大团（22 成员）也生成合法 DAG。
 */
import { describe, expect, it } from 'vitest'
import {
  buildLeadSystemPrompt,
  buildMemberSystemPrompt,
  buildTeamWorkflow,
  teamAgentName,
  teamSlug,
  type TeamRosterEntry,
} from '@/services/omp/expert-team'
import { analyzeWorkflowDefinition } from '@/services/omp/workflow-definition'

describe('teamSlug / teamAgentName', () => {
  it('驼峰拆开、非法字符压成连字符、小写', () => {
    expect(teamSlug('StockPartnerTeam')).toBe('stock-partner-team')
    expect(teamSlug('CloudOpsTeam')).toBe('cloud-ops-team')
    expect(teamSlug('A_share-分析!')).toBe('a-share')
    expect(teamSlug('')).toBe('team')
  })

  it('同 id 成员在两个团队里名字不同（覆盖 bug 的回归锚点）', () => {
    expect(teamAgentName('stock-partner-team', 'valuation-analyst')).toBe('team-stock-partner-team-valuation-analyst')
    expect(teamAgentName('investment-masters-team', 'valuation-analyst')).toBe(
      'team-investment-masters-team-valuation-analyst',
    )
  })
})

describe('运行时覆盖段', () => {
  it('成员正文原样保留，覆盖段含平台工具豁免与输出规约', () => {
    const prompt = buildMemberSystemPrompt('# 估值分析师\n\n你只做估值。')
    expect(prompt.startsWith('# 估值分析师')).toBe(true)
    expect(prompt).toContain('TeamCreate / SendMessage / neodata')
    expect(prompt).toContain('600 字以内')
  })

  it('主理人正文含名册（成员 agent 名）与编排纪律', () => {
    const roster: TeamRosterEntry[] = [
      { memberId: 'valuation-analyst', displayName: '文衡价', profession: '估值分析师', agentName: 'team-t-valuation-analyst' },
    ]
    const prompt = buildLeadSystemPrompt('# 主理人\n\n调度全团。', roster)
    expect(prompt.startsWith('# 主理人')).toBe(true)
    expect(prompt).toContain('`team-t-valuation-analyst`')
    expect(prompt).toContain('只允许派发以下成员')
    expect(prompt).toContain('task 工具并行派发')
  })
})

describe('buildTeamWorkflow', () => {
  const members = [
    { id: 'industry-strategist', name: '星望远', profession: '产业策略师' },
    { id: 'signal-chief', name: '洲四方', profession: '信号派首席' },
  ]

  it('结构：context → 成员并行 → 主理人收口 → artifact，全部过真校验器', () => {
    const definition = buildTeamWorkflow({
      teamId: 'StockPartnerTeam',
      teamName: '腾讯自选股股票投研专家团',
      leadAgentName: 'team-stock-partner-team-lead',
      members,
    })
    const analysis = analyzeWorkflowDefinition(definition)
    expect(analysis.valid).toBe(true)
    expect(analysis.diagnostics).toEqual([])
    expect(analysis.maxParallelism).toBe(2)

    expect(definition.id).toBe('team-stock-partner-team')
    expect(definition.parameters?.question?.required).toBe(true)
    const ids = definition.steps.map((step) => step.id)
    expect(ids).toEqual(['context', 'm0', 'm1', 'lead', 'report'])
    expect(definition.steps.find((step) => step.id === 'm0')?.agent).toBe('team-stock-partner-team-industry-strategist')
    expect(definition.steps.find((step) => step.id === 'lead')?.dependsOn).toEqual(['m0', 'm1'])
    const report = definition.steps.find((step) => step.id === 'report')
    expect(report?.kind).toBe('artifact')
    expect(report?.artifactName).toBe('team-stock-partner-team-report.md')
    // 成员步共享同一份 context 产出：圆桌的前提是同一事实下的分歧
    for (const step of definition.steps.filter((step) => step.id.startsWith('m'))) {
      expect(step.dependsOn).toEqual(['context'])
      expect(step.prompt).toContain('{{steps.context}}')
      expect(step.prompt).toContain('{{param.question}}')
    }
  })

  it('22 成员大团也生成合法 DAG', () => {
    const big = Array.from({ length: 22 }, (_, index) => ({ id: `master-${index}`, name: `大师${index}` }))
    const definition = buildTeamWorkflow({
      teamId: 'InvestmentMastersTeam',
      teamName: '投资大师专家团',
      leadAgentName: 'team-investment-masters-team-lead',
      members: big,
    })
    const analysis = analyzeWorkflowDefinition(definition)
    expect(analysis.valid).toBe(true)
    expect(definition.steps).toHaveLength(25)
  })
})
