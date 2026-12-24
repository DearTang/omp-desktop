import { describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({ hljsCalls: 0 }))

vi.mock('dompurify', () => ({
  default: {
    sanitize: (html: string) => html,
    addHook: () => undefined,
  },
}))

vi.mock('highlight.js/lib/core', () => ({
  default: {
    registerLanguage: () => undefined,
    getLanguage: () => true,
    highlight: () => {
      state.hljsCalls += 1
      return { value: 'ok' }
    },
  },
}))

type HighlightOptions = {
  highlight?: (code: string, language: string) => string
}

class FakeMarkdownIt {
  static utils = { escapeHtml: (value: string) => value }
  options: HighlightOptions
  core = { ruler: { push: () => undefined } }
  block = { ruler: { before: () => undefined } }
  renderer = { rules: {} as Record<string, unknown> }
  normalizeLink = (value: string) => value

  constructor(options: HighlightOptions) {
    this.options = options
  }

  render(): string {
    const highlighted = this.options.highlight?.('code', 'a'.repeat(17_000_000)) ?? ''
    return `<pre><code>${highlighted}</code></pre>`
  }
}

vi.mock('markdown-it', () => ({ default: FakeMarkdownIt }))

import { clearMarkdownCaches, renderMarkdown } from '@/services/omp/markdown'

describe('markdown 缓存内存预算', () => {
  it('单条高亮结果超出预算时不写入缓存，下次仍会重新高亮', async () => {
    clearMarkdownCaches()
    state.hljsCalls = 0
    // 超过 8MiB 正文缓存预算，确保两次 renderMarkdown 都走渲染器与高亮回调。
    const source = 'x'.repeat(5_000_000)

    await renderMarkdown(source)
    await renderMarkdown(source)

    expect(state.hljsCalls).toBe(2)
  })
})
