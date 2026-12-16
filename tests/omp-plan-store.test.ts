/**
 * 计划持久化：从消息流取计划正文、落盘去重、恢复时注入判定。
 *
 * 为什么需要这一层：计划在桌面端是普通助手消息，判定读消息流内容；omp 的上下文
 * 压缩会改写消息流，长会话压缩后计划正文消失。落盘副本是唯一凭据，但不能盲目
 * 注入——消息流里还完整时必须跳过，否则模型看到两份计划。
 */
import { describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { i18n } from '@/languages'
import { saveSessionPlan } from '@/api/omp/commands'
import { latestPlanText, persistPlan, planResumeNote } from '@/services/omp/plan-store'
import type { ChatMessage } from '@/services/omp/transcript'

vi.mock('@/api/omp/commands', () => ({
  loadSessionPlan: vi.fn(async () => ''),
  saveSessionPlan: vi.fn(async () => undefined),
}))

function message(role: ChatMessage['role'], text: string, id = `m-${role}-${text.length}`): ChatMessage {
  return {
    id,
    role,
    text,
    thinking: '',
    tools: [],
    streaming: false,
  }
}

describe('latestPlanText（从消息流取计划正文）', () => {
  it('取最后一个计划标题起的整段正文', () => {
    const messages = [
      message('user', '帮我实现登录'),
      message('assistant', '分析如下……\n\n## 实施计划\n1. 加表\n2. 加接口'),
      message('user', '按计划执行'),
      message('assistant', '已完成'),
    ]
    expect(latestPlanText(messages)).toBe('## 实施计划\n1. 加表\n2. 加接口')
  })

  it('同一会话多份计划时取最新那份', () => {
    const messages = [
      message('assistant', '## 实施计划\n旧方案'),
      message('user', '改一下'),
      message('assistant', '## 实施计划\n新方案'),
    ]
    expect(latestPlanText(messages)).toBe('## 实施计划\n新方案')
  })

  it('英文标题同样识别（与 isPlanMessage 同一组标题）', () => {
    expect(latestPlanText([message('assistant', '## Implementation Plan\n1. do it')])).toBe(
      '## Implementation Plan\n1. do it',
    )
  })

  it('重试续写跨多条助手消息时合并整轮正文（不丢续写部分）', () => {
    const messages = [
      message('user', '出个计划'),
      message('assistant', '分析……\n\n## 实施计划\n1. 加表', 'm-fail'),
      message('assistant', '2. 加接口\n3. 加页面', 'm-ok'),
    ]
    expect(latestPlanText(messages)).toBe('## 实施计划\n1. 加表\n2. 加接口\n3. 加页面')
  })

  it('没有计划、或只有用户消息里提到标题时返回空串', () => {
    expect(latestPlanText([])).toBe('')
    expect(latestPlanText([message('user', '## 实施计划 是什么意思？')])).toBe('')
    expect(latestPlanText([message('assistant', '普通回复，没有计划')])).toBe('')
  })
})

describe('persistPlan（落盘去重）', () => {
  it('正文变化时写一次，重复调用不再写', async () => {
    setActivePinia(createPinia())
    const saved = { text: '' }
    const messages = [message('assistant', '## 实施计划\n1. 加表')]

    await persistPlan('sess-1', messages, saved)
    await persistPlan('sess-1', messages, saved)

    expect(vi.mocked(saveSessionPlan)).toHaveBeenCalledTimes(1)
    expect(vi.mocked(saveSessionPlan)).toHaveBeenCalledWith('sess-1', '## 实施计划\n1. 加表')
  })

  it('没有计划 / 会话还没有 id 时不写', async () => {
    vi.mocked(saveSessionPlan).mockClear()
    const saved = { text: '' }

    await persistPlan('sess-2', [message('assistant', '没有计划')], saved)
    await persistPlan('', [message('assistant', '## 实施计划\nX')], saved)

    expect(vi.mocked(saveSessionPlan)).not.toHaveBeenCalled()
  })

  it('写失败时清掉去重标记，下次还会重试', async () => {
    vi.mocked(saveSessionPlan).mockClear()
    vi.mocked(saveSessionPlan).mockRejectedValueOnce(new Error('disk full'))
    const saved = { text: '' }
    const messages = [message('assistant', '## 实施计划\n1. 加表')]

    await persistPlan('sess-3', messages, saved)
    expect(saved.text).toBe('')

    await persistPlan('sess-3', messages, saved)
    expect(vi.mocked(saveSessionPlan)).toHaveBeenCalledTimes(2)
  })
})

describe('planResumeNote（恢复时是否注入）', () => {
  const stored = '## 实施计划\n1. 加表\n2. 加接口'

  it('消息流里已没有这份计划时注入，并带「不相干就忽略」的边界', () => {
    const note = planResumeNote(stored, [message('user', '继续')])
    expect(note).toContain('历史计划')
    expect(note).toContain('忽略')
    expect(note).toContain('1. 加表')
  })

  it('消息流里计划仍完整时不注入（否则模型看到两份）', () => {
    const messages = [message('assistant', stored)]
    expect(planResumeNote(stored, messages)).toBe('')
  })

  it('没有落盘计划时返回空串（绝大多数会话）', () => {
    expect(planResumeNote('', [message('user', '你好')])).toBe('')
    expect(planResumeNote('   ', [])).toBe('')
  })

  it('中文界面走中文词条，英文界面走英文词条', () => {
    i18n.global.locale.value = 'en'
    expect(planResumeNote(stored, [])).toContain('[Stored plan]')
    i18n.global.locale.value = 'zh-CN'
    expect(planResumeNote(stored, [])).toContain('【历史计划】')
  })
})
