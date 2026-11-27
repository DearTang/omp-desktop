/**
 * AI 分支名：
 * 1. 模型输出清洗成合法分支名（代码块 / 引号 / 解释句 / 大写 / 空格 / 中文）；
 * 2. 与已有分支同名时补 -2、-3 后缀，保证 `git worktree add -b` 不会撞名；
 * 3. 空描述、空输出直接报错（调用方 toast，不静默回落）；
 * 4. 无论成败都 dispose 掉一次性会话进程。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ChatMessage } from '@/services/omp/transcript'

interface FakeSession {
  tabId: string
  state: {
    messages: ChatMessage[]
    status: { streaming: boolean; exited: boolean; sessionId: string }
  }
  start: ReturnType<typeof vi.fn>
  prompt: ReturnType<typeof vi.fn>
  dispose: ReturnType<typeof vi.fn>
}

const sequence: FakeSession[] = []

function makeFakeSession(reply: string): FakeSession {
  const messages: ChatMessage[] = []
  const session: FakeSession = {
    tabId: 'fake',
    state: {
      messages,
      status: { streaming: false, exited: false, sessionId: 'sid' },
    },
    start: vi.fn(async () => undefined),
    prompt: vi.fn(async () => {
      messages.push({ role: 'assistant', text: reply, streaming: false } as ChatMessage)
    }),
    dispose: vi.fn(),
  }
  return session
}

vi.mock('@/services/omp/rpc-client', () => ({
  OmpSession: class {
    constructor(tabId: string) {
      const created = sequence.shift() ?? makeFakeSession('')
      created.tabId = tabId
      return created as unknown as this
    }
  },
}))

let sanitizeBranchName: (raw: string) => string
let generateBranchName: (
  prompt: string,
  options?: { cwd?: string; model?: string; taken?: string[] },
) => Promise<string>

beforeEach(async () => {
  sequence.length = 0
  // 每个用例前重新装载被测模块：工厂闭包引用的 sequence 必须是同一批假会话
  ;({ sanitizeBranchName, generateBranchName } = await import('@/services/omp/branch-name'))
})

describe('sanitizeBranchName', () => {
  it('剥掉代码块与引号，只留分支名', () => {
    expect(sanitizeBranchName('```\nfeat/sidebar-red-dot\n```')).toBe('feat/sidebar-red-dot')
    expect(sanitizeBranchName('"fix/login-crash"')).toBe('fix/login-crash')
  })

  it('只取第一行与第一个 token（模型常跟一句解释）', () => {
    expect(sanitizeBranchName('feat/git-panel — 新增分支面板\n说明')).toBe('feat/git-panel')
    expect(sanitizeBranchName('分支名：Fix-Sidebar-Red-Dot')).toBe('fix-sidebar-red-dot')
  })

  it('大写转小写、非法字符折成分隔符、去首尾分隔符', () => {
    expect(sanitizeBranchName('Feat: 侧栏 红点!')).toBe('feat')
    expect(sanitizeBranchName('///feat//x///')).toBe('feat/x')
    expect(sanitizeBranchName('-fix-a-')).toBe('fix-a')
  })

  it('纯中文 / 空白 / HEAD 判为无法使用', () => {
    expect(sanitizeBranchName('修复侧栏红点')).toBe('')
    expect(sanitizeBranchName('   ')).toBe('')
    expect(sanitizeBranchName('HEAD')).toBe('')
  })

  it('超长名按上限截断', () => {
    const long = sanitizeBranchName(`feat/${'a'.repeat(80)}`)
    expect(long.length).toBe(48)
    expect(long.endsWith('a')).toBe(true)
  })
})

describe('generateBranchName', () => {
  it('正常返回清洗后的名字', async () => {
    const session = makeFakeSession('feat/git-branch-ai')
    sequence.push(session)
    await expect(generateBranchName('给新建任务加分支出生成')).resolves.toBe('feat/git-branch-ai')
    expect(session.dispose).toHaveBeenCalled()
  })

  it('与已有 / 占用分支撞名时补后缀', async () => {
    sequence.push(makeFakeSession('fix/sidebar'))
    await expect(
      generateBranchName('修侧栏', { taken: ['fix/sidebar', 'fix/sidebar-2'] }),
    ).resolves.toBe('fix/sidebar-3')
  })

  it('空描述不启动会话直接报错', async () => {
    await expect(generateBranchName('  ')).rejects.toThrow()
    expect(sequence).toHaveLength(0)
  })

  it('模型没给出可用名字时报错', async () => {
    const session = makeFakeSession('想法子给它起个名')
    sequence.push(session)
    await expect(generateBranchName('修侧栏')).rejects.toThrow()
    expect(session.dispose).toHaveBeenCalled()
  })
})
