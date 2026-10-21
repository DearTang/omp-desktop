import { describe, expect, it } from 'vitest'
import { splitSections, verifyUnconfirmed } from '@/services/omp/context-optimizer'

/**
 * 段落级一致性是「整份重生成」的唯一防线：模型顺手改掉未确认段落
 * 就是静默改用户提示词，必须被逐字校验挡住。
 */
describe('上下文优化的段落级校验', () => {
  it('按空行切块，标题与其正文属于同一块', () => {
    const content = '# Title\n\n## Build\n- bun install\n- bun test\n\n## Style\n- 2 spaces\n'
    expect(splitSections(content)).toEqual([
      '# Title',
      '## Build\n- bun install\n- bun test',
      '## Style\n- 2 spaces',
    ])
  })

  it('CRLF 与多余空行不影响切块结果', () => {
    const content = '# A\r\n\r\n\r\nbody\r\n'
    expect(splitSections(content)).toEqual(['# A', 'body'])
  })

  it('未确认段落被模型改动时校验失败', () => {
    const sections = ['## A', '## B']
    const accepted = [{ index: 0, suggestion: '## A changed' }]
    // B 被改了 → 必须报错
    expect(verifyUnconfirmed(sections, accepted, '## A changed\n\n## B changed')).toContain('第 2 段')
    // 只改确认过的段落 → 放行
    expect(verifyUnconfirmed(sections, accepted, '## A changed\n\n## B')).toBeNull()
  })

  it('未确认段落被判为「改动」时不会误报确认过的段落', () => {
    // 全部确认：任何正文都放行（模型可以自由重组）
    const sections = ['## A', '## B']
    const accepted = [
      { index: 0, suggestion: 'x' },
      { index: 1, suggestion: 'y' },
    ]
    expect(verifyUnconfirmed(sections, accepted, '完全不同的正文')).toBeNull()
  })

  it('段落丢失也算未确认内容被改动', () => {
    const sections = ['## A', '## B']
    expect(verifyUnconfirmed(sections, [], '## A')).toContain('第 2 段')
  })

  it('超过 40 段的文件不被截断：切块保留全部段落', () => {
    // 修复前：splitSections 里 slice(0, MAX_SECTIONS) 让 41+ 段在
    // rewriteContext 的本地拼接与校验中双双消失，写盘即丢内容
    const sections = Array.from({ length: 60 }, (_, index) => `- 规则 ${index + 1}`)
    const content = `${sections.join('\n\n')}\n`
    expect(splitSections(content)).toHaveLength(60)
    expect(splitSections(content).at(-1)).toBe('- 规则 60')
  })
})
