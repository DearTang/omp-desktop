/**
 * 会话输出语言：取值归一 + 注入文案 + 设置默认值。
 * 语言偏好走 omp 的 `--append-system-prompt` 通道（system prompt 静默注入，
 * 用户消息零污染），文案按目标语言自述、与界面语言无关。
 */
import { describe, expect, it } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'
import {
  OMP_OUTPUT_LANGUAGES,
  normalizeOutputLanguage,
  outputLanguageAppendPrompt,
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

describe('设置项默认值', () => {
  it('outputLanguage 默认中文，取值表覆盖 zh/en', () => {
    setActivePinia(createPinia())
    const settings = useOmpSettingsStore()
    expect(settings.outputLanguage).toBe('zh')
    expect(OMP_OUTPUT_LANGUAGES).toEqual(['zh', 'en'])
  })
})
