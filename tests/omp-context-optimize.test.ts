import { describe, expect, it } from 'vitest'
import {
  bodyIndexToOriginal,
  isImportLine,
  splitImportLine,
  splitSections,
  verifyUnconfirmed,
} from '@/services/omp/context-optimizer'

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

/**
 * `@AGENTS.evolved.md` 挂接行必须从模型视野里消失。
 *
 * 它不携带任何可优化信息，而提示词偏偏要求「去掉空话与重复」——
 * 模型删掉它、改一个字或并进段落，AGENTS.evolved.md 里全部自进化规则
 * 就对新会话静默失效，而用户看到的是「优化成功」。
 */
describe('优化流程豁免自进化挂接行', () => {
  const content = '# 全局规则\n\n## Windows 工具约定\n- 用 glob 列目录\n\n@AGENTS.evolved.md\n'

  it('识别挂接行：整行 trim 后精确相等（兼容同目录与项目根目录相对路径）', () => {
    expect(isImportLine('@AGENTS.evolved.md')).toBe(true)
    expect(isImportLine('  @AGENTS.evolved.md  ')).toBe(true)
    expect(isImportLine('@.omp/AGENTS.evolved.md')).toBe(true)
    expect(isImportLine('  @.omp/AGENTS.evolved.md  ')).toBe(true)
    expect(isImportLine('@AGENTS-evolved.md')).toBe(false)
    expect(isImportLine('指令见 @AGENTS.evolved.md')).toBe(false)
    expect(isImportLine('- @AGENTS.evolved.md')).toBe(false)
  })

  it('从段落列表摘出挂接行，其余段落顺序不变', () => {
    const sections = splitSections(content)
    expect(splitImportLine(sections)).toEqual({
      body: ['# 全局规则', '## Windows 工具约定\n- 用 glob 列目录'],
      importLine: '@AGENTS.evolved.md',
    })
    // 项目根目录 AGENTS.md 挂接 .omp/AGENTS.evolved.md 时同样原样摘出
    const rootSections = splitSections('# 项目说明\n\n@.omp/AGENTS.evolved.md\n')
    expect(splitImportLine(rootSections)).toEqual({
      body: ['# 项目说明'],
      importLine: '@.omp/AGENTS.evolved.md',
    })
    // 没有挂接行时原样返回，不造一行
    expect(splitImportLine(['# A', '- b'])).toEqual({ body: ['# A', '- b'], importLine: '' })
  })

  it('body 序号能映射回原文序号（模型只看到 body）', () => {
    const sections = splitSections(content)
    // body[0]=# 全局规则 -> 原文 0；body[1]=Windows 节 -> 原文 1；挂接行不在映射内
    expect(bodyIndexToOriginal(sections).get(0)).toBe(0)
    expect(bodyIndexToOriginal(sections).get(1)).toBe(1)
    expect(bodyIndexToOriginal(sections).size).toBe(2)
  })
})
