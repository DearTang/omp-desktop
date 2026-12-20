import { afterEach, describe, expect, it, vi } from 'vitest'
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import ElementPlus from 'element-plus'
import { i18n } from '@/languages'
import { setupMyUII18n } from 'myui'
import { remoteGitDiff, remoteGitStatus } from '@/services/omp/remote-dev'
import RemoteGitPanel from '@/views/workbench/components/RemoteGitPanel.vue'

vi.mock('@/services/omp/remote-dev', () => ({
  remoteGitStatus: vi.fn(),
  remoteGitDiff: vi.fn(),
  sameRemoteScope: (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right),
}))

setupMyUII18n(i18n)
enableAutoUnmount(afterEach)

describe('RemoteGitPanel 路径域', () => {
  it('workspace 是仓库子目录时，展示 workspace 路径但按仓库路径请求 diff', async () => {
    const scope = { hostId: 'host-1', workspace: '/srv/repo/packages/app' }
    vi.mocked(remoteGitStatus).mockResolvedValue({
      repoRoot: '/srv/repo',
      isRepository: true,
      branch: 'main',
      changes: [{ path: 'packages/app/src/a.ts', section: 'unstaged', kind: 'modified' }],
    })
    vi.mocked(remoteGitDiff).mockResolvedValue({ path: 'src/a.ts', patch: 'diff --git a/src/a.ts b/src/a.ts', truncated: false })

    const wrapper = mount(RemoteGitPanel, {
      props: { scope },
      global: { plugins: [ElementPlus, i18n] },
    })
    await flushPromises()
    expect(wrapper.find('.remote-git-list button').text()).toContain('src/a.ts')
    await wrapper.find('.remote-git-list button').trigger('click')
    expect(remoteGitDiff).toHaveBeenCalledWith(scope, 'packages/app/src/a.ts')
  })

  it('状态加载后按 preselectPath 选中 untracked 文件并请求、展示后端补的 patch', async () => {
    const scope = { hostId: 'host-1', workspace: '/srv/repo' }
    vi.mocked(remoteGitStatus).mockResolvedValue({
      repoRoot: '/srv/repo', isRepository: true, branch: 'main',
      changes: [{ path: 'new.ts', section: 'untracked', kind: 'added' }],
    })
    vi.mocked(remoteGitDiff).mockResolvedValue({ path: 'new.ts', patch: 'untracked-patch', truncated: false })
    const wrapper = mount(RemoteGitPanel, {
      props: { scope, preselectPath: 'new.ts' }, global: { plugins: [ElementPlus, i18n] },
    })
    await flushPromises()
    expect(remoteGitDiff).toHaveBeenCalledWith(scope, 'new.ts')
    expect(wrapper.find('.remote-git-list button').classes()).toContain('active')
    expect(wrapper.find('.remote-git-diff').text()).toContain('untracked-patch')
  })

  it('workspace 等于仓库根时保持仓库相对路径', async () => {
    const scope = { hostId: 'host-1', workspace: '/srv/repo' }
    vi.mocked(remoteGitStatus).mockResolvedValue({
      repoRoot: '/srv/repo', isRepository: true, branch: 'main',
      changes: [{ path: 'src/a.ts', section: 'unstaged', kind: 'modified' }],
    })
    vi.mocked(remoteGitDiff).mockResolvedValue({ path: 'src/a.ts', patch: '', truncated: false })
    const wrapper = mount(RemoteGitPanel, { props: { scope }, global: { plugins: [ElementPlus, i18n] } })
    await flushPromises()
    await wrapper.find('.remote-git-list button').trigger('click')
    expect(remoteGitDiff).toHaveBeenCalledWith(scope, 'src/a.ts')
  })
})
