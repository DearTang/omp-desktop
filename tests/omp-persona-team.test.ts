/**
 * 团队型专家导入：
 * - manifest 宽解析保留 expertType 与 members（单人专家 members 为空数组）；
 * - 团队导入：主理人正文 → 人格（origin 记团队与成员名），成员正文 → 子智能体；
 * - 成员失败不阻塞其他成员，失败名单带回界面；
 * - 已导入判重对团队与单人都正确；
 * - workflow 运行时选项带上人格文本。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SubagentDraft } from '@/api/omp/commands'
import type { WorkflowDefinition } from '@/api/omp/types'
import {
  importTeamFromMarket,
  isExpertImported,
  parsePersonaMarket,
  stripFrontmatter,
  type MarketExpert,
} from '@/services/omp/persona-market'
import { analyzeWorkflowDefinition } from '@/services/omp/workflow-definition'
import {
  activePersona,
  composePersonaPrompt,
  createPersona,
  listPersonas,
  resetPersonasForTest,
  selectPersona,
} from '@/stores/modules/omp-personas'

const saveSubagentMock = vi.hoisted(() => vi.fn<(draft: SubagentDraft) => Promise<unknown>>(async () => undefined))
const saveWorkflowMock = vi.hoisted(() => vi.fn<(...args: unknown[]) => Promise<unknown>>(async () => undefined))

vi.mock('@/api/omp/commands', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/api/omp/commands')>()
  return { ...actual, saveSubagent: saveSubagentMock, saveWorkflow: saveWorkflowMock }
})

/** 一个团队 manifest（3 成员：主理人 + 2 位成员） */
function teamManifest(): unknown {
  return {
    categories: [{ id: '13-TencentZone', name: { zh: '腾讯专区', en: 'Tencent Zone' } }],
    experts: [
      {
        id: 'CloudOpsTeam',
        categoryId: '13-TencentZone',
        displayName: { zh: '腾讯云技术支持', en: 'Cloud Ops Team' },
        profession: { zh: '运维团队', en: 'Ops Team' },
        description: { zh: '三位专家的运维团队', en: 'Ops team' },
        promptFile: '/plugins/cloud-ops-team/agents/cloud-ops-team-lead.md',
        expertType: 'team',
        members: [
          { id: 'cloud-ops-team-lead', displayName: { zh: '首席技术支持官' }, profession: { zh: '首席技术支持官' }, promptFile: '/plugins/cloud-ops-team/agents/cloud-ops-team-lead.md', role: 'lead' },
          { id: 'cloud-q', displayName: { zh: 'CloudQ' }, profession: { zh: 'DevOps 专家' }, promptFile: '/plugins/cloud-ops-team/agents/cloud-q.md', role: 'member' },
          { id: 'andon-q', displayName: { zh: 'AndonQ' }, profession: { zh: '售后专家' }, promptFile: '/plugins/cloud-ops-team/agents/andon-q.md', role: 'member' },
        ],
      },
      {
        id: 'SoloExpert',
        displayName: { zh: '单人专家' },
        profession: { zh: '专家' },
        description: { zh: '描述' },
        promptFile: '/plugins/solo/agents/solo.md',
        expertType: 'agent',
      },
    ],
  }
}

/** 最近一次 stubTeamFetch：第 2 个请求是否在第 1 个请求 resolve 前发起（并行判定，无真实定时器） */
let lastFetchOverlapped = false

/**
 * 按 URL 分派：主理人 / 成员各给一份带 frontmatter 的正文。
 * 并发判定不靠延迟：每个请求链 resolve 后用 microtask 标记 settled；串行拉取时
 * 第 2 个 fetch 必然始于第 1 个整链结束之后（settled 已置位），并行拉取时
 * Promise.all 的同步 map 会在第 1 个链 resolve 前发起第 2 个（断言锚点）。
 */
function stubTeamFetch(failMember?: string, failAll?: boolean): void {
  let started = 0
  const settled: boolean[] = []
  lastFetchOverlapped = false
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL) => {
      const index = started++
      // 发起本请求时若还有未 settle 的前序请求（主理人正文已被完整 await、必然
      // settled，不参与判定），说明成员正文是并行发起的。按下标显式遍历：
      // settled 是稀疏数组，slice 会把未置位的尾巴整段丢掉
      for (let prior = 0; prior < index; prior++) {
        if (!settled[prior]) lastFetchOverlapped = true
      }
      const url = typeof input === 'string' ? input : input.toString()
      if (url.includes('expert_center.json')) {
        Promise.resolve().then(() => (settled[index] = true))
        throw new Error('manifest not expected here')
      }
      const memberFiles = ['cloud-q.md', 'andon-q.md']
      if (
        (failAll && memberFiles.some((file) => url.endsWith(file))) ||
        (url.endsWith('cloud-q.md') && failMember === 'cloud-q')
      ) {
        Promise.resolve().then(() => (settled[index] = true))
        throw new Error('member down')
      }
      const name = url.split('/').pop() ?? 'x'
      const text = `---\nname: ${name.replace('.md', '')}\ndescription: 成员描述 ${name}\n---\n\n# ${name}\n\n正文`
      Promise.resolve().then(() => (settled[index] = true))
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'text/markdown' }),
        text: async () => text,
        json: async () => JSON.parse(text),
      } as Response
    }),
  )
}

function teamExpert(): MarketExpert {
  return parsePersonaMarket(teamManifest(), 'zh').experts[0]
}

beforeEach(() => {
  resetPersonasForTest()
  saveSubagentMock.mockReset()
  saveSubagentMock.mockResolvedValue(undefined)
  saveWorkflowMock.mockReset()
  saveWorkflowMock.mockResolvedValue(undefined)
  vi.unstubAllGlobals()
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('团队 manifest 宽解析', () => {
  it('团队专家带 members，单人专家 members 为空数组', () => {
    const experts = parsePersonaMarket(teamManifest(), 'zh').experts
    const team = experts.find((item) => item.id === 'CloudOpsTeam')
    const solo = experts.find((item) => item.id === 'SoloExpert')
    expect(team?.expertType).toBe('team')
    expect(team?.members.map((item) => item.id)).toEqual(['cloud-ops-team-lead', 'cloud-q', 'andon-q'])
    expect(team?.members.find((item) => item.role === 'lead')?.id).toBe('cloud-ops-team-lead')
    // 单人专家一律空数组（UI 靠 expertType 分岔，不靠字段存在性猜）
    expect(solo?.expertType).toBe('agent')
    expect(solo?.members).toEqual([])
  })

  it('缺 id 或缺 promptFile 的成员被跳过，其余保留', () => {
    const parsed = parsePersonaMarket(
      {
        experts: [
          {
            id: 'T',
            promptFile: '/p/lead.md',
            expertType: 'team',
            members: [
              { id: 'ok', promptFile: '/p/ok.md', role: 'member' },
              { id: 'no-file', role: 'member' },
              { promptFile: '/p/no-id.md', role: 'member' },
              'garbage',
            ],
          },
        ],
      },
      'zh',
    )
    expect(parsed.experts[0].members.map((item) => item.id)).toEqual(['ok'])
  })

  it('expertType 不是 team 时即使有 members 也不认（防脏数据）', () => {
    const parsed = parsePersonaMarket(
      { experts: [{ id: 'X', promptFile: '/p/x.md', expertType: 'agent', members: [{ id: 'm', promptFile: '/p/m.md' }] }] },
      'zh',
    )
    expect(parsed.experts[0].members).toEqual([])
  })
})

describe('团队导入', () => {
  it('主理人落人格、成员落子智能体，origin 记团队与成员名', async () => {
    stubTeamFetch()
    const result = await importTeamFromMarket('workbuddy', teamExpert())

    // 人格：主理人正文，名称用团队展示名
    const persona = listPersonas().find((item) => item.id === result.personaId)
    expect(persona?.name).toBe('腾讯云技术支持')
    expect(persona?.source).toBe('market')
    expect(persona?.origin).toMatchObject({ expertId: 'workbuddy:CloudOpsTeam', profession: '运维团队' })
    // 成员名清单不含主理人（主理人就是人格本身）
    expect(persona?.origin?.team).toEqual(['CloudQ', 'AndonQ'])

    // 子智能体：两位成员（team- 前缀隔离跨团队重名）+ 主理人（spawns 只放本团）
    expect(saveSubagentMock).toHaveBeenCalledTimes(3)
    const drafts = saveSubagentMock.mock.calls.map((call) => call[0] as SubagentDraft)
    expect(drafts.map((draft) => draft.name)).toEqual([
      'team-cloud-ops-team-cloud-q',
      'team-cloud-ops-team-andon-q',
      'team-cloud-ops-team-lead',
    ])
    // 正文剥掉 frontmatter 再追加 omp 运行时覆盖段
    expect(drafts[0].description).toContain('【腾讯云技术支持】')
    expect(drafts[0].systemPrompt.startsWith('# cloud-q.md')).toBe(true)
    expect(drafts[0].systemPrompt).toContain('## omp 运行时适配')
    expect(drafts[0].systemPrompt).not.toContain('description:')
    // 主理人：spawns 白名单 = 本团成员 CSV，正文带名册与编排纪律
    const lead = drafts[2]
    expect(lead.spawns).toBe('team-cloud-ops-team-cloud-q,team-cloud-ops-team-andon-q')
    expect(lead.systemPrompt).toContain('team-cloud-ops-team-cloud-q')
    expect(lead.systemPrompt).toContain('编排纪律')

    expect(result.installedMembers).toEqual(['CloudQ', 'AndonQ'])
    expect(result.failedMembers).toEqual([])
    expect(result.leadAgentName).toBe('team-cloud-ops-team-lead')
    // 没传工作区：工作流不生成，skip code 带回界面（文案由 UI 映射 i18n）
    expect(result.workflowId).toBe('')
    expect(result.workflowSkipReason).toBe('no-workspace')
    expect(result.workflowError).toBeUndefined()
    // 成员正文并行拉取（串行退化会让这条立刻失败：修前必挂锚点）
    expect(lastFetchOverlapped).toBe(true)
  })

  it('全团成员都失败时不装名册为空的主理人，也不生成工作流', async () => {
    stubTeamFetch('cloud-q', true)
    const result = await importTeamFromMarket('workbuddy', teamExpert(), { cwd: 'F:/work/demo' })
    expect(result.failedMembers).toEqual(['CloudQ', 'AndonQ'])
    expect(result.installedMembers).toEqual([])
    // 空名册的主理人派不了任何人：一个子智能体都不该落盘（修前会多装一个废主理人）
    expect(saveSubagentMock).not.toHaveBeenCalled()
    expect(result.leadAgentName).toBe('')
    expect(result.workflowSkipReason).toBe('no-members')
    expect(saveWorkflowMock).not.toHaveBeenCalled()
  })

  it('一个成员失败不阻塞其他成员，失败名单带回界面且不进工作流', async () => {
    stubTeamFetch('cloud-q')
    const result = await importTeamFromMarket('workbuddy', teamExpert())
    // 人格照样装上（主理人正文没失败）
    expect(result.personaId).toBeTruthy()
    expect(result.installedMembers).toEqual(['AndonQ'])
    expect(result.failedMembers).toEqual(['CloudQ'])
    // 失败的成员没落盘；主理人 spawns 只放装上的成员
    const lead = saveSubagentMock.mock.calls
      .map((call) => call[0] as SubagentDraft)
      .find((draft) => draft.name.endsWith('-lead'))
    expect(lead?.spawns).toBe('team-cloud-ops-team-andon-q')
    expect(lead?.systemPrompt).not.toContain('team-cloud-ops-team-cloud-q')
  })

  it('传工作区时生成并保存合法的专家团工作流', async () => {
    stubTeamFetch()
    const result = await importTeamFromMarket('workbuddy', teamExpert(), { cwd: 'F:/work/demo' })
    expect(result.workflowError).toBeUndefined()
    expect(result.workflowId).toBe('team-cloud-ops-team')
    expect(saveWorkflowMock).toHaveBeenCalledTimes(1)
    const [cwd, definition, scope] = saveWorkflowMock.mock.calls[0] as [string, WorkflowDefinition, string]
    expect(cwd).toBe('F:/work/demo')
    expect(scope).toBe('user')
    // 生成的定义必须过真校验器，不靠生成器自说自话
    expect(analyzeWorkflowDefinition(definition).valid).toBe(true)
    const ids = definition.steps.map((step) => step.id)
    expect(ids).toEqual(['context', 'm0', 'm1', 'lead', 'report'])
    const leadStep = definition.steps.find((step) => step.id === 'lead')
    expect(leadStep?.agent).toBe('team-cloud-ops-team-lead')
    expect(leadStep?.dependsOn).toEqual(['m0', 'm1'])
    const memberAgents = definition.steps.filter((step) => step.id.startsWith('m')).map((step) => step.agent)
    expect(memberAgents).toEqual(['team-cloud-ops-team-cloud-q', 'team-cloud-ops-team-andon-q'])
  })

  it('主理人正文拉取失败时整体拒绝（不留半套）', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const url = typeof input === 'string' ? input : input.toString()
        if (url.endsWith('cloud-ops-team-lead.md')) throw new Error('lead down')
        return { ok: true, status: 200, headers: new Headers(), text: async () => '# m\n\n正文' } as Response
      }),
    )
    await expect(importTeamFromMarket('workbuddy', teamExpert())).rejects.toThrow('lead down')
    expect(listPersonas()).toHaveLength(0)
    expect(saveSubagentMock).not.toHaveBeenCalled()
  })

  it('导入后判重命中，不会重复导入', async () => {
    stubTeamFetch()
    await importTeamFromMarket('workbuddy', teamExpert())
    expect(isExpertImported('workbuddy', 'CloudOpsTeam')).toBe(true)
    // 单人专家的判重不受团队影响
    expect(isExpertImported('workbuddy', 'SoloExpert')).toBe(false)
  })

  it('导入后自动设为当前人格（调用方 selectPersona，这里验证可选中）', async () => {
    stubTeamFetch()
    const result = await importTeamFromMarket('workbuddy', teamExpert())
    selectPersona(result.personaId)
    expect(activePersona()?.origin?.team).toEqual(['CloudQ', 'AndonQ'])
  })
})

describe('人格进 workflow 运行时', () => {
  it('选中人格时注入文本带头正文，无选中时为空串', () => {
    expect(composePersonaPrompt('zh')).toBe('')
    createPersona('工作流指挥', '你是工作流编排者。')
    selectPersona(listPersonas()[0].id)
    const text = composePersonaPrompt('zh')
    expect(text).toContain('你是工作流编排者。')
    expect(text.startsWith('以下是你在这个会话中的角色定义')).toBe(true)
  })
})

describe('frontmatter 剥离（成员正文同样要走这条）', () => {
  it('剥掉开头 frontmatter，正文保留', () => {
    const raw = '---\nname: cloud-q\ndescription: x\n---\n\n# 正文\n\n内容'
    expect(stripFrontmatter(raw)).toBe('# 正文\n\n内容')
  })
})
