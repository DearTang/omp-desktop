import { describe, expect, it, vi } from 'vitest'
import { renderMarkdown } from '@/services/omp/markdown'

/**
 * happy-dom 下 DOMPurify 会把顶层容器元素（div / details）整个拆掉只留子节点——测试环境
 * 的行为，真实 WebView2 里不会。块的断言都依赖容器结构，所以这里把净化换成透传；
 * 原始 HTML 的转义由 markdown-it 的 `html: false` 完成，与净化无关，照常可断言。
 */
vi.mock('dompurify', () => ({
  default: {
    sanitize: (html: string) => html,
    addHook: () => undefined,
  },
}))

/** 拼回整条 HTML（代码段按切段前的样子还原），去掉换行便于做连续子串断言 */
async function render(text: string): Promise<string> {
  const segments = await renderMarkdown(text)
  return segments
    .map((segment) => segment.kind === 'html' ? segment.html : `<pre><code class="language-${segment.language}">${segment.highlighted}</code></pre>`)
    .join('')
    .replace(/\n/g, '')
}

describe('::: 指令块渲染（语法对齐 omp）', () => {
  it('提示块：名称进修饰类，标题走行内渲染，块内 Markdown 照常', async () => {
    const html = await render(':::warning 注意 **风险**\n第一段\n\n- 项一\n- 项二\n:::')
    expect(html).toContain('<div class="md-block md-block--warning">')
    expect(html).toContain('<div class="md-block__title">注意 <strong>风险</strong></div>')
    expect(html).toContain('<p>第一段</p>')
    expect(html).toContain('<li>项二</li>')
  })

  it('details 块默认折叠；没写标题时默认展开（没有可点的摘要）', async () => {
    const folded = await render(':::details 完整日志\n```text\nline\n```\n:::')
    expect(folded).toContain('<details class="md-block md-block--details"><summary>完整日志</summary><pre>')
    const untitled = await render(':::details\n正文\n:::')
    expect(untitled).toContain('<details class="md-block md-block--details" open>')
  })

  it('外层多一个冒号即可嵌套，内层的收尾行不会提前关掉外层', async () => {
    const html = await render('::::tabs\n:::tab 方案 A\nA 的内容\n:::\n:::tab 方案 B\nB 的内容\n:::\n::::')
    expect(html.match(/md-block--tab"/g)?.length).toBe(2)
    expect(html).toContain('A 的内容')
    expect(html).toContain('B 的内容')
    expect(html).not.toContain('::::')
  })

  it('块内的围栏代码块里出现 ::: 行不会被当成收尾', async () => {
    const html = await render(':::note 示例\n```text\n:::\n```\n:::')
    expect(html).toContain('<div class="md-block md-block--note">')
    expect(html).toContain('<pre><code class="language-text">:::')
  })

  it('未闭合的块按普通段落显示原文（流式输出中途的形态）', async () => {
    const html = await render(':::note 还没写完\n正文')
    expect(html).not.toContain('md-block')
    expect(html).toContain(':::note')
  })

  it('普通正文里的冒号（时间、URL）不会被误判成块', async () => {
    const html = await render('现在是 12::30，详见 https://a.b/c')
    expect(html).not.toContain('md-block')
  })

  it('正文行后紧跟 ::: 块（无空行）也能中断段落成块', async () => {
    const html = await render('前面一句\n:::note 补充\n正文内容\n:::')
    expect(html).toContain('<p>前面一句</p>')
    expect(html).toContain('<div class="md-block md-block--note">')
    expect(html).toContain('<div class="md-block__title">补充</div>')
  })

  it('标题里的原始 HTML 被转义，不会作为标签输出', async () => {
    const html = await render(':::note <img src=x onerror=alert(1)>\n正文\n:::')
    expect(html).not.toContain('<img src=x')
    expect(html).toContain('&lt;img src=x')
  })

  it('diff 围栏按行高亮增删', async () => {
    const html = await render('```diff src/a.ts\n--- a\n+++ b\n-old\n+new\n```')
    expect(html).toContain('language-diff')
    expect(html).toContain('hljs-deletion')
    expect(html).toContain('hljs-addition')
  })
})
