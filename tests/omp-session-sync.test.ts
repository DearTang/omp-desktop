/**
 * 会话同步的三个纯函数：
 * - 项目身份：git remote 规整 / 非 git 退化目录名；
 * - 推送候选筛选：运行中、已归档、内容未变的会话必须跳过；
 * - 自动同步项目筛选。
 *
 * 这些规则直接决定「会不会把半截会话推到远端」，所以逐条钉住。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import type { SessionMeta } from '@/api/omp/types'
import {
  gitRemoteUrl,
  listSessions,
  remoteSessionPush,
  remoteSessionList,
  remoteSnapshot,
  sessionLeaseProbe,
} from '@/api/omp/commands'
import {
  autoSyncProjects,
  identityOf,
  pickPushCandidates,
  projectDirName,
  startSessionSyncLoop,
  stopSessionSyncLoop,
} from '@/services/omp/session-sync'
import { useOmpSessionSyncStore } from '@/stores/modules/omp-session-sync'

// 循环用例只 mock 编排层依赖的 API 面；纯函数用例不触这些 mock
vi.mock('@/api/omp/commands', () => ({
  gitRemoteUrl: vi.fn(),
  listSessions: vi.fn(),
  remoteSessionPull: vi.fn(),
  remoteSessionPush: vi.fn(),
  remoteSessionList: vi.fn(),
  remoteSnapshot: vi.fn(),
  sessionLeaseProbe: vi.fn(),
}))
vi.mock('@/services/omp/session-registry', () => ({ isTaskAlive: () => false }))
vi.mock('@/services/logger', () => ({ logError: vi.fn(), logInfo: vi.fn(), logWarn: vi.fn() }))
vi.mock('@/stores/modules/omp-projects', () => ({
  useOmpProjectsStore: () => ({ isSessionArchived: () => false }),
}))

function session(overrides: Partial<SessionMeta> = {}): SessionMeta {
  return {
    id: 'id-1',
    title: '标题',
    cwd: 'F:/proj',
    file: 'F:/sessions/id-1.jsonl',
    timestamp: '2026-11-02T00:00:00.000Z',
    modified: 1000,
    size: 100,
    ...overrides,
  }
}

describe('projectDirName', () => {
  it('同时吃 Windows 反斜杠与 Unix 正斜杠', () => {
    expect(projectDirName('F:\\personalProject\\ompDesktop')).toBe('ompDesktop')
    expect(projectDirName('/home/u/proj')).toBe('proj')
  })

  it('末尾分隔符不产生空名字', () => {
    expect(projectDirName('F:/proj/')).toBe('proj')
    expect(projectDirName('/home/u/proj//')).toBe('proj')
  })
})

describe('identityOf', () => {
  it('git 项目用规整后的 remote 当身份：两端同仓库必相同', () => {
    const a = identityOf('F:\\personalProject\\ompDesktop', 'github.com/can1357/oh-my-pi')
    const b = identityOf('/home/u/ompDesktop', 'github.com/can1357/oh-my-pi')
    expect(a.key).toBe(b.key)
    expect(a.fromGit).toBe(true)
    expect(a.name).toBe('ompDesktop')
  })

  it('非 git 项目退化到目录名并加 dir: 前缀，避免与 remote 撞键', () => {
    const identity = identityOf('/home/u/scratch', '')
    expect(identity.key).toBe('dir:scratch')
    expect(identity.fromGit).toBe(false)
  })
})

describe('pickPushCandidates', () => {
  const baseOptions = {
    remoteSha: new Map<string, string>(),
    localSha: new Map<string, string>(),
    isRunning: () => false,
    isArchived: () => false,
  }

  it('只挑本项目的会话', () => {
    const out = pickPushCandidates(
      [session({ id: 'a', cwd: 'F:/proj' }), session({ id: 'b', cwd: 'F:/other' })],
      'F:/proj',
      baseOptions,
    )
    expect(out.map((item) => item.session.id)).toEqual(['a'])
  })

  it('运行中的会话必须跳过：文件在写，打包会拿到半截内容', () => {
    const out = pickPushCandidates([session({ id: 'a' })], 'F:/proj', {
      ...baseOptions,
      isRunning: (id) => id === 'a',
    })
    expect(out[0].skipReason).toContain('运行')
  })

  it('已归档的会话跳过：归档是收进回收站，不该再往远端推', () => {
    const out = pickPushCandidates([session({ id: 'a' })], 'F:/proj', {
      ...baseOptions,
      isArchived: (id) => id === 'a',
    })
    expect(out[0].skipReason).toContain('归档')
  })

  it('没有落盘文件时跳过', () => {
    const out = pickPushCandidates([session({ id: 'a', file: '' })], 'F:/proj', baseOptions)
    expect(out[0].skipReason).toContain('落盘')
  })

  it('远端与本地摘要一致 = 内容未变，跳过', () => {
    const out = pickPushCandidates([session({ id: 'a' })], 'F:/proj', {
      ...baseOptions,
      remoteSha: new Map([['a', 'sha-1']]),
      localSha: new Map([['a', 'sha-1']]),
    })
    expect(out[0].skipReason).toContain('未变化')
  })

  it('远端有但本地没记账：仍要推（别的机器推过，本机这版可能是新的）', () => {
    const out = pickPushCandidates([session({ id: 'a' })], 'F:/proj', {
      ...baseOptions,
      remoteSha: new Map([['a', 'sha-remote']]),
    })
    expect(out[0].skipReason).toBe('')
  })

  it('远端没有这个会话：必须推', () => {
    const out = pickPushCandidates([session({ id: 'a' })], 'F:/proj', baseOptions)
    expect(out[0].skipReason).toBe('')
  })
})

describe('autoSyncProjects', () => {
  it('只返回勾了自动同步的项目', () => {
    const out = autoSyncProjects({
      '/a': { auto: true },
      '/b': { auto: false },
      '/c': { auto: true },
    })
    expect(out.sort()).toEqual(['/a', '/c'])
  })
})

describe('自动同步循环的重入防护', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    setActivePinia(createPinia())
    const store = useOmpSessionSyncStore()
    store.autoEnabled = true
    store.autoIntervalMinutes = 5
    store.projects = { 'F:/proj': { projectKey: '', auto: true } }
    vi.mocked(gitRemoteUrl).mockResolvedValue('github.com/x/y')
    vi.mocked(listSessions).mockResolvedValue([session()])
    vi.mocked(remoteSessionList).mockResolvedValue([])
    vi.mocked(sessionLeaseProbe).mockResolvedValue([])
    // 推送永远挂起：让 tick 停在「已开始推送」这一步，方便观察重入
    vi.mocked(remoteSessionPush).mockImplementation(() => new Promise(() => {}))
  })

  afterEach(() => {
    stopSessionSyncLoop()
    vi.useRealTimers()
    vi.clearAllMocks()
  })

  it('snapshot 卡住撞上下一次间隔时不重入：同一批会话只推一遍', async () => {
    // remoteSnapshot 挂起：tick A 停在它身上时下一次 interval 触发 tick B，
    // B 若在 await 之前没占住 inFlight，恢复后会与 A 各推一遍
    const gate = Promise.withResolvers<unknown>()
    vi.mocked(remoteSnapshot).mockImplementation(() => gate.promise as never)

    startSessionSyncLoop()
    await vi.advanceTimersByTimeAsync(5 * 60_000)
    await vi.advanceTimersByTimeAsync(5 * 60_000)
    gate.resolve({ config: { sessionSyncEnabled: true } })
    await vi.advanceTimersByTimeAsync(0)

    expect(remoteSessionPush).toHaveBeenCalledTimes(1)
  })
})
