import { describe, expect, it } from 'vitest'

import { stripSkillExpansion } from '@/config/ompPrompts'

/**
 * 误粘进用户消息的技能展开正文。
 *
 * 回归原因：旧版桌面端把 omp 的技能展开渲染成一行「引擎提示：<整段技能正文>」，
 * 用户复制那一行粘回输入框，它就以用户消息的身份永久落进会话文件——之后每次读
 * 这个会话（历史问题、提问历史、别的工具读文件）都会看到几千字的技能正文。
 */
describe('误粘的技能展开正文剥离', () => {
  const expansion = '[IMPORTANT: User invoked the "retro" skill; follow its instructions. Full skill below.]\n\nThe user has asked for a **retrospective**.\n\n--- Skill body here ---\nUser: '

  it('剥掉展开正文，保留 User: 后的真实提问', () => {
    const text = `我刚刚提了个问题，引擎提示：${expansion}看下刚刚的方案有没有什么问题`
    const out = stripSkillExpansion(text)
    expect(out).toBe('我刚刚提了个问题，看下刚刚的方案有没有什么问题')
    expect(out).not.toContain('IMPORTANT')
    expect(out).not.toContain('引擎提示')
  })

  it('展开与提问在同一行（旧版把正文压成一行）也能剥', () => {
    const text = `引擎提示：[IMPORTANT: User invoked the "grill-with-docs" skill; follow its instructions. Full skill below.] Call the Skill tool twice. User: 需求梳理 1. 重试接口管理\n\n我刚刚输入问题，问题以 /skill开头`
    const out = stripSkillExpansion(text)
    expect(out).toContain('需求梳理 1. 重试接口管理')
    expect(out).toContain('我刚刚输入问题')
    expect(out).not.toContain('IMPORTANT')
    expect(out).not.toContain('引擎提示')
  })

  it('剥掉模式指令后仍能接着剥（两条指令叠加的形态）', () => {
    const text = `【完全访问】以下为对话模式设定。\n\n【智能计划】以下对话设定。\n\n引擎提示：${expansion}真实提问`
    const out = stripSkillExpansion(text)
    expect(out).toContain('真实提问')
    expect(out).not.toContain('IMPORTANT')
  })

  it('没有展开标记的正文原样返回（不误删用户正文）', () => {
    const text = '我刚才引用了 [IMPORTANT: User invoked the "x" skill 这段话，但没有 User: 标记'
    expect(stripSkillExpansion(text)).toBe(text)
  })

  it('只有展开、没有提问时不剥（避免空气泡）', () => {
    const text = `引擎提示：${expansion}需求梳理`
    // 剥掉后剩「需求梳理」（User: 之后），仍非空 → 剥
    expect(stripSkillExpansion(text)).toBe('需求梳理')
    // 纯展开、User: 之后没有任何内容 → 回退原样
    const only = '[IMPORTANT: User invoked the "x" skill; follow its instructions.] body\nUser: '
    expect(stripSkillExpansion(only)).toBe(only)
  })
})
