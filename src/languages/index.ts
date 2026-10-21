import { createI18n } from 'vue-i18n'
import en from './modules/en'
import zh from './modules/zh'
import { DEFAULT_LOCALE, SUPPORTED_LOCALES, type LocaleCode } from './settings'

export { SUPPORTED_LOCALES, LOCALE_LABELS, type LocaleCode } from './settings'
export { elementPlusLocales, type ElementPlusLocaleKey } from './element-plus'

const STORAGE_KEY = 'myui-locale'

function readStoredLocale(): LocaleCode {
  if (typeof window === 'undefined') return DEFAULT_LOCALE
  try {
    const value = window.localStorage.getItem(STORAGE_KEY) as LocaleCode | null
    if (value && (SUPPORTED_LOCALES as readonly string[]).includes(value)) return value
  } catch {
    // 隐私模式等异常时直接回退默认。
  }
  return DEFAULT_LOCALE
}

/**
 * 词条 schema 用递归字符串记录收窄：zh/en 两个巨型字面量模块（1400+ 键）直接交给
 * createI18n 推断会超出 TS 的类型构造上限（重载解析失败、locale.value 连带塌缩），
 * 收窄 + 显式泛型（Messages / Locales / legacy=false）后 t() 接受任意字符串键，
 * 模块本身的字面量类型不受影响。
 */
type DeepMessageRecord = { [key: string]: string | DeepMessageRecord }
const messages: Record<LocaleCode, DeepMessageRecord> = { en, 'zh-CN': zh }

export const i18n = createI18n<DeepMessageRecord, LocaleCode, false>({
  legacy: false,
  globalInjection: true,
  locale: readStoredLocale(),
  fallbackLocale: DEFAULT_LOCALE,
  messages,
})

/**
 * 切换语言：同步持久化、document 标记、<html> 语言属性。
 * 业务侧可监听 `myui:locale-change` 处理数据重新加载。
 */
export function setLocale(code: LocaleCode) {
  if (!(SUPPORTED_LOCALES as readonly string[]).includes(code)) return
  i18n.global.locale.value = code
  if (typeof document !== 'undefined') {
    document.documentElement.lang = code
  }
  try {
    window.localStorage.setItem(STORAGE_KEY, code)
  } catch {
    // 忽略写入异常。
  }
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('myui:locale-change', { detail: code }))
  }
}

export function getStoredLocale(): LocaleCode {
  return readStoredLocale()
}

export default i18n
