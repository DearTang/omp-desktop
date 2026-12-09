import { afterEach, describe, expect, it, vi } from 'vitest'
import { defineComponent, h, nextTick, reactive, shallowRef } from 'vue'
import { flushPromises, mount } from '@vue/test-utils'
import { gitCheckpointChain, gitCheckpointRewind, gitStatus } from '@/api/omp/commands'
import { remoteGitStatus } from '@/services/omp/remote-dev'
import type { GitStatus } from '@/api/omp/types'
import type { OmpSession } from '@/services/omp/rpc-client'
import type { ChatMessage, ToolCallView } from '@/services/omp/transcript'
import { useSessionChanges, type SessionChangesSource } from '@/views/workbench/composables/use-session-changes'

vi.mock('@/api/omp/commands', () => ({
  gitStatus: vi.fn(),
  gitCheckpointSnapshot: vi.fn(async (_cwd: string | undefined, name: string) => `refs/omp/checkpoints/${name}`),
  gitCheckpointChain: vi.fn(async () => ({
    sessionKey: 'test',
    entries: [
      { name: 'test/baseline', refName: 'refs/omp/checkpoints/test/baseline', treeOid: 'a', createdAt: 1, kind: 'baseline', files: [] },
      { name: 'test/after', refName: 'refs/omp/checkpoints/test/after', treeOid: 'b', createdAt: 2, kind: 'after', files: [] },
    ],
    history: [],
  })),
  gitCheckpointDropRewind: vi.fn(async () => ({ ok: true, output: '', exitCode: 0 })),
  gitCheckpointRecordRewind: vi.fn(async () => ({ ok: true, output: '', exitCode: 0 })),
  gitCheckpointPreview: vi.fn(async () => []),
  gitCheckpointRewind: vi.fn(async () => ({ ok: true, output: '', files: [] })),
}))
vi.mock('@/services/omp/remote-dev', () => ({
  remoteGitStatus: vi.fn(),
  sameRemoteScope: (left?: { hostId: string; workspace: string }, right?: { hostId: string; workspace: string }) =>
    left?.hostId === right?.hostId && left?.workspace === right?.workspace,
}))

function edit(path: string, endedAt: number): ToolCallView {
  return { id: `t-${path}-${endedAt}`, name: 'edit', argsText: JSON.stringify({ path }), output: '', status: 'success', endedAt }
}

function sessionWith(tools: ToolCallView[]): OmpSession {
  return {
    state: reactive({ fileChanges: tools, subagents: [], status: { sessionId: 'test', streaming: false, awaitingResponse: false } }),
    fileChangeRoots: [{ path: 'F:/demo' }],
    subagentMessages: vi.fn(),
  } as unknown as OmpSession
}

function status(changes: GitStatus['changes'] = []): GitStatus {
  return {
    isRepository: true, gitAvailable: true, repoRoot: 'F:/demo', branch: 'main', upstream: null,
    detached: false, ahead: 0, behind: 0, operation: null, identityConfigured: true, changes,
  }
}

let source: SessionChangesSource | null = null
function mountSource(session: OmpSession | null, workspace = 'F:/demo', remoteScope?: { hostId: string; workspace: string }) {
  const sessionRef = shallowRef<OmpSession | null>(session)
  const workspaceRef = shallowRef(workspace)
  const remoteRef = shallowRef(remoteScope)
  const wrapper = mount(defineComponent({
    setup() {
      source = useSessionChanges(sessionRef, workspaceRef, remoteRef)
      return () => h('div')
    },
  }))
  return { wrapper, sessionRef, workspaceRef, remoteRef }
}

afterEach(() => {
  source = null
  vi.clearAllMocks()
})

describe('共享会话变更统计', () => {
  it('汇总会话文件并标记 Git 可用性，无会话时不显示胶囊数据', async () => {
    vi.mocked(gitStatus).mockResolvedValue(status([
      { path: 'src/a.ts', kind: 'modified', section: 'unstaged', added: 3, removed: 1 },
      { path: 'other.ts', kind: 'modified', section: 'unstaged', added: 2, removed: 0 },
    ]))
    const { wrapper } = mountSource(sessionWith([edit('src/a.ts', 200)]))
    await flushPromises()
    expect(source!.changes.value.changes.map((item) => item.path)).toEqual(['src/a.ts'])
    expect(source!.statsAvailable.value).toBe(true)
    wrapper.unmount()
  })

  it('Git 不可用仍保留会话文件，不显示行数统计', async () => {
    vi.mocked(gitStatus).mockResolvedValue({ ...status(), gitAvailable: false, isRepository: false, changes: [] })
    const { wrapper } = mountSource(sessionWith([edit('src/a.ts', 200)]))
    await flushPromises()
    expect(source!.changes.value.changes).toHaveLength(1)
    expect(source!.statsAvailable.value).toBe(false)
    wrapper.unmount()
  })

  it('切换会话清空旧统计，迟到 Git 响应不覆盖新工作区', async () => {
    const old = Promise.withResolvers<GitStatus>()
    vi.mocked(gitStatus).mockImplementationOnce(() => old.promise)
    vi.mocked(gitStatus).mockResolvedValueOnce({ ...status([{ path: 'b.ts', kind: 'modified', section: 'unstaged', added: 1, removed: 0 }]), repoRoot: 'F:/other' })
    const a = sessionWith([edit('a.ts', 100)])
    const b = sessionWith([edit('b.ts', 200)])
    const { wrapper, sessionRef, workspaceRef } = mountSource(a)
    sessionRef.value = b
    workspaceRef.value = 'F:/other'
    await flushPromises()
    old.resolve(status([{ path: 'a.ts', kind: 'modified', section: 'unstaged', added: 9, removed: 9 }]))
    await flushPromises()
    expect(source!.changes.value.changes.map((item) => item.path)).toEqual(['b.ts'])
    expect(source!.gitChanges.value.has('a.ts')).toBe(false)
    expect(source!.gitChanges.value.has('b.ts')).toBe(true)
    expect(source!.statsAvailable.value).toBe(true)
    wrapper.unmount()
  })

  it('远程会话只查远端状态，不调用本机 Git', async () => {
    const scope = { hostId: 'host-a', workspace: '/srv/app' }
    vi.mocked(remoteGitStatus).mockResolvedValue({
      repoRoot: '/srv/app', isRepository: true, branch: 'main',
      changes: [{ path: 'src/a.ts', kind: 'modified', section: 'unstaged' }],
    })
    const { wrapper } = mountSource(sessionWith([edit('src/a.ts', 200)]), '/srv/app', scope)
    await flushPromises()
    expect(remoteGitStatus).toHaveBeenCalledWith(scope)
    expect(gitStatus).not.toHaveBeenCalled()
    expect(source!.gitChanges.value.has('src/a.ts')).toBe(true)
    expect(source!.statsAvailable.value).toBe(false)
    wrapper.unmount()
  })

  it('子智能体修改并入父会话，并保留来源', async () => {
    const session = sessionWith([edit('a.ts', 100)])
    session.state.subagents = [{
      id: 'sub-1', index: 0, agent: 'scout', status: 'completed', lastUpdate: 200,
      sessionFile: 'sub.jsonl', description: '检查文件',
    }]
    session.subagentMessages = vi.fn(async () => ({
      sessionFile: 'sub.jsonl', fromByte: 0, nextByte: 10, reset: false,
      messages: [{ id: 'm1', role: 'assistant' as const, text: '', thinking: '', tools: [edit('b.ts', 200)], streaming: false }],
    }))
    const { wrapper } = mountSource(session)
    await flushPromises()
    expect(source!.changes.value.changes.map((item) => item.path).sort()).toEqual(['a.ts', 'b.ts'])
    expect(source!.changes.value.changes.find((item) => item.path === 'b.ts')?.source).toBe('subagent:sub-1:检查文件')
    wrapper.unmount()
  })

  it('停用后不再轮询或接受子智能体迟到结果', async () => {
    vi.useFakeTimers()
    const session = sessionWith([])
    const { wrapper } = mountSource(session)
    wrapper.unmount()
    await nextTick()
    const before = vi.mocked(gitStatus).mock.calls.length
    await vi.advanceTimersByTimeAsync(60_000)
    expect(vi.mocked(gitStatus).mock.calls.length).toBe(before)
    vi.useRealTimers()
  })

  it('迟到的 Git 失败不清空新工作区的统计', async () => {
    const old = Promise.withResolvers<GitStatus>()
    vi.mocked(gitStatus).mockImplementationOnce(() => old.promise)
    vi.mocked(gitStatus).mockResolvedValueOnce({ ...status([{ path: 'b.ts', kind: 'modified', section: 'unstaged', added: 1, removed: 0 }]), repoRoot: 'F:/other' })
    const { wrapper, workspaceRef } = mountSource(sessionWith([edit('a.ts', 100)]))
    workspaceRef.value = 'F:/other'
    await flushPromises()
    old.reject(new Error('repo gone'))
    await flushPromises()
    expect(source!.gitChanges.value.has('b.ts')).toBe(true)
    expect(source!.statsAvailable.value).toBe(true)
    wrapper.unmount()
  })

  it('子智能体转录读取在途时不重复发起', async () => {
    vi.mocked(gitStatus).mockResolvedValue(status())
    const session = sessionWith([])
    session.state.subagents = [{
      id: 'sub-1', index: 0, agent: 'scout', status: 'running', lastUpdate: 200,
      sessionFile: 'sub.jsonl', description: '检查文件',
    }]
    const page = Promise.withResolvers<{
      sessionFile: string
      fromByte: number
      nextByte: number
      reset: boolean
      messages: ChatMessage[]
    }>()
    session.subagentMessages = vi.fn(() => page.promise)
    const { wrapper } = mountSource(session)
    await Promise.resolve()
    void source!.refresh()
    void source!.refresh()
    await Promise.resolve()
    expect(vi.mocked(session.subagentMessages)).toHaveBeenCalledTimes(1)
    page.resolve({ sessionFile: 'sub.jsonl', fromByte: 0, nextByte: 0, reset: false, messages: [] })
    await flushPromises()
    wrapper.unmount()
  })

  it('会话 id 回填后按真实 id 重建基线，不沿用占位链', async () => {
    vi.mocked(gitStatus).mockResolvedValue(status())
    const session = sessionWith([edit('a.ts', 100)])
    session.state.status.sessionId = ''
    const { wrapper } = mountSource(session)
    await flushPromises()
    expect(vi.mocked(gitCheckpointChain)).toHaveBeenCalledWith('F:/demo', 'session')

    session.state.status.sessionId = 'real-session-id'
    await nextTick()
    await flushPromises()
    expect(vi.mocked(gitCheckpointChain)).toHaveBeenCalledWith('F:/demo', 'real-session-id')
    wrapper.unmount()
  })

  it('重新应用在会话运行中不调用后端', async () => {
    vi.mocked(gitStatus).mockResolvedValue(status())
    const entry = {
      redoRef: 'refs/omp/checkpoints/test/redo-1', targetRef: 'refs/omp/checkpoints/test/baseline',
      verifyRef: 'refs/omp/checkpoints/test/after', paths: ['a.ts'], createdAt: 2,
    }
    const session = sessionWith([edit('a.ts', 100)])
    session.state.status.streaming = true
    const { wrapper } = mountSource(session)
    await flushPromises()
    const result = await source!.rewind.reapply(['a.ts'], entry)
    expect(result).toEqual({ ok: false, output: 'locked', files: [] })
    expect(vi.mocked(gitCheckpointRewind)).not.toHaveBeenCalled()
    wrapper.unmount()
  })
})
