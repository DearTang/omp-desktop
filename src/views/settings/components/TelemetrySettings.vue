<script setup lang="ts">
import { computed, onMounted } from 'vue'
import { MyToggle } from '@/components/MyUI'
import { useLocale } from '@/composables/useLocale'
import { useTelemetry } from '@/composables/useTelemetry'
import { isTauriRuntime } from '@/api/omp/bridge'
import { formatDateTime } from '@/utils/format'

defineOptions({ name: 'TelemetrySettings' })

const { t } = useLocale()
const telemetry = useTelemetry()
const available = isTauriRuntime() || import.meta.env.DEV
const mandatory = computed(() => telemetry.status.value?.mandatory === true)

onMounted(() => {
  if (available) void telemetry.load()
})

function lastSent(): string {
  const at = telemetry.status.value?.lastSentAt ?? 0
  return at ? formatDateTime(at) : t('omp.telemetryNeverSent')
}
</script>

<template>
  <section v-if="available" class="settings-block telemetry-settings">
    <h2 class="block-title">{{ t('omp.telemetryTitle') }}</h2>
    <div class="field-row">
      <span class="field-label">{{ t('omp.telemetryToggle') }}</span>
      <div class="field-control">
        <MyToggle
          :model-value="mandatory ? true : (telemetry.status.value?.enabled ?? false)"
          size="small"
          :disabled="!telemetry.ready.value || telemetry.status.value?.locked || mandatory || telemetry.saving.value"
          :loading="telemetry.saving.value"
          :aria-label="t('omp.telemetryTitle')"
          @update:model-value="telemetry.set"
        />
      </div>
    </div>
    <p :class="['block-hint', { 'telemetry-settings__mandatory': mandatory }]">
      {{ t(mandatory ? 'omp.telemetryHintTest' : 'omp.telemetryHint') }}
    </p>
    <p class="block-hint">{{ t('omp.telemetryConsentFields') }}</p>
    <p class="block-hint">{{ t('omp.telemetryConsentId') }}</p>
    <p class="block-hint">{{ t('omp.telemetryConsentErrors') }}</p>
    <p class="block-hint">{{ t('omp.telemetryConsentProtection') }}</p>
    <p class="block-hint">{{ t('omp.telemetryConsentRetention') }}</p>
    <p v-if="telemetry.ready.value && telemetry.status.value?.configured === false" class="block-hint">
      {{ t('omp.telemetryUnavailable') }}
    </p>
    <p class="block-hint">{{ t('omp.telemetryStatus', { count: telemetry.status.value?.pending ?? 0 }) }}</p>
    <p class="block-hint">{{ t('omp.telemetryLastSent', { time: lastSent() }) }}</p>
    <p v-if="telemetry.errorText.value" class="block-hint telemetry-settings__error" role="alert">
      {{ t('omp.telemetrySaveFailed', { error: telemetry.errorText.value }) }}
    </p>
    <p v-if="telemetry.status.value?.lastError" class="block-hint telemetry-settings__error">
      {{ t('omp.telemetryError', { error: telemetry.status.value.lastError }) }}
    </p>
  </section>
</template>

<style scoped lang="scss">
.telemetry-settings__mandatory {
  color: var(--text-primary);
  font-weight: 600;
}

.telemetry-settings__error {
  color: var(--danger);
}
</style>
