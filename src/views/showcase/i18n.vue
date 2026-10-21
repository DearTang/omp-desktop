<script setup lang="ts">
import { computed, ref } from 'vue'
import ShowcasePage from '@/showcase/components/ShowcasePage.vue'
import DemoBlock from '@/showcase/components/DemoBlock.vue'
import { useLocale } from '@/composables/useLocale'
import type { LocaleCode } from '@/languages'
import { formatIntlCurrency, formatIntlDate, formatIntlNumber, formatIntlRelativeTime } from '@/utils/intl'

const { t, locale, supportedLocales, localeLabels, changeLocale } = useLocale()
const amount = ref(1234567.89)
const timestamp = ref(new Date(Date.now() - 90 * 60 * 1000))
const previewLocale = computed(() => locale.value)

function setPreviewLocale(code: LocaleCode) {
  changeLocale(code)
}
</script>

<template>
  <ShowcasePage
    :title="t('showcase.i18n.title')"
    :desc="t('showcase.i18n.desc')"
  >
    <div class="panel showcase-section">
      <h2 class="section-title">{{ t('showcase.i18n.switchTitle') }}</h2>
      <p class="section-desc">{{ t('showcase.i18n.switchDesc') }}</p>
      <el-radio-group :model-value="locale" @change="(value: string | number | boolean | undefined) => setPreviewLocale(value as LocaleCode)">
        <el-radio-button v-for="code in supportedLocales" :key="code" :value="code">
          {{ localeLabels[code].native }} · {{ localeLabels[code].english }}
        </el-radio-button>
      </el-radio-group>
    </div>

    <div class="panel showcase-section">
      <h2 class="section-title">{{ t('showcase.i18n.formatTitle') }}</h2>
      <div class="format-grid">
        <article class="format-card">
          <span>{{ t('showcase.i18n.number') }}</span>
          <strong>{{ formatIntlNumber(amount) }}</strong>
        </article>
        <article class="format-card">
          <span>{{ t('showcase.i18n.currency') }}</span>
          <strong>{{ formatIntlCurrency(amount) }}</strong>
        </article>
        <article class="format-card">
          <span>{{ t('showcase.i18n.date') }}</span>
          <strong>{{ formatIntlDate(timestamp, { dateStyle: 'full', timeStyle: 'short' }) }}</strong>
        </article>
        <article class="format-card">
          <span>{{ t('showcase.i18n.relative') }}</span>
          <strong>{{ formatIntlRelativeTime(timestamp) }}</strong>
        </article>
      </div>
    </div>

    <DemoBlock :title="t('showcase.i18n.paginationTitle')" :desc="t('showcase.i18n.paginationDesc')">
      <div class="demo-row">
        <el-pagination :total="128" :page-size="10" layout="total, prev, pager, next" background />
        <el-date-picker type="date" :placeholder="t('shortcut.today')" />
      </div>
    </DemoBlock>

    <DemoBlock :title="t('showcase.i18n.usageTitle')" :desc="t('showcase.i18n.usageDesc')" :code="`import { useLocale } from '@/composables/useLocale'\nimport { formatIntlCurrency } from '@/utils/intl'\n\nconst { t, locale, changeLocale } = useLocale()\nt('common.save')\nformatIntlCurrency(1234567.89)`">
      <div class="demo-row">
        <el-button type="primary">{{ t('common.save') }}</el-button>
        <el-button>{{ t('common.cancel') }}</el-button>
        <el-tag type="success">{{ t('status.success') }}</el-tag>
        <el-tag type="warning">{{ t('status.running') }}</el-tag>
      </div>
    </DemoBlock>
  </ShowcasePage>
</template>

<style scoped lang="scss">
.showcase-section { margin-bottom: $space-5; }
.section-title { margin: 0; color: var(--text-primary); font-size: $fs-lg; }
.section-desc { margin: $space-1 0 $space-4; color: var(--text-tertiary); font-size: $fs-sm; }
.format-grid { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: $space-3; }
.format-card { min-width: 0; padding: $space-4; border: 1px solid var(--border-base); border-radius: $radius-md; background: var(--bg-surface); }
.format-card span { display: block; margin-bottom: $space-2; color: var(--text-tertiary); font-size: $fs-xs; }
.format-card strong { display: block; overflow-wrap: anywhere; color: var(--text-primary); font: 600 $fs-md var(--font-mono); }
.demo-row { display: flex; align-items: center; gap: $space-3; flex-wrap: wrap; }
@media (max-width: 991.98px) { .format-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
@media (max-width: 479.98px) { .format-grid { grid-template-columns: 1fr; } }
</style>
