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
  resolveSubagentModelOverrides,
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
    expect(zh).toContain('思考过程')
    expect(en).toContain('English')
    expect(en.toLowerCase()).toContain('code, commands')
    expect(en.toLowerCase()).toContain('thinking')
  })

  // 2026-11-05 用户反馈「AI 回复语言偶尔还是不是设置的那一种」。
  // 扫真实会话 JSONL 定位到主因：一个回合 65 个正文块里有 63 个是英文旁白
  // （`Now update …` / `Let me check …`），只有末次总结是中文——旧文案只点名
  // 「回复/说明/思考」，模型把工具调用前后的过渡句当成不受约束的内部草稿。
  it('点名工具调用前后的进度旁白与「不要用英文打草稿」，并显式声明上下文语言不构成理由', () => {
    const zh = outputLanguageAppendPrompt('zh')
    const en = outputLanguageAppendPrompt('en')
    expect(zh).toContain('进度旁白')
    expect(zh).toContain('不要用英文打草稿')
    expect(zh).toContain('不构成改用英文的理由')
    expect(en).toContain('progress notes')
    expect(en).toContain('never draft them in another language first')
    expect(en).toContain('do not justify switching')
  })

  it('带发送前自检指令：把语言正确变成一次显式动作，而不是隐性期望', () => {
    const zh = outputLanguageAppendPrompt('zh')
    const en = outputLanguageAppendPrompt('en')
    expect(zh).toContain('自检')
    expect(zh).toContain('先改写成中文再发出')
    expect(en).toContain('re-read it')
    expect(en).toContain('rewrite any non-English sentence')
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
  // 是无条件硬约束，没有阶段概念；阶段限定只作句尾补充时压不住主句。
  // 修复把「只在设计阶段调用、执行阶段禁止」提为文案主句（见 ompSettings.ts），
  // 阶段边界必须写进 system prompt（每会话必达），只挂在档位指令里覆盖不到
  // 自动编辑档——它不下发档位指令。
  it('把提问权限定在设计阶段，执行阶段明令禁止调用 ask，且中英各自成文', () => {
    const zh = askToolAppendPrompt('zh')
    const en = askToolAppendPrompt('en')
    expect(zh).toContain('只在设计阶段')
    expect(zh).toContain('禁止调用 ask')
    expect(en).toContain('only during the design phase')
    expect(en).toContain('do not call the ask tool')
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

  it('把提问权限定在设计阶段，执行阶段明令禁止调用 ask（与 ask 注入同口径）', () => {
    const zh = challengeGateAppendPrompt('zh')
    const en = challengeGateAppendPrompt('en')
    expect(zh).toContain('只在设计阶段')
    expect(zh).toContain('禁止调用 ask')
    expect(en).toContain('only during the design phase')
    expect(en).toContain('do not call the ask tool')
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

  it('ask 提示词覆写 grilling 等技能走 ask 表单，视觉与表达提示词包含 SVG 和截图引导', () => {
    expect(askToolAppendPrompt('zh')).toContain('grilling')
    expect(askToolAppendPrompt('en')).toContain('grilling')
    expect(communicationAppendPrompt('zh')).toContain('```svg')
    expect(communicationAppendPrompt('en')).toContain('```svg')
    expect(verificationLoopAppendPrompt('zh')).toContain('Markdown 图片')
    expect(verificationLoopAppendPrompt('en')).toContain('Markdown image')
  })

  it('子代理模型策略按全局优先解析（follow-main / fixed / custom）', () => {
    expect(resolveSubagentModelOverrides('follow-main', 'other/m', ['scout'], 'zhipu/glm-5.4')).toEqual({
      '*': 'zhipu/glm-5.4',
    })
    expect(resolveSubagentModelOverrides('fixed', '@slow', ['scout'], 'zhipu/glm-5.4')).toEqual({
      '*': '@slow',
    })
    expect(resolveSubagentModelOverrides('custom', '@slow', ['scout', 'reviewer'], 'zhipu/glm-5.4')).toEqual({
      scout: 'zhipu/glm-5.4',
      reviewer: 'zhipu/glm-5.4',
    })
    expect(resolveSubagentModelOverrides('custom', '', [], 'zhipu/glm-5.4')).toEqual({})
  })
})
