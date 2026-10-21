import { i18n } from '@/languages'
import type { LocaleCode } from '@/languages'

function localeCode(locale?: LocaleCode): LocaleCode {
  return locale ?? (i18n.global.locale.value as LocaleCode)
}

/** 按当前 MyUI 语言格式化数字。 */
export function formatIntlNumber(value: number | null | undefined, options: Intl.NumberFormatOptions = {}, locale?: LocaleCode): string {
  if (value == null || Number.isNaN(value)) return '-'
  return new Intl.NumberFormat(localeCode(locale), options).format(value)
}

/** 按当前 MyUI 语言格式化货币。 */
export function formatIntlCurrency(value: number | null | undefined, currency = 'CNY', locale?: LocaleCode): string {
  return formatIntlNumber(value, { style: 'currency', currency }, locale)
}

/** 按当前 MyUI 语言格式化日期。 */
export function formatIntlDate(input: Date | string | number | null | undefined, options: Intl.DateTimeFormatOptions = {}, locale?: LocaleCode): string {
  if (input == null || input === '') return ''
  const date = new Date(input)
  if (Number.isNaN(date.getTime())) return ''
  return new Intl.DateTimeFormat(localeCode(locale), options).format(date)
}

/** 按当前语言展示相对时间；超过 30 天时退回本地化日期。 */
export function formatIntlRelativeTime(input: Date | string | number | null | undefined, locale?: LocaleCode): string {
  if (input == null || input === '') return '-'
  const date = new Date(input)
  if (Number.isNaN(date.getTime())) return ''

  const targetLocale = localeCode(locale)
  const diffMs = Date.now() - date.getTime()
  const future = diffMs < 0
  const abs = Math.abs(diffMs)
  const units: Array<[Intl.RelativeTimeFormatUnit, number]> = [
    ['day', 86_400_000],
    ['hour', 3_600_000],
    ['minute', 60_000],
  ]

  if (abs < 60_000) return i18n.global.t('date.just')
  for (const [unit, size] of units) {
    if (abs >= size) {
      const amount = future ? Math.ceil(abs / size) : Math.floor(abs / size)
      if (unit === 'day' && amount >= 30) return formatIntlDate(date, { dateStyle: 'medium' }, targetLocale)
      return new Intl.RelativeTimeFormat(targetLocale, { numeric: 'auto' }).format(future ? amount : -amount, unit)
    }
  }
  return i18n.global.t('date.just')
}
