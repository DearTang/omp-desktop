/**
 * 会话自动命名（nameSessionTitle）：
 * 1. 正常路径——把模型输出清洗成单行短标题（去代码块/引号/前缀解释）；
 * 2. 长度守不住时按**字符**截断（中文标题是逐字计，不能用 length 切）；
 * 3. 模型折行输出时把各行拼回一行（折行是标题延续，不是「标题+解释」）；
 * 4. 启动/轮询失败、超时、进程退出都返回空串（不抛错、不弹提示，调用方回落截取式命名）；
 * 5. 无论成败都会 dispose 掉一次性会话进程（否则每个新会话漏一个 omp 子进程）；
 * 6. 只采用终态回合的完整回答，1 个字符的残片（实测首帧 "o"）直接判废回落。
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ChatMessage } from '@/services/omp/transcript'

interface FakeSession {
  tabId: string
  state: {
    messages: ChatMessage[]
    status: { streaming: boolean; awaitingResponse: boolean; exited: boolean; lastRunFailed: boolean; sessionId: string }
  }
  onTurnEnd?: (failed: boolean, terminal?: boolean) => void
  start: ReturnType<typeof vi.fn>
  prompt: ReturnType<typeof vi.fn>
  dispose: ReturnType<typeof vi.fn>
  refreshState: ReturnType<typeof vi.fn>
}

const sessions: FakeSession[] = []
const sequence: FakeSession[] = []

/** 按队列出队构造的假 OmpSession：start 立即 resolve，prompt 写入 assistant 回复 */
function makeFakeSession(
  reply: string,
  options: { exit?: boolean; fragment?: { text: string; afterMs: number } } = {},
): FakeSession {
  const messages: ChatMessage[] = []
  const session: FakeSession = {
    tabId: 'fake',
    state: {
      messages,
      status: { streaming: false, awaitingResponse: false, exited: false, lastRunFailed: false, sessionId: 'sid' },
    },
    start: vi.fn(async () => undefined),
    prompt: vi.fn(async () => {
      messages.push({ role: 'user', text: 'user message' } as ChatMessage)
      // 残片形态：先落一条半截回答，终态稍后才到——复现「首次静止时只有首帧 1 个字母」
      if (options.fragment) {
        messages.push({ role: 'assistant', text: options.fragment.text, streaming: false } as ChatMessage)
        setTimeout(() => {
          messages.push({ role: 'assistant', text: reply, streaming: false } as ChatMessage)
          session.onTurnEnd?.(false, true)
        }, options.fragment.afterMs)
        return
      }
      messages.push({ role: 'assistant', text: reply, streaming: false } as ChatMessage)
      // 回合终态：askOnce 的 awaitTurnEnd 依赖这个回调
      session.onTurnEnd?.(false, true)
      if (options.exit) session.state.status.exited = true
    }),
    dispose: vi.fn(() => {
      session.state.status.exited = true
    }),
    refreshState: vi.fn(async () => undefined),
  }
  return session
}

vi.mock('@/services/omp/rpc-client', () => ({
  OmpSession: class {
    constructor(tabId: string) {
      const next = sequence.shift()
      const created = (next ?? makeFakeSession('')) as FakeSession
      created.tabId = tabId
      sessions.push(created)
      return created as unknown as this
    }
  },
}))

/** 每次用例前装载被测模块：工厂闭包引用的 sequence 必须是同一批 */
let nameSessionTitle: (raw: string, options?: { cwd?: string; model?: string }) => Promise<string>
/** 长度上限从被测模块取（断言不该复刻这个数字，否则改常量时测试会一起"改对"） */
let AUTO_TITLE_LENGTH: number

/** 发起一次命名并推进到轮询节拍之后（假计时器，避免真实等待） */
async function titled(raw: string): Promise<string> {
  const pending = nameSessionTitle(raw)
  await vi.advanceTimersByTimeAsync(250)
  return pending
}

beforeEach(async () => {
  sessions.length = 0
  sequence.length = 0
  vi.useFakeTimers()
  ;({ nameSessionTitle, AUTO_TITLE_LENGTH } = await import('@/services/omp/session-namer'))
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('nameSessionTitle', () => {
  it('returns the summarized title', async () => {
    sequence.push(makeFakeSession('修复侧栏红点'))
    await expect(titled('侧栏的失败红点显示不对，帮我看看')).resolves.toBe('修复侧栏红点')
    expect(sessions).toHaveLength(1)
    expect(sessions[0]?.dispose).toHaveBeenCalled()
  })

  it('strips code fences and quotes', async () => {
    sequence.push(makeFakeSession('```\n修复侧栏红点\n```'))
    expect(await titled('随便')).toBe('修复侧栏红点')
    sequence.push(makeFakeSession('"修复侧栏红点"'))
    expect(await titled('随便')).toBe('修复侧栏红点')
    sequence.push(makeFakeSession('「修复侧栏红点」'))
    expect(await titled('随便')).toBe('修复侧栏红点')
  })

  it('joins wrapped lines instead of dropping them', async () => {
    // 模型常用换行折行输出标题：后半段是标题的延续，不能像「标题+解释」那样丢掉
    sequence.push(makeFakeSession('\n修复侧栏\n红点\n'))
    expect(await titled('随便')).toBe('修复侧栏 红点')
  })

  it('truncates by characters, not UTF-16 code units', async () => {
    // 输入要明显长于上限：模型没守住约束时按**字符**截断（中文逐字计，不能用 length 切）
    const overlong = '一二三四五六七八九十一二三四五六七八九十一二三四五六七八九十'
    sequence.push(makeFakeSession(overlong))
    const title = await titled('随便')
    expect(Array.from(title)).toHaveLength(AUTO_TITLE_LENGTH)
  })

  it('collapses internal whitespace', async () => {
    sequence.push(makeFakeSession('修复   侧栏\n红点'))
    expect(await titled('随便')).toBe('修复 侧栏 红点')
  })

  it('waits for the terminal turn instead of adopting the first fragment', async () => {
    // 实测事故：首帧只有 "o"，回合未结束就取走 → 会话标题落成单字母
    sequence.push(makeFakeSession('修复侧栏红点', { fragment: { text: 'o', afterMs: 300 } }))
    const pending = nameSessionTitle('侧栏红点不对')
    await vi.advanceTimersByTimeAsync(250)
    await vi.advanceTimersByTimeAsync(250)
    await expect(pending).resolves.toBe('修复侧栏红点')
  })

  it('rejects a one-character answer instead of writing it as the title', async () => {
    sequence.push(makeFakeSession('o'))
    await expect(titled('侧栏红点不对')).resolves.toBe('')
  })

  it('isolates the naming session from context, rules, skills, extensions and tools', async () => {
    const session = makeFakeSession('修复侧栏红点')
    sequence.push(session)
    await titled('侧栏红点不对')
    const started = session.start.mock.calls[0]?.[0] as
      | { cliFlags?: string[]; allowedTools?: string[] }
      | undefined
    // 命名不需要工具：白名单只留 read（ask 不在名单内，模型不会反问用户）
    expect(started?.allowedTools).toEqual(['read'])
    expect(started?.cliFlags).toEqual(
      expect.arrayContaining([
        '--no-session',
        '--no-title',
        '--no-tools',
        '--no-context-files',
        '--no-rules',
        '--no-skills',
        '--no-extensions',
        '--no-lsp',
      ]),
    )
  })

  it('returns empty string when the process exits without a reply', async () => {
    sequence.push(makeFakeSession('', { exit: true }))
    const pending = nameSessionTitle('随便')
    await vi.advanceTimersByTimeAsync(250)
    await expect(pending).resolves.toBe('')
    expect(sessions[0]?.dispose).toHaveBeenCalled()
  })

  it('returns empty string when start fails', async () => {
    const session = makeFakeSession('')
    session.start = vi.fn(async () => {
      throw new Error('spawn failed')
    })
    sequence.push(session)
    await expect(nameSessionTitle('随便')).resolves.toBe('')
    expect(session.dispose).toHaveBeenCalled()
  })

  it('returns empty string on empty input', async () => {
    expect(await nameSessionTitle('   ')).toBe('')
    expect(sessions).toHaveLength(0)
  })

  it('sends the i18n instruction plus the raw message', async () => {
    const session = makeFakeSession('修复侧栏红点')
    sequence.push(session)
    await titled('侧栏红点不对')
    const sent = String(session.prompt.mock.calls[0]?.[0] ?? '')
    expect(sent).toContain('侧栏红点不对')
    expect(sent).not.toBe('侧栏红点不对')
    // 提示词里的长度约束必须与常量同源（写死数字时改常量会与送给模型的约束不一致）
    expect(sent).toContain(String(AUTO_TITLE_LENGTH))
    expect(sent).not.toContain('{n}')
  })

  /**
   * 一次性命名会话必须不落盘。
   *
   * 实锤：会话 01a13e71 旁边多出一条 7 行的同名「请把下面的用户消息总结成…」会话——
   * omp 默认把每个 RPC 会话写成 JSONL，侧栏扫描时它和真实会话一模一样地被列出来，
   * 于是每个自动命名的会话都配一条空会话占着左栏。
   * --no-session 是 omp 自带的 ephemeral 开关；--no-title 顺带关掉 omp 自己的标题生成。
   */
  it('starts the throwaway session with --no-session so it never lands in the sidebar', async () => {
    const session = makeFakeSession('修复侧栏红点')
    sequence.push(session)
    await titled('侧栏红点不对')

    const started = session.start.mock.calls[0]?.[0] as { cliFlags?: string[] } | undefined
    expect(started?.cliFlags).toContain('--no-session')
  })
})

/**
 * 宿主侧不变量（源码契约）：总结要起一次性 omp 会话（冷启动实测 3~8s），
 * pendingTitle 必须在 await 之前同步认领，否则总结在途时用户再发消息会重复
 * 进入 autoNameSession，两路各起一个总结会话、各写一次标题互相覆盖。
 */
describe('autoNameSession 认领时序', () => {
  const sessions = readFileSync(resolve(process.cwd(), 'src/views/workbench/components/use-workbench-sessions.ts'), 'utf8')

  it('把 pendingTitle 置位放在模型调用之前', () => {
    const start = sessions.indexOf('async function autoNameSession')
    expect(start).toBeGreaterThan(-1)
    const body = sessions.slice(start, sessions.indexOf('/**', start + 10))
    const claimAt = body.indexOf('task.pendingTitle = false')
    const callAt = body.indexOf('await nameSessionTitle')
    expect(claimAt).toBeGreaterThan(-1)
    expect(callAt).toBeGreaterThan(-1)
    expect(claimAt).toBeLessThan(callAt)
  })

  it('会话关闭守卫通过后才登记桌面操作提示标题', () => {
    const start = sessions.indexOf('async function autoNameSession')
    const body = sessions.slice(start, sessions.indexOf('/**', start + 10))
    const guardAt = body.indexOf('if (openTasks.value.find((item) => item.tabId === boundTabId) !== task) return')
    const activityAt = body.indexOf('setDesktopActivitySession(boundTabId, title)')
    expect(guardAt).toBeGreaterThan(-1)
    expect(activityAt).toBeGreaterThan(guardAt)
  })

  it('历史会话标题回填同样检查会话是否仍存活', () => {
    expect(sessions).toContain('if (!session.isDisposed && openTasks.value.includes(openTask))')
    expect(sessions).toContain('setDesktopActivitySession(openTask.tabId, name)')
  })
})
