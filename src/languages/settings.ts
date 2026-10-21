export type LocaleCode = 'zh-CN' | 'en'

export const SUPPORTED_LOCALES: LocaleCode[] = ['zh-CN', 'en']

export const DEFAULT_LOCALE: LocaleCode = 'zh-CN'

/** 语言显示名：用于设置抽屉切换器和菜单可见标签。 */
export const LOCALE_LABELS: Record<LocaleCode, { native: string; english: string }> = {
  'zh-CN': { native: '简体中文', english: 'Simplified Chinese' },
  en: { native: 'English', english: 'English' },
}
