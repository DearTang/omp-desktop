/**
 * 文件树 / 分支条共用的 git 状态源（useWorkspaceGitStatus）的两条契约。
 *
 * 1. 首挂只拉一次：工作台在 KeepAlive 里，onMounted 与 onActivated 连着各调
 *    一次 start，重复拉一遍 git status 是白起一个进程；
 * 2. 工作区清空后在途的旧响应作废：否则迟到后会把刚清空的 status 盖回去。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { KeepAlive, defineComponent, h, ref, type Ref } from 'vue'
import { flushPromises, mount } from '@vue/test-utils'
import type { GitStatus } from '@/api/omp/types'
import { useWorkspaceGitStatus, type WorkspaceGitStatusSource } from '@/views/workbench/components/use-git-status'
import { remoteGitStatus, type RemoteFileScope } from '@/services/omp/remote-dev'

const mocks = vi.hoisted(() => ({ gitStatus: vi.fn() }))

vi.mock('@/api/omp/commands', () => ({ gitStatus: mocks.gitStatus }))
vi.mock('@/api/omp/bridge', () => ({ canInvokeCommands: () => true }))
vi.mock('@/services/omp/remote-dev', () => ({ remoteGitStatus: vi.fn() }))

function statusOf(repoRoot: string): GitStatus {
  return {
    isRepository: true,
    gitAvailable: true,
    repoRoot,
    branch: 'main',
    upstream: null,
    detached: false,
    ahead: 0,
    behind: 0,
    operation: null,
    identityConfigured: true,
    changes: [],
  }
}

/** 把 composable 装进 KeepAlive 里的宿主组件（与文件树在工作台里的真实位置一致） */
function mountHost(initialDir: string, scope?: Ref<RemoteFileScope | undefined>) {
  const dir = ref(initialDir)
  const host: { source?: WorkspaceGitStatusSource } = {}
  const Consumer = defineComponent({
    setup() {
      host.source = useWorkspaceGitStatus(() => dir.value, () => scope?.value)
      return () => h('div')
    },
  })
  const wrapper = mount(
    defineComponent({
      setup: () => () => h(KeepAlive, null, { default: () => h(Consumer) }),
    }),
  )
  // mount 同步跑完 setup，source 此刻必已赋值
  const source = host.source as WorkspaceGitStatusSource
  return { wrapper, dir, source }
}

describe('useWorkspaceGitStatus', () => {
  beforeEach(() => {
    mocks.gitStatus.mockReset()
    mocks.gitStatus.mockResolvedValue(statusOf('F:/a'))
  })

  it('首挂只拉一次 git status（onMounted 与 onActivated 连着触发不重复拉）', async () => {
    const { wrapper } = mountHost('F:/a')
    await flushPromises()

    expect(mocks.gitStatus).toHaveBeenCalledTimes(1)
    wrapper.unmount()
  })

  it('切到远端后停止本机轮询，并按新 scope 拉取一次远端状态', async () => {
    vi.useFakeTimers()
    try {
      vi.mocked(remoteGitStatus).mockResolvedValue({
        repoRoot: '/srv/app', isRepository: false, branch: '', changes: [],
      })
      const scope = ref<RemoteFileScope | undefined>(undefined)
      const { wrapper } = mountHost('F:/a', scope)
      await flushPromises()
      expect(mocks.gitStatus).toHaveBeenCalledTimes(1)

      scope.value = { hostId: 'host-a', workspace: 'F:/a' }
      await flushPromises()
      expect(vi.mocked(remoteGitStatus)).toHaveBeenCalledTimes(1)

      await vi.advanceTimersByTimeAsync(20_000)
      expect(vi.mocked(remoteGitStatus)).toHaveBeenCalledTimes(1)
      wrapper.unmount()
    } finally {
      vi.useRealTimers()
    }
  })

  it('工作区清空后，在途的旧响应不把 status 盖回去', async () => {
    const pending = Promise.withResolvers<GitStatus>()
    mocks.gitStatus.mockImplementation(() => pending.promise)
    const { wrapper, dir, source } = mountHost('F:/a')
    await flushPromises()
    expect(mocks.gitStatus).toHaveBeenCalledTimes(1)

    dir.value = ''
    await flushPromises()
    expect(source.status.value).toBeNull()

    pending.resolve(statusOf('F:/a'))
    await flushPromises()
    expect(source.status.value, '旧工作区的迟到响应必须丢弃').toBeNull()
    wrapper.unmount()
  })
})
