import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import {
  LOCALE_LABELS,
  SUPPORTED_LOCALES,
  elementPlusLocales,
  setLocale,
  type LocaleCode,
} from '@/languages'

/** 统一语言入口：MyUI 词条、Element Plus locale、Intl 格式化保持同步。 */
export function useLocale() {
  const { t, n, d, locale } = useI18n()
  const localeCode = computed(() => locale.value as LocaleCode)
  const elementPlusLocale = computed(() => elementPlusLocales[localeCode.value])

  function changeLocale(code: LocaleCode) {
    setLocale(code)
  }

  return {
    t,
    n,
    d,
    locale: localeCode,
    elementPlusLocale,
    supportedLocales: SUPPORTED_LOCALES,
    localeLabels: LOCALE_LABELS,
    changeLocale,
  }
}
