/**
 * 会话输出语言：取值归一 + 注入文案 + 设置默认值。
 * 语言偏好走 omp 的 `--append-system-prompt` 通道（system prompt 静默注入，
 * 用户消息零污染），文案按目标语言自述、与界面语言无关。
 */
import { describe, expect, it } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'
import {
  OMP_OUTPUT_LANGUAGES,
  askToolAppendPrompt,
  challengeGateAppendPrompt,
  communicationAppendPrompt,
  normalizeOutputLanguage,
  outputLanguageAppendPrompt,
  verificationLoopAppendPrompt,
} from '@/config/ompSettings'
import { useOmpSettingsStore } from '@/stores/modules/omp-settings'

describe('normalizeOutputLanguage（持久化值归一）', () => {
  it('合法值透传，异常值回落默认中文', () => {
    expect(normalizeOutputLanguage('zh')).toBe('zh')
    expect(normalizeOutputLanguage('en')).toBe('en')
    expect(normalizeOutputLanguage('fr')).toBe('zh')
    expect(normalizeOutputLanguage(undefined)).toBe('zh')
    expect(normalizeOutputLanguage(42)).toBe('zh')
  })
})

describe('outputLanguageAppendPrompt（system prompt 注入文案）', () => {
  it('按目标语言自述：中文文案要求用中文，English 文案要求用英文，并保留代码原文', () => {
    const zh = outputLanguageAppendPrompt('zh')
    const en = outputLanguageAppendPrompt('en')
    expect(zh).toContain('中文')
    expect(zh).toContain('代码、命令')
    expect(en).toContain('English')
    expect(en.toLowerCase()).toContain('code, commands')
  })

  it('异常语言值归一后仍有文案（不产生空注入）', () => {
    expect(outputLanguageAppendPrompt(normalizeOutputLanguage('jp'))).toBe(outputLanguageAppendPrompt('zh'))
  })
})

describe('askToolAppendPrompt（提问方式的 system prompt 注入文案）', () => {
  it('点名 ask 工具与「别再在正文列编号问题」的禁令，且中英各自成文', () => {
    const zh = askToolAppendPrompt('zh')
    const en = askToolAppendPrompt('en')
    expect(zh).toContain('ask 工具')
    expect(zh).toContain('不要在回复正文里罗列编号问题')
    // 没有 ask 工具（旧版 omp 回落 rpc）时必须自我失效，否则会诱导调用不存在的工具
    expect(zh).toContain('没有 ask 工具')
    expect(en).toContain('ask tool')
    expect(en).toContain('do not list numbered questions')
    expect(en).toContain('no ask tool')
    // 单行：注入文本经 cmd /C 转发，内嵌换行是 cmd 解析的边缘行为
    expect(zh).not.toContain('\n')
    expect(en).not.toContain('\n')
  })

  it('异常语言值归一后回落中文文案', () => {
    expect(askToolAppendPrompt(normalizeOutputLanguage('jp'))).toBe(askToolAppendPrompt('zh'))
  })

  // 2026-10-23 用户反馈：完全访问下仍弹窗问设计问题。根因是「必须调用 ask」
  // 是无条件硬约束，没有阶段概念。阶段边界必须写进 system prompt（每会话必达），
  // 只挂在档位指令里覆盖不到自动编辑档——它不下发档位指令。
  it('声明提问时机：设计阶段可问、执行阶段不问，且中英各自成文', () => {
    const zh = askToolAppendPrompt('zh')
    const en = askToolAppendPrompt('en')
    expect(zh).toContain('提问时机')
    expect(zh).toContain('设计阶段')
    expect(zh).toContain('执行阶段')
    expect(zh).toContain('不再提问')
    expect(en).toContain('When to ask')
    expect(en).toContain('design phase')
    expect(en).toContain('execution phase')
    expect(en).toContain('do not ask any more')
  })
})

describe('challengeGateAppendPrompt（设计质疑闸门的 system prompt 注入文案）', () => {
  it('点名触发条件与 ask 工具，且中英各自成文', () => {
    const zh = challengeGateAppendPrompt('zh')
    const en = challengeGateAppendPrompt('en')
    expect(zh).toContain('设计质疑闸门')
    expect(zh).toContain('ask 工具')
    // 触发清单逐项在场（docs/12-design-review.md 的七类）
    expect(zh).toContain('用户可见提示')
    expect(zh).toContain('新依赖')
    expect(zh).toContain('AGENTS.md')
    expect(zh).toContain('删除或重命名既有导出符号')
    // 禁止替用户拍板 / 禁拿授权当免问金牌
    expect(zh).toContain('不要替用户拍板')
    expect(zh).toContain('授权已覆盖')
    expect(en).toContain('Design challenge gate')
    expect(en).toContain('ask tool')
    expect(en).toContain('user-visible notice')
    expect(en).toContain('AGENTS.md')
    expect(en).toContain('authorization already granted')
    // 没有 ask 工具（旧版 omp 回落 rpc）时必须自我失效
    expect(zh).toContain('没有 ask 工具')
    expect(en).toContain('no ask tool')
    // 单行：注入文本经 cmd /C 转发，内嵌换行是 cmd 解析的边缘行为
    expect(zh).not.toContain('\n')
    expect(en).not.toContain('\n')
  })

  it('异常语言值归一后回落中文文案', () => {
    expect(challengeGateAppendPrompt(normalizeOutputLanguage('jp'))).toBe(challengeGateAppendPrompt('zh'))
  })

  it('声明提问时机：设计阶段可问、执行阶段不问（与 ask 注入同口径）', () => {
    const zh = challengeGateAppendPrompt('zh')
    const en = challengeGateAppendPrompt('en')
    expect(zh).toContain('提问时机')
    expect(zh).toContain('设计阶段')
    expect(zh).toContain('执行阶段')
    expect(zh).toContain('不再提问')
    expect(en).toContain('When to ask')
    expect(en).toContain('design phase')
    expect(en).toContain('execution phase')
    expect(en).toContain('do not ask any more')
  })
})

describe('verificationLoopAppendPrompt（交付验收闭环的 system prompt 注入文案）', () => {
  it('要求渲染后亲眼确认、看不了图时改用程序化探针并如实说明，且中英各自成文', () => {
    const zh = verificationLoopAppendPrompt('zh')
    const en = verificationLoopAppendPrompt('en')
    // 视觉产物必须渲染后确认，不许只凭几何推算宣告完成
    expect(zh).toContain('渲染')
    expect(zh).toContain('亲眼确认')
    expect(zh).toContain('几何推算')
    expect(en).toContain('render')
    expect(en).toContain('confirm with your own eyes')
    expect(en).toContain('geometry')
    // 无视觉能力时的退路：程序化探针 + 如实说明未做视觉确认
    expect(zh).toContain('程序化探针')
    expect(zh).toContain('未做视觉确认')
    expect(en).toContain('programmatic probes')
    expect(en).toContain('visual confirmation was not performed')
    // 反测量循环：同一指标 3 次无变化即停
    expect(zh).toContain('连续 3 次读数无变化')
    expect(en).toContain('three times in a row')
    // 单行：注入文本经 cmd /C 转发，内嵌换行是 cmd 解析的边缘行为
    expect(zh).not.toContain('\n')
    expect(en).not.toContain('\n')
  })

  it('异常语言值归一后回落中文文案', () => {
    expect(verificationLoopAppendPrompt(normalizeOutputLanguage('jp'))).toBe(verificationLoopAppendPrompt('zh'))
  })
})

describe('communicationAppendPrompt（最终回复表达约定的 system prompt 注入文案）', () => {
  it('首句给结论、禁箭头链、结论必须落在最后一条文本消息，且中英各自成文', () => {
    const zh = communicationAppendPrompt('zh')
    const en = communicationAppendPrompt('en')
    expect(zh).toContain('第一句直接给出结论')
    expect(zh).toContain('箭头链')
    expect(zh).toContain('最后一条文本消息')
    expect(en).toContain('open your final message with the outcome')
    expect(en).toContain('arrow chains')
    expect(en).toContain('final text message')
    // 单行：注入文本经 cmd /C 转发，内嵌换行是 cmd 解析的边缘行为
    expect(zh).not.toContain('\n')
    expect(en).not.toContain('\n')
  })

  it('异常语言值归一后回落中文文案', () => {
    expect(communicationAppendPrompt(normalizeOutputLanguage('jp'))).toBe(communicationAppendPrompt('zh'))
  })
})

describe('设置项默认值', () => {
  it('outputLanguage 默认中文，取值表覆盖 zh/en', () => {
    setActivePinia(createPinia())
    const settings = useOmpSettingsStore()
    expect(settings.outputLanguage).toBe('zh')
    expect(OMP_OUTPUT_LANGUAGES).toEqual(['zh', 'en'])
  })
})
