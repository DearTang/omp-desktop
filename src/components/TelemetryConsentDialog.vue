<script setup lang="ts">
import { computed, shallowRef } from 'vue'
import { MyButton, MyDialog } from '@/components/MyUI'
import { useLocale } from '@/composables/useLocale'
import { useTelemetry } from '@/composables/useTelemetry'

defineOptions({ name: 'TelemetryConsentDialog' })

const { t } = useLocale()
const telemetry = useTelemetry()
const submitting = shallowRef(false)
const busy = computed(() => submitting.value || telemetry.saving.value)
const unavailable = computed(() => telemetry.status.value?.configured === false)
const mandatory = computed(() => telemetry.status.value?.mandatory === true)

async function agree(): Promise<void> {
  if (busy.value) return
  submitting.value = true
  try {
    // 成功才由状态中的 consentRequired=false 关闭；失败保留对话框与原因。
    await telemetry.acknowledge(true)
  } finally {
    submitting.value = false
  }
}

</script>

<template>
  <MyDialog
    :model-value="telemetry.ready.value && telemetry.status.value?.consentRequired === true"
    :title="t('omp.telemetryConsentTitle')"
    width="min(600px, calc(100vw - 40px))"
    :dismissable="false"
    :close-on-click-modal="false"
    :close-on-press-escape="false"
    :show-close="false"
    @update:model-value="() => undefined"
  >
    <section class="telemetry-consent" :aria-label="t('omp.telemetryConsentTitle')">
      <h2 class="telemetry-consent__heading">{{ t('omp.telemetryConsentHeading') }}</h2>
      <p>{{ t('omp.telemetryConsentFields') }}</p>
      <p>{{ t('omp.telemetryConsentId') }}</p>
      <p>{{ t('omp.telemetryConsentErrors') }}</p>
      <p>{{ t('omp.telemetryConsentProtection') }}</p>
      <p>{{ t('omp.telemetryConsentRetention') }}</p>
      <p class="telemetry-consent__control">
        <strong>{{ t(mandatory ? 'omp.telemetryConsentControlTest' : 'omp.telemetryConsentControl') }}</strong>
      </p>
      <p v-if="unavailable" class="telemetry-consent__unavailable">{{ t('omp.telemetryUnavailable') }}</p>
      <p v-if="telemetry.errorText.value" class="telemetry-consent__error" role="alert">
        {{ t('omp.telemetrySaveFailed', { error: telemetry.errorText.value }) }}
      </p>
    </section>
    <template #footer>
      <div class="telemetry-consent__actions">
        <MyButton variant="primary" :loading="busy" @click="agree">{{ t('omp.telemetryAgree') }}</MyButton>
      </div>
    </template>
  </MyDialog>
</template>

<style scoped lang="scss">
.telemetry-consent {
  display: flex;
  flex-direction: column;
  gap: $space-3;
  color: var(--text-secondary);
  font-size: $fs-sm;
  line-height: 1.6;
}

/* 浏览器默认 p 的上下 margin 会叠加 gap，段距翻倍。 */
.telemetry-consent p {
  margin: 0;
}

.telemetry-consent__heading {
  margin: 0;
  font-size: $fs-md;
  color: var(--text-primary);
}

.telemetry-consent__control {
  color: var(--text-primary);
  font-weight: 700;
}

.telemetry-consent__unavailable {
  margin: 0;
  padding: $space-2 $space-3;
  border-radius: $radius-md;
  background: var(--bg-surface);
}

.telemetry-consent__error {
  margin: 0;
  color: var(--danger);
}

.telemetry-consent__actions {
  display: flex;
  justify-content: flex-end;
  gap: $space-2;
}
</style>
