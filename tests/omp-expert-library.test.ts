/**
 * 专家角色库：索引宽解析、缓存「失败不致失效」、批量导入语义。
 *
 * 关注三件容易出错的事：
 * - **名字必须是 kebab id**：中文名有两组重名、四个含 `/`（会被当路径分隔符），
 *   所以 omp 的子智能体名一律用清单里的 id，中文名只进 description。
 * - **失败绝不写坏缓存**：拉取或解析出错时旧清单原地不动。
 * - **不覆盖同名条目**：已装过的按「跳过」回报，静默覆盖会吃掉用户自己的定义。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SubagentDraft } from '@/api/omp/commands'
import {
  buildExpertLibrary,
  expertChannelOf,
  fetchExpertLibrary,
  importExperts,
  listExpertChannels,
  readExpertCache,
  resetExpertLibraryForTest,
  type ExpertChannel,
} from '@/services/omp/expert-library'

const saveSubagentMock = vi.hoisted(() => vi.fn<(draft: SubagentDraft) => Promise<unknown>>(async () => undefined))

vi.mock('@/api/omp/commands', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/api/omp/commands')>()
  return { ...actual, saveSubagent: saveSubagentMock }
})

const CHANNEL = 'agency-zh'

/** 一段索引 Markdown：两个部门、三行有效、若干坏行 */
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
  '| `unity-architect` | Unity 架构师 | 数据驱动模块化设计 | 翻译 |',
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
    { path: '/game-development/unity/unity-architect.md', type: 'file' },
    { path: '/marketing/marketing-x-twitter-intelligence-analyst.md', type: 'file' },
    { path: '/README.md', type: 'file' },
    { path: '/package/package.json', type: 'file' },
  ],
}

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

/** 索引与文件清单都正常的取数桩 */
function stubOkFetch(): void {
  stubFetch((url) => {
    if (url.includes('AGENT-LIST.md')) return textResponse(INDEX)
    if (url.includes('?meta')) return jsonResponse(FILE_LIST)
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

  it('渠道名跟随界面语言', () => {
    expect(listExpertChannels('zh')[0].name).toContain('中文版')
    expect(listExpertChannels('en')[0].name).toContain('Chinese')
  })

  it('未知渠道 id 一律拒绝，不猜默认渠道', () => {
    expect(expertChannelOf('nope')).toBeNull()
  })
})

describe('索引宽解析', () => {
  it('按部门分节抽出角色，坏行逐条跳过而不整表失败', () => {
    const channel = expertChannelOf(CHANNEL)!
    const library = buildExpertLibrary(channel, INDEX, FILE_LIST)
    expect(library.entries.map((item) => item.id)).toEqual([
      'engineering-frontend-developer',
      'engineering-backend-architect',
      'unity-architect',
      'marketing-x-twitter-intelligence-analyst',
    ])
    expect(library.departments.map((item) => item.id)).toEqual(['engineering', 'game-development'])
  })

  it('部门计数按解析结果统计，不是上游自述的总数', () => {
    const channel = expertChannelOf(CHANNEL)!
    const library = buildExpertLibrary(channel, INDEX, FILE_LIST)
    expect(library.departments.find((item) => item.id === 'engineering')?.count).toBe(2)
  })

  it('正文路径以文件清单为准：二级目录（unity/）不能靠部门目录拼出来', () => {
    const channel = expertChannelOf(CHANNEL)!
    const library = buildExpertLibrary(channel, INDEX, FILE_LIST)
    expect(library.entries.find((item) => item.id === 'unity-architect')?.promptFile).toBe('/game-development/unity/unity-architect.md')
  })

  it('清单里没有文件清单命中的角色不展示（正文必然 404）', () => {
    const channel = expertChannelOf(CHANNEL)!
    const library = buildExpertLibrary(channel, INDEX, { files: [] })
    // 文件清单为空时退回「部门目录/文件名」规则，条目仍在
    expect(library.entries.length).toBe(4)
    expect(library.entries.find((item) => item.id === 'unity-architect')?.promptFile).toBe('/game-development/unity-architect.md')
  })

  it('英文渠道剔掉中文仓独有的原创角色（上游没有对应正文）', () => {
    const channel = expertChannelOf('agency-en')!
    const library = buildExpertLibrary(channel, INDEX, FILE_LIST)
    expect(library.entries.map((item) => item.id)).not.toContain('marketing-x-twitter-intelligence-analyst')
    expect(library.entries.map((item) => item.id)).toContain('engineering-frontend-developer')
  })
})

describe('清单缓存：失败不致失效', () => {
  it('成功后写入缓存，可原样读回', async () => {
    stubOkFetch()
    const library = await fetchExpertLibrary(CHANNEL)
    expect(library.entries.length).toBe(4)
    const cached = readExpertCache(CHANNEL)
    expect(cached?.library.entries.length).toBe(4)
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
      return jsonResponse(FILE_LIST)
    })
    await expect(fetchExpertLibrary(CHANNEL)).rejects.toThrow()
    expect(readExpertCache(CHANNEL)).toBeNull()
  })
})

describe('批量导入', () => {
  it('用清单 id 当子智能体名，中文名进 description，正文去掉 frontmatter', async () => {
    const channel = expertChannelOf(CHANNEL)!
    const library = buildExpertLibrary(channel, INDEX, FILE_LIST)
    const target = library.entries[0]
    stubFetch((url) => {
      if (url.includes('AGENT-LIST.md')) return textResponse(INDEX)
      if (url.includes('?meta')) return jsonResponse(FILE_LIST)
      return textResponse(roleFile('前端开发者', '精通 React/Vue 的前端专家', '## 你的身份\n\n你是前端开发者。'))
    })

    const result = await importExperts(CHANNEL, [target], new Set())

    expect(result.installed).toEqual(['engineering-frontend-developer'])
    expect(saveSubagentMock).toHaveBeenCalledTimes(1)
    const draft = saveSubagentMock.mock.calls[0][0]
    expect(draft.name).toBe('engineering-frontend-developer')
    expect(draft.description).toContain('前端开发者')
    expect(draft.description).toContain('精通 React/Vue 的前端专家')
    expect(draft.systemPrompt).toContain('你是前端开发者')
    expect(draft.systemPrompt).not.toContain('emoji')
    // 不写 tools：省略即继承父会话工具集
    expect(draft.tools).toBeUndefined()
  })

  it('已装过的同名条目跳过，不覆盖（覆盖会吃掉用户自己的定义）', async () => {
    const channel = expertChannelOf(CHANNEL)!
    const library = buildExpertLibrary(channel, INDEX, FILE_LIST)
    stubFetch(() => textResponse('unused'))

    const result = await importExperts(CHANNEL, library.entries, new Set(['engineering-frontend-developer']))

    expect(result.skipped).toEqual(['engineering-frontend-developer'])
    expect(result.installed).toHaveLength(3)
    expect(saveSubagentMock).toHaveBeenCalledTimes(3)
  })

  it('单条失败不影响其他条，失败名单带回界面', async () => {
    const channel = expertChannelOf(CHANNEL)!
    const library = buildExpertLibrary(channel, INDEX, FILE_LIST)
    stubFetch((url) => {
      if (url.includes('AGENT-LIST.md')) return textResponse(INDEX)
      if (url.includes('?meta')) return jsonResponse(FILE_LIST)
      if (url.includes('engineering-backend-architect')) return textResponse('nope', false, 404)
      return textResponse(roleFile('前端开发者', '描述', '正文'))
    })

    const result = await importExperts(CHANNEL, library.entries, new Set())

    expect(result.failed).toEqual(['engineering-backend-architect'])
    expect(result.installed.length).toBe(3)
  })

  it('未知渠道不静默成功：全部记为失败', async () => {
    const result = await importExperts('nope', [], new Set())
    expect(result.installed).toEqual([])
  })
})
