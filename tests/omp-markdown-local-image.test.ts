import { afterEach, describe, expect, it, vi } from 'vitest'
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import ElementPlus from 'element-plus'
import { i18n } from '@/languages'
import { setupMyUII18n } from 'myui'
import type * as CommandsModule from '@/api/omp/commands'

const readImageFileMock = vi.hoisted(() =>
  vi.fn(async () => ({ data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==', mimeType: 'image/png' })),
)

vi.mock('@/api/omp/commands', async () => {
  const actual = await vi.importActual<typeof CommandsModule>('@/api/omp/commands')
  return { ...actual, readImageFile: readImageFileMock }
})

import MessageMarkdown from '@/views/workbench/components/MessageMarkdown.vue'

setupMyUII18n(i18n)
enableAutoUnmount(afterEach)

// 净化库（DOMPurify）在 happy-dom 下不生效（属性与危险标签原样放行），
// 所以「盘符 src 在净化时被删掉」这一环（markdown.ts 的 uponSanitizeAttribute
// 钩子）这里的单测测不到，只能用真实浏览器验证；
// 下面的用例覆盖的是消息组件拿到路径之后的读图与路径解析。

describe('MessageMarkdown 助手正文 Markdown 本地图片加载与预览', () => {
  afterEach(() => {
    readImageFileMock.mockClear()
  })

  it('相对路径按会话 cwd 经 readImageFile 转为 data URL，并支持点击打开大图预览', async () => {
    const wrapper = mount(MessageMarkdown, {
      props: {
        text: '验收截图如下：\n\n![结果](shots/demo.png)',
        debounceMs: 0,
        cwd: 'F:/demo-project',
      },
      global: { plugins: [i18n, ElementPlus] },
      attachTo: document.body,
    })

    await vi.waitFor(() => {
      const img = wrapper.find('.message-prose img')
      expect(img.exists()).toBe(true)
      expect(img.attributes('src')).toMatch(/^data:image\/png;base64,/)
    })
    expect(readImageFileMock).toHaveBeenCalledWith('F:/demo-project/shots/demo.png')

    // 点击图片拉起 AppImageViewer 大图预览
    await wrapper.find('.message-prose img').trigger('click')
    await flushPromises()
    expect(document.querySelector('.image-viewer-overlay, [role="dialog"]')).not.toBeNull()
  })

  it('盘符绝对路径（正斜杠）不当成协议，经 readImageFile 转为 data URL', async () => {
    const wrapper = mount(MessageMarkdown, {
      props: { text: '![截图](F:/tmp/otc-settings-top.png)', debounceMs: 0, cwd: 'F:/demo-project' },
      global: { plugins: [i18n, ElementPlus] },
      attachTo: document.body,
    })

    await vi.waitFor(() => {
      expect(wrapper.find('.message-prose img').attributes('src')).toMatch(/^data:image\/png;base64,/)
    })
    expect(readImageFileMock).toHaveBeenCalledWith('F:/tmp/otc-settings-top.png')
  })

  it('本地图片解析完成前不把原始路径写入 DOM，避免误触发一次资源加载失败', async () => {
    const { promise, resolve } = Promise.withResolvers<{ data: string; mimeType: string }>()
    readImageFileMock.mockImplementationOnce(() => promise)
    const wrapper = mount(MessageMarkdown, {
      props: { text: '![加载中](F:/tmp/pending.png)', debounceMs: 0, cwd: 'F:/demo-project' },
      global: { plugins: [i18n, ElementPlus] },
      attachTo: document.body,
    })

    await vi.waitFor(() => {
      expect(readImageFileMock).toHaveBeenCalledWith('F:/tmp/pending.png')
    })
    await flushPromises()
    expect(wrapper.find('img[src*="F:/tmp/pending.png"]').exists()).toBe(false)

    resolve({
      data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==',
      mimeType: 'image/png',
    })
    await vi.waitFor(() => {
      const img = wrapper.find('.message-prose img')
      expect(img.exists()).toBe(true)
      expect(img.attributes('src')).toMatch(/^data:image\/png;base64,/)
    })
  })

  it('盘符绝对路径（反斜杠，被 markdown-it 转成 %5C）解码后同样读图', async () => {
    const wrapper = mount(MessageMarkdown, {
      props: { text: '![截图](F:\\tmp\\shot.png)', debounceMs: 0, cwd: 'F:/demo-project' },
      global: { plugins: [i18n, ElementPlus] },
      attachTo: document.body,
    })

    await vi.waitFor(() => {
      expect(wrapper.find('.message-prose img').attributes('src')).toMatch(/^data:image\/png;base64,/)
    })
    expect(readImageFileMock).toHaveBeenCalledWith('F:\\tmp\\shot.png')
  })

  it('markdown DOMPurify 钩子仅放行 Windows 盘符绝对路径，不放行任意单字母冒号值', async () => {
    // 需在 vi.resetModules() 后验证首次 loadRenderer 注册给 DOMPurify 的钩子，无法用顶层静态 import
    vi.resetModules()
    const domPurify = (await import('dompurify')).default
    const hooks: Array<(node: Element, event: { attrName: string; attrValue: string; forceKeepAttr: boolean }) => void> = []
    const spy = vi.spyOn(domPurify, 'addHook').mockImplementation(((entryPoint: string, hook: unknown) => {
      if (entryPoint === 'uponSanitizeAttribute' && typeof hook === 'function') {
        hooks.push(hook as (node: Element, event: { attrName: string; attrValue: string; forceKeepAttr: boolean }) => void)
      }
    }) as typeof domPurify.addHook)
    try {
      const { renderMarkdown } = await import('@/services/omp/markdown')
      await renderMarkdown('![ok](F:/tmp/a.png)')
      expect(hooks.length).toBeGreaterThan(0)
      const hook = hooks[0]
      const img = document.createElement('img')
      const run = (attrValue: string) => {
        const event = { attrName: 'src', attrValue, forceKeepAttr: false }
        hook(img, event)
        return event.forceKeepAttr
      }
      expect(run('F:/tmp/a.png')).toBe(true)
      expect(run('F:\\tmp\\a.png')).toBe(true)
      expect(run('F:%5Ctmp%5Ca.png')).toBe(true)
      expect(run('f:relative.png')).toBe(false)
      expect(run('a:javascript:alert(1)')).toBe(false)
    } finally {
      spy.mockRestore()
    }
  })

  it('本地图片读取失败时换成明确占位，不保留会 404 的原始 src', async () => {
    readImageFileMock.mockRejectedValueOnce(
      new Error('图片文件内容无效（不是有效的 PNG 图片）：F:/tmp/broken.png'),
    )
    const wrapper = mount(MessageMarkdown, {
      props: { text: '![坏图](F:/tmp/broken.png)', debounceMs: 0, cwd: 'F:/demo-project' },
      global: { plugins: [i18n, ElementPlus] },
      attachTo: document.body,
    })

    await vi.waitFor(() => {
      expect(wrapper.find('.message-prose .local-image-error').exists()).toBe(true)
    })
    expect(wrapper.find('.message-prose img').exists()).toBe(false)
    expect(wrapper.find('.local-image-error').text()).toContain('图片文件内容无效')

    // 占位不是图片：点击不会打开大图查看器（那里只会再报一次「图片加载失败」）
    await wrapper.find('.local-image-error').trigger('click')
    await flushPromises()
    expect(document.querySelector('.app-image-viewer')).toBeNull()
  })

  it('非 file 协议的图片地址仍不读本机磁盘', async () => {
    const wrapper = mount(MessageMarkdown, {
      props: { text: '![远端图](ftp://example.com/a.png)', debounceMs: 0, cwd: 'F:/demo-project' },
      global: { plugins: [i18n, ElementPlus] },
      attachTo: document.body,
    })

    await vi.waitFor(() => {
      expect(wrapper.find('.message-prose img').exists()).toBe(true)
    })
    expect(wrapper.find('.message-prose img').attributes('src')).toBe('ftp://example.com/a.png')
    expect(readImageFileMock).not.toHaveBeenCalled()
  })

  it('远程会话下跳过本地 readImageFile，避免尝试读取本机磁盘', async () => {
    const wrapper = mount(MessageMarkdown, {
      props: {
        text: '![远端图](shots/remote.png)',
        debounceMs: 0,
        cwd: 'F:/demo-project',
        remoteSession: true,
      },
      global: { plugins: [i18n, ElementPlus] },
      attachTo: document.body,
    })

    await vi.waitFor(() => {
      expect(wrapper.find('.message-prose img').exists()).toBe(true)
    })
    expect(readImageFileMock).not.toHaveBeenCalled()
  })
})
