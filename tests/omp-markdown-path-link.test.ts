import { afterEach, describe, expect, it, vi } from 'vitest'
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import ElementPlus from 'element-plus'
import { i18n } from '@/languages'
import { setupMyUII18n } from 'myui'
import { linkifyInlineCode, linkifyPaths, renderMarkdown } from '@/services/omp/markdown'
import { FILE_PREVIEW_OPEN_EVENT } from '@/services/omp/file-tree'
import MessageMarkdown from '@/views/workbench/components/MessageMarkdown.vue'

const openExternalUrlMock = vi.hoisted(() => vi.fn().mockResolvedValue(undefined))
const openInAppMock = vi.hoisted(() => vi.fn().mockResolvedValue(undefined))

vi.mock('@/api/omp/commands', () => ({
  openExternalUrl: openExternalUrlMock,
  openInApp: openInAppMock,
}))

setupMyUII18n(i18n)
enableAutoUnmount(afterEach)

function anchorOf(html: string): string | null {
  const host = document.createElement('div')
  host.innerHTML = html
  const anchor = host.querySelector('a[data-open-path]')
  return anchor ? anchor.getAttribute('data-open-path') : null
}

describe('正文明确路径链接化（linkifyPaths）', () => {
  it('Windows 盘符路径（反斜杠/正斜杠）与 POSIX、~ 路径都包成 data-open-path 链接', () => {
    expect(anchorOf(linkifyPaths('改了 F:\\a\\b.ts'))).toBe('F:\\a\\b.ts')
    expect(anchorOf(linkifyPaths('改了 F:/a/b.ts'))).toBe('F:/a/b.ts')
    expect(anchorOf(linkifyPaths('见 /usr/local/bin 说明'))).toBe('/usr/local/bin')
    expect(anchorOf(linkifyPaths('配置在 ~/proj/config.yaml'))).toBe('~/proj/config.yaml')
  })

  it('URL、相对路径、单段斜杠文本不误报', () => {
    expect(anchorOf(linkifyPaths('详见 https://example.com/a/b 页面'))).toBeNull()
    expect(anchorOf(linkifyPaths('src/main.ts 与 a/b/c 都不链接'))).toBeNull()
    expect(anchorOf(linkifyPaths('句末 /usr 单段不成路径'))).toBeNull()
  })

  it('路径后的悬挂标点（半角/全角）被剥离，不进 data-open-path', () => {
    expect(anchorOf(linkifyPaths('（见 F:\\a\\b。）'))).toBe('F:\\a\\b')
    expect(anchorOf(linkifyPaths('输出在 /var/log/syslog, 之后'))).toBe('/var/log/syslog')
  })

  it('文本中的 HTML 特殊字符仍被转义，不产生注入面', () => {
    const html = linkifyPaths('F:\\a<b & c')
    expect(html).toContain('&lt;b &amp; c')
    expect(hostOf(html).querySelector('script, b')).toBeNull()
  })

  it('剥完标点只剩残根（F:）时整段放弃，不产出坏链接', () => {
    expect(anchorOf(linkifyPaths('盘符 F:. 不是路径'))).toBeNull()
  })

  it('URL 里的 s:// 不被吞成盘符路径', () => {
    expect(anchorOf(linkifyPaths('https://example.com'))).toBeNull()
  })

  // 回归：链接后半段被当成 POSIX 路径。正文色 + accent 两种颜色拼出一个链接，
  // 视觉上就是「链接被截断了」。# 与 = 紧邻 / 的场景此前都漏了。
  it('URL 的 hash fragment 与查询值里的斜杠不成路径', () => {
    expect(anchorOf(linkifyPaths('http://127.0.0.1:5173/#/showcase/notes'))).toBeNull()
    expect(anchorOf(linkifyPaths('https://a.com/p?next=/a/b'))).toBeNull()
    expect(anchorOf(linkifyPaths('https://a.com/a;b/c'))).toBeNull()
  })
})

describe('行内代码整段成链（linkifyInlineCode）', () => {
  it('名字带空格的路径整条进 data-open-path（正文正则只吃到空格前）', async () => {
    const segments = await renderMarkdown(
      '安装包 `G:\\Rust\\cargo_target\\release\\bundle\\nsis\\OMP Desktop_1.66.0_x64-setup.exe` （8.85 MB）',
    )
    const html = segments.filter((s) => s.kind === 'html').map((s) => s.html).join('')
    const paths = [...hostOf(html).querySelectorAll('a[data-open-path]')].map((a) =>
      a.getAttribute('data-open-path'),
    )
    expect(paths).toEqual(['G:\\Rust\\cargo_target\\release\\bundle\\nsis\\OMP Desktop_1.66.0_x64-setup.exe'])
  })

  it('命令行（命令 + 路径）不整段成链，仍只链接其中的路径', () => {
    // 反引号里出现「命令 + 路径」时整段不是一条路径，逐段识别（与正文同规则）
    const html = linkifyInlineCode('cd F:\\a b')
    const paths = [...hostOf(html).querySelectorAll('a[data-open-path]')].map((a) =>
      a.getAttribute('data-open-path'),
    )
    expect(paths).toEqual(['F:\\a'])
  })

  it('不是路径的行内代码原样转义，不产链接', () => {
    expect(linkifyInlineCode('cargo build --release')).toBe('cargo build --release')
    expect(linkifyInlineCode('a < b')).toBe('a &lt; b')
  })

  it('整段路径里的引号与尖括号被全量转义（属性上下文安全）', () => {
    const html = linkifyInlineCode('F:\\a"b\\<c>.txt')
    // 属性值里的引号必须转义，否则会提前闭合 data-open-path
    expect(html).toContain('data-open-path="F:\\a&quot;b\\&lt;c&gt;.txt"')
    const anchor = hostOf(html).querySelector('a[data-open-path]')
    expect(anchor?.getAttribute('data-open-path')).toBe('F:\\a"b\\<c>.txt')
    // 文本里不许冒出真的元素
    expect(anchor?.querySelector('*')).toBeNull()
  })
})

describe('路径行号后缀（path:line / path:12-34）', () => {
  function anchorAttrs(html: string): Record<string, string | null> {
    const anchor = hostOf(html).querySelector('a[data-open-path]')
    return {
      path: anchor?.getAttribute('data-open-path') ?? null,
      line: anchor?.getAttribute('data-open-line') ?? null,
      endLine: anchor?.getAttribute('data-open-end-line') ?? null,
    }
  }

  it('Windows 与 POSIX 路径的行号被拆成属性，显示文本保留行号', () => {
    expect(anchorAttrs(linkifyPaths('见 F:\\a\\b.ts:12'))).toEqual({
      path: 'F:\\a\\b.ts',
      line: '12',
      endLine: null,
    })
    expect(anchorAttrs(linkifyPaths('见 /usr/a/b.ts:34'))).toEqual({
      path: '/usr/a/b.ts',
      line: '34',
      endLine: null,
    })
    expect(hostOf(linkifyPaths('见 F:\\a\\b.ts:12')).querySelector('a')?.textContent).toBe(
      'F:\\a\\b.ts:12',
    )
  })

  it('行区间拆成起止两行，倒序按起始行处理', () => {
    expect(anchorAttrs(linkifyPaths('改 F:\\a\\b.ts:12-34'))).toEqual({
      path: 'F:\\a\\b.ts',
      line: '12',
      endLine: '34',
    })
    expect(anchorAttrs(linkifyPaths('改 F:\\a\\b.ts:34-12'))).toEqual({
      path: 'F:\\a\\b.ts',
      line: '34',
      endLine: null,
    })
  })

  it('URL 端口、盘符冒号与命令行不被误判', () => {
    expect(anchorOf(linkifyPaths('http://127.0.0.1:5173/#/a/b'))).toBeNull()
    expect(anchorOf(linkifyPaths('盘符 F:12 不是路径'))).toBeNull()
    // 命令 + 路径：行内代码回落逐段识别，路径照常链接（不把 `cd` 吞进去）
    const html = linkifyInlineCode('cd F:\\a b.ts:12')
    expect(hostOf(html).querySelector('a[data-open-path]')?.getAttribute('data-open-path')).toBe(
      'F:\\a',
    )
  })

  it('行内代码整段带行号时链接目标只带路径', () => {
    const html = linkifyInlineCode('F:\\a b\\c.ts:7-9')
    const anchor = hostOf(html).querySelector('a[data-open-path]')
    expect(anchor?.getAttribute('data-open-path')).toBe('F:\\a b\\c.ts')
    expect(anchor?.getAttribute('data-open-line')).toBe('7')
    expect(anchor?.getAttribute('data-open-end-line')).toBe('9')
  })
})

function hostOf(html: string): HTMLElement {
  const host = document.createElement('div')
  host.innerHTML = html
  return host
}

describe('渲染全链路：markdown-it → DOMPurify → 段落', () => {
  it('正文里的路径经 DOMPurify 后 data-open-path 保留，链接走原生 a href', async () => {
    const segments = await renderMarkdown('打开 F:\\proj\\omp 可见 `F:/proj/src/main.ts`，详见 https://example.com')
    const html = segments.filter((s) => s.kind === 'html').map((s) => s.html).join('')
    const host = hostOf(html)
    const paths = [...host.querySelectorAll('a[data-open-path]')].map((a) => a.getAttribute('data-open-path'))
    expect(paths).toEqual(['F:\\proj\\omp', 'F:/proj/src/main.ts'])
    const url = host.querySelector('a[href]')
    expect(url?.getAttribute('href')).toBe('https://example.com')
  })

  it('围栏代码块内的路径不链接化（高亮 HTML 不被正则触碰）', async () => {
    // happy-dom 与 dompurify 3.4 的元素检查不兼容会把 <pre> 剥掉（生产 WebView 正常），
    // 因此不断言切段形状，只断言 fence 内容原样保留且未被包上路径链接
    const segments = await renderMarkdown('```\ncd F:\\proj\n```')
    const joined = segments.map((s) => (s.kind === 'html' ? s.html : s.code)).join('')
    expect(joined).toContain('cd F:\\proj')
    expect(joined).not.toContain('data-open-path')
  })

  // 回归：URL 不再从 fragment/查询值处劈成两半。劈开时后半段是 data-open-path
  // （accent 色），一个链接两种颜色，用户读作「展示不完整」。
  it('正文 URL 保持单个链接，反引号 URL 保持纯文本（fragment 不成路径）', async () => {
    const prose = await renderMarkdown('浏览器已经给你打开了，地址是 http://127.0.0.1:5173/#/showcase/transcript-notes 。')
    const proseHost = hostOf(prose.filter((s) => s.kind === 'html').map((s) => s.html).join(''))
    expect(proseHost.querySelectorAll('a[data-open-path]')).toHaveLength(0)
    const url = proseHost.querySelector('a[href]')
    expect(url?.getAttribute('href')).toBe('http://127.0.0.1:5173/#/showcase/transcript-notes')
    expect(url?.textContent).toBe('http://127.0.0.1:5173/#/showcase/transcript-notes')

    // 反引号版本：行内代码整段是 URL，不应有任何链接（此前 fragment 后半段会变成
    // accent 色的 data-open-path，在深色代码胶囊里一眼看出被截断）
    const code = await renderMarkdown('浏览器已经给你打开了，地址是 `http://127.0.0.1:5173/#/showcase/transcript-notes`。')
    const codeHost = hostOf(code.filter((s) => s.kind === 'html').map((s) => s.html).join(''))
    expect(codeHost.querySelectorAll('a')).toHaveLength(0)
    expect(codeHost.querySelector('code')?.textContent).toBe('http://127.0.0.1:5173/#/showcase/transcript-notes')
  })
})

describe('linkify 尾部裁剪：URL 后紧跟的 markdown/CJK 不吞进链接', () => {
  async function anchorOf(text: string): Promise<{ href: string; label: string; after: string }> {
    const segments = await renderMarkdown(text)
    const html = segments.filter((s) => s.kind === 'html').map((s) => s.html).join('')
    const host = hostOf(html)
    const anchor = host.querySelector('a[href]')
    return {
      href: anchor?.getAttribute('href') ?? '',
      label: anchor?.textContent ?? '',
      after: anchor?.nextSibling?.textContent ?? '',
    }
  }

  it('加粗 URL 的尾随 ** 与紧跟的（release 不进 href', async () => {
    const { href, label, after } = await anchorOf(
      '**https://gitee.com/argustang/omp-desktop/releases/tag/v1.49.0**（release id 1212792）',
    )
    expect(href).toBe('https://gitee.com/argustang/omp-desktop/releases/tag/v1.49.0')
    expect(label).toBe(href)
    expect(after.startsWith('**（release')).toBe(true)
  })

  it('中文句号紧跟 URL 不吞进 href', async () => {
    const { href, label } = await anchorOf('详见 https://example.com/a。')
    expect(href).toBe('https://example.com/a')
    expect(label).toBe(href)
  })

  it('全角括号包裹 URL 括号不吞、后面中文不吞', async () => {
    const { href, after } = await anchorOf('（https://example.com/a）结束')
    expect(href).toBe('https://example.com/a')
    expect(after.startsWith('）结束')).toBe(true)
  })

  it('手写 [text](url) 链接不受裁剪影响', async () => {
    const { href, label } = await anchorOf('[发布页](https://example.com/a)')
    expect(href).toBe('https://example.com/a')
    expect(label).toBe('发布页')
  })
})

describe('消息组件点击委托', () => {
  function mountMessage(text: string, remoteSession = false) {
    return mount(MessageMarkdown, {
      props: { text, debounceMs: 0, remoteSession },
      global: { plugins: [i18n, ElementPlus] },
    })
  }

  // 路径链接改用 Ctrl/Cmd + 左键（用户 2026-10-27 要求）：正文里路径密度远高于
  // 普通链接，单击即开会把选字、滚动误触变成弹窗。
  it('Ctrl + 左键点击路径链接 → 在系统文件管理器中打开所在文件夹', async () => {
    const wrapper = mountMessage('打开 F:\\proj\\ompDesktop 看看')
    await flushPromises()
    openInAppMock.mockClear()

    await wrapper.find('a[data-open-path]').trigger('click', { ctrlKey: true })
    expect(openInAppMock).toHaveBeenCalledWith('explorer', 'F:\\proj\\ompDesktop')
  })

  it('远程会话 Ctrl + 点击路径不得调用本机文件管理器', async () => {
    const wrapper = mountMessage('打开 /srv/app/src/main.ts 看看', true)
    await flushPromises()
    openInAppMock.mockClear()

    await wrapper.find('a[data-open-path]').trigger('click', { ctrlKey: true })
    expect(openInAppMock).not.toHaveBeenCalled()
  })

  it('图片与网页文件路径同样在文件夹中定位（不再用默认程序打开文件本身）', async () => {
    const wrapper = mountMessage('截图在 F:\\proj\\shot.PNG 里，页面在 `F:\\proj\\docs\\index.html`')
    await flushPromises()
    openInAppMock.mockClear()

    const anchors = wrapper.findAll('a[data-open-path]')
    expect(anchors).toHaveLength(2)
    await anchors[0].trigger('click', { ctrlKey: true })
    await anchors[1].trigger('click', { ctrlKey: true })
    expect(openInAppMock).toHaveBeenNthCalledWith(1, 'explorer', 'F:\\proj\\shot.PNG')
    expect(openInAppMock).toHaveBeenNthCalledWith(2, 'explorer', 'F:\\proj\\docs\\index.html')
  })

  it('普通左键点击路径链接不打开（也不拦截默认行为）', async () => {
    const wrapper = mountMessage('打开 F:\\proj\\ompDesktop 看看')
    await flushPromises()
    openInAppMock.mockClear()

    const anchor = wrapper.find('a[data-open-path]')
    const event = new MouseEvent('click', { bubbles: true, cancelable: true })
    anchor.element.dispatchEvent(event)
    await flushPromises()

    expect(openInAppMock).not.toHaveBeenCalled()
    expect(event.defaultPrevented).toBe(false)
  })

  it('双击路径链接派发副窗口预览事件（Ctrl+点击的行为不变）', async () => {
    const wrapper = mountMessage('打开 F:\\proj\\ompDesktop\\src\\main.ts 看看')
    await flushPromises()
    openInAppMock.mockClear()

    const seen: { path?: string; line?: number; endLine?: number }[] = []
    const onPreview = (event: Event) => seen.push((event as CustomEvent).detail)
    window.addEventListener(FILE_PREVIEW_OPEN_EVENT, onPreview)
    await wrapper.find('a[data-open-path]').trigger('dblclick')
    window.removeEventListener(FILE_PREVIEW_OPEN_EVENT, onPreview)

    expect(seen).toEqual([{ path: 'F:\\proj\\ompDesktop\\src\\main.ts', line: 0, endLine: 0 }])
    expect(openInAppMock).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it('双击带行号的路径 → 预览事件带上行号', async () => {
    const wrapper = mountMessage('打开 F:\\proj\\ompDesktop\\src\\main.ts:42 看看')
    await flushPromises()

    const seen: { path?: string; line?: number; endLine?: number }[] = []
    const onPreview = (event: Event) => seen.push((event as CustomEvent).detail)
    window.addEventListener(FILE_PREVIEW_OPEN_EVENT, onPreview)
    await wrapper.find('a[data-open-path]').trigger('dblclick')
    window.removeEventListener(FILE_PREVIEW_OPEN_EVENT, onPreview)

    expect(seen).toEqual([{ path: 'F:\\proj\\ompDesktop\\src\\main.ts', line: 42, endLine: 0 }])
    wrapper.unmount()
  })

  it('点击 URL 链接 → openExternalUrl 唤起系统浏览器（而非 webview 导航）', async () => {
    const wrapper = mountMessage('详见 https://example.com/docs')
    await flushPromises()

    const anchor = wrapper.find('a[href]')
    await anchor.trigger('click')
    expect(openExternalUrlMock).toHaveBeenCalledWith('https://example.com/docs')
  })

  // 长正文折叠：阈值提高至 8000 字符 / 120 行纯散文（剔除代码块与 SVG），
  // 折叠态保留前部预览与底部渐隐遮罩，让首句结论始终可见。
  it('超长无结构裸正文默认折叠为首部预览，含展开按钮', async () => {
    const wrapper = mountMessage('x'.repeat(9000))
    await flushPromises()

    const toggle = wrapper.find('.long-text-toggle')
    expect(toggle.exists()).toBe(true)
    expect(toggle.attributes('aria-expanded')).toBe('false')
    expect(wrapper.find('.is-collapsed-preview').exists()).toBe(true)
    expect(wrapper.find('.long-text-fade').exists()).toBe(true)
  })

  it('展开后退出预览态并铺开正文，末尾有收起入口', async () => {
    const wrapper = mountMessage('x'.repeat(9000))
    await flushPromises()

    await wrapper.find('.long-text-toggle').trigger('click')
    await flushPromises()

    expect(wrapper.find('.is-collapsed-preview').exists()).toBe(false)
    expect(wrapper.find('.message-prose').exists()).toBe(true)
    const collapse = wrapper.findAll('.long-text-toggle').at(-1)!
    expect(collapse.classes()).toContain('is-collapse')
    expect(collapse.attributes('aria-expanded')).toBe('true')
  })

  it('用户手动展开后不再被阈值重新折起', async () => {
    const wrapper = mountMessage('x'.repeat(9000))
    await flushPromises()
    await wrapper.find('.long-text-toggle').trigger('click')
    await flushPromises()

    // 流式继续追加：仍保持展开
    await wrapper.setProps({ text: 'x'.repeat(11000) })
    await flushPromises()

    expect(wrapper.find('.is-collapsed-preview').exists()).toBe(false)
    expect(wrapper.find('.message-prose').exists()).toBe(true)
  })

  // 实施计划与审查报告等结构化长文不进入折叠预览态
  it('结构化清单（实施计划 / 审查报告）超长也不折叠', async () => {
    const plan = `## 实施计划\n\n${Array.from({ length: 300 }, (_, i) => `- 步骤 ${i}：${'说明'.repeat(6)}`).join('\n')}`
    const planWrapper = mountMessage(plan)
    await flushPromises()
    expect(planWrapper.find('.is-collapsed-preview').exists(), '计划正文应直接展开可见').toBe(false)

    const report = `## 代码审查结果\n\n${Array.from({ length: 300 }, (_, i) => `- P1 问题 ${i}：${'描述'.repeat(6)}`).join('\n')}`
    const reportWrapper = mountMessage(report)
    await flushPromises()
    expect(reportWrapper.find('.is-collapsed-preview').exists(), '审查报告正文应直接展开可见').toBe(false)

    const table = `## 审查结论\n\n| 文件 | 严重度 |\n| --- | --- |\n${Array.from({ length: 200 }, (_, i) => `| f${i}.ts | P1 |`).join('\n')}`
    const tableWrapper = mountMessage(table)
    await flushPromises()
    expect(tableWrapper.find('.is-collapsed-preview').exists(), '表格型报告也应豁免').toBe(false)

    // 判据是结构不是关键词：没有标题的同长度裸长文仍折叠为首部预览
    const plain = mountMessage(Array.from({ length: 400 }, (_, i) => `第 ${i} 行工具输出`).join('\n'))
    await flushPromises()
    expect(plain.find('.long-text-toggle').exists(), '裸长文仍应折叠').toBe(true)
    expect(plain.find('.is-collapsed-preview').exists(), '裸长文进入首部预览态').toBe(true)

    // 代码块内的列表/标题不算：围栏之外没有清单结构且纯散文超长时不豁免
    const withCode = `## 说明\n\n\`\`\`\n- 这不是计划清单\n\`\`\`\n\n${'x'.repeat(9000)}`
    const codeWrapper = mountMessage(withCode)
    await flushPromises()
    expect(codeWrapper.find('.is-collapsed-preview').exists(), '代码块内的列表不该豁免').toBe(true)
  })

  it('短正文照常直出，不带折叠条', async () => {
    const wrapper = mountMessage('简短回答')
    await flushPromises()

    expect(wrapper.find('.long-text-toggle').exists()).toBe(false)
    expect(wrapper.find('.message-prose').exists()).toBe(true)
  })
})
