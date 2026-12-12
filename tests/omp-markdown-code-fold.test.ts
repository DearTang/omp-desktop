import { afterEach, describe, expect, it, vi } from 'vitest'
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import ElementPlus from 'element-plus'
import MarkdownIt from 'markdown-it'
import { i18n } from '@/languages'
import { setupMyUII18n } from 'myui'
import { splitMarkdown, type CodeSegment } from '@/services/omp/markdown'
import MarkdownCodeBlock from '@/views/workbench/components/MarkdownCodeBlock.vue'
import MessageRow from '@/views/workbench/components/MessageRow.vue'
import type { ChatMessage } from '@/services/omp/transcript'

setupMyUII18n(i18n)
enableAutoUnmount(afterEach)

/**
 * 真实 markdown-it（不带 highlight 回调）产出的 HTML 形状。
 *
 * 单元测试里手搓 `<pre><code class="hljs language-ts">` 是**错的**形状：
 * markdown-it 自己会套 `<pre><code class="language-ts">`，而 highlight 回调的
 * 返回值是塞进这个 code 的**内容**。照着假形状写断言，真实链路上的一整套问题
 * （嵌套 code、行数多算 1、类名来源）都测不出来。
 */
const md = new MarkdownIt({ html: false, linkify: true, breaks: true })

/** 造一段 n 行的代码块正文（行数超阈值即应默认收起） */
function codeOf(lines: number): string {
  return Array.from({ length: lines }, (_, index) => `line ${index + 1}`).join('\n')
}

function fence(language: string, code: string): string {
  return `\`\`\`${language}\n${code}\n\`\`\`\n`
}

function codeSegments(html: string): CodeSegment[] {
  return splitMarkdown(html).filter((s): s is CodeSegment => s.kind === 'code')
}

describe('正文代码块切段（编辑器式外壳的数据源）', () => {
  it('长短代码块都切出代码段，观感不再割裂', () => {
    const long = codeOf(60)
    const segments = codeSegments(md.render(fence('ts', long)))

    expect(segments).toHaveLength(1)
    expect(segments[0].language).toBe('ts')
    expect(segments[0].code).toBe(`${long}\n`)
    expect(segments[0].lines).toBe(60)
    expect(segments[0].highlighted).toContain('line 1')
    // 超过 12 行阈值 → 默认收起
    expect(segments[0].folded).toBe(true)
  })

  it('可见行数不含 markdown-it 补的尾随换行（行号槽与标题栏才对得上）', () => {
    // markdown-it 的 fence 保证内容以 \n 结尾，那一个换行不占一行
    expect(codeSegments(md.render(fence('ts', 'a\nb\nc')))[0].lines).toBe(3)
    // 没有语言围栏的缩进代码块没有尾随换行
    const indented = md.render('段落\n\n    a\n    b\n')
    expect(codeSegments(indented)[0].lines).toBe(2)
  })

  it('实际 12 行不折叠，13 行才折叠（阈值不被多算的那行吃掉）', () => {
    // 12/3000 比工具输出的 24/4000 更紧：正文代码块没有落盘兜底，
    // 展开就是几十屏内容糊在消息流里，把这一轮的回答顶出视野。
    expect(codeSegments(md.render(fence('ts', codeOf(12))))[0].folded).toBe(false)
    expect(codeSegments(md.render(fence('ts', codeOf(13))))[0].folded).toBe(true)
  })

  it('highlighted 只是 code 的内容，不再套一层 <code>', () => {
    const segments = codeSegments(md.render(fence('ts', 'const a = 1')))

    // 内容里没有元素包裹；类名由组件的 :class 单独给
    // （尾随 \n 是 markdown-it fence 补的，white-space: pre 下不额外占一行）
    expect(segments[0].highlighted).toBe('const a = 1\n')
    expect(segments[0].highlighted).not.toContain('<code')
  })

  it('短代码块也切段，但默认展开', () => {
    const segments = codeSegments(md.render(fence('js', 'const a = 1')))

    expect(segments).toHaveLength(1)
    expect(segments[0].folded).toBe(false)
    expect(segments[0].label).toBe('JavaScript')
  })

  it('单行超字节阈值同样默认收起（兜住压缩成一行的大 JSON）', () => {
    const segments = codeSegments(md.render(fence('json', 'x'.repeat(5000))))

    expect(segments[0].folded).toBe(true)
    // 5000 个 x + markdown-it 补的尾随换行
    expect(segments[0].bytes).toBe(5001)
  })

  it('无代码块时整段作为正文返回', () => {
    const html = '<p>纯文字说明</p><ul><li>要点</li></ul>'
    expect(splitMarkdown(html)).toEqual([{ kind: 'html', html }])
  })

  it('语言标签取不到尖括号，展示名与色点都不会被拼成标签', () => {
    const segments = codeSegments(
      `<pre><code class="language-a&lt;img&gt;">${codeOf(40)}</code></pre>`,
    )

    // 语言正则只吃 [\w+#-]，`<img>` 这类片段根本进不来
    expect(segments[0].language).toBe('a')
    expect(segments[0].label).toBe('A')
    expect(segments[0].dot).toBe('plain')
  })

  it('大写语言围栏能命中别名表（hljs 会忽略大小写，别名表也要）', () => {
    expect(codeSegments(md.render(fence('TS', 'const a = 1')))[0].label).toBe('TypeScript')
  })

  it('代码块之间的空白文本节点不成段', () => {
    const segments = splitMarkdown(md.render(`前\n\n${fence('ts', 'a')}\n${fence('ts', 'b')}\n\n后`))

    expect(segments.map((s) => s.kind)).toEqual(['html', 'code', 'code', 'html'])
    expect(segments[0]).toMatchObject({ kind: 'html' })
    expect(segments[3]).toMatchObject({ kind: 'html' })
    expect(segments.every((s) => s.kind !== 'html' || s.html.trim() !== '')).toBe(true)
  })

  it('同一段 HTML 里的长短代码块各按自己的阈值处理，正文顺序不变', () => {
    const segments = splitMarkdown(
      `<p>前</p><pre><code>short</code></pre><pre><code>${codeOf(40)}</code></pre><p>后</p>`,
    )

    expect(segments.map((s) => s.kind)).toEqual(['html', 'code', 'code', 'html'])
    expect(segments[0]).toMatchObject({ kind: 'html', html: '<p>前</p>' })
    expect(segments[3]).toMatchObject({ kind: 'html', html: '<p>后</p>' })
    expect(segments[1]).toMatchObject({ folded: false })
    expect(segments[2]).toMatchObject({ folded: true })
  })

  it('嵌套在引用里的代码块不切段，留在正文中按兜底样式呈现', () => {
    const segments = splitMarkdown(md.render('> ```ts\n> a\n> b\n> ```\n'))

    expect(segments.every((s) => s.kind === 'html')).toBe(true)
    expect(segments[0].kind === 'html' && segments[0].html).toContain('<pre>')
  })
})

describe('代码块编辑器式外壳', () => {
  function block(over: Partial<CodeSegment> = {}): CodeSegment {
    return {
      kind: 'code',
      language: 'ts',
      label: 'TypeScript',
      dot: 'blue',
      code: 'const a = 1',
      lines: 1,
      bytes: 11,
      folded: false,
      highlighted: 'const a = 1',
      ...over,
    }
  }

  function mountBlock(over: Partial<CodeSegment> = {}) {
    return mount(MarkdownCodeBlock, {
      props: { block: block(over) },
      global: { plugins: [i18n, ElementPlus] },
      attachTo: document.body,
    })
  }

  it('标题栏给出语言色点、语言名与规模', () => {
    const wrapper = mountBlock()

    expect(wrapper.find('.code-block-dot').attributes('data-dot')).toBe('blue')
    expect(wrapper.find('.code-block-lang').text()).toBe('TypeScript')
    expect(wrapper.find('.code-block-meta').text()).toContain('1 行')
  })

  it('渲染与行数等长的行号槽', () => {
    const code = codeOf(12)
    const wrapper = mountBlock({ code, lines: 12, highlighted: code })

    const gutter = wrapper.findAll('.code-block-gutter span')
    expect(gutter).toHaveLength(12)
    expect(gutter[0].text()).toBe('1')
    expect(gutter[11].text()).toBe('12')
  })

  it('超长代码块默认收起，点标题栏展开/再收起', async () => {
    const code = codeOf(60)
    const wrapper = mountBlock({ code, lines: 60, folded: true, highlighted: code })

    const caret = wrapper.find('.code-block-caret')
    expect(caret.attributes('aria-expanded')).toBe('false')
    expect(wrapper.find('.code-block-body').isVisible()).toBe(false)
    // 收起时正文不建 DOM：行号槽与高亮内容都不该出现
    expect(wrapper.find('.code-block-gutter').exists()).toBe(false)
    expect(wrapper.find('.code-block-pre').exists()).toBe(false)

    await caret.trigger('click')
    expect(caret.attributes('aria-expanded')).toBe('true')
    expect(wrapper.find('.code-block-body').isVisible()).toBe(true)
    expect(wrapper.find('.code-block-pre').exists()).toBe(true)

    await caret.trigger('click')
    expect(wrapper.find('.code-block-body').isVisible()).toBe(false)
  })

  it('流式长过阈值时自动收起（folded 翻转要能驱动已挂载的实例）', async () => {
    const short = codeOf(20)
    const wrapper = mountBlock({ code: short, lines: 20, folded: false, highlighted: short })
    expect(wrapper.find('.code-block-caret').attributes('aria-expanded')).toBe('true')

    // splitMarkdown 每次产出新段对象、组件实例被复用：只看 setup 时的初值
    // 会让「超长自动收起」在唯一真正跨阈值的场景里一次都不触发
    const long = codeOf(60)
    await wrapper.setProps({ block: block({ code: long, lines: 60, folded: true, highlighted: long }) })
    expect(wrapper.find('.code-block-caret').attributes('aria-expanded')).toBe('false')
  })

  it('用户手动点过之后，阈值翻转不再覆盖他的选择', async () => {
    const short = codeOf(20)
    const wrapper = mountBlock({ code: short, lines: 20, folded: false, highlighted: short })

    // 用户主动收起
    await wrapper.find('.code-block-caret').trigger('click')
    expect(wrapper.find('.code-block-caret').attributes('aria-expanded')).toBe('false')

    const long = codeOf(60)
    await wrapper.setProps({ block: block({ code: long, lines: 60, folded: true, highlighted: long }) })
    expect(wrapper.find('.code-block-caret').attributes('aria-expanded')).toBe('false')
  })

  it('复制按钮把原始代码交给剪贴板并提示', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
    const wrapper = mountBlock({ code: 'const a = 1' })

    await wrapper.findAll('.code-block-btn')[1].trigger('click')
    expect(writeText).toHaveBeenCalledWith('const a = 1')
  })

  it('剪贴板不可用时走失败提示，不抛未处理异常', async () => {
    const writeText = vi.fn().mockRejectedValue(new Error('denied'))
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
    const wrapper = mountBlock()

    await wrapper.findAll('.code-block-btn')[1].trigger('click')
    expect(writeText).toHaveBeenCalled()
  })

  it('换行开关切换 is-wrap 并同步 aria-pressed', async () => {
    const wrapper = mountBlock()
    const wrapBtn = wrapper.findAll('.code-block-btn')[0]

    expect(wrapBtn.attributes('aria-pressed')).toBe('false')
    await wrapBtn.trigger('click')
    expect(wrapper.find('.code-block').classes()).toContain('is-wrap')
    expect(wrapBtn.attributes('aria-pressed')).toBe('true')
  })

  it('换行时隐藏行号槽（换行后行与行号不再一一对应）', async () => {
    const wrapper = mountBlock()
    expect(wrapper.find('.code-block-gutter').exists()).toBe(true)

    await wrapper.findAll('.code-block-btn')[0].trigger('click')
    expect(wrapper.find('.code-block-gutter').exists()).toBe(false)
  })
})

describe('计划确认卡片位置', () => {
  function planMessage(): ChatMessage {
    return {
      id: 'm-1',
      role: 'assistant',
      text: '## 一、现状梳理\n\n正文\n\n## 实施计划\n\n- 步骤一\n- 步骤二',
      thinking: '',
      tools: [],
      streaming: false,
    } as ChatMessage
  }

  async function mountPlan() {
    const wrapper = mount(MessageRow, {
      props: { message: planMessage(), summary: null, busy: false, pendingPlanId: 'm-1' },
      global: { plugins: [i18n, ElementPlus] },
      attachTo: document.body,
    })
    await flushPromises()
    return wrapper
  }

  it('计划卡片排在正文之后，不顶在消息开头', async () => {
    const wrapper = await mountPlan()

    const row = wrapper.find('.assistant-row').element
    const card = wrapper.find('.plan-card').element
    const markdown = wrapper.find('.message-markdown').element
    expect(card).toBeTruthy()
    expect(markdown).toBeTruthy()
    // DOM 顺序：正文在卡片之前 → 读完计划正好看到确认按钮
    expect(markdown.compareDocumentPosition(card) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(row.lastElementChild).toBe(card)
  })

  it('待确认时按钮在卡片内可见，点击派发 plan-run', async () => {
    const wrapper = await mountPlan()

    const buttons = wrapper.findAll('.plan-card button')
    expect(buttons).toHaveLength(2)
    await buttons[0].trigger('click')
    expect(wrapper.emitted('plan-run')).toHaveLength(1)
  })

  it('已确认后按钮消失、徽标保留', async () => {
    const wrapper = mount(MessageRow, {
      props: { message: planMessage(), summary: null, busy: false, pendingPlanId: null },
      global: { plugins: [i18n, ElementPlus] },
      attachTo: document.body,
    })
    await flushPromises()

    expect(wrapper.find('.plan-card').exists()).toBe(true)
    expect(wrapper.findAll('.plan-card button')).toHaveLength(0)
    expect(wrapper.find('.plan-badge').exists()).toBe(true)
  })

  it('超长无列表计划消息不会被折叠，包含大 SVG 的短回答也不被误折', async () => {
    const longPlan: ChatMessage = {
      id: 'm-long-plan',
      role: 'assistant',
      text: `## 实施计划\n\n${'详细的背景与步骤说明。'.repeat(500)}`,
      thinking: '',
      tools: [],
      streaming: false,
    } as ChatMessage
    const planWrapper = mount(MessageRow, {
      props: { message: longPlan, summary: null, busy: false, pendingPlanId: 'm-long-plan' },
      global: { plugins: [i18n, ElementPlus] },
      attachTo: document.body,
    })
    await flushPromises()
    expect(planWrapper.find('.long-text-toggle').exists()).toBe(false)
    expect(planWrapper.find('.is-collapsed-preview').exists()).toBe(false)

    const svgReply: ChatMessage = {
      id: 'm-svg-reply',
      role: 'assistant',
      text: `架构说明如下：\n\n\`\`\`svg\n<svg viewBox="0 0 100 100">${'<rect width="10" height="10"/>'.repeat(350)}</svg>\n\`\`\`\n\n总结完毕。`,
      thinking: '',
      tools: [],
      streaming: false,
    } as ChatMessage
    const svgWrapper = mount(MessageRow, {
      props: { message: svgReply, summary: null, busy: false, pendingPlanId: null },
      global: { plugins: [i18n, ElementPlus] },
      attachTo: document.body,
    })
    await flushPromises()
    expect(svgWrapper.find('.long-text-toggle').exists()).toBe(false)
  })

  it('超过纯散文阈值的无结构超长裸文本保留首部预览并支持一键展开', async () => {
    const rawDump: ChatMessage = {
      id: 'm-dump',
      role: 'assistant',
      text: `首句结论：已定位到日志异常。\n\n${'raw log output line '.repeat(450)}`,
      thinking: '',
      tools: [],
      streaming: false,
    } as ChatMessage
    const wrapper = mount(MessageRow, {
      props: { message: rawDump, summary: null, busy: false, pendingPlanId: null },
      global: { plugins: [i18n, ElementPlus] },
      attachTo: document.body,
    })
    await vi.waitFor(() => {
      expect(wrapper.find('.message-prose').exists()).toBe(true)
    })
    expect(wrapper.find('.is-collapsed-preview').exists()).toBe(true)
    expect(wrapper.find('.message-prose').text()).toContain('首句结论')
    await wrapper.find('.long-text-toggle').trigger('click')
    await flushPromises()
    expect(wrapper.find('.is-collapsed-preview').exists()).toBe(false)
  })
})
