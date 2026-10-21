import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import ElementPlus from 'element-plus'
import { i18n } from '@/languages'
import { setupMyUII18n } from 'myui'
import ToolCard from '@/views/workbench/components/ToolCard.vue'
import type { ToolCallView } from '@/services/omp/transcript'

const { saveTranscriptOutputMock, openInAppMock } = vi.hoisted(() => ({
  saveTranscriptOutputMock: vi.fn(),
  openInAppMock: vi.fn(),
}))

vi.mock('@/api/omp/commands', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/api/omp/commands')>()
  return {
    ...actual,
    saveTranscriptOutput: saveTranscriptOutputMock,
    openInApp: openInAppMock,
  }
})

setupMyUII18n(i18n)
enableAutoUnmount(afterEach)

const writeText = vi.fn<(text: string) => Promise<void>>()

function toolWithOutput(output: string, status: ToolCallView['status'] = 'success'): ToolCallView {
  return {
    id: 'tool-1',
    name: 'read',
    argsText: '',
    output,
    status,
    durationMs: 42,
  }
}

function mountTool(output: string, status: ToolCallView['status'] = 'success') {
  return mount(ToolCard, {
    props: { tool: toolWithOutput(output, status), live: false },
    global: { plugins: [i18n, ElementPlus] },
    attachTo: document.body,
  })
}

beforeEach(() => {
  writeText.mockReset()
  writeText.mockResolvedValue(undefined)
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText },
  })
  openInAppMock.mockReset()
  openInAppMock.mockResolvedValue(undefined)
  saveTranscriptOutputMock.mockReset()
  saveTranscriptOutputMock.mockImplementation(async (toolName: string, text: string) => {
    let format = 'text'
    try {
      const value = JSON.parse(text) as unknown
      if (value && typeof value === 'object') format = 'json'
    } catch {
      // 测试默认按文本处理
    }
    const folder = 'C:\\Users\\test\\AppData\\Local\\ompdesktop\\transcript-outputs'
    return {
      path: `${folder}\\${toolName}.${format === 'json' ? 'json' : 'txt'}`,
      folder,
      bytes: new TextEncoder().encode(text).length,
      lines: text.split(/\r\n|\r|\n/).length,
      format,
    }
  })
})

describe('工具长输出自动落盘', () => {
  it('工具卡默认折叠，并通过 aria-expanded 暴露展开状态', async () => {
    const wrapper = mountTool('短输出')

    expect(wrapper.find('.tool-head').attributes('aria-expanded')).toBe('false')
    expect(wrapper.find('.tool-body').exists()).toBe(false)

    await wrapper.find('.tool-head').trigger('click')

    expect(wrapper.find('.tool-head').attributes('aria-expanded')).toBe('true')
    expect(wrapper.find('.tool-body').exists()).toBe(true)
  })

  it('超过行数阈值后只展示文件地址，不挂载完整原文', async () => {
    const output = JSON.stringify(
      { plugins: Array.from({ length: 30 }, (_, index) => ({ id: index, name: `plugin-${index}` })) },
      null,
      2,
    )
    const wrapper = mountTool(output)

    await wrapper.find('.tool-head').trigger('click')
    await flushPromises()

    const outputBox = wrapper.find('.raw-output')
    expect(outputBox.classes()).toContain('is-long')
    expect(outputBox.find('.raw-output-count').text()).toMatch(/^\d+ 行$/)
    expect(outputBox.find('.raw-output-path').text()).toContain('read-tool-1-output.json')
    expect(outputBox.find('.raw-output-body').exists()).toBe(false)
    expect(saveTranscriptOutputMock).toHaveBeenCalledWith('read-tool-1-output', output)
  })

  it('单行超过字节阈值也会落盘', async () => {
    const output = 'x'.repeat(4001)
    const wrapper = mountTool(output)
    await wrapper.find('.tool-head').trigger('click')
    await flushPromises()

    expect(wrapper.find('.raw-output-path').text()).toContain('read-tool-1-output.txt')
    expect(wrapper.find('.raw-output-count').text()).toBe('1 行')
    expect(saveTranscriptOutputMock).toHaveBeenCalledWith('read-tool-1-output', output)
  })

  it('长输出可复制路径并打开所在目录', async () => {
    const wrapper = mountTool(Array.from({ length: 30 }, (_, index) => `line-${index}`).join('\n'))
    await wrapper.find('.tool-head').trigger('click')
    await flushPromises()

    const actions = wrapper.findAll('.raw-output-file-actions .raw-output-action')
    await actions[0].trigger('click')
    await actions[1].trigger('click')
    await flushPromises()

    expect(writeText).toHaveBeenCalledWith('C:\\Users\\test\\AppData\\Local\\ompdesktop\\transcript-outputs\\read-tool-1-output.txt')
    expect(openInAppMock).toHaveBeenCalledWith(
      'explorer',
      'C:\\Users\\test\\AppData\\Local\\ompdesktop\\transcript-outputs',
    )
  })

  it('运行中的大输出等工具结束后再保存', async () => {
    const output = Array.from({ length: 30 }, (_, index) => `line-${index}`).join('\n')
    const wrapper = mountTool(output, 'running')
    await wrapper.find('.tool-head').trigger('click')
    await flushPromises()

    expect(wrapper.find('.raw-output-state').text()).toContain('工具完成后')
    expect(saveTranscriptOutputMock).not.toHaveBeenCalled()

    await wrapper.setProps({ tool: toolWithOutput(output, 'success') })
    await flushPromises()
    expect(saveTranscriptOutputMock).toHaveBeenCalledWith('read-tool-1-output', output)
    expect(wrapper.find('.raw-output-path').exists()).toBe(true)
  })

  it('落盘失败时回退为可滚动原文，内容仍可复制', async () => {
    const output = Array.from({ length: 30 }, (_, index) => `line-${index}`).join('\n')
    saveTranscriptOutputMock.mockRejectedValueOnce(new Error('disk full'))
    const wrapper = mountTool(output)

    await wrapper.find('.tool-head').trigger('click')
    await flushPromises()

    const outputBox = wrapper.find('.raw-output')
    expect(outputBox.find('.raw-output-failed').text()).toContain('保存失败')
    expect(outputBox.find('.raw-output-body').text()).toBe(output)

    await outputBox.find('.raw-output-action').trigger('click')
    await flushPromises()
    expect(writeText).toHaveBeenCalledWith(output)
  })

  it('短输出自然展开，并可一键复制完整原文', async () => {
    const output = '已读取 searchPlugins'
    const wrapper = mountTool(output)
    await wrapper.find('.tool-head').trigger('click')

    const outputBox = wrapper.find('.raw-output')
    expect(outputBox.classes()).not.toContain('is-long')
    expect(outputBox.find('.raw-output-body').text()).toBe(output)
    expect(saveTranscriptOutputMock).not.toHaveBeenCalled()

    await outputBox.find('.raw-output-action').trigger('click')
    await flushPromises()
    expect(writeText).toHaveBeenCalledWith(output)
  })
})

// 对齐 ZCode 的 ToolCallBlocks 策略：读类工具的输出是**素材**（几百行文件正文、
// 一片命中行），默认摊开会把消息流撑成几十屏；结论类（edit / terminal / agent）
// 默认展开才是用户点开这张卡的理由。
describe('读类工具输出默认折叠（素材 vs 结论）', () => {
  function mountWithName(name: string, output: string) {
    return mount(ToolCard, {
      props: {
        tool: { id: 't', name, argsText: '', output, status: 'success', durationMs: 10 },
        live: false,
      },
      global: { plugins: [i18n, ElementPlus] },
      attachTo: document.body,
    })
  }

  const SHORT = Array.from({ length: 5 }, (_, i) => `line ${i}`).join('\n')

  for (const name of ['read', 'grep', 'fetch']) {
    it(`${name}：短输出也默认折叠，点开才铺开`, async () => {
      const wrapper = mountWithName(name, SHORT)
      await wrapper.find('.tool-head').trigger('click')
      await flushPromises()

      const outputBox = wrapper.find('.raw-output')
      expect(outputBox.find('.raw-output-body').classes()).toContain('is-hidden')

      const reveal = outputBox.find('.raw-output-reveal')
      expect(reveal.text()).toContain('展开全文')

      await reveal.trigger('click')
      expect(outputBox.find('.raw-output-body').classes()).not.toContain('is-hidden')
      // 展开后要有收起入口，否则几百行铺开就回不去。
      // 断言 aria-expanded 翻转而不是文案：措辞随本地化统一变过
      // （折回 → 收起），盯字面只会让改文案变成改测试。
      const collapse = outputBox.find('.raw-output-reveal')
      expect(collapse.attributes('aria-expanded')).toBe('true')
      expect(collapse.text()).toBeTruthy()
    })
  }

  for (const name of ['bash', 'edit', 'task']) {
    it(`${name}：结论类输出默认展开（不受读类规则影响）`, async () => {
      const wrapper = mountWithName(name, SHORT)
      await wrapper.find('.tool-head').trigger('click')
      await flushPromises()

      const outputBox = wrapper.find('.raw-output')
      expect(outputBox.find('.raw-output-body').classes()).not.toContain('is-hidden')
      expect(outputBox.find('.raw-output-reveal').exists()).toBe(false)
    })
  }

  it('用户手动折回后不被后续输入推回展开', async () => {
    const wrapper = mountWithName('read', SHORT)
    await wrapper.find('.tool-head').trigger('click')
    await flushPromises()

    await wrapper.find('.raw-output-reveal').trigger('click')
    await wrapper.find('.raw-output-reveal').trigger('click')
    expect(wrapper.find('.raw-output-body').classes()).toContain('is-hidden')

    // 输出继续增长（流式），折叠态保持
    await wrapper.setProps({ tool: { id: 't', name: 'read', argsText: '', output: SHORT + '\nmore', status: 'running' } })
    await flushPromises()
    expect(wrapper.find('.raw-output-body').classes()).toContain('is-hidden')
  })
})
