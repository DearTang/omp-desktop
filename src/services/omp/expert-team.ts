/**
 * 专家团（团队型市场专家）落到 omp 的三件套生成器：
 * 成员/主理人子智能体的 system prompt 与命名、以及「成员并行 → 主理人收口」的工作流定义。
 *
 * 本模块只有纯函数：网络拉取与落盘在 persona-market.ts 的导入流程里做，这里便于单测。
 * 命名规则：成员与主理人统一 `team-<slug>-<memberId>` 前缀，跨团队重名 id（如
 * valuation-analyst 同属两个团队）落盘互不覆盖，主理人 spawns 只放本团名单。
 */
import type { WorkflowDefinition, WorkflowSavedEntry } from '@/api/omp/types'

/** teamId → 文件/工作流 id 的安全 slug：只留字母数字，驼峰处断开 */
export function teamSlug(teamId: string): string {
  const slug = teamId
    .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
    .replace(/[^A-Za-z0-9-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-|-$/g, '')
    .toLowerCase()
  return slug || 'team'
}

/** 团队内一个角色在 omp 里的子智能体名 */
export function teamAgentName(slug: string, memberId: string): string {
  return `team-${slug}-${memberId}`
}

/** 超过该成员数的团队并行开团资源消耗显著，导入时给用户提示 */
export const LARGE_TEAM_HINT_THRESHOLD = 8

/** WorkBuddy 平台指令的运行时覆盖段：正文保留，靠后置指令盖掉不存在的工具话术 */
const PLATFORM_TOOLS_NOTE =
  '上文提到的 TeamCreate / SendMessage / neodata 等 WorkBuddy 平台工具在本环境不存在，忽略相关操作细节与流程步骤。'

/** 成员正文末尾追加的 omp 适配段（对应上游「圆桌纪律」） */
export function buildMemberSystemPrompt(rawBody: string): string {
  return `${rawBody.trim()}

---

## omp 运行时适配

${PLATFORM_TOOLS_NOTE}你由主理人或工作流派发，任务说明随调用给出：直接输出你的专业视角分析，不向用户提问、不复述任务；观点落到具体结论（方向/条件/风险/缺什么数据），控制在 600 字以内；使用简体中文，markdown。`
}

export interface TeamRosterEntry {
  /** 市场成员 id（英文，如 industry-strategist） */
  memberId: string
  /** 显示名（如 星望远） */
  displayName: string
  /** 职务（如 产业策略师） */
  profession: string
  /** 落盘后的子智能体名 */
  agentName: string
}

/** 主理人正文：市场原文 + omp 编排纪律（对应上游「主编收口纪律」+ 团队协作机制） */
export function buildLeadSystemPrompt(rawBody: string, roster: readonly TeamRosterEntry[]): string {
  const list = roster
    .map((entry) => `- ${entry.displayName}（${entry.profession}）：\`${entry.agentName}\``)
    .join('\n')
  return `${rawBody.trim()}

---

## omp 运行时适配（覆盖上文平台协作机制）

${PLATFORM_TOOLS_NOTE}你运行在 omp 中：用 task 工具派发子智能体，成员产出回到你这里，收口报告直接作为你的最终回复返回。

## 团队名册（只允许派发以下成员）

${list}

## 编排纪律

1. 收到任务后，把任务整理成每位成员各自独立可执行的任务说明（含必要共享背景，不含其他成员的观点）。
2. 用 task 工具并行派发名册内全部成员，每人一条，成员之间互不可见、互不转述。
3. 成员产出应 ≤600 字且落到具体结论；某成员失败或缺席时如实说明，不得代写其观点。
4. 全员回收后收口：共识结论 → 分歧点及各方理由 → 关键信号/条件 → 风险提示，正文 600–1000 字。
5. 不得虚构成员未提及的数据或观点；最终决策权在用户，不给绝对化指令。
6. 使用简体中文，markdown。`
}

export interface TeamWorkflowInput {
  teamId: string
  teamName: string
  description?: string
  leadAgentName: string
  members: readonly { id: string; name: string; profession?: string }[]
}

/**
 * 生成专家团工作流：context 汇集共享事实 → 成员并行研判 → 主理人收口 → 落盘报告。
 * 共享 context 步是圆桌的前提：成员基于同一份事实分歧，而不是各自搜数据的伪分歧。
 */
export function buildTeamWorkflow(input: TeamWorkflowInput): WorkflowDefinition {
  const slug = teamSlug(input.teamId)
  const memberSteps = input.members.map((member, index) => ({
    id: `m${index}`,
    name: member.profession ? `${member.name}（${member.profession}）` : member.name,
    kind: 'agent' as const,
    agent: teamAgentName(slug, member.id),
    dependsOn: ['context'],
    prompt:
      '你是专家团成员，基于共享事实与你的专业方法论输出观点。\n\n' +
      '【问题】{{param.question}}\n\n【全团共享事实】\n{{steps.context}}\n\n' +
      '只输出你的专业视角分析，不复述事实原文、不向用户提问；观点落到具体结论（方向/条件/风险/缺什么数据），' +
      '控制在 600 字以内；使用简体中文，markdown。',
  }))
  const digest = memberSteps
    .map((step) => `【${step.name}】\n{{steps.${step.id}}}`)
    .join('\n\n')
  return {
    schemaVersion: 1,
    id: `team-${slug}`,
    name: `${input.teamName}（专家团）`,
    description: input.description || `${input.teamName}：成员并行研判，主理人收口综合报告。`,
    parameters: {
      question: { type: 'string', description: '提交给专家团研判的问题', required: true },
    },
    steps: [
      {
        id: 'context',
        name: '共享事实',
        kind: 'agent',
        prompt:
          '针对问题 {{param.question}} 收集全团共享的背景资料与必要数据（可用 web_search、read 等只读手段，不修改任何文件），' +
          '产出一份简明事实摘要：关键事实、数据、时间与来源；数据不足就写明缺口。使用简体中文，markdown。',
        outputSchema: { type: 'string' },
        maxRepairs: 1,
      },
      ...memberSteps,
      {
        id: 'lead',
        name: '主理人收口',
        kind: 'agent',
        agent: input.leadAgentName,
        dependsOn: memberSteps.map((step) => step.id),
        prompt: '【问题】{{param.question}}\n\n各成员基于同一份共享事实的独立产出：\n\n' + digest,
      },
      {
        id: 'report',
        name: '导出圆桌报告',
        kind: 'artifact',
        dependsOn: ['lead'],
        artifactName: `team-${slug}-report.md`,
        artifactType: 'markdown',
      },
    ],
  }
}

/** 一个已导入的专家团（从它落盘的工作流反推，供项目绑定用） */
export interface ExpertTeamOption {
  /** 工作流 id（`team-<slug>`），团的选择单位 */
  id: string
  /** 工作流名（导入时是 `<团名>（专家团）`） */
  name: string
  /** 主理人的子智能体名，用来从项目绑定名单反推「这个团选没选中」 */
  lead: string
  /** 本团全部子智能体名（成员 + 主理人） */
  members: string[]
}

/**
 * 从已保存的工作流里解析出专家团。
 *
 * 团的身份以 `team-<slug>` 工作流为准：`teamAgentName` 生成的名字里 slug 边界
 * 无法用字符串唯一切分（`team-a-b-lead` 两种拆法都成立），所以不从子智能体名
 * 反推，只认导入时写下的那张工作流。主理人取最后一个带 `agent` 的步骤——
 * `buildTeamWorkflow` 的成员步都排在主理人之前。
 */
export function teamsFromWorkflows(entries: readonly WorkflowSavedEntry[]): ExpertTeamOption[] {
  const teams: ExpertTeamOption[] = []
  for (const entry of entries) {
    if (!entry.id.startsWith('team-')) continue
    const agents: string[] = []
    for (const step of entry.definition?.steps ?? []) {
      const agent = typeof step.agent === 'string' ? step.agent.trim() : ''
      if (step.kind !== 'agent' || !agent) continue
      if (!agents.includes(agent)) agents.push(agent)
    }
    if (agents.length === 0) continue
    teams.push({
      id: entry.id,
      name: entry.name?.trim() || entry.id,
      lead: agents[agents.length - 1],
      members: agents,
    })
  }
  return teams.sort((a, b) => a.name.localeCompare(b.name))
}
