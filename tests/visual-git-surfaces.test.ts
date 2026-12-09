/**
 * 视觉确认（替代浏览器）：副窗口「项目文件 + Git」tab 的挂载审计。
 *
 * 预览模式的 mock 会话不建 activeSession，副窗口在真实页面里挂不上来
 * （用户浏览器里跑的是 pnpm tauri dev 的真实会话态）。这里用 VTU 直接挂
 * TaskSidePanel，把四 tab / 分支条 / Git 面板 / 树标记的渲染结果打出来，
 * 覆盖浏览器视觉确认要看的全部表面。
 */
import { describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import ElementPlus from 'element-plus'
import { setupMyUII18n } from 'myui'
import { i18n } from '@/languages'
import TaskSidePanel from '@/views/workbench/components/TaskSidePanel.vue'
import { openSidePanel, useSessionUi, type SidePanelKey } from '@/views/workbench/components/session-ui-state'

setupMyUII18n(i18n)

const mocks = vi.hoisted(() => ({
  gitStatus: vi.fn(),
  gitBranches: vi.fn(),
  listProjectDir: vi.fn(),
  gitSwitchBranch: vi.fn(),
  gitCreateBranch: vi.fn(),
}))

vi.mock('@/api/omp/commands', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/api/omp/commands')>()
  return {
    ...actual,
    gitStatus: mocks.gitStatus,
    gitBranches: mocks.gitBranches,
    gitSwitchBranch: mocks.gitSwitchBranch,
    gitCreateBranch: mocks.gitCreateBranch,
  }
})

vi.mock('@/api/omp/bridge', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/api/omp/bridge')>()
  return { ...actual, canInvokeCommands: () => true }
})

vi.mock('@/services/omp/file-tree', () => ({
  listProjectDir: mocks.listProjectDir,
  readProjectFile: vi.fn(),
  FILE_TREE_OPEN_EVENT: 'omp:open-file-tree',
}))

function gitStatusWithChanges() {
  return {
    isRepository: true,
    gitAvailable: true,
    repoRoot: 'F:/demo',
    branch: 'feature/visual-check',
    upstream: 'origin/feature/visual-check',
    detached: false,
    ahead: 2,
    behind: 1,
    operation: null,
    identityConfigured: true,
    changes: [
      { path: 'src/a.ts', kind: 'modified', section: 'unstaged', added: 3, removed: 1 },
      { path: 'src/new.ts', kind: 'added', section: 'untracked', added: 5, removed: 0 },
    ],
  }
}

let seq = 0
function mountPanel() {
  const tabId = `visual-${(seq += 1)}`
  // 面板按需打开：先把四个面板都打开，顶部标签才齐全（索引与文案保持不变）
  const ui = useSessionUi(() => tabId).value
  for (const key of ['agents', 'terminal', 'files', 'changes', 'git'] as SidePanelKey[]) openSidePanel(ui, key)
  ui.sideTab = ''
  return mount(TaskSidePanel, {
    props: {
      tabId, workspace: 'F:/demo', agents: [], runs: [], detached: [],
      changes: {
        changes: { changes: [], unmatched: 0 }, gitChanges: new Map(),
        statsAvailable: true, loading: false, partial: false, refresh: async () => {},
        rewind: {
          supported: false, locked: false, busy: false, rewound: new Set<string>(),
          canReapply: false,
          nodes: [],
          history: [],
          preview: async () => [],
          apply: async () => ({ ok: false, output: '', files: [] }),
          reapply: async () => ({ ok: false, output: '', files: [] }),
        },
      },
    },
    global: { plugins: [i18n, ElementPlus] },
    attachTo: document.body,
  })
}

/** 点 tab 条第 index 个，等渲染 */
async function pickTab(wrapper: ReturnType<typeof mountPanel>, index: number) {
  const tabs = wrapper.findAll('.side-tab')
  await tabs[index]!.trigger('click')
  await flushPromises()
  await flushPromises()
}

describe('视觉确认 · 副窗口 git 表面', () => {
  it('会话变更标签与项目文件、Git 共存；项目文件保留树标记与目录角标', async () => {
    mocks.gitStatus.mockResolvedValue(gitStatusWithChanges())
    mocks.gitBranches.mockResolvedValue([
      { name: 'feature/visual-check', kind: 'local', isCurrent: true, upstream: 'origin/feature/visual-check', commit: 'a'.repeat(40), timestamp: 1, ahead: 1, behind: 0 },
      { name: 'main', kind: 'local', isCurrent: false, upstream: null, commit: 'b'.repeat(40), timestamp: 2, ahead: 0, behind: 0 },
      { name: 'origin/release/1.90', kind: 'remote', isCurrent: false, upstream: null, commit: 'c'.repeat(40), timestamp: 3, ahead: 0, behind: 0 },
    ])
    mocks.listProjectDir.mockImplementation(async (_cwd: string, dir: string) =>
      dir === '' ? [{ name: 'src', path: 'src', isDir: true }] : [{ name: 'a.ts', path: 'src/a.ts', isDir: false }],
    )

    const wrapper = mountPanel()
    await pickTab(wrapper, 2)

    const texts = wrapper.findAll('.side-tab').map((t) => t.text())
    expect(texts).toEqual(['子agent', '终端', '项目', '本会话', 'Git'])

    // 分支条：分支名 + 领先/落后徽标
    const branch = wrapper.find('.file-tree-branch-btn')
    expect(branch.exists()).toBe(true)
    expect(branch.text()).toContain('feature/visual-check')
    expect(branch.text()).toContain('↑2')
    expect(branch.text()).toContain('↓1')

    // 展开 src：文件名按状态着色，徽标在名字之后；目录名/角标同色
    await wrapper.find('.file-tree-node').trigger('dblclick')
    await flushPromises()
    await flushPromises()
    const dirName = wrapper.findAll('.file-tree-node-name')[0]!
    expect(dirName.text()).toBe('src')
    expect(dirName.classes()).toContain('is-modified')
    expect(wrapper.find('.file-tree-count').text()).toBe('2')
    expect(wrapper.find('.file-tree-count').classes()).toContain('is-modified')

    const fileNode = wrapper.findAll('.file-tree-node')[1]!
    const fileName = fileNode.find('.file-tree-node-name')
    const fileBadge = fileNode.find('.file-tree-git')
    expect(fileName.text()).toBe('a.ts')
    expect(fileName.classes()).toContain('is-modified')
    expect(fileBadge.text()).toBe('M')
    expect(fileBadge.classes()).toContain('is-modified')
    // 徽标紧跟在文件名之后（行首对齐不再被字母块挤歪）
    expect(fileName.element.nextElementSibling).toBe(fileBadge.element)

    // Git tab：面板 + 变更分组 + 分支 pill
    await pickTab(wrapper, 4)
    const panel = document.querySelector('.git-panel')
    expect(panel).not.toBeNull()
    expect(panel?.textContent).toContain('feature/visual-check')
    expect(panel?.textContent).toContain('未暂存')
    expect(panel?.textContent).toContain('未跟踪')

    // 分支页：本地 / 远程分组，远程行带「检出」入口
    const branchTab = [...document.querySelectorAll<HTMLButtonElement>('.git-tabs button')].find((button) =>
      (button.textContent ?? '').includes('分支'),
    )!
    branchTab.click()
    await flushPromises()
    const groups = [...document.querySelectorAll<HTMLElement>('.git-branch-group')]
    expect(groups.map((group) => group.querySelector('.git-group-label')?.textContent)).toEqual([
      '本地分支',
      '远程分支',
    ])
    expect(groups[1]?.textContent).toContain('origin/release/1.90')
    expect(groups[1]?.textContent).toContain('检出')
    wrapper.unmount()
  })
})
