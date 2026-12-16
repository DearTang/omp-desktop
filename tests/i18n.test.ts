import { afterEach, describe, expect, it, vi } from 'vitest'
import { i18n, getStoredLocale, setLocale } from '@/languages'
import { formatIntlCurrency, formatIntlDate, formatIntlNumber, formatIntlRelativeTime } from '@/utils/intl'
import { formatRelativeTime } from '@/utils/format'

describe('MyUI i18n', () => {
  afterEach(() => {
    setLocale('zh-CN')
    localStorage.clear()
    vi.useRealTimers()
  })

  it('切换语言后同步 i18n locale、html lang 和本地持久化', () => {
    setLocale('en')
    expect(i18n.global.locale.value).toBe('en')
    expect(document.documentElement.lang).toBe('en')
    expect(getStoredLocale()).toBe('en')
    expect(i18n.global.t('common.save')).toBe('Save')

    setLocale('zh-CN')
    expect(i18n.global.t('common.save')).toBe('保存')
  })

  it('Intl 工具随当前语言本地化数字、货币和日期', () => {
    setLocale('en')
    expect(formatIntlNumber(1234567.89)).toMatch(/1,234,567\.89/)
    expect(formatIntlCurrency(12.5)).toMatch(/CN¥|CNY|¥/)
    expect(formatIntlDate('2026-09-11T10:30:00', { year: 'numeric', month: 'long', day: 'numeric' })).toContain('2026')

    setLocale('zh-CN')
    expect(formatIntlNumber(1234567.89)).toContain('1,234,567.89')
  })

  it('相对时间在语言切换后返回对应语句', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-09-11T12:00:00'))
    const oneHourAgo = new Date('2026-09-11T11:00:00')

    setLocale('zh-CN')
    expect(formatRelativeTime(oneHourAgo)).toBe('1 小时前')
    expect(formatIntlRelativeTime(oneHourAgo)).toContain('小时前')

    setLocale('en')
    expect(formatRelativeTime(oneHourAgo)).toBe('1 hours ago')
    expect(formatIntlRelativeTime(oneHourAgo)).toContain('hour ago')
  })

  it('新增子代理模型、表单分页与跨项目协作词条在中英文下均可正常编译渲染', () => {
    const keys = [
      'omp.roleDesigner',
      'omp.subagentModelPolicyLabel',
      'omp.subagentModelPolicyCustom',
      'omp.subagentModelPolicyFollowMain',
      'omp.subagentModelPolicyFixed',
      'omp.subagentModelPolicyHint',
      'omp.subagentModelFixedPlaceholder',
      'omp.subagentModelGroupRoles',
      'omp.subagentModelGroupModels',
      'omp.subagentModelFollowMainOption',
      'omp.subagentModelUseDefault',
      'omp.subagentModelInheritDefault',
      'omp.subagentModelGlobalFollowMain',
      'omp.subagentModelGlobalFixed',
      'omp.subagentModelGlobalFixedUnset',
      'omp.subagentModelUpdated',
      'omp.formPageProgress',
      'omp.formPrevPage',
      'omp.formNextPage',
      'omp.formMissingPageHint',
      'omp.formPageShortcutHint',
      'omp.crossSessionToggle',
      'omp.crossSessionDefaultModeLabel',
      'omp.crossSessionModeInherit',
      'omp.crossSessionHint',
      'omp.crossSessionAwaitingTitle',
      'omp.crossSessionAwaitingDesc',
      'omp.longTextCollapsed',
      'omp.newSessionLeanLabel',
      'omp.newSessionLeanHint',
      'omp.leanBadge',
      'omp.leanBadgeHint',
      'omp.leanThinkingReadonlyHint',
    ]
    for (const locale of ['zh-CN', 'en'] as const) {
      setLocale(locale)
      for (const key of keys) {
        const text = i18n.global.t(key, {
          model: '@slow',
          current: 1,
          total: 3,
          count: 5,
          page: 2,
          title: 'projB',
          n: 4,
        })
        expect(text, `${locale}:${key}`).toBeTruthy()
        expect(text, `${locale}:${key} 不应退回裸键名`).not.toBe(key)
      }
    }
  })
})
