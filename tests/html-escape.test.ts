import { describe, expect, it } from 'vitest'
import { escapeHtml } from '@/utils/html'

describe('escapeHtml', () => {
  it('转义会改变 HTML 结构的字符', () => {
    expect(escapeHtml('<script>alert(1)</script>')).toBe(
      '&lt;script&gt;alert(1)&lt;/script&gt;',
    )
    expect(escapeHtml('a" onerror="x')).toBe('a&quot; onerror=&quot;x')
    expect(escapeHtml("it's")).toBe('it&#39;s')
    expect(escapeHtml('a & b')).toBe('a &amp; b')
  })

  it('普通文本原样通过', () => {
    expect(escapeHtml('gpt-4o-mini')).toBe('gpt-4o-mini')
    expect(escapeHtml('F:\\work\\demo')).toBe('F:\\work\\demo')
    expect(escapeHtml('中文项目名')).toBe('中文项目名')
  })

  it('空值不产生 "null"/"undefined" 字面量', () => {
    expect(escapeHtml(null)).toBe('')
    expect(escapeHtml(undefined)).toBe('')
    expect(escapeHtml(0)).toBe('0')
  })

  it('结果再嵌进属性也安全（引号已实体化）', () => {
    const evil = '" onmouseover="steal()'
    expect(escapeHtml(evil)).not.toContain('"')
  })
})
