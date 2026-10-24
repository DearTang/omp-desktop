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
import {
  importTeamFromMarket,
  isExpertImported,
  parsePersonaMarket,
  stripFrontmatter,
  type MarketExpert,
} from '@/services/omp/persona-market'
import {
  activePersona,
  composePersonaPrompt,
  createPersona,
  listPersonas,
  resetPersonasForTest,
  selectPersona,
} from '@/stores/modules/omp-personas'

const saveSubagentMock = vi.hoisted(() => vi.fn<(draft: SubagentDraft) => Promise<unknown>>(async () => undefined))

vi.mock('@/api/omp/commands', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/api/omp/commands')>()
  return { ...actual, saveSubagent: saveSubagentMock }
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

/** 按 URL 分派：主理人 / 成员各给一份带 frontmatter 的正文 */
function stubTeamFetch(failMember?: string): void {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL) => {
      const url = typeof input === 'string' ? input : input.toString()
      if (url.includes('expert_center.json')) throw new Error('manifest not expected here')
      if (url.endsWith('cloud-q.md') && failMember === 'cloud-q') throw new Error('member down')
      const name = url.split('/').pop() ?? 'x'
      const text = `---\nname: ${name.replace('.md', '')}\ndescription: 成员描述 ${name}\n---\n\n# ${name}\n\n正文`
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

    // 子智能体：两个成员各一次，主理人不落（它就是人格）
    expect(saveSubagentMock).toHaveBeenCalledTimes(2)
    const drafts = saveSubagentMock.mock.calls.map((call) => call[0] as SubagentDraft)
    expect(drafts.map((draft) => draft.name)).toEqual(['cloud-q', 'andon-q'])
    // 正文剥掉 frontmatter；描述取 frontmatter 的 description
    expect(drafts[0].description).toContain('cloud-q.md')
    expect(drafts[0].systemPrompt.startsWith('# cloud-q.md')).toBe(true)
    expect(drafts[0].systemPrompt).not.toContain('description:')

    expect(result.installedMembers).toEqual(['CloudQ', 'AndonQ'])
    expect(result.failedMembers).toEqual([])
  })

  it('一个成员失败不阻塞其他成员，失败名单带回界面', async () => {
    stubTeamFetch('cloud-q')
    const result = await importTeamFromMarket('workbuddy', teamExpert())
    // 人格照样装上（主理人正文没失败）
    expect(result.personaId).toBeTruthy()
    expect(result.installedMembers).toEqual(['AndonQ'])
    expect(result.failedMembers).toEqual(['CloudQ'])
    // 失败的成员根本没走到 saveSubagent（正文就拉不到），只成功那个落了一次
    expect(saveSubagentMock).toHaveBeenCalledTimes(1)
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
