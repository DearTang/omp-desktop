/**
 * 文件树（FileTreePanel）的行为守护。
 *
 * 用户报的问题：项目文件 tab 的布局「一半树一半预览」不合理，选中颜色对比度
 * 不协调。改为：树铺满整个 tab，双击目录展开下级、双击文件打开右侧预览浮层，
 * 单击只选中。这里锁住四件事：
 * 1. 目录节点不是叶子（展开箭头在）；
 * 2. 点箭头会拉该层子项，且只拉一次（不重复请求）；
 * 3. 过滤框能按节点名过滤已加载的层（EP 的 filter 在 lazy 下无效，
 *    过滤由前端在 :data 上做）；
 * 4. 单击只选中不打开、双击才打开（布局重设计的交互契约）。
 */
import { describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { flushPromises, mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import ElementPlus from 'element-plus'
import { setupMyUII18n } from 'myui'
import { i18n } from '@/languages'
import FileTreePanel from '@/views/workbench/components/FileTreePanel.vue'
import { listProjectDir, type ProjectDirEntry } from '@/services/omp/file-tree'
import { searchProjectFiles } from '@/services/omp/file-search'
import { listRemoteDirs, type RemoteDirEntry } from '@/services/omp/remote-dev'

vi.mock('@/services/omp/remote-dev', () => ({
  listRemoteDirs: vi.fn(),
  remoteGitStatus: vi.fn(async () => ({
    repoRoot: '/srv/app', isRepository: false, branch: '', changes: [],
  })),
  remoteTreeEntry: (entry: RemoteDirEntry, workspace: string) => {
    const root = workspace.replace(/\/+$/, '')
    const path = entry.path === root ? '' : entry.path.startsWith(`${root}/`) ? entry.path.slice(root.length + 1) : entry.path
    return { name: entry.name, path, isDir: entry.isDir }
  },
}))

const REPO_ROOT = process.cwd()

setupMyUII18n(i18n)

/** 已请求过的目录（按请求顺序）：用来断言「根层一次、点开才拉子层」 */
const requested: string[] = []

const ROOT: ProjectDirEntry[] = [
  { name: 'src', path: 'src', isDir: true },
  { name: 'docs', path: 'docs', isDir: true },
  { name: 'a.ts', path: 'a.ts', isDir: false },
]

const SRC: ProjectDirEntry[] = [
  { name: 'views', path: 'src/views', isDir: true },
  { name: 'main.ts', path: 'src/main.ts', isDir: false },
]

vi.mock('@/services/omp/file-tree', () => ({
  listProjectDir: vi.fn(async (_cwd: string, dir: string) => {
    requested.push(dir)
    if (dir === '') return ROOT
    if (dir === 'src') return SRC
    return []
  }),
}))

vi.mock('@/services/omp/file-search', () => ({
  searchProjectFiles: vi.fn(async () => []),
}))
const mockSearch = vi.mocked(searchProjectFiles)

// git 状态源走真实 IPC 会在测试环境里 unhandled reject；mock 成「非仓库」
// 空态：分支条与标记都不渲染，恰好锁住「非仓库不显示死控件」的契约
vi.mock('@/api/omp/commands', () => ({
  gitStatus: vi.fn(async () => ({
    isRepository: false,
    gitAvailable: true,
    repoRoot: 'F:/demo',
    branch: null,
    upstream: null,
    detached: false,
    ahead: 0,
    behind: 0,
    operation: null,
    identityConfigured: true,
    changes: [],
  })),
  gitBranches: vi.fn(async () => []),
  gitSwitchBranch: vi.fn(),
  gitCreateBranch: vi.fn(),
}))

function mountTree() {
  return mount(FileTreePanel, {
    props: { cwd: 'F:/demo' },
    global: { plugins: [i18n, ElementPlus] },
  })
}

/** 可见节点名：过滤走 EP filter（v-show 隐藏，DOM 仍保留），只数看得见的 */
const labels = (wrapper: ReturnType<typeof mountTree>) =>
  wrapper
    .findAll('.file-tree-node-name')
    .filter((node) => {
      // jsdom 没有布局，按祖先链上有没有 display:none 判可见
      let el: Element | null = node.element
      while (el) {
        if ((el as HTMLElement).style?.display === 'none') return false
        el = el.parentElement
      }
      return true
    })
    .map((node) => node.text())

describe('项目文件树', () => {
  it('根层只请求一次，目录节点不是叶子（有展开箭头）', async () => {
    requested.length = 0
    const wrapper = mountTree()
    await vi.waitFor(() => expect(labels(wrapper)).toEqual(['src', 'docs', 'a.ts']))

    expect(requested).toEqual([''])
    // 目录带箭头（可展开），文件只有占位符——前者才点得开
    const arrows = wrapper.findAll('.my-tree__arrow:not(.is-placeholder)')
    const placeholders = wrapper.findAll('.my-tree__arrow.is-placeholder')
    expect(arrows).toHaveLength(2)
    expect(placeholders).toHaveLength(1)
    wrapper.unmount()
  })

  it('点目录箭头才拉子层，且该层只拉一次', async () => {
    requested.length = 0
    const wrapper = mountTree()
    await vi.waitFor(() => expect(labels(wrapper)).toHaveLength(3))

    await wrapper.findAll('.my-tree__arrow:not(.is-placeholder)')[0]!.trigger('click')
    await vi.waitFor(() => expect(labels(wrapper)).toEqual(['src', 'views', 'main.ts', 'docs', 'a.ts']))

    // 再点一次（收起后重开）：children 已在手，不得再发请求
    await wrapper.findAll('.my-tree__arrow:not(.is-placeholder)')[0]!.trigger('click')
    await wrapper.findAll('.my-tree__arrow:not(.is-placeholder)')[0]!.trigger('click')
    expect(requested).toEqual(['', 'src'])
    wrapper.unmount()
  })

  it('筛选框全项目搜索：结果扁平列出未展开目录里的文件，清空恢复原树', async () => {
    requested.length = 0
    mockSearch.mockResolvedValue([
      { path: 'src/main.ts', isDir: false },
      { path: 'docs/guide.md', isDir: false },
    ])
    const wrapper = mountTree()
    await vi.waitFor(() => expect(labels(wrapper)).toHaveLength(3))

    await wrapper.find('.file-tree-filter-input').setValue('main')
    await vi.waitFor(() => expect(wrapper.findAll('.file-tree-result')).toHaveLength(2))
    expect(mockSearch).toHaveBeenLastCalledWith('F:/demo', 'main', undefined)
    expect(wrapper.findAll('.file-tree-result').map((node) => node.text())).toEqual([
      'src/main.ts',
      'docs/guide.md',
    ])
    // 结果态：树隐藏、结果列表展示
    expect(labels(wrapper)).toEqual([])

    await wrapper.find('.file-tree-filter-input').setValue('')
    await vi.waitFor(() => expect(labels(wrapper)).toEqual(['src', 'docs', 'a.ts']))
    expect(wrapper.findAll('.file-tree-result')).toHaveLength(0)
    mockSearch.mockResolvedValue([])
    wrapper.unmount()
  })

  it('搜索结果：文件点击抛 open-file，目录点击回树中逐层展开定位', async () => {
    requested.length = 0
    mockSearch.mockResolvedValue([
      { path: 'src/main.ts', isDir: false },
      { path: 'src/views', isDir: true },
    ])
    const wrapper = mountTree()
    await vi.waitFor(() => expect(labels(wrapper)).toHaveLength(3))

    await wrapper.find('.file-tree-filter-input').setValue('main')
    await vi.waitFor(() => expect(wrapper.findAll('.file-tree-result')).toHaveLength(2))
    await wrapper.findAll('.file-tree-result')[0]!.trigger('click')
    expect(wrapper.emitted('open-file')).toEqual([['src/main.ts']])

    await wrapper.findAll('.file-tree-result')[1]!.trigger('click')
    await vi.waitFor(() => expect(wrapper.findAll('.file-tree-result')).toHaveLength(0))
    await vi.waitFor(() => expect(labels(wrapper)).toEqual(['src', 'views', 'main.ts', 'docs', 'a.ts']))
    expect((wrapper.find('.file-tree-filter-input').element as HTMLInputElement).value).toBe('')
    mockSearch.mockResolvedValue([])
    wrapper.unmount()
  })

  it('切换搜索词先清旧结果：新请求在途期间不展示上一轮命中', async () => {
    mockSearch.mockResolvedValueOnce([{ path: 'old.ts', isDir: false }])
    const wrapper = mountTree()
    await vi.waitFor(() => expect(labels(wrapper)).toHaveLength(3))
    const input = wrapper.find('.file-tree-filter-input')

    await input.setValue('old')
    await vi.waitFor(() => expect(wrapper.findAll('.file-tree-result').map((n) => n.text())).toEqual(['old.ts']))

    const deferred = Promise.withResolvers<Array<{ path: string; isDir: boolean }>>()
    mockSearch.mockImplementationOnce(() => deferred.promise)
    await input.setValue('new')
    await nextTick()
    // 防抖 + 请求在途期间：上一轮结果必须已清掉，不能留着被误点
    expect(wrapper.findAll('.file-tree-result')).toHaveLength(0)

    deferred.resolve([{ path: 'new.ts', isDir: false }])
    await vi.waitFor(() => expect(wrapper.findAll('.file-tree-result').map((n) => n.text())).toEqual(['new.ts']))
    mockSearch.mockResolvedValue([])
    wrapper.unmount()
  })

  it('筛选不重建树：已展开目录保持展开、搜索全程不重复请求目录', async () => {
    requested.length = 0
    mockSearch.mockResolvedValue([{ path: 'src/main.ts', isDir: false }])
    const wrapper = mountTree()
    await vi.waitFor(() => expect(labels(wrapper)).toHaveLength(3))
    await wrapper.findAll('.my-tree__arrow:not(.is-placeholder)')[0]!.trigger('click')
    await vi.waitFor(() => expect(labels(wrapper)).toHaveLength(5))

    await wrapper.find('.file-tree-filter-input').setValue('main')
    await vi.waitFor(() => expect(wrapper.findAll('.file-tree-result')).toHaveLength(1))

    await wrapper.find('.file-tree-filter-input').setValue('')
    await vi.waitFor(() => expect(labels(wrapper)).toEqual(['src', 'views', 'main.ts', 'docs', 'a.ts']))
    // :data 引用未变 → 节点未重建，src 仍是展开态
    expect(wrapper.find('.my-tree__arrow.is-expanded').exists()).toBe(true)
    expect(requested).toEqual(['', 'src'])
    mockSearch.mockResolvedValue([])
    wrapper.unmount()
  })

  it('Ctrl+A 只选当前可见文件，不选目录，也不拉未加载目录', async () => {
    requested.length = 0
    const wrapper = mountTree()
    await vi.waitFor(() => expect(labels(wrapper)).toHaveLength(3))
    await wrapper.findAll('.my-tree__arrow:not(.is-placeholder)')[0]!.trigger('click')
    await vi.waitFor(() => expect(labels(wrapper)).toHaveLength(5))

    const event = new KeyboardEvent('keydown', { key: 'a', ctrlKey: true, bubbles: true, cancelable: true })
    wrapper.find('.file-tree').element.dispatchEvent(event)
    await nextTick()

    expect(event.defaultPrevented).toBe(true)
    expect(wrapper.findAll('.file-tree-node.is-selected').map((node) => node.attributes('data-path'))).toEqual([
      'src/main.ts',
      'a.ts',
    ])
    expect(requested).toEqual(['', 'src'])

    wrapper.find('.file-tree').element.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    await nextTick()
    expect(wrapper.findAll('.file-tree-node.is-selected')).toHaveLength(0)
    wrapper.unmount()
  })

  it('筛选框内 Ctrl+A 不被树拦截，单击文件恢复单选', async () => {
    const wrapper = mountTree()
    await vi.waitFor(() => expect(labels(wrapper)).toHaveLength(3))
    wrapper.find('.file-tree').element.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', ctrlKey: true, bubbles: true, cancelable: true }))
    await nextTick()
    expect(wrapper.findAll('.file-tree-node.is-selected')).toHaveLength(1)

    const filter = wrapper.find('.file-tree-filter-input')
    const event = new KeyboardEvent('keydown', { key: 'a', ctrlKey: true, bubbles: true, cancelable: true })
    filter.element.dispatchEvent(event)
    expect(event.defaultPrevented).toBe(false)

    await wrapper.findAll('.file-tree-node')[1]!.trigger('click')
    expect(wrapper.findAll('.file-tree-node.is-selected')).toHaveLength(0)
    await wrapper.findAll('.file-tree-node')[0]!.trigger('click')
    expect(wrapper.findAll('.file-tree-node.is-selected')).toHaveLength(0)
    wrapper.unmount()
  })

  it('切换远端主机时丢弃旧主机根层的迟到响应', async () => {
    const pendingA = Promise.withResolvers<RemoteDirEntry[]>()
    vi.mocked(listRemoteDirs).mockImplementation(async (hostId) => {
      if (hostId === 'host-a') return pendingA.promise
      return [{ name: 'b.ts', path: '/srv/app/b.ts', isDir: false }]
    })
    const wrapper = mount(FileTreePanel, {
      props: { cwd: '/srv/app', remoteScope: { hostId: 'host-a', workspace: '/srv/app' } },
      global: { plugins: [i18n, ElementPlus] },
    })
    await flushPromises()

    await wrapper.setProps({ remoteScope: { hostId: 'host-b', workspace: '/srv/app' } })
    await flushPromises()
    pendingA.resolve([{ name: 'a.ts', path: '/srv/app/a.ts', isDir: false }])
    await flushPromises()

    expect(labels(wrapper)).toEqual(['b.ts'])
    wrapper.unmount()
  })

  it('列目录失败后同一目录可重试（失败走 reject 而不是 resolve）', async () => {
    requested.length = 0
    const wrapper = mountTree()
    await vi.waitFor(() => expect(labels(wrapper)).toHaveLength(3))

    // src 第一次失败（null）：修前 resolve([]) 会置 loaded=true，节点永久拉不出。
    // mockImplementationOnce 而非 mockResolvedValueOnce：后者绕过基线实现，
    // requested 里不会记这次调用
    vi.mocked(listProjectDir).mockImplementationOnce(async (_cwd: string, dir: string) => {
      requested.push(dir)
      return null
    })
    await wrapper.findAll('.my-tree__arrow:not(.is-placeholder)')[0]!.trigger('click')
    await flushPromises()
    expect(requested).toEqual(['', 'src'])

    // 再点箭头必须重新请求并成功
    await wrapper.findAll('.my-tree__arrow:not(.is-placeholder)')[0]!.trigger('click')
    await vi.waitFor(() => expect(labels(wrapper)).toEqual(['src', 'views', 'main.ts', 'docs', 'a.ts']))
    expect(requested.filter((dir) => dir === 'src')).toHaveLength(2)
    wrapper.unmount()
  })

  it('并发展开两个目录：慢响应的目录不得卡死在加载态', async () => {
    requested.length = 0
    const { promise: srcPromise, resolve: releaseSrc } = Promise.withResolvers<ProjectDirEntry[]>()
    vi.mocked(listProjectDir).mockImplementation(async (_cwd: string, dir: string) => {
      requested.push(dir)
      if (dir === 'src') return srcPromise
      if (dir === 'docs') return [{ name: 'guide.md', path: 'docs/guide.md', isDir: false }]
      if (dir === '') return ROOT
      return []
    })
    const wrapper = mountTree()
    await vi.waitFor(() => expect(labels(wrapper)).toHaveLength(3))

    await wrapper.findAll('.my-tree__arrow:not(.is-placeholder)')[0]!.trigger('click') // src：挂起
    await wrapper.findAll('.my-tree__arrow:not(.is-placeholder)')[1]!.trigger('click') // docs：先回
    await vi.waitFor(() => expect(labels(wrapper)).toContain('guide.md'))

    // src 的响应最后才到：修前直接 return 不 resolve，src 永久卡 loading
    releaseSrc(SRC)
    await vi.waitFor(() => expect(labels(wrapper)).toContain('main.ts'))
    expect(requested).toEqual(['', 'src', 'docs'])
    wrapper.unmount()
    // 本用例整体换掉了 mock 实现，还原成工厂里的基线实现
    vi.mocked(listProjectDir).mockRestore()
  })

  it('列目录失败（命令层不可用）时显示失败文案而不是空目录', async () => {
    requested.length = 0
    vi.mocked(listProjectDir).mockResolvedValueOnce(null)
    const wrapper = mountTree()
    await vi.waitFor(() => expect(wrapper.text()).toContain('读取目录失败'))
    wrapper.unmount()
  })

  // ── 布局重设计后的交互契约（2026-11-19）──
  it('单击文件只选中不打开，双击才打开预览', async () => {
    const wrapper = mountTree()
    await vi.waitFor(() => expect(labels(wrapper)).toHaveLength(3))
    const file = wrapper.findAll('.file-tree-node')[2]!
    await file.trigger('click')
    // 单击：行内高亮，不向上抛 open-file
    expect(file.classes()).toContain('is-selected')
    expect(wrapper.emitted('open-file')).toBeUndefined()

    await file.trigger('dblclick')
    expect(wrapper.emitted('open-file')).toEqual([['a.ts']])
    wrapper.unmount()
  })

  it('双击目录展开下级（不依赖箭头），收起需再点箭头', async () => {
    requested.length = 0
    const wrapper = mountTree()
    await vi.waitFor(() => expect(labels(wrapper)).toHaveLength(3))
    await wrapper.findAll('.file-tree-node')[0]!.trigger('dblclick')
    await vi.waitFor(() => expect(labels(wrapper)).toHaveLength(5))
    expect(requested).toEqual(['', 'src'])
    wrapper.unmount()
  })

  it('底部常驻交互提示：告知双击打开与回车等价', async () => {
    const wrapper = mountTree()
    await vi.waitFor(() => expect(labels(wrapper)).toHaveLength(3))
    expect(wrapper.find('.file-tree-hint').text()).toContain('双击')
    wrapper.unmount()
  })

  // ── 铺满副窗的布局契约（2026-11-21）──
  it('树体铺满副窗：max-height 覆盖必须走 :global 双类名（三条静默失效路径已实测）', async () => {
    const wrapper = mountTree()
    await vi.waitFor(() => expect(labels(wrapper)).toHaveLength(3))

    // 前提事实（v1.47.5 起 MyTree 换 Reka 内核，DOM 分两层）：
    //   .my-tree（外壳，消费方 class 落这里，只带父组件 scope 属性）
    //     └ .my-tree__body（TreeRoot，只带 myui 的 scope 属性）
    // 这决定了下面三条路径全废：
    //   :deep(.my-tree__body) → 后代关系，不命中
    //   .file-tree-body       → 落在外壳上，够不到内层树体
    //   :global(.my-tree__body) → (0,1,0)，输给 myui 的 (0,2,0)
    const body = wrapper.find('.my-tree__body')
    expect(body.exists()).toBe(true)
    const shell = wrapper.find('.my-tree')
    expect(shell.exists()).toBe(true)
    expect(shell.classes()).toContain('file-tree-body')
    // EP 时代的 .el-tree 已不存在（库不再封装 el-tree）
    expect(body.classes()).not.toContain('el-tree')

    const source = readFileSync(resolve(REPO_ROOT, 'src/views/workbench/components/FileTreePanel.vue'), 'utf8')
    const css = source.slice(source.indexOf('<style'))
    // 唯一生效的写法：:global 用库外壳类 .my-tree 作祖先把权重抬到 (0,2,0)，
    // 再叠 html 的 type 计数压成 (0,2,1)
    expect(css).toMatch(/:global\(html \.my-tree \.my-tree__body\)/)
    expect(css).toMatch(/max-height:\s*none/)
    // flex:1 同样必需：max-height:none 只解除 420px 截断，flex 项默认
    // flex:0 1 auto 取内容高度，空目录时树体仍停在空态块那一百来 px
    expect(css).toMatch(/:global\(html \.my-tree \.my-tree__body\)\s*\{[^}]*flex:\s*1 1 auto/s)
    expect(css).toMatch(/:global\(html \.my-tree\)\s*\{[^}]*flex:\s*1 1 auto/s)
    wrapper.unmount()
  })
})
