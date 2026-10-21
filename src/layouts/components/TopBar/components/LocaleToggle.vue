<script setup lang="ts">
import { computed } from 'vue'
import { MyDropdown } from '@/components/MyUI'
import type { MyDropdownItem } from '@/components/MyUI'
import { useLocale } from '@/composables/useLocale'
import type { LocaleCode } from '@/languages'

const { locale, localeLabels, supportedLocales, changeLocale, t } = useLocale()

const menuItems = computed<MyDropdownItem[]>(() =>
  supportedLocales.map((code) => ({
    command: code,
    label: localeLabels[code].native,
    disabled: locale.value === code,
  })),
)

function onCommand(item: MyDropdownItem) {
  changeLocale(item.command as LocaleCode)
}
</script>

<template>
  <MyDropdown :items="menuItems" @command="onCommand">
    <button class="locale-btn" type="button" :aria-label="t('nav.language')">
      <span aria-hidden="true">{{ locale === 'zh-CN' ? '中' : 'EN' }}</span>
    </button>
  </MyDropdown>
</template>

<style scoped lang="scss">
.locale-btn {
  display: inline-flex;
  width: 36px;
  height: 36px;
  align-items: center;
  justify-content: center;
  padding: 0;
  border: 0;
  border-radius: $radius-md;
  background: transparent;
  color: var(--text-secondary);
  font: 600 $fs-xs var(--font-sans);
  cursor: pointer;

  &:hover { background: var(--bg-elevated); color: var(--text-primary); }
  &:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
}
</style>
