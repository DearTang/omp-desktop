import en from 'element-plus/es/locale/lang/en'
import zhCn from 'element-plus/es/locale/lang/zh-cn'

/** Element Plus locale 与 MyUI 语言码保持一致（默认 en / zh-CN）。 */
export const elementPlusLocales = {
  en,
  'zh-CN': zhCn,
} as const

export type ElementPlusLocaleKey = keyof typeof elementPlusLocales
