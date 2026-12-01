<script setup lang="ts">
/** 全局自动降级配置（设置 → 基础）：开关、降级类型、自定义链、自动恢复。 */
import { computed } from 'vue'
import { useLocale } from '@/composables/useLocale'
import { MyToggle } from '@/components/MyUI'
import { useOmpSettingsStore } from '@/stores/modules/omp-settings'
import FallbackChainEditor from './FallbackChainEditor.vue'

defineOptions({ name: 'AutoFallbackSection' })

const { t } = useLocale()
const settings = useOmpSettingsStore()

/** 降级挂在外层重试之后；只开降级不开重试不会触发，开启时联动打开自动重试。 */
const fallbackEnabled = computed({
  get: () => settings.autoRetryModelFallback,
  set: (value: boolean) => {
    settings.autoRetryModelFallback = value
    if (value && !settings.autoRetryEnabled) settings.autoRetryEnabled = true
  },
})
</script>

<template>
  <section class="settings-block">
    <h2 class="block-title">{{ t('omp.autoRetryFallbackTitle') }}</h2>

    <div class="field-row">
      <span class="field-label">{{ t('omp.autoRetryFallbackToggle') }}</span>
      <div class="field-control">
        <MyToggle v-model="fallbackEnabled" :aria-label="t('omp.autoRetryFallbackToggle')" />
      </div>
    </div>

    <template v-if="settings.autoRetryModelFallback">
      <div class="field-row">
        <span class="field-label">{{ t('omp.autoRetryFallbackModeLabel') }}</span>
        <div class="field-control">
          <el-radio-group v-model="settings.modelFallbackMode" size="small">
            <el-radio-button value="preference">{{ t('omp.autoRetryFallbackModePreference') }}</el-radio-button>
            <el-radio-button value="custom">{{ t('omp.autoRetryFallbackModeCustom') }}</el-radio-button>
          </el-radio-group>
        </div>
      </div>

      <FallbackChainEditor v-if="settings.modelFallbackMode === 'custom'" />

      <div class="field-row">
        <span class="field-label">{{ t('omp.autoRetryRecoverToggle') }}</span>
        <div class="field-control">
          <MyToggle v-model="settings.autoRetryRecoverOriginal" :aria-label="t('omp.autoRetryRecoverToggle')" />
        </div>
      </div>
      <p v-if="settings.autoRetryRecoverOriginal" class="block-hint">
        {{ t('omp.autoRetryRecoverHint') }}
      </p>

      <p class="block-hint">
        {{
          settings.modelFallbackMode === 'custom'
            ? t('omp.autoRetryFallbackModeCustomHint')
            : t('omp.autoRetryFallbackModePreferenceHint')
        }}
      </p>

      <p class="block-hint">{{ t('omp.autoRetryModelFallbackHint') }}</p>
    </template>

    <p class="block-hint">{{ t('omp.autoRetryFallbackMovedHint') }}</p>
  </section>
</template>
