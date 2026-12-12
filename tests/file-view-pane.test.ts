/**
 * 文件预览面板（FileViewPane）的渲染与布局契约。
 *
 * 用户报的问题（2026-11-20）：预览打开后正文区渲染出一行模板源码——
 * `:aria-label="t('omp.fileViewTitle', { path })" tabindex="-1" @keydown="onRootKeydown" >`。
 * 根因：HTML 注释写在开始标签**内部**（role 与 :aria-label 之间），Vue 把它当
 * 属性解析，注释文本变成名为 `<!--` / `不挂` / `--` 的假属性，整个属性区
 * （含 aria-label / tabindex / @keydown）退化成一段文本子节点。
 *
 * 这里锁四件事：
 * 1. 模板源码不再泄漏为正文（属性区是真的属性，不是文本节点）；
 * 2. 键盘契约的三个属性都真的挂在根元素上（aria-label / tabindex / Esc）；
 * 3. 预览是铺满 tab 的单一面板，不是右侧浮层（树与预览二选一）；
 * 4. 「返回」按钮常驻（合并后它是唯一的回目录入口），点它 emit close。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { mount, flushPromises, type VueWrapper } from '@vue/test-utils'
import { nextTick } from 'vue'
import ElementPlus from 'element-plus'
import { setupMyUII18n } from 'myui'
import { i18n } from '@/languages'
import FileViewPane from '@/views/workbench/components/FileViewPane.vue'
import type * as MyUIModule from '@/components/MyUI'
import { readProjectFile, writeProjectFile, type ProjectFilePreview } from '@/services/omp/file-tree'
import { readRemoteFile, remoteGitDiff, remoteGitStatus } from '@/services/omp/remote-dev'
import type { RemoteFilePreview } from '@/services/omp/remote-dev'
import type { GitDiffResult, GitFileChange, GitStatus } from '@/api/omp/types'

vi.mock('@/services/omp/remote-dev', () => ({
  readRemoteFile: vi.fn(),
  remoteGitStatus: vi.fn(),
  remoteGitDiff: vi.fn(),
  writeRemoteFile: vi.fn(),
  sameRemoteScope: (left?: { hostId: string; workspace: string }, right?: { hostId: string; workspace: string }) =>
    left?.hostId === right?.hostId && left?.workspace === right?.workspace,
}))

setupMyUII18n(i18n)

const PREVIEW: ProjectFilePreview = {
  path: 'bd/sub.css',
  content: '*{box-sizing:border-box}',
  bytes: 22,
  lines: 1,
  truncated: false,
  isBinary: false,
  utf8Valid: true,
  revision: 'preview-revision',
}

vi.mock('@/services/omp/file-tree', () => ({
  readProjectFile: vi.fn(async () => PREVIEW),
  writeProjectFile: vi.fn(async () => ({ ok: true })),
}))

const mocks = vi.hoisted(() => ({
  gitStatus: vi.fn(),
  gitDiff: vi.fn(),
  gitStage: vi.fn(),
  gitDiscard: vi.fn(),
  readImageFile: vi.fn(async () => ({ data: 'aGk=', mimeType: 'image/png' })),
}))

// 变更页查询与回滚走真实 IPC 会在测试环境里 unhandled reject；一律 mock
vi.mock('@/api/omp/commands', () => mocks)

const dialogs = vi.hoisted(() => ({ confirm: vi.fn(), toast: vi.fn() }))
// 回滚要经过确认框并弹结果提示：替换掉真弹层，才好断言文案与调用时序
vi.mock('@/components/MyUI', async (importOriginal) => ({
  ...(await importOriginal<typeof MyUIModule>()),
  confirmDialog: dialogs.confirm,
  toast: dialogs.toast,
}))

function statusOf(changes: GitFileChange[]): GitStatus {
  return {
    isRepository: true,
    gitAvailable: true,
    repoRoot: 'F:/demo',
    branch: 'main',
    upstream: null,
    detached: false,
    ahead: 0,
    behind: 0,
    operation: null,
    identityConfigured: true,
    changes,
  }
}

function patchOf(path: string, addedLine: string): GitDiffResult {
  return {
    path,
    availability: 'patch',
    patch: `--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-old\n${addedLine}\n`,
    added: 1,
    removed: 1,
    summary: '',
  }
}

beforeEach(() => {
  // 默认无变更：既有用例只看源码预览这一面（分段控件不渲染）
  mocks.gitStatus.mockResolvedValue(statusOf([]))
  mocks.gitDiff.mockReset()
  mocks.gitStage.mockReset().mockResolvedValue({ ok: true, output: '', exitCode: 0 })
  mocks.gitDiscard.mockReset().mockResolvedValue({ ok: true, output: '', exitCode: 0 })
  dialogs.confirm.mockReset().mockResolvedValue(true)
  dialogs.toast.mockReset()
  vi.mocked(remoteGitStatus).mockReset()
  vi.mocked(remoteGitDiff).mockReset()
})

function mountPane(path = 'bd/sub.css', extra: Record<string, unknown> = {}) {
  return mount(FileViewPane, {
    props: { cwd: 'F:/demo', path, ...extra },
    global: { plugins: [i18n, ElementPlus] },
  })
}

/** 按标签文字定位，避免新增「编辑」分段后旧测试误点相邻按钮。 */
function tabByText(wrapper: VueWrapper, text: string) {
  const tab = wrapper.findAll('.file-view-tab').find((item) => item.text() === text)
  if (!tab) throw new Error(`缺少分段：${text}`)
  return tab
}

describe('文件预览面板', () => {
  it('根元素属性区不泄漏模板源码（修前注释写在开始标签内部）', async () => {
    const wrapper = mountPane()
    await flushPromises()
    const root = wrapper.find('.file-view')
    // 修前：注释被当属性解析，属性区整段退化成文本子节点，界面显示这行字
    expect(root.text()).not.toContain('omp.fileViewTitle')
    expect(root.text()).not.toContain('onRootKeydown')
    expect(root.text()).not.toContain('tabindex')
    // 正文只该有文件内容本身
    expect(root.text()).toContain('box-sizing')
    wrapper.unmount()
  })

  it('键盘契约三件套都挂在根元素上', async () => {
    const wrapper = mountPane()
    await flushPromises()
    const root = wrapper.find('.file-view')
    // 读屏器靠 aria-label 认出「这是哪个文件的预览」
    expect(root.attributes('aria-label')).toBe('文件预览：bd/sub.css')
    expect(root.attributes('role')).toBe('dialog')
    // 修前 tabindex 丢失 → 打开时 focus() 落到空上，Esc 也无处可挂
    expect(root.attributes('tabindex')).toBe('-1')
    await root.trigger('keydown', { key: 'Escape' })
    expect(wrapper.emitted('close')).toHaveLength(1)
    wrapper.unmount()
  })

  it('「返回」按钮常驻并 emit close（合并成单一面板后它是回目录的唯一入口）', async () => {
    const wrapper = mountPane()
    await flushPromises()
    // 修前它默认 display:none、只在窄副窗 @container 下出现
    const back = wrapper.find('.file-view-back')
    expect(back.exists()).toBe(true)
    expect(back.attributes('aria-label')).toBe('返回文件列表')
    await back.trigger('click')
    expect(wrapper.emitted('close')).toHaveLength(1)
    wrapper.unmount()
  })

  it('头部显示文件名、行数与体积', async () => {
    const wrapper = mountPane()
    await flushPromises()
    expect(wrapper.find('.file-view-path').text()).toBe('bd/sub.css')
    // 行数文案 + 体积：22 字节是 mock 的固定值
    expect(wrapper.find('.file-view-meta').text()).toContain('1 行')
    expect(wrapper.find('.file-view-meta').text()).toContain('22 B')
    wrapper.unmount()
  })

  it('二进制文件给空态说明，不渲染正文', async () => {
    // .ico 不在图片预览白名单内，仍按二进制文件走文本读取
    vi.mocked(readProjectFile).mockResolvedValueOnce({ ...PREVIEW, isBinary: true, content: '' })
    const wrapper = mountPane('img/logo.ico')
    await flushPromises()
    expect(wrapper.find('.file-view-empty').text()).toContain('二进制文件')
    expect(wrapper.find('.file-view-body').exists()).toBe(false)
    wrapper.unmount()
  })

  it('图片文件走 read_image_file 渲染 data URL，不再落「二进制文件」空态', async () => {
    const wrapper = mountPane('img/logo.png')
    await flushPromises()
    expect(mocks.readImageFile).toHaveBeenCalledWith('F:/demo/img/logo.png')
    const img = wrapper.find('.file-view-image img')
    expect(img.exists()).toBe(true)
    expect(img.attributes('src')).toBe('data:image/png;base64,aGk=')
    expect(wrapper.find('.file-view-empty').exists()).toBe(false)
    // 图片没有源码 / 编辑 / 变更视图，分段条整块不渲染
    expect(wrapper.find('.file-view-tabs').exists()).toBe(false)
    wrapper.unmount()
  })

  it('图片读取失败给出原因（格式 / 体积上限由 Rust 侧报错）', async () => {
    mocks.readImageFile.mockRejectedValueOnce(new Error('图片过大（20.0 MB，上限 16 MB）'))
    const wrapper = mountPane('img/huge.png')
    await flushPromises()
    expect(wrapper.find('.file-view-image .file-view-empty').text()).toContain('图片过大')
    wrapper.unmount()
  })

  it('远程文本文件提供源码与编辑，保存继续走 revision 令牌', async () => {
    vi.mocked(readRemoteFile).mockResolvedValueOnce({ ...PREVIEW, content: 'const x = 1', revision: 'rev-a', mtimeMs: 0 })
    const wrapper = mountPane('src/a.ts', {
      remoteScope: { hostId: 'host-a', workspace: '/srv/app' },
    })
    await flushPromises()
    const tabs = wrapper.findAll('.file-view-tab').map((tab) => tab.text())
    expect(tabs).toEqual(['源码', '编辑'])
    expect(wrapper.find('.file-view-text').text()).toContain('const x = 1')
    wrapper.unmount()
  })

  it('切换远端文件域时重新读取，旧主机迟到响应不覆盖新主机内容', async () => {
    const pendingA = Promise.withResolvers<RemoteFilePreview>()
    vi.mocked(readRemoteFile).mockImplementation((scope) =>
      scope.hostId === 'host-a'
        ? pendingA.promise
        : Promise.resolve({ ...PREVIEW, content: 'from-host-b', revision: 'rev-b', mtimeMs: 0 }),
    )
    const wrapper = mountPane('same.ts', {
      remoteScope: { hostId: 'host-a', workspace: '/srv/app' },
    })
    await flushPromises()
    expect(vi.mocked(readRemoteFile)).toHaveBeenCalledWith(
      { hostId: 'host-a', workspace: '/srv/app' },
      'same.ts',
    )

    await wrapper.setProps({ remoteScope: { hostId: 'host-b', workspace: '/srv/app' } })
    await flushPromises()
    pendingA.resolve({ ...PREVIEW, content: 'from-host-a', revision: 'rev-a', mtimeMs: 0 })
    await flushPromises()

    expect(wrapper.find('.file-view-body').text()).toContain('from-host-b')
    expect(wrapper.find('.file-view-body').text()).not.toContain('from-host-a')
    wrapper.unmount()
  })

  it('切文件时丢弃上一个文件在途的 diff，不串进新文件的变更页', async () => {
    mocks.gitStatus.mockResolvedValue(
      statusOf([
        { path: 'a.ts', kind: 'modified', section: 'unstaged', added: 1, removed: 1 },
        { path: 'b.ts', kind: 'modified', section: 'unstaged', added: 1, removed: 1 },
      ]),
    )
    const pendingA = Promise.withResolvers<GitDiffResult>()
    mocks.gitDiff.mockImplementation((_cwd: string, path: string) =>
      path === 'a.ts' ? pendingA.promise : Promise.resolve(patchOf('b.ts', '+from-b')),
    )

    const wrapper = mountPane('a.ts')
    await flushPromises()
    // a.ts 的变更页开始加载，请求挂起
    await tabByText(wrapper, '变更').trigger('click')
    await flushPromises()
    expect(mocks.gitDiff).toHaveBeenCalledTimes(1)

    // 切到 b.ts（它也有变更），a.ts 的响应此时才迟到
    await wrapper.setProps({ path: 'b.ts' })
    await flushPromises()
    pendingA.resolve(patchOf('a.ts', '+from-a'))
    await flushPromises()

    await tabByText(wrapper, '变更').trigger('click')
    await flushPromises()

    expect(mocks.gitDiff).toHaveBeenLastCalledWith('F:/demo', 'b.ts', 'unstaged')
    const shown = wrapper.find('.file-view-diff').text()
    expect(shown).toContain('from-b')
    expect(shown).not.toContain('from-a')
    wrapper.unmount()
  })

  it('打开文件即叠行级变更标记（不用切到变更分段）', async () => {
    vi.mocked(readProjectFile).mockResolvedValueOnce({ ...PREVIEW, content: 'a\nB\nc', bytes: 5, lines: 3 })
    mocks.gitStatus.mockResolvedValue(
      statusOf([{ path: 'bd/sub.css', kind: 'modified', section: 'unstaged', added: 1, removed: 1 }]),
    )
    mocks.gitDiff.mockResolvedValue({
      path: 'bd/sub.css',
      availability: 'patch',
      patch: '--- a/bd/sub.css\n+++ b/bd/sub.css\n@@ -1,3 +1,3 @@\n a\n-b\n+B\n c\n',
      added: 1,
      removed: 1,
      summary: '',
    })

    const wrapper = mountPane()
    await flushPromises()

    // 没点「变更」分段，源码视图已带标记：删除行插在原文位置、新增行着色
    expect(mocks.gitDiff).toHaveBeenCalledWith('F:/demo', 'bd/sub.css', 'unstaged')
    const lines = wrapper.findAll('.file-view-line')
    expect(lines.map((line) => line.text())).toEqual(['a', 'b', 'B', 'c'])
    expect(lines[1]!.classes()).toContain('is-del')
    expect(lines[2]!.classes()).toContain('is-add')
    expect(lines[0]!.classes()).toContain('is-ctx')
    wrapper.unmount()
  })

  it('会话变更入口默认打开变更页，无差异时回退源码', async () => {
    mocks.gitStatus.mockResolvedValue(statusOf([{ path: 'src/a.ts', kind: 'modified', section: 'unstaged', added: 1, removed: 1 }]))
    mocks.gitDiff.mockResolvedValue(patchOf('src/a.ts', '+new'))
    const changed = mountPane('src/a.ts', { initialView: 'changes' })
    await flushPromises()
    await flushPromises()
    expect(changed.find('.file-view-tab.active').text()).toBe('变更')
    expect(changed.find('.file-view-diff').text()).toContain('+new')

    mocks.gitStatus.mockResolvedValue(statusOf([]))
    const unchanged = mountPane('same.ts', { initialView: 'changes' })
    await flushPromises()
    expect(unchanged.find('.file-view-tab.active').text()).toBe('源码')
  })

  it('远程会话用远端 Git 状态与差异，不回落到本机命令', async () => {
    const scope = { hostId: 'host-a', workspace: '/srv/app' }
    vi.mocked(readRemoteFile).mockResolvedValue({ ...PREVIEW, content: 'remote', revision: 'r1', mtimeMs: 0 })
    vi.mocked(remoteGitStatus).mockResolvedValue({
      repoRoot: '/srv/app', isRepository: true, branch: 'main',
      changes: [{ path: 'src/a.ts', kind: 'modified', section: 'unstaged' }],
    })
    vi.mocked(remoteGitDiff).mockResolvedValue({ path: 'src/a.ts', patch: '--- a/src/a.ts\n+++ b/src/a.ts\n@@\n-old\n+remote', truncated: false })
    const wrapper = mountPane('src/a.ts', { remoteScope: scope, initialView: 'changes' })
    await flushPromises()
    await flushPromises()
    expect(readRemoteFile).toHaveBeenCalledWith(scope, 'src/a.ts')
    expect(remoteGitStatus).toHaveBeenCalledWith(scope)
    expect(remoteGitDiff).toHaveBeenCalledWith(scope, 'src/a.ts')
    expect(wrapper.find('.file-view-tab.active').text()).toBe('变更')
    expect(wrapper.find('.file-view-diff').text()).toContain('+remote')
    expect(mocks.gitStatus).not.toHaveBeenCalled()
  })

  it('冲突文件按未暂存段看 diff（git_diff 不认 conflicted 段）', async () => {
    mocks.gitStatus.mockResolvedValue(
      statusOf([{ path: 'c.ts', kind: 'modified', section: 'conflicted', added: 1, removed: 1 }]),
    )
    mocks.gitDiff.mockResolvedValue(patchOf('c.ts', '+resolved'))
    const wrapper = mountPane('c.ts')
    await flushPromises()

    await tabByText(wrapper, '变更').trigger('click')
    await flushPromises()

    expect(mocks.gitDiff).toHaveBeenCalledWith('F:/demo', 'c.ts', 'unstaged')
    expect(wrapper.find('.file-view-diff').text()).toContain('resolved')
    wrapper.unmount()
  })

  it('md 默认阅读视图，顶部给「阅读 / 编辑」两段', async () => {
    vi.mocked(readProjectFile).mockResolvedValueOnce({
      ...PREVIEW,
      path: 'README.md',
      content: '# 标题\n\n正文 **粗体**',
      bytes: 24,
      lines: 3,
    })
    const wrapper = mountPane('README.md')
    await flushPromises()

    expect(wrapper.findAll('.file-view-tab').map((tab) => tab.text())).toEqual(['阅读', '编辑'])
    expect(wrapper.find('.file-view-read').exists()).toBe(true)
    expect(wrapper.find('.file-view-body').exists()).toBe(false)
    // 渲染后的正文（不是原始 markdown 文本）
    await vi.waitFor(() => expect(wrapper.find('.message-prose').text()).toContain('标题'))
    expect(wrapper.find('.message-prose').text()).not.toContain('# 标题')
    wrapper.unmount()
  })

  it('targetLine 定位：切到源码视图，目标行带 data-no 与区间高亮', async () => {
    vi.mocked(readProjectFile).mockResolvedValueOnce({
      ...PREVIEW,
      path: 'README.md',
      content: '# 标题\n\n正文\n\n更多',
      bytes: 20,
      lines: 5,
    })
    const scrollIntoView = vi.fn()
    const original = Element.prototype.scrollIntoView
    Element.prototype.scrollIntoView = scrollIntoView
    try {
      const wrapper = mountPane('README.md', { targetLine: 3, targetEndLine: 4 })
      await flushPromises()
      await nextTick()

      // md 默认阅读视图没有行号可滚：定位必须先切到源码视图
      expect(wrapper.find('.file-view-body').exists()).toBe(true)
      const rows = wrapper.findAll('.file-view-line')
      expect(rows[2].attributes('data-no')).toBe('3')
      expect(rows[2].classes()).toContain('is-target')
      expect(rows[3].classes()).toContain('is-target')
      expect(rows[0].classes()).not.toContain('is-target')
      expect(scrollIntoView).toHaveBeenCalled()
      wrapper.unmount()
    } finally {
      Element.prototype.scrollIntoView = original
    }
  })

  it('停在变更页时定位行仍切回源码视图（修前只认阅读视图，目标行永远看不到）', async () => {
    vi.mocked(readProjectFile).mockResolvedValueOnce({
      ...PREVIEW,
      content: 'a\nb\nc',
      bytes: 5,
      lines: 3,
    })
    mocks.gitStatus.mockResolvedValue(
      statusOf([{ path: 'bd/sub.css', kind: 'modified', section: 'unstaged', added: 1, removed: 1 }]),
    )
    mocks.gitDiff.mockResolvedValue(patchOf('bd/sub.css', '+B'))

    const scrollIntoView = vi.fn()
    const original = Element.prototype.scrollIntoView
    Element.prototype.scrollIntoView = scrollIntoView
    try {
      const wrapper = mountPane()
      await flushPromises()
      // 有变更才有第二个分段：切到变更页
      await tabByText(wrapper, '变更').trigger('click')
      await flushPromises()
      expect(wrapper.find('.file-view-diff').exists()).toBe(true)

      // 正文双击同一文件的 path:2：父级只更新行号，不重新加载文件
      await wrapper.setProps({ targetLine: 2, targetEndLine: 2 })
      await flushPromises()
      await nextTick()

      expect(wrapper.find('.file-view-body').exists()).toBe(true)
      // 变更行会把删除行插进渲染列表，按 data-no 找源码第 2 行，不按显示索引
      const row = wrapper
        .findAll('.file-view-line')
        .find((node) => node.attributes('data-no') === '2')
      expect(row?.classes()).toContain('is-target')
      expect(scrollIntoView).toHaveBeenCalled()
      wrapper.unmount()
    } finally {
      Element.prototype.scrollIntoView = original
    }
  })

  it('切到编辑后保存：textarea 原文回填，保存把新内容交给写回命令', async () => {
    vi.mocked(readProjectFile).mockResolvedValueOnce({
      ...PREVIEW,
      path: 'README.md',
      content: '# 旧标题',
      bytes: 10,
      lines: 1,
    })
    vi.mocked(writeProjectFile).mockClear()
    const wrapper = mountPane('README.md')
    await flushPromises()

    await tabByText(wrapper, '编辑').trigger('click')
    const textarea = wrapper.find('textarea')
    expect((textarea.element as HTMLTextAreaElement).value).toBe('# 旧标题')
    expect((wrapper.find('.file-view-save').element as HTMLButtonElement).disabled).toBe(true)

    await textarea.setValue('# 新标题\n第二行')
    expect((wrapper.find('.file-view-save').element as HTMLButtonElement).disabled).toBe(false)
    await wrapper.find('.file-view-save').trigger('click')
    await flushPromises()

    expect(vi.mocked(writeProjectFile)).toHaveBeenCalledWith('F:/demo', 'README.md', '# 新标题\n第二行', 'preview-revision')
    // 草稿脏态要上报给父级：切文件 / 回树时父级据此弹「丢弃草稿」确认
    expect(wrapper.emitted('dirty-change')?.at(-1)).toEqual([false])
    wrapper.unmount()
  })

  it('本机非 Markdown 文本可编辑，保存携带读取 revision', async () => {
    vi.mocked(readProjectFile).mockResolvedValueOnce({ ...PREVIEW, path: 'src/a.ts', content: 'const x = 1' })
    const wrapper = mountPane('src/a.ts')
    await flushPromises()
    const tabs = wrapper.findAll('.file-view-tab').map((tab) => tab.text())
    expect(tabs).toEqual(['源码', '编辑'])
    await tabByText(wrapper, '编辑').trigger('click')
    await wrapper.find('textarea').setValue('const x = 2')
    await wrapper.find('.file-view-save').trigger('click')
    await flushPromises()
    expect(vi.mocked(writeProjectFile)).toHaveBeenCalledWith('F:/demo', 'src/a.ts', 'const x = 2', 'preview-revision')
    wrapper.unmount()
  })

  it('非 UTF-8 文本不给编辑框，说明原因', async () => {
    vi.mocked(readProjectFile).mockResolvedValueOnce({
      ...PREVIEW,
      path: 'README.md',
      content: 'GBK 乱码',
      utf8Valid: false,
    })
    const wrapper = mountPane('README.md')
    await flushPromises()

    const tabs = wrapper.findAll('.file-view-tab')
    expect(tabs.map((tab) => tab.text())).toEqual(['阅读', '编辑'])
    expect((tabs[1]!.element as HTMLButtonElement).disabled).toBe(true)
    expect(tabs[1]!.attributes('title')).toContain('非 UTF-8')
    expect(tabs[1]!.attributes('aria-label')).toContain('非 UTF-8')
    wrapper.unmount()
  })
})

describe('文件预览编辑态', () => {
  function openEditor() {
    vi.mocked(readProjectFile).mockResolvedValueOnce({ ...PREVIEW, path: 'src/a.ts', content: 'const a = 1\nconst b = 2' })
    return mountPane('src/a.ts')
  }

  it('按源码视图渲染：行号与高亮行跟随草稿，长行不软换行', async () => {
    const wrapper = openEditor()
    await flushPromises()
    await tabByText(wrapper, '编辑').trigger('click')

    expect(wrapper.findAll('.file-view-editor-layer code')).toHaveLength(2)
    expect(wrapper.find('.file-view-editor-gutter').text()).toBe('1\n2')
    expect(wrapper.find('textarea').attributes('wrap')).toBe('off')

    await wrapper.find('textarea').setValue('const a = 1\n// 注释\nconst b = 2\nconst c = 3')
    expect(wrapper.findAll('.file-view-editor-layer code')).toHaveLength(4)
    expect(wrapper.find('.file-view-editor-gutter').text()).toBe('1\n2\n3\n4')
    wrapper.unmount()
  })

  it('做真正的语法高亮，跨行注释连续着色', async () => {
    const wrapper = openEditor()
    await flushPromises()
    await tabByText(wrapper, '编辑').trigger('click')
    await wrapper.find('textarea').setValue('/**\n * 说明\n */\nconst a = 1')
    await vi.waitFor(() => {
      const codes = wrapper.findAll('.file-view-editor-layer code')
      expect(codes[0]!.html()).toContain('hljs-comment')
      expect(codes[1]!.html()).toContain('hljs-comment')
      expect(codes[2]!.html()).toContain('hljs-comment')
      expect(codes[3]!.html()).toContain('hljs-keyword')
    })
    wrapper.unmount()
  })

  it('编辑区 Tab 缩进两格、Shift+Tab 反缩进，焦点留在编辑区', async () => {
    const wrapper = openEditor()
    await flushPromises()
    await tabByText(wrapper, '编辑').trigger('click')
    const textarea = wrapper.find('textarea')
    const element = textarea.element as HTMLTextAreaElement

    // 行首缩进两格，Shift+Tab 再删回去
    element.setSelectionRange(0, 0)
    await textarea.trigger('keydown', { key: 'Tab' })
    expect(element.value).toBe('  const a = 1\nconst b = 2')

    element.setSelectionRange(2, 2)
    await textarea.trigger('keydown', { key: 'Tab', shiftKey: true })
    expect(element.value).toBe('const a = 1\nconst b = 2')

    // 行中按 Tab 同样是插入两格，不是移动焦点
    element.setSelectionRange(6, 6)
    await textarea.trigger('keydown', { key: 'Tab' })
    expect(element.value).toBe('const   a = 1\nconst b = 2')
    wrapper.unmount()
  })

  it('编辑区选中多行按 Tab 整块缩进', async () => {
    const wrapper = openEditor()
    await flushPromises()
    await tabByText(wrapper, '编辑').trigger('click')
    const textarea = wrapper.find('textarea')
    const element = textarea.element as HTMLTextAreaElement

    element.setSelectionRange(0, 20)
    await textarea.trigger('keydown', { key: 'Tab' })
    expect(element.value).toBe('  const a = 1\n  const b = 2')
    wrapper.unmount()
  })

  it('未保存的改动切到别的视图也留着保存入口，「编辑」分段标出未保存', async () => {
    const wrapper = openEditor()
    await flushPromises()
    // 没进过编辑、也没有草稿：头部不出现保存
    expect(wrapper.find('.file-view-save').exists()).toBe(false)

    await tabByText(wrapper, '编辑').trigger('click')
    expect((wrapper.find('.file-view-save').element as HTMLButtonElement).disabled).toBe(true)

    await wrapper.find('textarea').setValue('const a = 2\nconst b = 2')
    await tabByText(wrapper, '源码').trigger('click')
    const save = wrapper.find('.file-view-save')
    expect(save.exists()).toBe(true)
    expect((save.element as HTMLButtonElement).disabled).toBe(false)
    expect(tabByText(wrapper, '编辑').find('.file-view-dirty-dot').exists()).toBe(true)
    expect(tabByText(wrapper, '编辑').attributes('aria-label')).toBe('编辑：未保存')
    wrapper.unmount()
  })

  it('原本干净的文件保存后立刻出现「变更」分段，视图仍停在编辑态', async () => {
    const wrapper = openEditor()
    await flushPromises()
    await tabByText(wrapper, '编辑').trigger('click')
    expect(wrapper.findAll('.file-view-tab').map((tab) => tab.text())).not.toContain('变更')

    // 保存之后 git 才报出这个文件的未暂存改动
    mocks.gitStatus.mockResolvedValue(
      statusOf([{ path: 'src/a.ts', kind: 'modified', section: 'unstaged', added: 1, removed: 0 }]),
    )
    await wrapper.find('textarea').setValue('const a = 2\nconst b = 2')
    await wrapper.find('.file-view-save').trigger('click')
    await flushPromises()

    expect(tabByText(wrapper, '变更').exists()).toBe(true)
    // 刷新不重置视图：用户还在编辑态，没有被动跳走
    expect(tabByText(wrapper, '编辑').attributes('aria-pressed')).toBe('true')
    expect(wrapper.find('.file-view-save').exists()).toBe(true)
    wrapper.unmount()
  })
})

describe('变更页回滚', () => {
  function changeOf(path: string, kind: GitFileChange['kind'], section: GitFileChange['section']): GitFileChange {
    return { path, kind, section, added: 1, removed: 1 }
  }

  function openChanged(path: string, changes: GitFileChange[], extra: Record<string, unknown> = {}) {
    mocks.gitStatus.mockResolvedValue(statusOf(changes))
    mocks.gitDiff.mockResolvedValue(patchOf(path, '+new'))
    return mountPane(path, { initialView: 'changes', ...extra })
  }

  it('未暂存的改动：确认后才回滚，取消不留痕，并通知其他面板重拉', async () => {
    const dispatched: Event[] = []
    const dispatch = window.dispatchEvent.bind(window)
    vi.spyOn(window, 'dispatchEvent').mockImplementation((event) => {
      dispatched.push(event)
      return dispatch(event)
    })
    const wrapper = openChanged('src/a.ts', [changeOf('src/a.ts', 'modified', 'unstaged')])
    await flushPromises()
    await flushPromises()
    expect(wrapper.find('.file-view-diff-tag').text()).toBe('未暂存的改动')
    expect(wrapper.find('.file-view-revert').text()).toBe('回滚改动')

    dialogs.confirm.mockResolvedValueOnce(false)
    await wrapper.find('.file-view-revert').trigger('click')
    await flushPromises()
    expect(mocks.gitDiscard).not.toHaveBeenCalled()
    expect(dialogs.confirm.mock.calls[0]![0].message).toContain('恢复为上次提交的版本')

    await wrapper.find('.file-view-revert').trigger('click')
    await flushPromises()
    expect(mocks.gitDiscard).toHaveBeenCalledWith('F:/demo', ['src/a.ts'], false)
    expect(mocks.gitStage).not.toHaveBeenCalled()
    expect(dialogs.toast).toHaveBeenCalledWith('已回滚 src/a.ts', { type: 'success' })
    expect(dispatched.some((event) => event.type === 'omp:git-workspace-changed')).toBe(true)
    wrapper.unmount()
  })

  it('同文件另有已暂存改动时，说明只会退到已暂存的版本', async () => {
    const wrapper = openChanged('src/a.ts', [
      changeOf('src/a.ts', 'modified', 'staged'),
      changeOf('src/a.ts', 'modified', 'unstaged'),
    ])
    await flushPromises()
    await flushPromises()
    await wrapper.find('.file-view-revert').trigger('click')
    await flushPromises()
    expect(dialogs.confirm.mock.calls[0]![0].message).toContain('恢复为已暂存的版本')
    wrapper.unmount()
  })

  it('已暂存的改动：先取消暂存，再还原到上次提交', async () => {
    const wrapper = openChanged('src/a.ts', [changeOf('src/a.ts', 'modified', 'staged')])
    await flushPromises()
    await flushPromises()
    await wrapper.find('.file-view-revert').trigger('click')
    await flushPromises()
    expect(mocks.gitStage).toHaveBeenCalledWith('F:/demo', ['src/a.ts'], false)
    expect(mocks.gitDiscard).toHaveBeenCalledWith('F:/demo', ['src/a.ts'], false)
    expect(mocks.gitStage.mock.invocationCallOrder[0]!).toBeLessThan(mocks.gitDiscard.mock.invocationCallOrder[0]!)
    wrapper.unmount()
  })

  it('已暂存的新增文件只取消暂存，不删也不还原', async () => {
    const wrapper = openChanged('src/new.ts', [changeOf('src/new.ts', 'added', 'staged')])
    await flushPromises()
    await flushPromises()
    expect(wrapper.find('.file-view-revert').text()).toBe('取消暂存')
    await wrapper.find('.file-view-revert').trigger('click')
    await flushPromises()
    expect(dialogs.confirm.mock.calls[0]![0].title).toBe('取消暂存')
    expect(mocks.gitStage).toHaveBeenCalledWith('F:/demo', ['src/new.ts'], false)
    expect(mocks.gitDiscard).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it('未跟踪的新文件：删除后关闭预览', async () => {
    const wrapper = openChanged('src/new.ts', [changeOf('src/new.ts', 'added', 'untracked')])
    await flushPromises()
    await flushPromises()
    expect(wrapper.find('.file-view-revert').text()).toBe('删除文件')
    await wrapper.find('.file-view-revert').trigger('click')
    await flushPromises()
    expect(mocks.gitDiscard).toHaveBeenCalledWith('F:/demo', ['src/new.ts'], true)
    expect(wrapper.emitted('close')).toHaveLength(1)
    wrapper.unmount()
  })

  it('查看期间文件又变了：换成最新差异，不执行回滚', async () => {
    const wrapper = openChanged('src/a.ts', [changeOf('src/a.ts', 'modified', 'unstaged')])
    await flushPromises()
    await flushPromises()
    expect(wrapper.find('.file-view-diff').text()).toContain('+new')
    mocks.gitDiff.mockResolvedValueOnce(patchOf('src/a.ts', '+newer'))

    await wrapper.find('.file-view-revert').trigger('click')
    await flushPromises()
    expect(wrapper.find('.file-view-diff').text()).toContain('+newer')
    expect(dialogs.confirm).not.toHaveBeenCalled()
    expect(mocks.gitDiscard).not.toHaveBeenCalled()
    expect(dialogs.toast).toHaveBeenCalledWith(expect.stringContaining('查看期间'), { type: 'info' })
    wrapper.unmount()
  })

  it('有未保存的草稿时不给回滚，提示先保存或放弃', async () => {
    const wrapper = openChanged('src/a.ts', [changeOf('src/a.ts', 'modified', 'unstaged')])
    await flushPromises()
    await flushPromises()
    await tabByText(wrapper, '编辑').trigger('click')
    await wrapper.find('textarea').setValue('const a = 2')
    await tabByText(wrapper, '变更').trigger('click')
    const revert = wrapper.find('.file-view-revert')
    expect((revert.element as HTMLButtonElement).disabled).toBe(true)
    expect(revert.attributes('title')).toContain('未保存')
    wrapper.unmount()
  })

  it('回滚失败时把 git 的原话交给用户，并绕过在途去重刷新状态', async () => {
    const wrapper = openChanged('src/a.ts', [changeOf('src/a.ts', 'modified', 'unstaged')])
    await flushPromises()
    await flushPromises()
    mocks.gitDiscard.mockResolvedValue({ ok: false, output: 'error: pathspec', exitCode: 1 })
    mocks.gitStatus.mockClear()
    await wrapper.find('.file-view-revert').trigger('click')
    await flushPromises()
    expect(dialogs.toast).toHaveBeenCalledWith('回滚失败：error: pathspec', { type: 'error' })
    expect(mocks.gitStatus).toHaveBeenCalledWith('F:/demo', true)
    wrapper.unmount()
  })

  it('这些情况不给回滚入口：冲突文件、已暂存的改名记录、远程会话', async () => {
    const conflicted = openChanged('c.ts', [changeOf('c.ts', 'modified', 'conflicted')])
    await flushPromises()
    await flushPromises()
    expect(conflicted.find('.file-view-diff').exists()).toBe(true)
    expect(conflicted.find('.file-view-revert').exists()).toBe(false)
    conflicted.unmount()

    const renamed = openChanged('d.ts', [changeOf('d.ts', 'renamed', 'staged')])
    await flushPromises()
    await flushPromises()
    expect(renamed.find('.file-view-diff').exists()).toBe(true)
    expect(renamed.find('.file-view-revert').exists()).toBe(false)
    renamed.unmount()

    vi.mocked(readRemoteFile).mockResolvedValue({ ...PREVIEW, content: 'remote', revision: 'r1', mtimeMs: 0 })
    vi.mocked(remoteGitStatus).mockResolvedValue({
      repoRoot: '/srv/app', isRepository: true, branch: 'main',
      changes: [changeOf('src/a.ts', 'modified', 'unstaged')],
    })
    vi.mocked(remoteGitDiff).mockResolvedValue({ path: 'src/a.ts', patch: '--- a/x\n+++ b/x\n@@ -1 +1 @@\n-old\n+remote', truncated: false })
    const remote = openChanged('src/a.ts', [], { remoteScope: { hostId: 'host-a', workspace: '/srv/app' } })
    await flushPromises()
    await flushPromises()
    expect(remote.find('.file-view-diff').text()).toContain('+remote')
    expect(remote.find('.file-view-revert').exists()).toBe(false)
    remote.unmount()
  })

  it('确认框开着时切走了文件：再点确认也不执行', async () => {
    const wrapper = openChanged('src/a.ts', [changeOf('src/a.ts', 'modified', 'unstaged')])
    await flushPromises()
    await flushPromises()
    const pendingConfirm = Promise.withResolvers<boolean>()
    dialogs.confirm.mockReturnValueOnce(pendingConfirm.promise)
    await wrapper.find('.file-view-revert').trigger('click')
    await flushPromises()
    expect(dialogs.confirm).toHaveBeenCalledTimes(1)

    vi.mocked(readProjectFile).mockResolvedValueOnce({ ...PREVIEW, path: 'src/b.ts', content: 'b' })
    await wrapper.setProps({ path: 'src/b.ts' })
    await flushPromises()
    pendingConfirm.resolve(true)
    await flushPromises()

    expect(mocks.gitDiscard).not.toHaveBeenCalled()
    expect(dialogs.toast).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it('确认框开着时切到另一工作区的同名文件：再点确认也不执行', async () => {
    const wrapper = openChanged('src/a.ts', [changeOf('src/a.ts', 'modified', 'unstaged')])
    await flushPromises()
    await flushPromises()
    const pendingConfirm = Promise.withResolvers<boolean>()
    dialogs.confirm.mockReturnValueOnce(pendingConfirm.promise)
    await wrapper.find('.file-view-revert').trigger('click')
    await flushPromises()
    expect(dialogs.confirm).toHaveBeenCalledTimes(1)

    vi.mocked(readProjectFile).mockResolvedValueOnce({ ...PREVIEW, path: 'src/a.ts', content: 'other' })
    await wrapper.setProps({ cwd: 'F:/other', path: 'src/a.ts' })
    await flushPromises()
    pendingConfirm.resolve(true)
    await flushPromises()

    expect(mocks.gitDiscard).not.toHaveBeenCalled()
    expect(dialogs.toast).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it('查看期间文件在外部变为冲突或新增暂存段：回滚前同步刷新状态', async () => {
    // 1. 外部变为冲突文件：即使 patch 相同，也必须拦下回滚
    const conflicted = openChanged('src/a.ts', [changeOf('src/a.ts', 'modified', 'unstaged')])
    await flushPromises()
    await flushPromises()
    mocks.gitStatus.mockResolvedValueOnce(statusOf([changeOf('src/a.ts', 'modified', 'conflicted')]))
    await conflicted.find('.file-view-revert').trigger('click')
    await flushPromises()
    expect(dialogs.confirm).not.toHaveBeenCalled()
    expect(mocks.gitDiscard).not.toHaveBeenCalled()
    expect(dialogs.toast).toHaveBeenCalledWith(expect.stringContaining('查看期间'), { type: 'info' })
    conflicted.unmount()

    // 2. 外部新增已暂存段（变 MM）：确认文案必须更新为「恢复为已暂存的版本」
    dialogs.confirm.mockReset().mockResolvedValue(false)
    dialogs.toast.mockReset()
    const mm = openChanged('src/a.ts', [changeOf('src/a.ts', 'modified', 'unstaged')])
    await flushPromises()
    await flushPromises()
    mocks.gitStatus.mockResolvedValueOnce(
      statusOf([
        changeOf('src/a.ts', 'modified', 'staged'),
        changeOf('src/a.ts', 'modified', 'unstaged'),
      ]),
    )
    await mm.find('.file-view-revert').trigger('click')
    await flushPromises()
    expect(dialogs.confirm).toHaveBeenCalledTimes(1)
    expect(dialogs.confirm.mock.calls[0]![0].message).toContain('恢复为已暂存的版本')
    mm.unmount()
  })
})
