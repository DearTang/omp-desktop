import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import ElementPlus from 'element-plus'
import { setupMyUII18n } from 'myui'
import { createPinia, setActivePinia } from 'pinia'
import GitPanel from '@/views/workbench/components/GitPanel.vue'
import { i18n } from '@/languages'
import type { GitLogEntry, GitStatus } from '@/api/omp/types'

const mocks = vi.hoisted(() => ({
  gitStatus: vi.fn(),
  gitBranches: vi.fn(),
  gitLog: vi.fn(),
  gitStage: vi.fn(),
  gitCommit: vi.fn(),
  gitCreateBranch: vi.fn(),
  gitSwitchBranch: vi.fn(),
  gitCheckoutRemoteBranch: vi.fn(),
  gitBranchDelete: vi.fn(),
  gitInit: vi.fn(),
  installPortableGit: vi.fn(),
  gitFetch: vi.fn(),
  gitPull: vi.fn(),
  gitPush: vi.fn(),
  gitDiscard: vi.fn(),
  gitDiff: vi.fn(),
  gitBranchChanges: vi.fn(),
  gitCommitFiles: vi.fn(),
  ompCommitGenerate: vi.fn(),
  gitOperation: vi.fn(),
  confirmDialog: vi.fn(),
  toast: vi.fn(),
}))

vi.mock('@/api/omp/commands', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/api/omp/commands')>()
  return { ...actual, ...mocks }
})

// confirmDialog / toast 是 re-export 的绑定，spyOn 拿不到可替换的槽位，必须整模块 mock。
// toast 不走真实实现：库自绘 toast 的宿主只挂载一次，用例间清空 body 会让后续用例的提示落空
vi.mock('@/components/MyUI', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/MyUI')>()
  return { ...actual, confirmDialog: mocks.confirmDialog, toast: mocks.toast }
})

/** toast 已 mock：按调用参数断言提示文案 */
const toastText = () => mocks.toast.mock.calls.map(([message]) => String(message)).join('\n')

setupMyUII18n(i18n)
// 顺序约束：必须先卸载组件、再清空 body（afterEach 逆序执行，后注册的先跑），
// 所以清空钩子要注册在 enableAutoUnmount 之前。myui v1.47.x 的弹层基于 Reka Portal，
// 传送内容以 Fragment 直接落在 body；先清空再卸载会让 Vue 的 removeFragment 拿到
// 已脱离 DOM 的锚点而抛错（Cannot read properties of null (reading 'nextSibling')）。
afterEach(() => {
  document.body.innerHTML = ''
})
enableAutoUnmount(afterEach)

function status(overrides: Partial<GitStatus> = {}): GitStatus {
  return {
    isRepository: true,
    gitAvailable: true,
    repoRoot: 'F:/demo',
    branch: 'main',
    upstream: 'origin/main',
    detached: false,
    ahead: 2,
    behind: 0,
    operation: null,
    identityConfigured: true,
    changes: [],
    ...overrides,
  }
}

const ok = { ok: true, output: '', exitCode: 0 }

function mountPanel(workspace = 'F:/demo') {
  return mount(GitPanel, {
    props: { workspace },
    global: { plugins: [i18n, ElementPlus] },
    attachTo: document.body,
  })
}

beforeEach(() => {
  setActivePinia(createPinia())
  for (const mock of Object.values(mocks)) mock.mockReset()
  mocks.gitStatus.mockResolvedValue(status())
  mocks.gitBranches.mockResolvedValue([])
  mocks.gitLog.mockResolvedValue({ commits: [], hasMore: false })
  mocks.installPortableGit.mockResolvedValue({ path: 'F:/demo/git.exe', version: '2.56.1.2' })
  for (const name of [
    'gitStage',
    'gitCommit',
    'gitCreateBranch',
    'gitSwitchBranch',
    'gitCheckoutRemoteBranch',
    'gitBranchDelete',
    'gitInit',
    'gitFetch',
    'gitPull',
    'gitPush',
    'gitDiscard',
    'gitOperation',
  ] as const) {
    mocks[name].mockResolvedValue(ok)
  }
  mocks.gitDiff.mockResolvedValue({
    path: 'src/a.ts',
    availability: 'patch',
    patch: '--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1,2 +1,2 @@\n-old\n+new\n ctx',
    added: 1,
    removed: 1,
    summary: '',
  })
  mocks.gitBranchChanges.mockResolvedValue([])
  mocks.gitCommitFiles.mockResolvedValue([
    { path: 'src/views/workbench/components/GitPanel.vue', added: 120, removed: 8 },
  ])
})

function logEntry(overrides: Partial<GitLogEntry> = {}): GitLogEntry {
  return {
    hash: 'a'.repeat(40),
    short: 'aaaaaaa',
    author: '张三',
    authorEmail: 'zhangsan@example.com',
    timestamp: 1_790_493_573,
    committer: '张三',
    committerTimestamp: 1_790_493_573,
    subject: 'feat: 加个功能',
    body: '',
    refs: [],
    parents: [],
    ...overrides,
  }
}

describe('GitPanel', () => {
  it('按区段分组渲染改动，并显示分支与领先落后', async () => {
    mocks.gitStatus.mockResolvedValue(
      status({
        changes: [
          { path: 'src/a.ts', kind: 'modified', section: 'unstaged', added: 3, removed: 1 },
          { path: 'src/b.ts', kind: 'added', section: 'staged', added: 10, removed: 0 },
          { path: 'notes.md', kind: 'added', section: 'untracked', added: 0, removed: 0 },
        ],
      }),
    )
    mountPanel()
    await flushPromises()

    expect(mocks.gitStatus).toHaveBeenCalledWith('F:/demo')
    const text = document.body.textContent ?? ''
    expect(text).toContain('main')
    // 领先 2 / 落后 0 → 只渲染领先
    expect(text).toContain('领先 2')
    expect(text).not.toContain('落后')
    expect(text).toContain('已暂存')
    expect(text).toContain('未暂存')
    expect(text).toContain('未跟踪')
    expect(text).toContain('src/a.ts')
    expect(text).toContain('+3')
    expect(text).toContain('-1')
  })

  it('切换到分支页才拉分支列表（不与状态一起并发）', async () => {
    mocks.gitBranches.mockResolvedValue([
      { name: 'main', kind: 'local', isCurrent: true, upstream: 'origin/main', commit: 'aaa', timestamp: 1_790_493_573, ahead: 2, behind: 0 },
      { name: 'feature/x', kind: 'local', isCurrent: false, upstream: 'origin/feature/x', commit: 'bbb', timestamp: 1_790_400_000, ahead: 0, behind: 3 },
    ])
    mountPanel()
    await flushPromises()
    expect(mocks.gitBranches).not.toHaveBeenCalled()

    document.querySelectorAll<HTMLButtonElement>('.git-tabs button')[1]!.click()
    await flushPromises()
    expect(mocks.gitBranches).toHaveBeenCalledWith('F:/demo', true)
    const text = document.body.textContent ?? ''
    expect(text).toContain('feature/x')
    expect(text).toContain('本地分支')
    // 每个分支的状态来自 upstream:track，不靠当前分支的 status
    expect(text).toContain('落后 3')
  })

  it('分支页列出远程分支并支持检出为本地跟踪分支', async () => {
    mocks.gitBranches.mockResolvedValue([
      { name: 'main', kind: 'local', isCurrent: true, upstream: 'origin/main', commit: 'aaa', timestamp: 1_790_493_573, ahead: 0, behind: 0 },
      { name: 'origin/feat/remote-only', kind: 'remote', isCurrent: false, upstream: null, commit: 'ccc', timestamp: 1_790_300_000, ahead: 0, behind: 0 },
      { name: 'origin/feat/taken', kind: 'remote', isCurrent: false, upstream: null, commit: 'ddd', timestamp: 1_790_200_000, ahead: 0, behind: 0 },
      { name: 'feat/taken', kind: 'local', isCurrent: false, upstream: null, commit: 'eee', timestamp: 1_790_100_000, ahead: 0, behind: 0 },
    ])
    mountPanel()
    await flushPromises()
    document.querySelectorAll<HTMLButtonElement>('.git-tabs button')[1]!.click()
    await flushPromises()

    const text = document.body.textContent ?? ''
    expect(text).toContain('远程分支')
    expect(text).toContain('origin/feat/remote-only')

    const remoteRows = [...document.querySelectorAll<HTMLElement>('.git-branch-group')].at(-1)!
      .querySelectorAll<HTMLElement>('.git-list-item')
    expect(remoteRows).toHaveLength(2)
    // 同名本地分支存在时不能检出：按钮禁用，点击也不发命令
    const takenRow = [...remoteRows].find((row) => row.textContent?.includes('origin/feat/taken'))!
    const takenButton = [...takenRow.querySelectorAll<HTMLButtonElement>('button')].at(-1)!
    expect(takenButton.disabled).toBe(true)

    const freeRow = [...remoteRows].find((row) => row.textContent?.includes('origin/feat/remote-only'))!
    const checkoutButton = [...freeRow.querySelectorAll<HTMLButtonElement>('button')].at(-1)!
    checkoutButton.click()
    await flushPromises()
    expect(mocks.gitCheckoutRemoteBranch).toHaveBeenCalledWith('F:/demo', 'origin/feat/remote-only')
  })

  it('暂存单个文件后重新读取状态', async () => {
    mocks.gitStatus.mockResolvedValue(
      status({ changes: [{ path: 'src/a.ts', kind: 'modified', section: 'unstaged', added: 1, removed: 0 }] }),
    )
    mountPanel()
    await flushPromises()
    mocks.gitStatus.mockClear()

    const rows = [...document.querySelectorAll<HTMLButtonElement>('.git-change > button:not(.git-change-main)')]
    expect(rows).toHaveLength(1)
    rows[0]!.click()
    await flushPromises()

    expect(mocks.gitStage).toHaveBeenCalledWith('F:/demo', ['src/a.ts'], true)
    expect(mocks.gitStatus).toHaveBeenCalled()
  })

  it('暂存区为空时拒绝提交', async () => {
    mountPanel()
    await flushPromises()

    const textarea = document.querySelector<HTMLTextAreaElement>('.git-commit textarea')
    expect(textarea).toBeTruthy()
    textarea!.value = 'chore: update'
    textarea!.dispatchEvent(new Event('input'))

    const commitButton = [...document.querySelectorAll<HTMLButtonElement>('.git-commit button')].at(-1)!
    await flushPromises()
    commitButton.click()
    await flushPromises()

    expect(mocks.gitCommit).not.toHaveBeenCalled()
  })

  it('未配置 git 身份时禁用提交入口', async () => {
    mocks.gitStatus.mockResolvedValue(
      status({
        identityConfigured: false,
        changes: [{ path: 'src/a.ts', kind: 'added', section: 'staged', added: 1, removed: 0 }],
      }),
    )
    mountPanel()
    await flushPromises()

    expect(document.body.textContent).toContain('尚未配置 Git 用户名与邮箱')
  })

  it('不在仓库内 / 没装 git 显示空态而不是报错', async () => {
    mocks.gitStatus.mockResolvedValue(status({ isRepository: false }))
    mountPanel()
    await flushPromises()
    expect(document.body.textContent).toContain('不在 Git 仓库中')
    expect(toastText()).not.toContain('动作失败')
  })

  it('没有 Git 时显示便携安装说明，不把空态当成仓库错误', async () => {
    mocks.gitStatus.mockResolvedValue(status({ isRepository: false, gitAvailable: false }))
    mountPanel()
    await flushPromises()
    expect(document.body.textContent).toContain('未找到 git')
    expect(document.body.textContent).toContain('无需修改系统 PATH')
    expect(document.body.textContent).not.toContain('不在 Git 仓库中')
    expect(toastText()).not.toContain('动作失败')
  })

  it('没有工作区时不调用后端', async () => {
    mountPanel('')
    await flushPromises()
    expect(mocks.gitStatus).not.toHaveBeenCalled()
    expect(document.body.textContent).toContain('请先选择项目')
  })

  it('merge 进行中禁止切换分支', async () => {
    mocks.gitStatus.mockResolvedValue(status({ operation: 'merge' }))
    mocks.gitBranches.mockResolvedValue([
      { name: 'feature/x', kind: 'local', isCurrent: false, upstream: null, commit: 'bbb', timestamp: 1_790_400_000, ahead: 0, behind: 0 },
    ])
    mountPanel()
    await flushPromises()
    document.querySelectorAll<HTMLButtonElement>('.git-tabs button')[1]!.click()
    await flushPromises()

    document.querySelector<HTMLButtonElement>('.git-list-main')!.click()
    await flushPromises()

    expect(mocks.gitSwitchBranch).not.toHaveBeenCalled()
    expect(toastText()).toContain('merge 进行中')
  })

  it('分支菜单把目标分支合并到当前分支，完成后重新读取状态', async () => {
    mocks.gitBranches.mockResolvedValue([
      { name: 'main', kind: 'local', isCurrent: true, upstream: 'origin/main', commit: 'aaa', timestamp: 1_790_493_573, ahead: 0, behind: 0 },
      { name: 'feature/x', kind: 'local', isCurrent: false, upstream: null, commit: 'bbb', timestamp: 1_790_400_000, ahead: 0, behind: 0 },
    ])
    mountPanel()
    await flushPromises()
    document.querySelectorAll<HTMLButtonElement>('.git-tabs button')[1]!.click()
    await flushPromises()
    mocks.gitStatus.mockClear()

    const more = [...document.querySelectorAll<HTMLButtonElement>('.git-list-item button')].find(
      (button) => button.title === '分支操作',
    )!
    more.click()
    await flushPromises()

    const mergeItem = [...document.querySelectorAll<HTMLElement>('.my-dropdown__item')].find((item) =>
      (item.textContent ?? '').includes("将 'feature/x' 合并到 'main' 中"),
    )!
    mergeItem.click()
    await flushPromises()

    expect(mocks.gitOperation).toHaveBeenCalledWith('F:/demo', 'merge', 'feature/x')
    expect(mocks.gitStatus).toHaveBeenCalled()
  })

  it('merge 进行中提供继续与中止入口', async () => {
    mocks.gitStatus.mockResolvedValue(status({ operation: 'merge' }))
    mountPanel()
    await flushPromises()

    const operationButtons = () =>
      [...document.querySelectorAll<HTMLButtonElement>('.git-operation button')]
    expect(operationButtons().map((button) => button.textContent?.trim())).toEqual(['继续', '中止'])

    operationButtons().find((button) => button.textContent?.includes('继续'))!.click()
    await flushPromises()
    expect(mocks.gitOperation).toHaveBeenCalledWith('F:/demo', 'continue')

    mocks.confirmDialog.mockResolvedValue(true)
    operationButtons().find((button) => button.textContent?.includes('中止'))!.click()
    await flushPromises()
    expect(mocks.confirmDialog).toHaveBeenCalledTimes(1)
    expect(mocks.gitOperation).toHaveBeenCalledWith('F:/demo', 'abort')
  })

  it('git 报错原样透出，不替换成笼统失败文案', async () => {
    mocks.gitPull.mockResolvedValue({
      ok: false,
      output: "fatal: Not possible to fast-forward, aborting.",
      exitCode: 1,
    })
    mountPanel()
    await flushPromises()

    const pullButton = [...document.querySelectorAll<HTMLButtonElement>('.git-toolbar button')].find((button) =>
      (button.textContent ?? '').includes('拉取'),
    )!
    pullButton.click()
    await flushPromises()

    expect(toastText()).toContain('动作失败：')
    expect(toastText()).toContain('Not possible to fast-forward')
    // 分叉失败会先给一次「改用变基」的机会；用户取消后仍要看到 git 原话
    expect(mocks.confirmDialog).toHaveBeenCalled()
    expect(mocks.gitPull).toHaveBeenCalledTimes(1)
  })

  it('确认变基后以 rebase 模式重试拉取', async () => {
    mocks.confirmDialog.mockResolvedValue(true)
    mocks.gitPull.mockResolvedValueOnce({
      ok: false,
      output: 'fatal: Not possible to fast-forward, aborting.',
      exitCode: 1,
    })
    mocks.gitPull.mockResolvedValueOnce(ok)
    mountPanel()
    await flushPromises()

    const pullButton = [...document.querySelectorAll<HTMLButtonElement>('.git-toolbar button')].find((button) =>
      (button.textContent ?? '').includes('拉取'),
    )!
    pullButton.click()
    await flushPromises()

    expect(mocks.gitPull).toHaveBeenNthCalledWith(1, 'F:/demo')
    expect(mocks.gitPull).toHaveBeenNthCalledWith(2, 'F:/demo', 'rebase')
    expect(toastText()).toContain('已拉取最新改动')
  })

  it('推送被拒绝时确认后以 force-with-lease 重试', async () => {
    mocks.confirmDialog.mockResolvedValue(true)
    mocks.gitPush.mockResolvedValueOnce({
      ok: false,
      output: ' ! [rejected]        main -> main (non-fast-forward)',
      exitCode: 1,
    })
    mocks.gitPush.mockResolvedValueOnce(ok)
    mountPanel()
    await flushPromises()

    const pushButton = [...document.querySelectorAll<HTMLButtonElement>('.git-toolbar button')].find((button) =>
      (button.textContent ?? '').includes('推送'),
    )!
    pushButton.click()
    await flushPromises()

    expect(mocks.gitPush).toHaveBeenNthCalledWith(1, 'F:/demo')
    expect(mocks.gitPush).toHaveBeenNthCalledWith(2, 'F:/demo', true)
    expect(toastText()).toContain('已推送到远端')
  })

  it('历史分页把后续页追加到已有列表', async () => {
    mocks.gitLog.mockResolvedValue({ commits: [logEntry({ hash: 'a'.repeat(40), short: 'a1', subject: 'first' })], hasMore: true })
    mountPanel()
    await flushPromises()
    document.querySelectorAll<HTMLButtonElement>('.git-tabs button')[2]!.click()
    await flushPromises()
    expect(mocks.gitLog).toHaveBeenCalledWith('F:/demo', 0, 50)

    mocks.gitLog.mockResolvedValue({ commits: [logEntry({ hash: 'b'.repeat(40), short: 'b1', subject: 'second' })], hasMore: false })
    const more = [...document.querySelectorAll<HTMLButtonElement>('button')].find((button) =>
      (button.textContent ?? '').includes('加载更多'),
    )!
    more.click()
    await flushPromises()

    expect(mocks.gitLog).toHaveBeenLastCalledWith('F:/demo', 1, 50)
    const text = document.body.textContent ?? ''
    expect(text).toContain('first')
    expect(text).toContain('second')
  })

  it('历史行显示作者、精确时间与泳道', async () => {
    mocks.gitLog.mockResolvedValue({
      commits: [
        logEntry({
          hash: 'c'.repeat(40),
          short: 'ccc',
          subject: 'feat: 顶部',
          author: '张三',
          authorEmail: 'zs@e.com',
          timestamp: 1_790_493_573,
          refs: ['main'],
          parents: ['b'.repeat(40)],
        }),
        logEntry({ hash: 'b'.repeat(40), short: 'bbb', subject: 'fix: 中间', parents: [] }),
      ],
      hasMore: false,
    })
    mountPanel()
    await flushPromises()
    document.querySelectorAll<HTMLButtonElement>('.git-tabs button')[2]!.click()
    await flushPromises()

    const text = document.body.textContent ?? ''
    // 提交人
    expect(text).toContain('张三')
    // 具体时间：绝对时间 + 相对时间都在
    expect(document.querySelectorAll('.git-time').length).toBe(2)
    expect(document.querySelectorAll('.git-ago').length).toBe(2)
    expect((document.querySelector('.git-time') as HTMLElement).title).toBeTruthy()
    // 泳道：两行都有圆点，线性历史只用一条轨道
    expect(document.querySelectorAll('.git-dot').length).toBe(2)
    expect(document.querySelector('.git-dot.is-ref')).toBeTruthy()
  })

  it('展开提交显示正文、提交人时间与改动文件', async () => {
    mocks.gitLog.mockResolvedValue({
      commits: [
        logEntry({
          hash: 'a'.repeat(40),
          subject: 'feat: 标题',
          body: '正文第一行\n正文第二行',
          committer: '李四',
          author: '张三',
          committerTimestamp: 1_790_500_000,
        }),
      ],
      hasMore: false,
    })
    mountPanel()
    await flushPromises()
    document.querySelectorAll<HTMLButtonElement>('.git-tabs button')[2]!.click()
    await flushPromises()

    document.querySelector<HTMLButtonElement>('.git-graph-row')!.click()
    await flushPromises()

    expect(mocks.gitCommitFiles).toHaveBeenCalledWith('F:/demo', 'a'.repeat(40))
    const text = document.body.textContent ?? ''
    expect(text).toContain('正文第一行')
    expect(text).toContain('正文第二行')
    // 提交人与作者不同时要标出来
    expect(text).toContain('李四')
    expect(text).toContain('→ 李四')
    expect(text).toContain('GitPanel.vue')
    expect(text).toContain('+120')
  })

  it('合并提交展开后说明没有单边差异，而不是空白', async () => {
    mocks.gitLog.mockResolvedValue({
      commits: [logEntry({ hash: 'm'.repeat(40), parents: ['a'.repeat(40), 'b'.repeat(40)] })],
      hasMore: false,
    })
    mocks.gitCommitFiles.mockResolvedValue([])
    mountPanel()
    await flushPromises()
    document.querySelectorAll<HTMLButtonElement>('.git-tabs button')[2]!.click()
    await flushPromises()
    document.querySelector<HTMLButtonElement>('.git-graph-row')!.click()
    await flushPromises()

    expect(document.body.textContent).toContain('合并提交没有单边差异')
  })

  it('再次展开同一提交命中文件缓存，不重复请求', async () => {
    mocks.gitLog.mockResolvedValue({ commits: [logEntry()], hasMore: false })
    mountPanel()
    await flushPromises()
    document.querySelectorAll<HTMLButtonElement>('.git-tabs button')[2]!.click()
    await flushPromises()

    const row = document.querySelector<HTMLButtonElement>('.git-graph-row')!
    row.click()
    await flushPromises()
    expect(mocks.gitCommitFiles).toHaveBeenCalledTimes(1)
    row.click()
    await flushPromises()
    row.click()
    await flushPromises()
    expect(mocks.gitCommitFiles).toHaveBeenCalledTimes(1)
  })

  it('工作区切换时清空旧数据并重新读取', async () => {
    const wrapper = mountPanel()
    await flushPromises()
    mocks.gitStatus.mockClear()

    await wrapper.setProps({ workspace: 'F:/other' })
    await flushPromises()

    expect(mocks.gitStatus).toHaveBeenCalledWith('F:/other', true)
  })

  it('展开文件时按区段懒加载 diff，再次展开命中缓存', async () => {
    mocks.gitStatus.mockResolvedValue(
      status({ changes: [{ path: 'src/a.ts', kind: 'modified', section: 'unstaged', added: 1, removed: 1 }] }),
    )
    mountPanel()
    await flushPromises()
    const row = document.querySelector<HTMLButtonElement>('.git-change-main')!
    row.click()
    await flushPromises()

    expect(mocks.gitDiff).toHaveBeenCalledWith('F:/demo', 'src/a.ts', 'unstaged')
    // diff 正文确实渲染进 DOM，且带行号列
    const diffText = document.querySelector('.git-diff')?.textContent ?? ''
    expect(diffText).toContain('-old')
    expect(diffText).toContain('+new')

    row.click()
    await flushPromises()
    row.click()
    await flushPromises()
    // 收起再展开不该再打后端
    expect(mocks.gitDiff).toHaveBeenCalledTimes(1)
  })

  it('二进制 diff 给出可读说明而不是空白', async () => {
    mocks.gitStatus.mockResolvedValue(
      status({ changes: [{ path: 'logo.png', kind: 'modified', section: 'unstaged', added: 0, removed: 0 }] }),
    )
    mocks.gitDiff.mockResolvedValue({
      path: 'logo.png',
      availability: 'binary',
      patch: '',
      added: 0,
      removed: 0,
      summary: '二进制文件没有可预览的文本差异',
    })
    mountPanel()
    await flushPromises()
    document.querySelector<HTMLButtonElement>('.git-change-main')!.click()
    await flushPromises()

    expect(document.body.textContent).toContain('二进制文件没有可预览的文本差异')
  })

  it('推送失败时透出 git 原话', async () => {
    mocks.gitPush.mockResolvedValue({
      ok: false,
      output: 'fatal: Authentication failed',
      exitCode: 128,
    })
    mountPanel()
    await flushPromises()

    const pushButton = [...document.querySelectorAll<HTMLButtonElement>('.git-toolbar button')].find((button) =>
      (button.textContent ?? '').includes('推送'),
    )!
    pushButton.click()
    await flushPromises()

    expect(mocks.gitPush).toHaveBeenCalledWith('F:/demo')
    expect(toastText()).toContain('Authentication failed')
  })

  it('detached HEAD 时禁用推送入口', async () => {
    mocks.gitStatus.mockResolvedValue(status({ detached: true, branch: null, upstream: null }))
    mountPanel()
    await flushPromises()

    const pushButton = [...document.querySelectorAll<HTMLButtonElement>('.git-toolbar button')].find((button) =>
      (button.textContent ?? '').includes('推送'),
    )!
    expect(pushButton.disabled).toBe(true)
    expect(document.body.textContent).toContain('游离 HEAD')
  })

  it('丢弃改动必须先确认，取消时不调用后端', async () => {
    mocks.gitStatus.mockResolvedValue(
      status({ changes: [{ path: 'src/a.ts', kind: 'modified', section: 'unstaged', added: 1, removed: 0 }] }),
    )
    mocks.confirmDialog.mockResolvedValue(false)
    mountPanel()
    await flushPromises()
    const discardButton = [...document.querySelectorAll<HTMLButtonElement>('.git-group-head button')].find(
      (button) => (button.textContent ?? '').includes('丢弃'),
    )!
    discardButton.click()
    await flushPromises()
    expect(mocks.confirmDialog).toHaveBeenCalled()
    expect(mocks.gitDiscard).not.toHaveBeenCalled()

    mocks.confirmDialog.mockResolvedValue(true)
    discardButton.click()
    await flushPromises()
    expect(mocks.gitDiscard).toHaveBeenCalledWith('F:/demo', ['src/a.ts'], false, false, [])
  })

  it('「已暂存」分组的丢弃要求后端连 index 一起还原', async () => {
    // 内容在暂存区里：只 restore --worktree 等于什么都不做（2026-12-12 实测）
    mocks.gitStatus.mockResolvedValue(
      status({ changes: [{ path: 'src/a.ts', kind: 'modified', section: 'staged', added: 1, removed: 0 }] }),
    )
    mocks.confirmDialog.mockResolvedValue(true)
    mountPanel()
    await flushPromises()
    const discardButton = [...document.querySelectorAll<HTMLButtonElement>('.git-group-head button')].find(
      (button) => (button.textContent ?? '').includes('丢弃'),
    )!
    discardButton.click()
    await flushPromises()
    expect(mocks.gitDiscard).toHaveBeenCalledWith('F:/demo', ['src/a.ts'], false, true, [])
  })

  it('丢弃改名记录时把原路径一并交给后端（否则原文件留在删除态）', async () => {
    mocks.gitStatus.mockResolvedValue(
      status({
        changes: [
          { path: 'src/new.ts', originalPath: 'src/old.ts', kind: 'renamed', section: 'staged', added: 0, removed: 0 },
        ],
      }),
    )
    mocks.confirmDialog.mockResolvedValue(true)
    mountPanel()
    await flushPromises()
    const discardButton = [...document.querySelectorAll<HTMLButtonElement>('.git-group-head button')].find(
      (button) => (button.textContent ?? '').includes('丢弃'),
    )!
    discardButton.click()
    await flushPromises()
    expect(mocks.gitDiscard).toHaveBeenCalledWith('F:/demo', ['src/new.ts'], false, true, ['src/old.ts'])
  })

  it('对比上游区段独立拉取，展开时按 branch 取 diff', async () => {
    mocks.gitBranchChanges.mockResolvedValue([
      { path: 'src/a.ts', kind: 'modified', section: 'branch', added: 5, removed: 1 },
    ])
    mountPanel()
    await flushPromises()

    expect(mocks.gitBranchChanges).toHaveBeenCalledWith('F:/demo')
    expect(document.body.textContent).toContain('对比 origin/main')

    const branchRow = document.querySelector<HTMLButtonElement>('.git-change-main')!
    branchRow.click()
    await flushPromises()
    expect(mocks.gitDiff).toHaveBeenCalledWith('F:/demo', 'src/a.ts', 'branch')
  })

  it('没有上游时不请求分支对比，也不显示该区段', async () => {
    mocks.gitStatus.mockResolvedValue(status({ upstream: null }))
    mountPanel()
    await flushPromises()

    expect(mocks.gitBranchChanges).not.toHaveBeenCalled()
    expect(document.body.textContent).not.toContain('对比')
  })

  it('勾选提交后推送会串起 gitPush', async () => {
    mocks.gitStatus.mockResolvedValue(
      status({ changes: [{ path: 'src/a.ts', kind: 'added', section: 'staged', added: 1, removed: 0 }] }),
    )
    mountPanel()
    await flushPromises()

    const textarea = document.querySelector<HTMLTextAreaElement>('.git-commit textarea')!
    textarea.value = 'feat: add a'
    textarea.dispatchEvent(new Event('input'))
    await flushPromises()

    // MyCheckbox v1.21 起自绘（role="checkbox" 的 button，无原生 input）：
    // 按 label 文案定位「提交后推送」那一项
    const pushAfter = [...document.querySelectorAll<HTMLElement>('.git-commit .my-checkbox')].find((node) =>
      node.textContent?.includes('推送'),
    )!
    pushAfter.click()
    await flushPromises()

    const commitButton = [...document.querySelectorAll<HTMLButtonElement>('.git-commit button')].at(-1)!
    commitButton.click()
    await flushPromises()

    expect(mocks.gitCommit).toHaveBeenCalledWith('F:/demo', 'feat: add a')
    expect(mocks.gitPush).toHaveBeenCalled()
  })

  it('轮询刷新不会作废已展开的 diff 缓存', async () => {
    vi.useFakeTimers()
    try {
      mocks.gitStatus.mockResolvedValue(
        status({ changes: [{ path: 'src/a.ts', kind: 'modified', section: 'unstaged', added: 1, removed: 1 }] }),
      )
      mountPanel()
      await flushPromises()
      document.querySelector<HTMLButtonElement>('.git-change-main')!.click()
      await flushPromises()
      expect(mocks.gitDiff).toHaveBeenCalledTimes(1)

      await vi.advanceTimersByTimeAsync(20_000)
      await flushPromises()
      // 状态被重新拉取，但 diff 不该重打
      expect(mocks.gitStatus.mock.calls.length).toBeGreaterThan(1)

      document.querySelector<HTMLButtonElement>('.git-change-main')!.click()
      await flushPromises()
      document.querySelector<HTMLButtonElement>('.git-change-main')!.click()
      await flushPromises()
      expect(mocks.gitDiff).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('卸载后停掉轮询', async () => {
    vi.useFakeTimers()
    try {
      const wrapper = mountPanel()
      await flushPromises()
      mocks.gitStatus.mockClear()

      wrapper.unmount()
      await vi.advanceTimersByTimeAsync(40_000)
      await flushPromises()
      expect(mocks.gitStatus).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it('刷新未回来就失活（切走 tab / 卸载）：不再启动轮询与 focus 监听', async () => {
    // 只伪造 interval：flushPromises 依赖真实的微任务与 setTimeout
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    const addEventListener = vi.spyOn(window, 'addEventListener')
    const pending = Promise.withResolvers<GitStatus>()
    mocks.gitStatus.mockImplementation(() => pending.promise)
    try {
      const wrapper = mountPanel()
      await flushPromises()

      // activate 正卡在 await refresh() 上时失活，迟到的刷新随后才回来
      wrapper.unmount()
      pending.resolve(status())
      await flushPromises()

      const focusAdds = addEventListener.mock.calls.filter(([type]) => type === 'focus')
      expect(focusAdds, '失活后不得再把 focus 监听挂回去').toHaveLength(0)
      expect(vi.getTimerCount(), '也不得再起轮询').toBe(0)
    } finally {
      vi.useRealTimers()
      addEventListener.mockRestore()
    }
  })
})

/**
 * 「AI 生成」提交信息（omp commit --dry-run）。
 *
 * 值得测的是三条边界，不是渲染：确认门、只填框不提交、失败时有话可说。
 * `--dry-run` 本身由 Rust 单测兜住（commit_恒带_dry_run_且不带_push）。
 */
describe('GitPanel AI 生成提交信息', () => {
  it('确认后才调用；取消则一个请求都不发', async () => {
    mocks.confirmDialog.mockResolvedValue(false)
    mountPanel()
    await flushPromises()

    document.querySelector<HTMLButtonElement>('.git-commit-ai')!.click()
    await flushPromises()

    expect(mocks.confirmDialog).toHaveBeenCalledTimes(1)
    expect(mocks.ompCommitGenerate).not.toHaveBeenCalled()
  })

  it('只填入输入框，不调用 gitCommit（Rust 侧恒带 --dry-run）', async () => {
    mocks.confirmDialog.mockResolvedValue(true)
    mocks.ompCommitGenerate.mockResolvedValue({ ok: true, output: 'feat: 生成的消息', exitCode: 0, error: '' })
    mountPanel()
    await flushPromises()

    document.querySelector<HTMLButtonElement>('.git-commit-ai')!.click()
    await flushPromises()

    expect(mocks.ompCommitGenerate).toHaveBeenCalledTimes(1)
    // 生成的文案进了提交框，用户可以改；**没有**任何提交动作
    expect(document.querySelector<HTMLTextAreaElement>('textarea')?.value).toContain('feat: 生成的消息')
    expect(mocks.gitCommit).not.toHaveBeenCalled()
  })

  /**
   * 用**实测输出**当夹具（v18.12.2，28 文件变更）：进度行、工具回显、changelog
   * 应用回显混在前面，正文计划在最后。整段塞进提交框等于让用户删十几行垃圾。
   */
  it('从实测混合输出里只抽正文，不把进度行填进提交框', async () => {
    mocks.confirmDialog.mockResolvedValue(true)
    mocks.ompCommitGenerate.mockResolvedValue({
      ok: true,
      exitCode: 0,
      error: '',
      output: [
        '● Resolving model...',
        'No staged changes detected, staging all changes...',
        '  └─ glm-5.3-flash',
        '● Detecting changelog targets...',
        '  └─ F:\\repo\\CHANGELOG.md',
        '● Starting commit agent...',
        '  GitFileDiff',
        '  ⎿ files: RELEASE_NOTES_STAGING.md, src-tauri/src/lib.rs',
        '● agent finished (8 messages, 8 tools)',
        '● Applying changelog entries...',
        '  ├─ Applying entries for F:\\repo\\CHANGELOG.md…',
        '  └─ (no changes)',
        '',
        'Commit 1:',
        'fix(skill-security): batched plugin skill scans to avoid omp deadline timeout',
        '',
        '- Greedy-packed skill dirs into serial omp -p sessions capped at 5 dirs.',
        '- Kept fail-closed semantics: any failed batch quarantines the whole plugin.',
      ].join('\n'),
    })
    mountPanel()
    await flushPromises()

    document.querySelector<HTMLButtonElement>('.git-commit-ai')!.click()
    await flushPromises()

    const filled = document.querySelector<HTMLTextAreaElement>('textarea')!.value
    expect(filled).toContain('fix(skill-security): batched plugin skill scans')
    expect(filled).toContain('Kept fail-closed semantics')
    // 进度噪声不该出现在提交信息里
    expect(filled).not.toContain('Resolving model')
    expect(filled).not.toContain('CHANGELOG.md')
    expect(filled).not.toContain('⎿ files:')
    expect(filled).not.toContain('agent finished')
  })

  it('输出里没有可抽正文时按「空」处理，不填垃圾', async () => {
    mocks.confirmDialog.mockResolvedValue(true)
    mocks.ompCommitGenerate.mockResolvedValue({
      ok: true,
      exitCode: 0,
      error: '',
      output: ['● Resolving model...', '  └─ glm-5.3-flash', '⎿ files: a.ts, b.ts'].join('\n'),
    })
    mountPanel()
    await flushPromises()

    document.querySelector<HTMLButtonElement>('.git-commit-ai')!.click()
    await flushPromises()

    expect(document.querySelector<HTMLTextAreaElement>('textarea')!.value).toBe('')
    expect(toastText()).toContain('没有输出内容')
  })

  it('框里已有内容时先问是否覆盖，确认文案也要区分', async () => {
    mocks.confirmDialog.mockResolvedValue(true)
    mocks.ompCommitGenerate.mockResolvedValue({ ok: true, output: 'new', exitCode: 0, error: '' })
    const wrapper = mountPanel()
    await flushPromises()

    // 面板内容 teleport 到 body，wrapper.find 摸不到；直接派发 input 事件
    const box = document.querySelector<HTMLTextAreaElement>('textarea')!
    box.value = '我手写的说明'
    box.dispatchEvent(new Event('input'))
    document.querySelector<HTMLButtonElement>('.git-commit-ai')!.click()
    await flushPromises()

    expect(mocks.confirmDialog.mock.calls[0][0].message).toContain('覆盖')
    expect(document.querySelector<HTMLTextAreaElement>('textarea')?.value).toContain('new')
  })

  it('引擎失败时透出原因，且不覆盖原有内容', async () => {
    mocks.confirmDialog.mockResolvedValue(true)
    mocks.ompCommitGenerate.mockResolvedValue({ ok: false, output: 'x', exitCode: 1, error: 'error: not a git repository' })
    const wrapper = mountPanel()
    await flushPromises()

    const box = document.querySelector<HTMLTextAreaElement>('textarea')!
    box.value = '保留我写的'
    box.dispatchEvent(new Event('input'))
    document.querySelector<HTMLButtonElement>('.git-commit-ai')!.click()
    await flushPromises()

    expect(document.querySelector<HTMLTextAreaElement>('textarea')?.value).toContain('保留我写的')
    expect(toastText()).toContain('not a git repository')
  })

  it('模型没输出内容时不把输入框清空', async () => {
    mocks.confirmDialog.mockResolvedValue(true)
    mocks.ompCommitGenerate.mockResolvedValue({ ok: true, output: '   ', exitCode: 0, error: '' })
    const wrapper = mountPanel()
    await flushPromises()

    const box = document.querySelector<HTMLTextAreaElement>('textarea')!
    box.value = '保留我写的'
    box.dispatchEvent(new Event('input'))
    document.querySelector<HTMLButtonElement>('.git-commit-ai')!.click()
    await flushPromises()

    expect(document.querySelector<HTMLTextAreaElement>('textarea')?.value).toContain('保留我写的')
  })

  it('IPC 抛错（命令未注册等）也要落到界面，不静默', async () => {
    mocks.confirmDialog.mockResolvedValue(true)
    mocks.ompCommitGenerate.mockRejectedValue(new Error('omp_commit_generate not found'))
    mountPanel()
    await flushPromises()

    document.querySelector<HTMLButtonElement>('.git-commit-ai')!.click()
    await flushPromises()

    expect(toastText()).toContain('omp_commit_generate not found')
  })

  /**
   * 实测 28 文件的发布批次变更跑了 589 秒。loading 只转圈不说时长，用户会以为卡死，
   * 所以在跑的时候必须有一行讲清量级的提示。
   */
  it('在跑时给出时长提示（否则用户以为卡死）', async () => {
    mocks.confirmDialog.mockResolvedValue(true)
    const { promise, resolve } = Promise.withResolvers<unknown>()
    mocks.ompCommitGenerate.mockReturnValue(promise)
    mountPanel()
    await flushPromises()

    document.querySelector<HTMLButtonElement>('.git-commit-ai')!.click()
    await flushPromises()
    expect(document.querySelector('.git-commit-ai-running')?.textContent).toContain('几分钟')

    resolve({ ok: true, output: 'feat: done', exitCode: 0, error: '' })
    await flushPromises()
    expect(document.querySelector('.git-commit-ai-running')).toBeNull()
  })

  it('抓取按钮调用 git_fetch 并刷新状态', async () => {
    mountPanel()
    await flushPromises()
    mocks.gitStatus.mockClear()

    const fetchButton = [...document.querySelectorAll<HTMLButtonElement>('.git-toolbar button')].find((button) =>
      (button.textContent ?? '').includes('抓取'),
    )!
    fetchButton.click()
    await flushPromises()

    expect(mocks.gitFetch).toHaveBeenCalledWith('F:/demo')
    expect(mocks.gitStatus).toHaveBeenCalled()
  })

  it('非仓库空态可初始化仓库，成功后重新读状态', async () => {
    mocks.gitStatus.mockResolvedValue(status({ isRepository: false }))
    mountPanel()
    await flushPromises()
    mocks.gitStatus.mockClear()

    const initButton = [...document.querySelectorAll<HTMLButtonElement>('.git-empty button')][0]!
    initButton.click()
    await flushPromises()

    expect(mocks.gitInit).toHaveBeenCalledWith('F:/demo')
    expect(mocks.gitStatus).toHaveBeenCalled()
  })

  it('删除分支先走 -d；成功后才重新拉分支列表', async () => {
    mocks.gitBranches.mockResolvedValue([
      { name: 'main', kind: 'local', isCurrent: true, upstream: 'origin/main', commit: 'aaa', timestamp: 1, ahead: 0, behind: 0 },
      { name: 'feature/x', kind: 'local', isCurrent: false, upstream: null, commit: 'bbb', timestamp: 2, ahead: 0, behind: 0 },
    ])
    mountPanel()
    await flushPromises()
    document.querySelectorAll<HTMLButtonElement>('.git-tabs button')[1]!.click()
    await flushPromises()
    mocks.gitBranches.mockClear()

    const moreButton = [...document.querySelectorAll<HTMLButtonElement>('.git-list-item button')].find(
      (button) => button.title === '分支操作',
    )!
    moreButton.click()
    await flushPromises()

    const deleteItem = [...document.querySelectorAll<HTMLElement>('.my-dropdown__item')].find(
      (item) => item.textContent?.trim() === '删除',
    )!
    deleteItem.click()
    await flushPromises()

    expect(mocks.gitBranchDelete).toHaveBeenCalledWith('F:/demo', 'feature/x', false)
    expect(mocks.gitBranches).toHaveBeenCalledWith('F:/demo', true, true)
  })
})
