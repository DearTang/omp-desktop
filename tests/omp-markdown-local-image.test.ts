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
