/**
 * 专家角色库：索引宽解析、缓存「失败不致失效」、批量导入语义、团队名册导入。
 *
 * 关注几件容易出错的事：
 * - **名字必须是 kebab id**：中文名有两组重名、四个含 `/`（会被当路径分隔符），
 *   所以 omp 的子智能体名一律用清单里的 id，中文名只进 description。
 * - **失败绝不写坏缓存**：拉取或解析出错时旧清单原地不动。
 * - **不覆盖同名条目**：已装过的按「跳过」回报，静默覆盖会吃掉用户自己的定义。
 * - **二级目录靠章节推**：中文索引的 `### Unity` 决定 `/game-development/unity/…`，
 *   而营销部的中文子节 kebab 后为空、必须平铺。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SubagentDraft } from '@/api/omp/commands'
import {
  buildExpertLibrary,
  expertChannelOf,
  fetchExpertLibrary,
  importExpertTeam,
  importExperts,
  listExpertChannels,
  parseReadmeIndex,
  parseRunbooks,
  readExpertCache,
  resetExpertLibraryForTest,
  type ExpertChannel,
  type ExpertRunbook,
} from '@/services/omp/expert-library'

const saveSubagentMock = vi.hoisted(() => vi.fn<(draft: SubagentDraft) => Promise<unknown>>(async () => undefined))
const saveWorkflowMock = vi.hoisted(() => vi.fn(async () => undefined))

vi.mock('@/api/omp/commands', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/api/omp/commands')>()
  return { ...actual, saveSubagent: saveSubagentMock, saveWorkflow: saveWorkflowMock }
})

const CHANNEL = 'agency-zh'

/** 一段索引 Markdown：两个部门、一个英文子节、若干坏行 */
const INDEX = [
  '## 项目概览',
  '',
  '本项目收录了若干角色。',
  '',
  '## 工程部 (Engineering)',
  '',
  '| Agent ID | 中文名 | 描述 | 来源 |',
  '|----------|--------|------|------|',
  '| `engineering-frontend-developer` | 前端开发者 | 精通 React/Vue 的前端专家 | 翻译 |',
  '| `engineering-backend-architect` | 后端架构师 | API 设计与数据库架构 | 翻译 |',
  '| broken-row-without-id | 缺 id | 这一行的 id 没有反引号包裹 | 翻译 |',
  '| `中文名不是合法id` | 中文 id | 这行不该被收进来 | 翻译 |',
  '| `engineering-empty-name` |  | 名称为空 | 翻译 |',
  '',
  '## 游戏开发部 (Game Development)',
  '',
  '| Agent ID | 中文名 | 描述 | 来源 |',
  '|----------|--------|------|------|',
  '| `game-designer` | 游戏设计师 | 系统设计与经济平衡 | 翻译 |',
  '',
  '### Unity',
  '',
  '| Agent ID | 中文名 | 描述 | 来源 |',
  '|----------|--------|------|------|',
  '| `unity-architect` | Unity 架构师 | 数据驱动模块化设计 | 翻译 |',
  '',
  '## 营销部 (Marketing)',
  '',
  '### 国内平台',
  '',
  '| Agent ID | 中文名 | 描述 | 来源 |',
  '|----------|--------|------|------|',
  '| `marketing-x-twitter-intelligence-analyst` | X/Twitter 情报分析师 | 社交平台情报 | 原创 |',
  '',
  '## 统计摘要',
  '',
  '| 角色 | 数量 |',
].join('\n')
/** unpkg ?meta 形态的文件清单（含二级目录与一个清单里没有的文件） */
const FILE_LIST = {
  files: [
    { path: '/engineering/engineering-frontend-developer.md', type: 'file' },
    { path: '/engineering/engineering-backend-architect.md', type: 'file' },
    { path: '/game-development/game-designer.md', type: 'file' },
    { path: '/game-development/unity/unity-architect.md', type: 'file' },
    { path: '/marketing/marketing-x-twitter-intelligence-analyst.md', type: 'file' },
    { path: '/README.md', type: 'file' },
    { path: '/package/package.json', type: 'file' },
  ],
}

/** 上游 README 的 Roster 段（含四级标题与 roster 之后的干扰章节） */
const README = [
  '# The Agency',
  '',
  '## ⚡ Quick Start',
  '',
  '| x | y |',
  '|---|---|',
  '| [Fake](engineering/fake-before-roster.md) | 不该被收进来 | 同上 |',
  '',
  '## 🎨 The Agency Roster',
  '',
  '### 💻 Engineering Division',
  '',
  '| Agent | Specialty | When to Use |',
  '|-------|-----------|-------------|',
  '| 🎨 [Frontend Developer](engineering/engineering-frontend-developer.md) | React/Vue, UI implementation | Modern web apps |',
  '| 🔧 [I18n Engineer](engineering/engineering-i18n-engineer.md) | ICU MessageFormat, RTL | Translation-ready apps |',
  '',
  '### 🎮 Game Development Division',
  '',
  'Building worlds.',
  '',
  '#### Cross-Engine Agents (Engine-Agnostic)',
  '',
  '| Agent | Specialty | When to Use |',
  '|-------|-----------|-------------|',
  '| 🎯 [Game Designer](game-development/game-designer.md) | Systems design | Designing mechanics |',
  '| 🏛️ [Unity Architect](game-development/unity/unity-architect.md) | Data-driven modules | Unity projects |',
  '',
  '## 🎯 Real-World Use Cases',
  '',
  '### Scenario 1: Building a Startup MVP',
  '',
  '| Agent | Specialty | When to Use |',
  '|-------|-----------|-------------|',
  '| 😀 [Ghost](engineering/ghost.md) | 不该被收进来 | 同上 |',
].join('\n')

function stubFetch(handler: (url: string) => Promise<Response> | Response): void {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL) => {
      const url = typeof input === 'string' ? input : input.toString()
      return handler(url)
    }),
  )
}

function textResponse(text: string, ok = true, status = 200): Response {
  return {
    ok,
    status,
    headers: new Headers({ 'content-type': 'text/markdown' }),
    json: async () => JSON.parse(text),
    text: async () => text,
  } as Response
}

function jsonResponse(payload: unknown, ok = true, status = 200): Response {
  return {
    ok,
    status,
    headers: new Headers({ 'content-type': 'application/json' }),
    json: async () => payload,
    text: async () => JSON.stringify(payload),
  } as Response
}

/** 索引正常的取数桩（中文仓没有文件清单地址，不会再请求 ?meta） */
function stubOkFetch(): void {
  stubFetch((url) => {
    if (url.includes('AGENT-LIST.md')) return textResponse(INDEX)
    return textResponse('unreachable')
  })
}

/** 一份角色正文（含 frontmatter） */
function roleFile(name: string, description: string, body: string): string {
  return `---\nname: ${name}\ndescription: ${description}\nemoji: 💻\ncolor: cyan\n---\n\n${body}\n`
}

beforeEach(() => {
  resetExpertLibraryForTest()
  saveSubagentMock.mockClear()
  saveSubagentMock.mockResolvedValue(undefined)
  saveWorkflowMock.mockClear()
  saveWorkflowMock.mockResolvedValue(undefined)
  vi.unstubAllGlobals()
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('渠道', () => {
  it('默认只展示中文渠道（英文渠道的正文只能从 GitHub 走，国内时通时不通）', () => {
    expect(listExpertChannels('zh').map((item) => item.id)).toEqual(['agency-zh'])
    // 备用渠道仍可按 id 解析到：历史导入与缓存不能因默认收起而失效
    expect(expertChannelOf('agency-en')?.promptBase).toContain('jsdelivr')
  })

  it('中文渠道走 GitHub main 而不是 npm 包（npm 停在 1.4.0，少 52 条）', () => {
    const channel = expertChannelOf(CHANNEL)!
    expect(channel.indexUrl).toContain('agency-agents-zh@main')
    // 没有文件清单地址：jsdelivr 的 data API 只覆盖 182/328，路径改由章节推导
    expect(channel.fileListUrl).toBe('')
  })

  it('英文渠道改读上游 README（Roster 表格自带真实路径）', () => {
    const channel = expertChannelOf('agency-en')!
    expect(channel.indexFormat).toBe('readme')
    expect(channel.indexUrl).toContain('msitarzewski/agency-agents@main/README.md')
  })

  it('渠道名跟随界面语言', () => {
    expect(listExpertChannels('zh')[0].name).toContain('中文版')
    expect(listExpertChannels('en')[0].name).toContain('Chinese')
  })

  it('未知渠道 id 一律拒绝，不猜默认渠道', () => {
    expect(expertChannelOf('nope')).toBeNull()
  })
})

describe('中文索引宽解析', () => {
  it('按部门分节抽出角色，坏行逐条跳过而不整表失败', () => {
    const channel = expertChannelOf(CHANNEL)!
    const library = buildExpertLibrary(channel, INDEX, FILE_LIST)
    expect(library.entries.map((item) => item.id)).toEqual([
      'engineering-frontend-developer',
      'engineering-backend-architect',
      'game-designer',
      'unity-architect',
      'marketing-x-twitter-intelligence-analyst',
    ])
    expect(library.departments.map((item) => item.id)).toEqual(['engineering', 'game-development', 'marketing'])
  })

  it('部门计数按解析结果统计，不是上游自述的总数', () => {
    const channel = expertChannelOf(CHANNEL)!
    const library = buildExpertLibrary(channel, INDEX, FILE_LIST)
    expect(library.departments.find((item) => item.id === 'engineering')?.count).toBe(2)
    expect(library.departments.find((item) => item.id === 'game-development')?.count).toBe(2)
    expect(library.departments.find((item) => item.id === 'marketing')?.count).toBe(1)
  })

  it('英文子节决定二级目录：### Unity → /game-development/unity/…', () => {
    const channel = expertChannelOf(CHANNEL)!
    const library = buildExpertLibrary(channel, INDEX, null)
    expect(library.entries.find((item) => item.id === 'unity-architect')?.promptFile).toBe(
      '/game-development/unity/unity-architect.md',
    )
    // 子节之前的行必须平铺，不能被后面的 Unity 章节污染
    expect(library.entries.find((item) => item.id === 'game-designer')?.promptFile).toBe(
      '/game-development/game-designer.md',
    )
  })

  it('中文子节 kebab 后为空 → 平铺，不产生空目录段', () => {
    const channel = expertChannelOf(CHANNEL)!
    const library = buildExpertLibrary(channel, INDEX, null)
    expect(library.entries.find((item) => item.id === 'marketing-x-twitter-intelligence-analyst')?.promptFile).toBe(
      '/marketing/marketing-x-twitter-intelligence-analyst.md',
    )
  })

  it('文件清单可用时以清单为准（历史渠道仍走这条路）', () => {
    const channel: ExpertChannel = { ...expertChannelOf(CHANNEL)!, fileListUrl: 'x' }
    const library = buildExpertLibrary(channel, INDEX, FILE_LIST)
    // 清单里没有的角色不展示：正文必然 404
    expect(library.entries.map((item) => item.id)).toContain('unity-architect')
    expect(library.entries.length).toBe(5)
  })
})

describe('上游 README 解析', () => {
  it('只解析 Roster 段：之前的 Quick Start 与之后的 Scenario 都不进清单', () => {
    const entries = parseReadmeIndex(README)
    expect(entries.map((item) => item.id)).toEqual([
      'engineering-frontend-developer',
      'engineering-i18n-engineer',
      'game-designer',
      'unity-architect',
    ])
  })

  it('表格里的真实路径直接用作 promptFile（含二级目录）', () => {
    const entries = parseReadmeIndex(README)
    expect(entries.find((item) => item.id === 'unity-architect')?.promptFile).toBe(
      '/game-development/unity/unity-architect.md',
    )
  })

  it('四级标题不重置部门：Cross-Engine Agents 之后的角色仍属游戏开发部', () => {
    const entries = parseReadmeIndex(README)
    const unity = entries.find((item) => item.id === 'unity-architect')
    expect(unity?.deptId).toBe('game-development')
    expect(unity?.deptName).toBe('Game Development')
  })

  it('描述由专长与适用场景合成，两者都空则跳过该行', () => {
    const entries = parseReadmeIndex(README)
    expect(entries.find((item) => item.id === 'engineering-frontend-developer')?.description).toBe(
      'React/Vue, UI implementation；Modern web apps',
    )
    const empty = parseReadmeIndex(['## 🎨 The Agency Roster', '### X Division', '| [A](x/a.md) |  |  |'].join('\n'))
    expect(empty).toEqual([])
  })

  it('没有 Roster 段时返回空数组（不把整份 README 当清单）', () => {
    expect(parseReadmeIndex('# Title\n\n## Other\n\n| [A](x/a.md) | s | w |')).toEqual([])
  })
})

describe('清单缓存：失败不致失效', () => {
  it('成功后写入缓存，可原样读回', async () => {
    stubOkFetch()
    const library = await fetchExpertLibrary(CHANNEL)
    expect(library.entries.length).toBe(5)
    const cached = readExpertCache(CHANNEL)
    expect(cached?.library.entries.length).toBe(5)
    expect(cached?.fetchedAt).toBeGreaterThan(0)
  })

  it('拉取失败时旧缓存原地不动（核心不变量）', async () => {
    stubOkFetch()
    await fetchExpertLibrary(CHANNEL)
    const before = readExpertCache(CHANNEL)

    stubFetch(() => {
      throw new Error('network down')
    })
    await expect(fetchExpertLibrary(CHANNEL)).rejects.toThrow()
    const after = readExpertCache(CHANNEL)
    expect(after?.library.entries.length).toBe(before?.library.entries.length)
    expect(after?.fetchedAt).toBe(before?.fetchedAt)
  })

  it('空清单不当成功（上游改版时不能把好缓存换成空）', async () => {
    stubFetch((url) => {
      if (url.includes('AGENT-LIST.md')) return textResponse('## 没有任何表格的章节 (Nothing)\n')
      return textResponse('unreachable')
    })
    await expect(fetchExpertLibrary(CHANNEL)).rejects.toThrow()
    expect(readExpertCache(CHANNEL)).toBeNull()
  })
})

describe('批量导入', () => {
  it('用清单 id 当子智能体名，中文名进 description，正文去掉 frontmatter', async () => {
    const channel = expertChannelOf(CHANNEL)!
    const library = buildExpertLibrary(channel, INDEX, null)
    const target = library.entries[0]
    stubFetch(() => textResponse(roleFile('前端开发者', '精通 React/Vue 的前端专家', '## 你的身份\n\n你是前端开发者。')))

    const result = await importExperts(CHANNEL, [target], new Set())

    expect(result.installed).toEqual(['engineering-frontend-developer'])
    expect(saveSubagentMock).toHaveBeenCalledTimes(1)
    const draft = saveSubagentMock.mock.calls[0][0]
    expect(draft.name).toBe('engineering-frontend-developer')
    expect(draft.description).toContain('前端开发者')
    expect(draft.description).toContain('精通 React/Vue 的前端专家')
    expect(draft.systemPrompt).toContain('你是前端开发者')
    expect(draft.systemPrompt).not.toContain('emoji')
    // Agency 正文没有 tools 字段：省略即继承父会话工具集
    expect(draft.tools).toBeUndefined()
  })

  it('Claude 生态的工具名翻成 omp 注册名，model 一律丢弃', async () => {
    const channel = expertChannelOf(CHANNEL)!
    const target = buildExpertLibrary(channel, INDEX, null).entries[0]
    stubFetch(() =>
      textResponse(
        [
          '---',
          'name: Volt Agent',
          'description: Claude 生态的角色',
          'tools: Read, Write, Bash, WebFetch, TeamCreate',
          'model: sonnet',
          '---',
          '',
          '正文',
        ].join('\n'),
      ),
    )

    await importExperts(CHANNEL, [target], new Set())

    const draft = saveSubagentMock.mock.calls[0][0]
    // TeamCreate 在 omp 不存在 → 整条丢弃；其余按别名映射
    expect(draft.tools).toEqual(['read', 'write', 'bash'])
    // model 字段不读：sonnet 在 omp 无对应别名
    expect(draft.model).toBeUndefined()
  })

  it('已装过的同名条目跳过，不覆盖（覆盖会吃掉用户自己的定义）', async () => {
    const channel = expertChannelOf(CHANNEL)!
    const library = buildExpertLibrary(channel, INDEX, null)
    stubFetch(() => textResponse(roleFile('名', '描述', '正文')))

    const result = await importExperts(CHANNEL, library.entries, new Set(['engineering-frontend-developer']))

    expect(result.skipped).toEqual(['engineering-frontend-developer'])
    expect(result.installed).toHaveLength(4)
    expect(saveSubagentMock).toHaveBeenCalledTimes(4)
  })

  it('单条失败不影响其他条，失败名单带回界面', async () => {
    const channel = expertChannelOf(CHANNEL)!
    const library = buildExpertLibrary(channel, INDEX, null)
    stubFetch((url) => {
      if (url.includes('engineering-backend-architect')) return textResponse('nope', false, 404)
      return textResponse(roleFile('名', '描述', '正文'))
    })

    const result = await importExperts(CHANNEL, library.entries, new Set())

    expect(result.failed).toEqual(['engineering-backend-architect'])
    expect(result.installed.length).toBe(4)
  })

  it('未知渠道不静默成功：全部记为失败', async () => {
    const result = await importExperts('nope', [], new Set())
    expect(result.installed).toEqual([])
  })
})

describe('团队名册', () => {
  const RUNBOOKS = {
    runbooks: [
      {
        slug: 'startup-mvp',
        title: 'Startup MVP Build',
        mode: 'NEXUS-Sprint',
        summary: 'Idea to live product.',
        roster: [
          { group: 'Core Team', activation: 'always', agents: ['engineering-frontend-developer', 'game-designer'] },
          { group: 'QA', activation: 'phase', agents: ['game-designer', 'unity-architect'] },
        ],
      },
      { slug: '', title: '无 slug', roster: [{ agents: ['x'] }] },
      { slug: 'empty', title: '空名册', roster: [{ agents: [] }] },
      { slug: 'broken', title: '坏结构', roster: 'not-an-array' },
    ],
  }

  it('解析名册：跨组去重保序，缺 slug / 空名册 / 坏结构都跳过', () => {
    const runbooks = parseRunbooks(RUNBOOKS)
    expect(runbooks).toHaveLength(1)
    expect(runbooks[0].slug).toBe('startup-mvp')
    expect(runbooks[0].agents).toEqual([
      'engineering-frontend-developer',
      'game-designer',
      'unity-architect',
    ])
    expect(runbooks[0].mode).toBe('NEXUS-Sprint')
  })

  it('结构不对时返回空数组而不是抛错', () => {
    expect(parseRunbooks(null)).toEqual([])
    expect(parseRunbooks({})).toEqual([])
    expect(parseRunbooks({ runbooks: 'x' })).toEqual([])
  })

  it('整队导入：成员带 team-runbook- 前缀，主理人 spawns 只含本团成员，并生成工作流', async () => {
    const channel = expertChannelOf(CHANNEL)!
    const library = buildExpertLibrary(channel, INDEX, null)
    const runbook: ExpertRunbook = parseRunbooks(RUNBOOKS)[0]
    stubFetch(() => textResponse(roleFile('角色', '描述', '正文')))

    const result = await importExpertTeam(CHANNEL, runbook, library, new Set(), { cwd: 'F:/work/demo' })

    // 名册首位当主理人，其余是成员
    expect(result.installed).toEqual([
      'team-runbook-startup-mvp-game-designer',
      'team-runbook-startup-mvp-unity-architect',
    ])
    expect(result.leadAgentName).toBe('team-runbook-startup-mvp-lead')
    expect(result.workflowId).toBe('team-runbook-startup-mvp')

    const lead = saveSubagentMock.mock.calls.find((call) => call[0].name.endsWith('-lead'))?.[0]
    expect(lead?.spawns).toBe(
      'team-runbook-startup-mvp-game-designer,team-runbook-startup-mvp-unity-architect',
    )
    expect(lead?.systemPrompt).toContain('编排纪律')
    // 成员正文带 omp 适配段（覆盖上游的平台工具话术）
    const member = saveSubagentMock.mock.calls.find((call) => call[0].name.endsWith('-game-designer'))?.[0]
    expect(member?.systemPrompt).toContain('omp 运行时适配')
    expect(saveWorkflowMock).toHaveBeenCalledTimes(1)
  })

  it('名册首位的角色解析不到时，不把第一个成员顶成主理人', async () => {
    const channel = expertChannelOf(CHANNEL)!
    const library = buildExpertLibrary(channel, INDEX, null)
    // 上游改了协调者 id、本地索引还没跟上：成员仍应装上，主理人与工作流跳过
    const runbook: ExpertRunbook = {
      slug: 'drift',
      title: 'Drift Team',
      summary: '',
      mode: '',
      agents: ['not-in-library', 'game-designer'],
    }
    stubFetch(() => textResponse(roleFile('角色', '描述', '正文')))

    const result = await importExpertTeam(CHANNEL, runbook, library, new Set(), { cwd: 'F:/work/demo' })

    expect(result.installed).toEqual(['team-runbook-drift-game-designer'])
    expect(result.leadAgentName).toBe('')
    expect(result.workflowSkipReason).toBe('lead-missing')
    expect(saveSubagentMock.mock.calls.some((call) => call[0].name === 'team-runbook-drift-lead')).toBe(false)
    expect(saveWorkflowMock).not.toHaveBeenCalled()
  })

  it('主理人已存在时复用，不覆盖用户改过的定义（与成员同一契约）', async () => {
    const channel = expertChannelOf(CHANNEL)!
    const library = buildExpertLibrary(channel, INDEX, null)
    const runbook = parseRunbooks(RUNBOOKS)[0]
    stubFetch(() => textResponse(roleFile('角色', '描述', '正文')))

    const result = await importExpertTeam(
      CHANNEL,
      runbook,
      library,
      new Set(['team-runbook-startup-mvp-lead']),
      { cwd: 'F:/work/demo' },
    )

    expect(result.leadAgentName).toBe('team-runbook-startup-mvp-lead')
    expect(
      saveSubagentMock.mock.calls.some((call) => call[0].name === 'team-runbook-startup-mvp-lead'),
    ).toBe(false)
    // 主理人可复用 → 工作流照常生成
    expect(result.workflowId).toBe('team-runbook-startup-mvp')
  })

  it('团队导入保留角色正文里的 tools 白名单（与单条导入同口径）', async () => {
    const channel = expertChannelOf(CHANNEL)!
    const library = buildExpertLibrary(channel, INDEX, null)
    const runbook = parseRunbooks(RUNBOOKS)[0]
    stubFetch(() =>
      textResponse(
        ['---', 'name: 角色', 'description: 描述', 'tools: Read, Grep, TeamCreate', '---', '', '正文'].join('\n'),
      ),
    )

    await importExpertTeam(CHANNEL, runbook, library, new Set(), { cwd: 'F:/work/demo' })

    expect(saveSubagentMock.mock.calls.length).toBeGreaterThan(0)
    for (const call of saveSubagentMock.mock.calls) {
      // TeamCreate 在 omp 不存在 → 整条丢弃；其余按别名映射
      expect(call[0].tools).toEqual(['read', 'grep'])
    }
  })

  it('没有工作区时不生成工作流，成员与主理人照装', async () => {
    const channel = expertChannelOf(CHANNEL)!
    const library = buildExpertLibrary(channel, INDEX, null)
    const runbook = parseRunbooks(RUNBOOKS)[0]
    stubFetch(() => textResponse(roleFile('角色', '描述', '正文')))

    const result = await importExpertTeam(CHANNEL, runbook, library, new Set())

    expect(result.installed.length).toBe(2)
    expect(result.workflowId).toBe('')
    expect(result.workflowSkipReason).toBe('no-workspace')
    expect(saveWorkflowMock).not.toHaveBeenCalled()
  })

  it('名册成员一个都解析不到时不做任何写入', async () => {
    const channel = expertChannelOf(CHANNEL)!
    const library = buildExpertLibrary(channel, INDEX, null)
    const runbook: ExpertRunbook = { ...parseRunbooks(RUNBOOKS)[0], agents: ['not-in-index'] }
    stubFetch(() => textResponse(roleFile('角色', '描述', '正文')))

    const result = await importExpertTeam(CHANNEL, runbook, library, new Set(), { cwd: 'F:/work/demo' })

    expect(result.installed).toEqual([])
    expect(saveSubagentMock).not.toHaveBeenCalled()
    expect(saveWorkflowMock).not.toHaveBeenCalled()
  })
})
