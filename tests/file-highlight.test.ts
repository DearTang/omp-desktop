/**
 * 文件预览高亮的拆行契约（`file-highlight.ts`）。
 *
 * 整块高亮后按行拆开：输出必须与输入等长，否则行号槽与行内容错位；
 * 拆出的每行标签自平衡，且跨行 token（块注释 / 模板字符串）的着色延续到下一行。
 */
import { beforeAll, describe, expect, it } from 'vitest'
import {
  EDIT_BLOCK_MAX_LINES,
  ensureFileHighlight,
  highlightDraft,
  highlightLanguageOf,
  highlightLines,
} from '@/services/omp/file-highlight'

const DOC = [
  '/**',
  ' * 说明',
  ' */',
  'export function alpha() {',
  '  const s = `多行',
  '模板`',
  '  return 1 // 尾注',
  '}',
].join('\n')

beforeAll(async () => {
  expect(await ensureFileHighlight()).toBe(true)
})

describe('文件高亮拆行', () => {
  it('整块高亮后按行拆开，输出与输入等长（含空行与尾换行）', () => {
    const lines = [...DOC.split('\n'), '', '']
    expect(highlightLines(lines, 'typescript')).toHaveLength(lines.length)
    expect(highlightLines([], 'typescript')).toEqual([])
  })

  it('跨行注释与模板字符串连续着色', () => {
    const out = highlightLines(DOC.split('\n'), 'typescript')
    expect(out[0]).toContain('hljs-comment')
    expect(out[1]).toContain('hljs-comment')
    expect(out[2]).toContain('hljs-comment')
    expect(out[4]).toContain('hljs-string')
    expect(out[5]).toContain('hljs-string')
    expect(out[6]).toContain('hljs-keyword')
    expect(out[6]).toContain('hljs-comment')
    expect(out[3]).toContain('hljs-title')
  })

  it('拆出的每一行标签自平衡：行尾闭合、下一行重开', () => {
    const out = highlightLines(DOC.split('\n'), 'typescript')
    for (const html of out) {
      expect(html.match(/<span/g)?.length ?? 0).toBe(html.match(/<\/span>/g)?.length ?? 0)
    }
    // 续接行以同样的 class 重开，颜色才连得起来
    expect(out[1]).toMatch(/^<span class="hljs-comment">/)
    expect(out[1].endsWith('</span>')).toBe(true)
  })

  it('没闭合的块注释一直延伸到文末', () => {
    const out = highlightLines(['/* 开始', '还在注释里', 'const a = 1'], 'typescript')
    expect(out[1]).toContain('hljs-comment')
    expect(out[2]).toContain('hljs-comment')
  })

  it('语言未登记时回落转义纯文本', () => {
    expect(highlightLines(['<a & b>', ''], highlightLanguageOf('x.unknown'))).toEqual(['&lt;a &amp; b&gt;', ''])
  })

  it('扩展名映射到已登记的语言', () => {
    expect(highlightLanguageOf('a.ts')).toBe('typescript')
    expect(highlightLanguageOf('a.vue')).toBe('xml')
    expect(highlightLanguageOf('a.txt')).toBe('')
  })

  it('文件查看新增的语言包已注册并着色', () => {
    expect(highlightLines(['fn main() {', '  // hi', '}'], 'rust')[0]).toContain('hljs-keyword')
    expect(highlightLines(['[package]', 'name = "x"'], 'ini')[1]).toContain('hljs-string')
    expect(highlightLines(['.a {', '  color: red;', '}'], 'css')[1]).toContain('hljs-')
    expect(highlightLines(['FROM node:20'], 'dockerfile')[0]).toContain('hljs-keyword')
  })

  it('大草稿走逐行高亮：仍与草稿等长且照样着色', () => {
    const big = Array.from({ length: EDIT_BLOCK_MAX_LINES + 1 }, (_, index) => `const a${index} = ${index}`)
    const out = highlightDraft(big, 'typescript')
    expect(out).toHaveLength(big.length)
    expect(out[0]).toContain('hljs-keyword')
    expect(out.at(-1)).toContain('hljs-keyword')
  })
})
