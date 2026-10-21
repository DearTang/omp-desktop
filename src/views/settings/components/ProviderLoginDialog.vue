<script setup lang="ts">
import { MyDialog } from '@/components/MyUI'
import { useLocale } from '@/composables/useLocale'
import type { OmpLoginProvider } from '@/api/omp/types'
import ProviderLoginPanel from './ProviderLoginPanel.vue'

defineOptions({ name: 'ProviderLoginDialog' })

const open = defineModel<boolean>({ default: false })
const emit = defineEmits<{
  authenticated: [provider: OmpLoginProvider]
}>()

const { t } = useLocale()
</script>

<template>
  <MyDialog
    :model-value="open"
    :title="t('omp.settingsLogin')"
    size="md"
    hide-footer
    dismissable
    @update:model-value="open = $event"
  >
    <ProviderLoginPanel v-if="open" @authenticated="emit('authenticated', $event)" />
  </MyDialog>
</template>
