import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { i18n } from '@/languages'
import { setupMyUII18n } from 'myui'
import type * as Commands from '@/api/omp/commands'
import TranscriptRawOutput from '@/views/workbench/components/TranscriptRawOutput.vue'

const { saveTranscriptOutputMock, openInAppMock } = vi.hoisted(() => ({
  saveTranscriptOutputMock: vi.fn(),
  openInAppMock: vi.fn(),
}))

vi.mock('@/api/omp/commands', async (importOriginal) => {
  const actual = await importOriginal<typeof Commands>()
  return { ...actual, saveTranscriptOutput: saveTranscriptOutputMock, openInApp: openInAppMock }
})

setupMyUII18n(i18n)
enableAutoUnmount(afterEach)

const writeText = vi.fn<(text: string) => Promise<void>>()
const folder = 'C:\\output'
const longText = Array.from({ length: 30 }, (_, index) => `line-${index}`).join('\n')
const diffText = ['--- a/a.txt', '+++ b/a.txt', '@@ -1 +1 @@', '-old', '+new'].join('\n')

function mountOutput(text: string, props: { streaming?: boolean; defaultCollapsed?: boolean } = {}) {
  return mount(TranscriptRawOutput, {
    props: { text, label: '输出', fileStem: 'test-output', ...props },
    attachTo: document.body,
    global: { plugins: [i18n] },
  })
}

beforeEach(() => {
  writeText.mockReset().mockResolvedValue(undefined)
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
  saveTranscriptOutputMock.mockReset().mockImplementation(async (_stem: string, text: string) => ({
    path: `${folder}\\test-output.txt`,
    folder,
    bytes: new TextEncoder().encode(text).length,
    lines: text.split(/\r\n|\r|\n/).length,
    format: 'text',
  }))
  openInAppMock.mockReset().mockResolvedValue(undefined)
})

describe('TranscriptRawOutput 复用 MyRawOutput', () => {
  it('短输出由库渲染并支持复制', async () => {
    const wrapper = mountOutput('短输出')

    expect(wrapper.findComponent({ name: 'MyRawOutput' }).exists()).toBe(true)
    expect(wrapper.get('.my-raw-output__pre').text()).toBe('短输出')
    expect(saveTranscriptOutputMock).not.toHaveBeenCalled()

    await wrapper.get('.raw-output-action').trigger('click')
    expect(writeText).toHaveBeenCalledWith('短输出')
  })

  it('超过 24 行后等待 Rust 落盘，完成后只保留文件卡', async () => {
    const wrapper = mountOutput(longText)
    await flushPromises()

    expect(wrapper.classes()).toContain('is-long')
    expect(saveTranscriptOutputMock).toHaveBeenCalledWith('test-output', longText)
    expect(wrapper.get('.raw-output-path').text()).toBe(`${folder}\\test-output.txt`)
    expect(wrapper.findComponent({ name: 'MyRawOutput' }).exists()).toBe(false)
    expect(wrapper.find('.my-raw-output__toggle').exists()).toBe(false)
    expect(wrapper.find('.my-raw-output__pre').exists()).toBe(false)
  })

  it('单行超过 4000 字节也会落盘', async () => {
    const text = 'x'.repeat(4001)
    const wrapper = mountOutput(text)
    await flushPromises()

    expect(saveTranscriptOutputMock).toHaveBeenCalledWith('test-output', text)
    expect(wrapper.find('.raw-output-path').exists()).toBe(true)
  })

  it('普通超长 diff 留在库正文中着色，不落盘', async () => {
    const text = ['--- a/a.txt', '+++ b/a.txt', '@@ -1 +1 @@', '-old', '+new', ...Array.from({ length: 30 }, (_, index) => `+line-${index}`)].join('\n')
    const wrapper = mountOutput(text, { streaming: true })
    await flushPromises()

    expect(wrapper.get('.my-raw-output__body').text()).toContain('+line-0')
    expect(saveTranscriptOutputMock).not.toHaveBeenCalled()

    await wrapper.setProps({ streaming: false })
    await flushPromises()
    await wrapper.get('.my-raw-output__toggle').trigger('click')
    expect(wrapper.find('.my-raw-output__line.is-add').exists()).toBe(true)
    expect(wrapper.find('.my-raw-output__line.is-hunk').exists()).toBe(true)
    expect(saveTranscriptOutputMock).not.toHaveBeenCalled()
    expect(wrapper.find('.raw-output-path').exists()).toBe(false)
  })

  it('超过 64 KiB 的 diff 落盘，避免海量 DOM', async () => {
    const text = `${diffText}\n${'x'.repeat(65 * 1024)}`
    const wrapper = mountOutput(text)
    await flushPromises()

    expect(saveTranscriptOutputMock).toHaveBeenCalledWith('test-output', text)
    expect(wrapper.findComponent({ name: 'MyRawOutput' }).exists()).toBe(false)
    expect(wrapper.find('.my-raw-output__toggle').exists()).toBe(false)
  })

  it('流式大输出先提示等待工具完成，不落盘', async () => {
    const wrapper = mountOutput(longText, { streaming: true })
    await flushPromises()

    expect(saveTranscriptOutputMock).not.toHaveBeenCalled()
    expect(wrapper.find('.my-raw-output__pre').text()).toBe(longText)

    const save = Promise.withResolvers<{ path: string; folder: string; bytes: number; lines: number; format: string }>()
    saveTranscriptOutputMock.mockReturnValueOnce(save.promise)
    await wrapper.setProps({ streaming: false })
    await flushPromises()
    expect(wrapper.get('.raw-output-state').text()).toContain('正在保存大输出')
    expect(saveTranscriptOutputMock).toHaveBeenCalledWith('test-output', longText)
    save.resolve({ path: `${folder}\\test-output.txt`, folder, bytes: 229, lines: 30, format: 'text' })
    await flushPromises()
    expect(wrapper.find('.raw-output-path').exists()).toBe(true)
  })

  it('超过 64 KiB 的 diff 落盘失败时由库折叠原文，展开后保留 diff 语义', async () => {
    const text = `${diffText}\n${'+x'.repeat(33 * 1024)}`
    saveTranscriptOutputMock.mockRejectedValueOnce(new Error('disk full'))
    const wrapper = mountOutput(text)
    await flushPromises()

    expect(wrapper.get('.raw-output-failed').text()).toContain('保存失败')
    expect(wrapper.findComponent({ name: 'MyRawOutput' }).props('defaultCollapsed')).toBe(true)
    expect(wrapper.find('.my-raw-output__body').exists()).toBe(false)

    await wrapper.get('.my-raw-output__toggle').trigger('click')
    expect(wrapper.get('.my-raw-output__body').text()).toContain('+new')
    expect(wrapper.findAll('.my-raw-output__line.is-add').length).toBeGreaterThan(1)

    await wrapper.get('.raw-output-action').trigger('click')
    expect(writeText).toHaveBeenCalledWith(text)
  })

  it('普通落盘失败回退为可展开原文', async () => {
    saveTranscriptOutputMock.mockRejectedValueOnce(new Error('disk full'))
    const wrapper = mountOutput(longText)
    await flushPromises()

    expect(wrapper.get('.raw-output-failed').text()).toContain('保存失败')
    expect(wrapper.find('.my-raw-output__body').exists()).toBe(false)

    await wrapper.get('.my-raw-output__toggle').trigger('click')
    expect(wrapper.get('.my-raw-output__pre').text()).toBe(longText)
    expect(wrapper.get('.my-raw-output__body').attributes('style')).toContain('320px')
  })

  it('素材输出仍按调用方默认折叠，不改变工具语义', async () => {
    const wrapper = mountOutput('短素材', { defaultCollapsed: true })

    expect(wrapper.find('.my-raw-output__body').exists()).toBe(false)
    await wrapper.get('.my-raw-output__toggle').trigger('click')
    expect(wrapper.get('.my-raw-output__pre').text()).toBe('短素材')
    expect(saveTranscriptOutputMock).not.toHaveBeenCalled()
  })
})
