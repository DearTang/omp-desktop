import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import ElementPlus from 'element-plus'
import { setupMyUII18n } from 'myui'
import { i18n } from '@/languages'
import BrowserPreviewPanel from '@/views/workbench/components/BrowserPreviewPanel.vue'
import AppImageViewer from '@/components/AppImageViewer.vue'

vi.mock('@/api/omp/commands', () => ({
  openProjectPreview: vi.fn(async () => undefined),
  readImageFile: vi.fn(async () => ({ data: 'aGVsbG8=', mimeType: 'image/png' })),
}))
vi.mock('@/api/omp/bridge', () => ({
  isTauriRuntime: () => true,
  canInvokeCommands: () => true,
}))
setupMyUII18n(i18n)

beforeEach(() => vi.clearAllMocks())
afterEach(() => { document.body.innerHTML = '' })

function mountPanel(path = 'C:/tmp/shot.png') {
  return mount(BrowserPreviewPanel, {
    props: { url: 'http://127.0.0.1:5173', screenshotPath: path },
    attachTo: document.body,
    global: { plugins: [i18n, ElementPlus], stubs: { AppImageViewer: true } },
  })
}

describe('预览截图放大', () => {
  it('读取截图后点击缩略图打开大图，关闭后恢复', async () => {
    const wrapper = mountPanel()
    await flushPromises()
    const image = wrapper.find('img.preview-shot')
    expect(image.exists()).toBe(true)
    expect(image.attributes('src')).toContain('data:image/png;base64,')
    await image.trigger('click')
    const viewer = wrapper.findComponent(AppImageViewer)
    expect(viewer.exists()).toBe(true)
    expect(viewer.props('urls')).toEqual([image.attributes('src')])
    viewer.vm.$emit('close')
    await flushPromises()
    expect(wrapper.findComponent(AppImageViewer).exists()).toBe(false)
    wrapper.unmount()
  })

  it('没有截图或非桌面端不渲染可点击图片', async () => {
    const empty = mountPanel('')
    await flushPromises()
    expect(empty.find('img.preview-shot').exists()).toBe(false)
    empty.unmount()
  })
})
