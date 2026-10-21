<script setup lang="ts">
import { useLocale } from '@/composables/useLocale'

defineOptions({ name: 'AppFooter' })

const appVersion = __APP_VERSION__
const { t } = useLocale()
</script>

<template>
  <div class="app-footer-inner">
    <span class="footer-text">OMP Desktop · {{ t('app.footerTagline') }}</span>
    <span class="footer-dot">·</span>
    <span class="footer-version num">v{{ appVersion }}</span>
  </div>
</template>

<style scoped lang="scss">
.app-footer-inner {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: $space-2;
  height: 100%;
  background: var(--glass-bg);
  backdrop-filter: blur(var(--glass-blur)) saturate(var(--glass-saturation));
  -webkit-backdrop-filter: blur(var(--glass-blur)) saturate(var(--glass-saturation));
  border-top: 1px solid var(--glass-border);
  box-shadow: var(--glass-highlight);
  font-size: $fs-xs;
  color: var(--text-tertiary);
}

.footer-dot {
  opacity: 0.5;
}
</style>
